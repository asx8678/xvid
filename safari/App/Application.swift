import AppKit
import SafariServices
import UniformTypeIdentifiers

@main
@MainActor
final class Application: NSObject, NSApplicationDelegate {
    static func main() {
        let app = NSApplication.shared
        let delegate = Application()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    private var queue: [(Batch, Receipt, Ticket, URL?)] = []
    private var working = false
    private var exitTask: Task<Void, Never>?
    private let transfer = Transfer()

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Launch Services delivers initial open-document events before this.
        guard !working else { return }
        // A manual launch registers the extension. Query from the containing
        // bundle, not from an unrelated process that Safari may not recognize.
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionID) { state, error in
            if let state {
                print("xHelper enabled in Safari: \(state.isEnabled)")
            } else {
                print("Safari could not find xHelper: \(String(describing: error))")
            }
        }
        exitWhenIdle()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        exitTask?.cancel()
        // Claim immediately even while a previous post has a panel open.
        for url in urls where Ticket.isPrivateDocument(url) {
            let scoped = url.startAccessingSecurityScopedResource()
            do {
                let ticket = try Ticket(url, writing: true)
                let (batch, receipt) = try ticket.claim()
                queue.append((batch, receipt, ticket, scoped ? url : nil))
            } catch {
                if scoped { url.stopAccessingSecurityScopedResource() }
                NSLog("xHelper could not open the private transfer ticket: %@", error.localizedDescription)
            }
        }
        guard !working else { return }
        working = true
        Task { await drain() }
    }

    private func drain() async {
        let activity = ProcessInfo.processInfo.beginActivity(
            options: [.suddenTerminationDisabled, .automaticTerminationDisabled],
            reason: "Saving X video")
        defer {
            ProcessInfo.processInfo.endActivity(activity)
            working = false
            exitWhenIdle()
        }
        while !queue.isEmpty {
            let (batch, receipt, ticket, scope) = queue.removeFirst()
            await perform(batch, receipt, ticket)
            scope?.stopAccessingSecurityScopedResource()
        }
    }

    private func perform(_ batch: Batch, _ receipt: Receipt, _ ticket: Ticket) async {
        await runBatch(
            batch, initial: receipt,
            choose: { name in
                let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
                guard batch.saveAs else { return folder.appendingPathComponent(name) }
                let panel = NSSavePanel()
                panel.allowedContentTypes = [.mpeg4Movie]
                panel.nameFieldStringValue = name
                panel.directoryURL = folder
                panel.canCreateDirectories = true
                NSApp.activate()
                guard await panel.begin() == .OK, let selected = panel.url else { throw JobError.cancelled }
                return selected
            }, save: transfer.save,
            publish: { state in
                do { try ticket.publish(state) } catch { NSLog("xHelper could not record download status.") }
            })
    }

    private func exitWhenIdle() {
        exitTask = Task {
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled && !working { NSApp.terminate(nil) }
        }
    }
}
