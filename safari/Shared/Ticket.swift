import Darwin
import Foundation

// A private document handed to one explicit application by Launch Services.
// Keep the inode: the extension observes it with a one-shot dispatch source.
// Lock across the whole read/modify/write, including the single-use claim.
final class Ticket {
    static let maxBytes = 512 * 1024
    static let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("xHelper", isDirectory: true)

    static func url(_ id: UUID, in folder: URL = folder) -> URL {
        folder.appendingPathComponent(id.uuidString + ".xhelperjob")
    }

    static func create(_ job: Job, in folder: URL = folder) throws -> URL {
        let fm = FileManager.default
        try fm.createDirectory(
            at: folder, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        // Clean up abandoned tickets on demand, never with a scheduled sweep.
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .isRegularFileKey]
        for old in try fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))
        where old.pathExtension == "xhelperjob" {
            if let info = try? old.resourceValues(forKeys: keys), info.isRegularFile == true,
                let modified = info.contentModificationDate, modified.timeIntervalSinceNow < -86400
            {
                try? fm.removeItem(at: old)
            }
        }
        let target = url(job.id, in: folder)
        let data = try JSONEncoder().encode(job)
        guard data.count <= maxBytes else { throw JobError.invalid }
        try data.write(to: target, options: .withoutOverwriting)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        return target
    }

    // No URL scheme, arbitrary imported documents or caller-supplied destinations.
    static func isPrivateDocument(_ url: URL, sourceID: String = extensionID) -> Bool {
        guard url.isFileURL, let home = getpwuid(getuid())?.pointee.pw_dir,
            let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent)
        else { return false }
        let expected = URL(fileURLWithPath: String(cString: home), isDirectory: true)
            .appendingPathComponent(
                "Library/Containers/\(sourceID)/Data/Library/Caches/xHelper", isDirectory: true)
        return url.path == self.url(id, in: expected).path
    }

    let handle: FileHandle
    private let id: UUID

    init(_ url: URL, writing: Bool = false) throws {
        guard let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent) else {
            throw JobError.invalid
        }
        self.id = id
        let fd = open(url.path, (writing ? O_RDWR : O_RDONLY) | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else { throw JobError.unavailable }
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1,
            info.st_uid == getuid(), info.st_mode & 0o077 == 0
        else { throw JobError.invalid }
    }

    private func locked<T>(_ exclusive: Bool, _ body: (inout Job) throws -> T) throws -> T {
        let fd = handle.fileDescriptor
        guard flock(fd, exclusive ? LOCK_EX : LOCK_SH) == 0 else { throw JobError.unavailable }
        defer { flock(fd, LOCK_UN) }
        try handle.seek(toOffset: 0)
        guard let data = try handle.read(upToCount: Self.maxBytes + 1), data.count <= Self.maxBytes else {
            throw JobError.invalid
        }
        var job = try JSONDecoder().decode(Job.self, from: data)
        guard job.id == id else { throw JobError.invalid }
        let result = try body(&job)
        if exclusive {
            let updated = try JSONEncoder().encode(job)
            try handle.seek(toOffset: 0)
            try handle.write(contentsOf: updated)
            try handle.truncate(atOffset: UInt64(updated.count))
        }
        return result
    }

    func read() throws -> Receipt { try locked(false) { $0.receipt } }
    func claim() throws -> (Batch, Receipt) { try locked(true) { (try $0.claim(), $0.receipt) } }
    func publish(_ receipt: Receipt) throws {
        try locked(true) { job in
            guard job.batch == nil, !job.receipt.done, receipt.revision > job.receipt.revision else {
                throw JobError.invalid
            }
            job.receipt = receipt
        }
    }
}
