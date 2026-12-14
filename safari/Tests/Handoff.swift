// Two disposable sandboxed apps. No Safari, network, Downloads or panel access.
import AppKit

@main
@MainActor
final class Probe: NSObject, NSApplicationDelegate {
    static let receiver = "local.xHelper.HandoffTest"
    static let sender = receiver + ".Sender"
    static func main() throws {
        let app = NSApplication.shared
        let delegate = Probe()
        app.delegate = delegate
        DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
            print("handoff timed out")
            exit(1)
        }
        if Bundle.main.bundleIdentifier == sender { try submit() }
        withExtendedLifetime(delegate) { app.run() }
    }

    static func submit() throws {
        let item = Media(url: "https://video.twimg.com/never-requested.mp4", filename: "@test_12345.mp4")
        let job = try Job(id: UUID(), batch: Batch(items: [item], saveAs: false))
        let document = try Ticket.create(job)
        print("sender ticket: \(document.path)")
        let host = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.addsToRecentItems = false
        config.allowsRunningApplicationSubstitution = false
        NSWorkspace.shared.open([document], withApplicationAt: host, configuration: config) { owner, error in
            DispatchQueue.main.async {
                guard let owner, error == nil else {
                    print("open failed: \(String(describing: error))")
                    exit(1)
                }
                do {
                    let watcher = try Ticket(document)
                    Observation(watcher, after: 1) { reply in
                        try? FileManager.default.removeItem(at: document)
                        guard reply["error"] as? String == "test receipt", reply["done"] as? Bool == true
                        else {
                            print("unexpected response: \(reply)")
                            exit(1)
                        }
                        print("ok   sandboxed launch, claim, write, notification and receipt")
                        exit(0)
                    }.start(
                        owner: NSRunningApplication.runningApplications(withBundleIdentifier: receiver).first
                        { $0.processIdentifier == owner.processIdentifier })
                } catch {
                    print(error)
                    exit(1)
                }
            }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        do {
            guard let url = urls.first, Ticket.isPrivateDocument(url, sourceID: Self.sender) else {
                throw JobError.invalid
            }
            let scoped = url.startAccessingSecurityScopedResource()
            let ticket = try Ticket(url, writing: true)
            let (_, initial) = try ticket.claim()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                var result = initial
                result.revision += 1
                result.done = true
                result.error = "test receipt"
                do { try ticket.publish(result) } catch {
                    print(error)
                    exit(1)
                }
                if scoped { url.stopAccessingSecurityScopedResource() }
                NSApp.terminate(nil)
            }
        } catch {
            print(error)
            exit(1)
        }
    }
}
