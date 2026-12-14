import AppKit
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let message = (context.inputItems.first as? NSExtensionItem)?.userInfo?[SFExtensionMessageKey]
        DispatchQueue.main.async {
            func reply(_ value: [String: Any]) {
                let item = NSExtensionItem()
                item.userInfo = [SFExtensionMessageKey: value]
                context.completeRequest(returningItems: [item])
            }
            do {
                guard let data = message as? [String: Any], let key = data["job"] as? String,
                    let id = UUID(uuidString: key)
                else { throw JobError.invalid }
                switch data["action"] as? String {
                case "submit":
                    let raw = try JSONSerialization.data(withJSONObject: data)
                    guard raw.count <= Ticket.maxBytes else { throw JobError.invalid }
                    let batch = try JSONDecoder().decode(Batch.self, from: raw)
                    let job = try Job(id: id, batch: batch)
                    // .../xHelper.app/Contents/PlugIns/xHelperExtension.appex
                    let app = Bundle.main.bundleURL.deletingLastPathComponent()
                        .deletingLastPathComponent().deletingLastPathComponent()
                    guard Bundle(url: app)?.bundleIdentifier == appID else { throw JobError.invalid }
                    let url = try Ticket.create(job)
                    let options = NSWorkspace.OpenConfiguration()
                    options.activates = batch.saveAs
                    options.addsToRecentItems = false
                    options.allowsRunningApplicationSubstitution = false
                    NSWorkspace.shared.open([url], withApplicationAt: app, configuration: options) {
                        running, error in
                        DispatchQueue.main.async {
                            guard error == nil, running != nil else {
                                try? FileManager.default.removeItem(at: url)
                                reply(["failure": "Could not launch xHelper. Run the containing app once."])
                                return
                            }
                            // Launch Services accepted an open event, not a download.
                            reply(job.receipt.message)
                        }
                    }
                case "watch":
                    guard let revision = data["revision"] as? Int, revision >= -1 else {
                        throw JobError.invalid
                    }
                    let ticket = try Ticket(Ticket.url(id))
                    let owner = NSRunningApplication.runningApplications(withBundleIdentifier: appID).first
                    Observation(ticket, after: revision, reply: reply).start(owner: owner)
                default: throw JobError.invalid
                }
            } catch {
                reply(["failure": (error as? JobError ?? .unavailable).localizedDescription])
            }
        }
    }
}
