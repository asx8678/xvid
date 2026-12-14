import AppKit

// Watch one revision, not a timer loop. A new extension process can read the
// latest snapshot even when every earlier listener has been torn down.
final class Observation {
    private let ticket: Ticket
    private let revision: Int
    private var reply: (([String: Any]) -> Void)?
    private var source: DispatchSourceFileSystemObject?
    private var owner: NSRunningApplication?  // KVO does not retain the observed process.
    private var exit: NSKeyValueObservation?

    init(_ ticket: Ticket, after revision: Int, reply: @escaping ([String: Any]) -> Void) {
        self.ticket = ticket
        self.revision = revision
        self.reply = reply
    }

    func start(owner: NSRunningApplication?) {
        let handle = ticket.handle
        let events = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: handle.fileDescriptor,
            eventMask: [.write, .extend, .rename, .delete, .revoke], queue: .main)
        source = events
        events.setEventHandler { [self] in
            let lost = !(source?.data.intersection([.delete, .rename, .revoke]).isEmpty ?? true)
            check(stopped: lost)
        }
        events.setCancelHandler { try? handle.close() }
        // Check after kernel registration, closing the read/subscribe race.
        events.setRegistrationHandler { [weak self] in self?.check() }
        events.resume()
        self.owner = owner
        exit = owner?.observe(\.isTerminated, options: [.initial, .new]) { [weak self] app, _ in
            if app.isTerminated { DispatchQueue.main.async { self?.check(stopped: true) } }
        }
        check(stopped: owner == nil)
        if revision <= 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in self?.check(stopped: true) }
        }
    }

    private func check(stopped: Bool = false) {
        guard let reply else { return }
        let value: [String: Any]
        if let state = try? ticket.read() {
            if !state.done && state.revision <= revision && !stopped { return }
            if state.done || state.revision > revision {
                value = state.message
            } else {
                value = ["failure": JobError.unavailable.localizedDescription]
            }
        } else {
            value = ["failure": JobError.unavailable.localizedDescription]
        }
        self.reply = nil
        source?.cancel()
        source = nil
        exit?.invalidate()
        exit = nil
        owner = nil
        reply(value)
    }
}
