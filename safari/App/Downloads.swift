import Darwin
import Foundation

final class RedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(request.url.map(Media.allowed) == true ? request : nil)
    }
}

enum Files {
    static func validate(_ temporary: URL, response: URLResponse?) throws {
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
            let url = http.url, Media.allowed(url)
        else { throw JobError.response }
        let file = try FileHandle(forReadingFrom: temporary)
        defer { try? file.close() }
        let size = try file.seekToEnd()
        try file.seek(toOffset: 0)
        // Reject HTML error pages, truncated responses and empty files even on HTTP 200.
        guard size >= 12, http.expectedContentLength < 0 || size == http.expectedContentLength,
            let header = try file.read(upToCount: 12), header.dropFirst(4).prefix(4) == Data("ftyp".utf8)
        else { throw JobError.response }
    }

    // No check-then-replace race. A Save As grant can cover just one file, not
    // its siblings. Only an automatic save may try suffixed names.
    static func install(_ temporary: URL, at destination: URL, uniquify: Bool) throws -> URL {
        for index in 0...9999 {
            let name = destination.deletingPathExtension().lastPathComponent
            let target =
                index == 0
                ? destination
                : destination.deletingLastPathComponent()
                    .appendingPathComponent("\(name) (\(index)).mp4")
            if renamex_np(temporary.path, target.path, UInt32(RENAME_EXCL)) == 0 { return target }
            if errno != EEXIST {
                // A different volume (or a filesystem without exclusive rename).
                let fd = open(target.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o644)
                if fd >= 0 {
                    defer { close(fd) }
                    do {
                        let source = try FileHandle(forReadingFrom: temporary)
                        defer { try? source.close() }
                        guard fcopyfile(source.fileDescriptor, fd, nil, copyfile_flags_t(COPYFILE_DATA)) == 0,
                            fsync(fd) == 0
                        else { throw JobError.save }
                        return target
                    } catch {
                        var ours = stat()
                        var current = stat()
                        if fstat(fd, &ours) == 0, lstat(target.path, &current) == 0,
                            ours.st_dev == current.st_dev, ours.st_ino == current.st_ino
                        {
                            try? FileManager.default.removeItem(at: target)
                        }
                        throw JobError.save
                    }
                }
                guard errno == EEXIST else { throw JobError.save }
            }
            if !uniquify { throw JobError.conflict }
        }
        throw JobError.conflict
    }
}

// A normal app-owned session, not a background session in an expiring extension.
// Install the file before URLSession deletes its temporary URL on callback return.
final class Transfer {
    private let session: URLSession

    init(configuration: URLSessionConfiguration = .ephemeral) {
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 12 * 60 * 60
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        session = URLSession(configuration: configuration, delegate: RedirectPolicy(), delegateQueue: nil)
    }

    deinit { session.finishTasksAndInvalidate() }

    @MainActor
    func save(_ source: URL, to destination: URL, uniquify: Bool, started: () -> Void) async throws {
        guard Media.allowed(source), destination.isFileURL, destination.pathExtension.lowercased() == "mp4"
        else { throw JobError.invalid }
        let scoped = destination.startAccessingSecurityScopedResource()
        defer { if scoped { destination.stopAccessingSecurityScopedResource() } }
        try await withCheckedThrowingContinuation { (result: CheckedContinuation<Void, Error>) in
            let task = session.downloadTask(with: source) { temporary, response, error in
                do {
                    guard error == nil, let temporary else { throw JobError.connection }
                    try Files.validate(temporary, response: response)
                    _ = try Files.install(temporary, at: destination, uniquify: uniquify)
                    result.resume()
                } catch { result.resume(throwing: error) }
            }
            task.resume()
            started()
        }
    }
}

// One save at a time, stopping at the first cancellation or failure. The
// confirmed prefix remains accurate even if the next task started but failed.
@MainActor
func runBatch(
    _ batch: Batch, initial: Receipt,
    choose: (String) async throws -> URL,
    save: (URL, URL, Bool, () -> Void) async throws -> Void,
    publish: @escaping (Receipt) -> Void
) async {
    var receipt = initial
    func notify() {
        receipt.revision += 1
        publish(receipt)
    }
    do {
        try batch.validate()
        for item in batch.items {
            let source = try item.validatedURL()
            let target = try await choose(item.filename)
            try await save(source, target, !batch.saveAs) {
                receipt.started += 1
                notify()
            }
            receipt.saved += 1
            if receipt.saved < receipt.total { notify() }
        }
    } catch {
        receipt.error = (error as? JobError ?? .save).localizedDescription
    }
    receipt.done = true
    notify()
}
