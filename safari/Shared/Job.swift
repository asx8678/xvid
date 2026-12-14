import Foundation

let appID = "local.xHelper.Safari"
let extensionID = appID + ".Extension"

enum JobError: String, LocalizedError {
    case invalid = "Invalid download request."
    case unavailable = "Could not confirm download status. Check Downloads before retrying."
    case cancelled = "Save As cancelled."
    case response = "The server did not return a complete MP4."
    case conflict = "That file already exists. Choose another name."
    case save = "Could not save the video. Check folder access and free space."
    case connection = "Download interrupted. Check your connection and try again."
    var errorDescription: String? { rawValue }
}

struct Media: Codable {
    let url: String
    let filename: String

    static func allowed(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https", url.user == nil, url.password == nil,
            let host = url.host(percentEncoded: false)?.lowercased()
        else { return false }
        return host == "twimg.com" || host.hasSuffix(".twimg.com")
    }

    func validatedURL() throws -> URL {
        guard let target = URL(string: url, encodingInvalidCharacters: false), Self.allowed(target),
            filename.utf8.count <= 240,
            filename.wholeMatch(of: /@[a-zA-Z0-9_]{1,30}_[0-9]{5,25}(_m[1-9][0-9]*)?(_[0-9]+x[0-9]+)?\.mp4/)
                != nil
        else { throw JobError.invalid }
        return target
    }
}

struct Batch: Codable {
    let items: [Media]
    let saveAs: Bool

    func validate() throws {
        guard !items.isEmpty else { throw JobError.invalid }
        for item in items { _ = try item.validatedURL() }
    }
}

// A submitted ticket is not a start. Only the app may claim it, and only a
// successful file installation advances saved. Reattaching never starts work.
struct Receipt: Codable {
    let total: Int
    var revision = 0
    var started = 0
    var saved = 0
    var done = false
    var error: String?

    var message: [String: Any] {
        var reply: [String: Any] = [
            "revision": revision, "total": total, "started": started,
            "saved": saved, "done": done,
        ]
        if let error { reply["error"] = error }
        return reply
    }
}

struct Job: Codable {
    let id: UUID
    let created: Date
    var batch: Batch?
    var receipt: Receipt

    init(id: UUID, batch: Batch) throws {
        try batch.validate()
        self.id = id
        created = Date()
        self.batch = batch
        receipt = Receipt(total: batch.items.count)
    }

    mutating func claim() throws -> Batch {
        guard let batch, receipt.revision == 0, !receipt.done,
            receipt.started == 0, receipt.saved == 0, receipt.total == batch.items.count,
            abs(created.timeIntervalSinceNow) < 60
        else { throw JobError.invalid }
        try batch.validate()
        self.batch = nil  // Remove media URLs from disk before the first panel or transfer.
        receipt.revision += 1
        return batch
    }
}
