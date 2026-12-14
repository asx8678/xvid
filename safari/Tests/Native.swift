import Foundation

// No sockets: exercise the real URLSession download delegate and temporary file.
final class Fixture: URLProtocol {
    static let bytes = Data([0, 0, 0, 20]) + Data("ftypisom0000isom".utf8)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url!
        if url.path == "/offline" {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        let bytes = url.path == "/html" ? Data("<html>try again</html>".utf8) : Self.bytes
        let response = HTTPURLResponse(
            url: url, statusCode: url.path == "/missing" ? 404 : 200,
            httpVersion: "HTTP/1.1", headerFields: ["Content-Length": String(bytes.count)])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: bytes)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

func rejects<T>(_ body: () throws -> T) {
    do {
        _ = try body()
        fatalError("expected refusal")
    } catch {}
}

@main
struct NativeTests {
    static let movie = Media(url: "https://video.twimg.com/ok", filename: "@x_12345_m1_1280x720.mp4")

    @MainActor static func main() async throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: folder) }
        _ = try movie.validatedURL()
        for url in [
            "file:///tmp/no", "https://twimg.com.evil.test/a", "http://video.twimg.com/",
            "https://badexampletwimg.com/", "https://user@twimg.com/x", "https://evil.com/?twimg.com",
        ] {
            rejects { try Media(url: url, filename: movie.filename).validatedURL() }
            var offered = true
            let unsafe = URLRequest(url: URL(string: url)!)
            RedirectPolicy().urlSession(
                .shared, task: URLSession.shared.dataTask(with: unsafe),
                willPerformHTTPRedirection: HTTPURLResponse(
                    url: URL(string: movie.url)!, statusCode: 302,
                    httpVersion: nil, headerFields: nil)!, newRequest: unsafe
            ) { offered = $0 != nil }
            precondition(!offered)
        }
        for name in [
            "../evil.mp4", "/tmp/x.mp4", "@x_12345_m0.mp4", "@x_12345.mp4\n", "@x_12345.mov", "@x_1234.mp4",
        ] {
            rejects { try Media(url: movie.url, filename: name).validatedURL() }
        }
        rejects { try Batch(items: [], saveAs: true).validate() }
        print("ok   URL, redirect, filename and empty batch refusals")

        let batch = Batch(items: [movie], saveAs: false)
        let job = try Job(id: UUID(), batch: batch)
        let url = try Ticket.create(job, in: folder)
        precondition(!Ticket.isPrivateDocument(url))
        rejects { try Ticket.create(job, in: folder) }
        let writer = try Ticket(url, writing: true)
        let (_, receipt) = try writer.claim()
        precondition(receipt.started == 0 && receipt.saved == 0)
        rejects { try writer.claim() }
        let cleared = try Data(contentsOf: url)
        precondition(!String(decoding: cleared, as: UTF8.self).contains("twimg"))
        var final = receipt
        final.revision += 1
        final.done = true
        final.error = "cancelled"
        try writer.publish(final)
        rejects { try writer.publish(final) }
        let observed = try Ticket(url).read()
        precondition(observed.done && observed.error == "cancelled")
        print("ok   single-use claim, URL removal and post-restart terminal receipt")

        for count in 1...5 {
            for stop in 0...count {
                for cancel in [true, false] {
                    var panels = 0
                    var calls = 0
                    var active = false
                    var states = [Receipt]()
                    let plan = Batch(items: Array(repeating: movie, count: count), saveAs: true)
                    await runBatch(
                        plan, initial: Receipt(total: count),
                        choose: { name in
                            precondition(!active && name == movie.filename)
                            defer { panels += 1 }
                            if cancel && panels == stop { throw JobError.cancelled }
                            return folder.appendingPathComponent(name)
                        },
                        save: { _, _, unique, started in
                            precondition(!active && !unique && panels == calls + 1)
                            active = true
                            defer {
                                active = false
                                calls += 1
                            }
                            started()
                            await Task.yield()
                            if calls == stop { throw JobError.connection }
                        }, publish: { states.append($0) })
                    let last = states.last!
                    precondition(last.done && last.saved == stop && last.started == calls)
                    precondition((last.error == nil) == (stop == count))
                    precondition(calls == (cancel ? stop : min(count, stop + 1)))
                    precondition(panels == min(count, stop + 1))
                    for (index, s) in states.enumerated() {
                        precondition(s.revision == index + 1 && s.saved <= s.started && s.started <= count)
                        precondition(s.done == (index == states.count - 1))
                    }
                }
            }
        }
        print(
            "ok   40 sequential batches: cancellation vs task failure, exact confirmed prefixes and no later starts"
        )

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Fixture.self]
        let transfer = Transfer(configuration: config)
        let target = folder.appendingPathComponent(movie.filename)
        let original = Data("never overwrite".utf8)
        try original.write(to: target)
        let source = try movie.validatedURL()
        var starts = 0
        for path in ["offline", "html", "missing"] {
            do {
                try await transfer.save(
                    URL(string: "https://video.twimg.com/\(path)")!, to: target, uniquify: true
                ) { starts += 1 }
                fatalError("invalid response saved")
            } catch let error as JobError {
                precondition(error == (path == "offline" ? .connection : .response))
            }
        }
        do {
            try await transfer.save(source, to: target, uniquify: false) { starts += 1 }
            fatalError("existing destination overwritten")
        } catch JobError.conflict {}
        for n in 1...2 {
            try await transfer.save(source, to: target, uniquify: true) { starts += 1 }
            let saved = try Data(contentsOf: folder.appendingPathComponent("@x_12345_m1_1280x720 (\(n)).mp4"))
            precondition(saved == Fixture.bytes)
        }
        let existing = try Data(contentsOf: target)
        precondition(starts == 6 && existing == original)
        print(
            "ok   URLSession fixture: offline, HTTP and invalid-body failures, retry, conflict and exact disk bytes"
        )
    }
}
