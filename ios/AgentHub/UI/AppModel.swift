// What the screens observe: the protocol core (Core/Hub.swift) plus where the user is in the app.
// Also the iOS side of things the core only asks for: system notifications, the in-app sound, background time.
import SwiftUI
import UIKit
import UserNotifications
import AudioToolbox

/** A dialog on top of everything (the Android app's AlertDialogs). */
struct DialogRequest: Identifiable {
    enum Kind {
        case rename(ThreadInfo)
        case newChat
        case forward(src: String, ids: [Int64]?, done: (Bool) -> Void)
        case fullName(ThreadInfo)
        case threadOptions(ThreadInfo, AgentOpts)
        case renameComputer(HubSession)
        case unpair(HubSession)
        case paste
        case ask(Ask)
        case sendTo(SendTo)
        case addProject((String) -> Void)
        case automation(JObj, (JObj) -> Void)
    }
    let id = UUID()
    let kind: Kind
}

struct Toast: Equatable {
    let text: String
    let at: Int64
}

@MainActor
final class AppModel: ObservableObject {
    let hub: Hub
    private let notifier = SystemNotifier.shared

    // ---- where the user is. One conversation can be open at a time; on a wide screen it sits next to the list.
    @Published var tab = 0
    @Published private(set) var openKey: String?
    @Published var searching = false
    /** Pages of the workbench, opened one on top of the other (see WorkView.swift). An open conversation lies above them. */
    @Published var work: [Work] = []
    /** The agent chip that is selected above the conversation list ("" = all). */
    @Published var filter = ""
    @Published var searchQuery = ""
    /** The conversation whose sub-conversations (its agent's sub-agents) are being listed, if any. */
    @Published var subsOf: String?
    /** Pairing code (scanned, pasted or opened as a link) waiting for the user's confirmation. */
    @Published var pendingPair: String?
    @Published var dialog: DialogRequest?
    @Published var toast: Toast?
    @Published var scanning = false
    /** nil = not asked yet. */
    @Published private(set) var notificationsAllowed: Bool?

    private var images: [String: [String: UIImage]] = [:]
    private var imageData: [String: [String: Data]] = [:]
    private var background: UIBackgroundTaskIdentifier = .invalid

    init() {
        var base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("AgentHub", isDirectory: true)
        #if (targetEnvironment(macCatalyst) || targetEnvironment(simulator)) && DEBUG
        if let dir = DebugTour.baseDir { base = dir } // see DebugTour.swift: not part of the iPhone app
        #endif
        let build = Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") ?? 7
        hub = Hub(baseDir: base, deviceName: AppModel.deviceName, appBuild: build)
        hub.notifier = notifier
        hub.onChange = { [weak self] in
            guard let self else { return }
            self.decodeIcons()
            self.objectWillChange.send()
        }
        notifier.onOpen = { [weak self] hubId, key in
            guard let self else { return }
            self.tab = 0
            if let key { self.openOn(hubId, key) } else if self.hub.session(hubId) != nil { self.switchTo(hubId) }
        }
        decodeIcons()
        hub.setForeground(true)
        refreshNotificationState()
        AppModel.cleanPickedFiles()
    }

    // ---------------------------------------------------------------- navigation (the Android app's `Nav`)
    func open(_ key: String) { openKey = key; hub.open(key) }
    /** Open a conversation that lives on a specific computer (notification, pop-up). */
    func openOn(_ hubId: String, _ key: String) {
        if hub.openOn(hubId, key) { searching = false; subsOf = nil; openKey = key }
    }
    func close() { openKey = nil; hub.closeConversation() }
    func push(_ w: Work) { if openKey != nil { close() }; work.append(w) }
    func pop() { if !work.isEmpty { work.removeLast() } }
    func replace(_ w: Work) { work = work.dropLast() + [w] }
    /** Ask for one text or, without `hint`, only for a yes. */
    func ask(_ title: String, note: String = "", hint: String? = nil, initial: String = "", ok: String = "确定", danger: Bool = false, required: Bool = true, _ onOk: @escaping (String) -> Void) {
        show(.ask(Ask(title: title, note: note, hint: hint, initial: initial, ok: ok, danger: danger, required: required, onOk: onOk)))
    }
    /** From a conversation (or its row) to the list of its sub-conversations. */
    func showSubs(_ key: String) {
        if openKey != nil { close() }
        searching = false
        tab = 0
        subsOf = key
    }
    /** Look at another computer's conversations. */
    func switchTo(_ hubId: String) {
        if openKey != nil { close() }
        work = []
        searching = false
        subsOf = nil
        filter = ""
        hub.select(hubId)
    }
    func show(_ kind: DialogRequest.Kind) { dialog = DialogRequest(kind: kind) }
    func say(_ text: String) { toast = Toast(text: text, at: nowMs()) }

    /** Ask before applying a pairing code: it decides which computer this phone talks to. */
    func confirmPairing(_ link: String) {
        pendingPair = nil
        if openKey != nil { close() }
        tab = 0
        hub.pair(link)
    }

    // ---------------------------------------------------------------- avatars
    private func decodeIcons() {
        for s in hub.sessions where imageData[s.id] != s.icons {
            imageData[s.id] = s.icons
            images[s.id] = s.icons.compactMapValues { UIImage(data: $0) }
        }
    }
    func icon(_ agent: String, hubId: String? = nil) -> UIImage? {
        guard let id = hubId ?? hub.current?.id else { return nil }
        return images[id]?[agent]
    }

    // ---------------------------------------------------------------- foreground / background
    /**
     * iOS suspends an app shortly after it leaves the foreground, so there is no always-on connection as on Android.
     * In front: every connection is checked (or dialled again) and the lists catch up. Leaving: state goes to disk and
     * the system is asked for the little extra time it grants (about half a minute), during which replies and
     * permission requests still arrive and are posted as local notifications.
     */
    func scenePhase(_ phase: ScenePhase) {
        switch phase {
        case .active:
            endBackgroundTime()
            hub.setForeground(true)
            refreshNotificationState()
        case .background:
            if background == .invalid {
                background = UIApplication.shared.beginBackgroundTask(withName: "relay") { [weak self] in
                    Task { @MainActor in self?.endBackgroundTime() }
                }
            }
            hub.setForeground(false)
        default: break
        }
    }

    private func endBackgroundTime() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    // ---------------------------------------------------------------- notifications
    func refreshNotificationState() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let status = settings.authorizationStatus
            DispatchQueue.main.async {
                switch status {
                case .notDetermined: self.notificationsAllowed = nil
                case .denied: self.notificationsAllowed = false
                default: self.notificationsAllowed = true
                }
            }
        }
    }

    /** Replies and permission requests are worth nothing if they cannot be shown: asked once, right after pairing. */
    func askForNotifications() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
            DispatchQueue.main.async { self.refreshNotificationState() }
        }
    }

    func openSystemSettings(notifications: Bool) {
        guard let url = URL(string: notifications ? UIApplication.openNotificationSettingsURLString : UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    // ---------------------------------------------------------------- this device, this build
    static var machine: String {
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { raw in String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self) }
    }
    /** How this phone appears in the computer's list of paired devices (like "Xiaomi 14" on Android). */
    static var deviceName: String { "Apple \(machine)" }
    static var version: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "" }
    static var build: String { Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "" }

    /** What is installed on this phone: version, when it was built, and the device it runs on. */
    static func aboutInfo() -> [(String, String)] {
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyy-MM-dd HH:mm"
        // the app's executable is written when the app is built: its date is the build time
        let built = (Bundle.main.executableURL.flatMap { try? FileManager.default.attributesOfItem(atPath: $0.path)[.modificationDate] } as? Date).map(fmt.string(from:)) ?? ""
        return [
            ("版本", "\(version)（构建号 \(build)）"),
            ("构建时间", built),
            ("手机", "\(machine) · \(UIDevice.current.systemName) \(UIDevice.current.systemVersion)"),
            ("包名", Bundle.main.bundleIdentifier ?? ""),
        ]
    }

    // ---------------------------------------------------------------- files picked for sending
    static var pickedDir: URL { FileManager.default.temporaryDirectory.appendingPathComponent("picked", isDirectory: true) }

    /** Copies of picked files that were never sent (the app was closed first) are removed at the next start. */
    static func cleanPickedFiles() { try? FileManager.default.removeItem(at: pickedDir) }

    /** Keep a picked file under our own roof until it has been sent: name and size as the sender has them. */
    static func attachment(from url: URL) -> Attachment {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let name = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue { return Attachment(path: url.path, name: name, size: -1) } // a folder cannot be sent
        let dir = pickedDir.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let dst = dir.appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: url, to: dst)
            let size = (try FileManager.default.attributesOfItem(atPath: dst.path)[.size] as? NSNumber)?.int64Value ?? -1
            // the picker hands over a copy of its own in our temporary folder: one copy is enough
            if url.standardizedFileURL.path.hasPrefix(FileManager.default.temporaryDirectory.standardizedFileURL.path) { try? FileManager.default.removeItem(at: url) }
            return Attachment(path: dst.path, name: name, size: size, temporary: true)
        } catch {
            return Attachment(path: url.path, name: name, size: -1)
        }
    }
}

/** System notifications for what arrives while the app is not in front, and the sound for what arrives while it is. */
@MainActor
final class SystemNotifier: NSObject, HubNotifier, UNUserNotificationCenterDelegate {
    /** One for the app: it is the notification centre's delegate from the very start (see AgentHubApp.init). */
    static let shared = SystemNotifier()
    /** A notification was tapped: the computer it came from and, if it names one, the conversation. */
    var onOpen: ((String, String?) -> Void)? {
        didSet { if let tapped, let onOpen { self.tapped = nil; onOpen(tapped.0, tapped.1) } }
    }
    /** Tapped before anything was listening (the tap started the app). */
    private var tapped: (String, String?)?

    private func post(tag: String, title: String, text: String, hubId: String, key: String?, attention: Bool) {
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = String(text.prefix(600))
        c.sound = .default
        c.threadIdentifier = hubId
        var info: [String: String] = ["hub": hubId, "kind": attention ? "attention" : "reply"]
        if let key { info["key"] = key }
        c.userInfo = info
        // same identifier = the newer notification of a conversation replaces the older one
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: tag, content: c, trigger: nil))
    }

    func notifyReply(tag: String, hubId: String, key: String, title: String, text: String) {
        post(tag: tag, title: title, text: text, hubId: hubId, key: key, attention: false)
    }

    func notifyAttention(tag: String, hubId: String, key: String?, title: String, text: String) {
        post(tag: tag, title: "⚠ \(title)", text: text, hubId: hubId, key: key, attention: true)
    }

    func cancelNotification(tag: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [tag])
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [tag])
    }

    func ding() { AudioServicesPlaySystemSound(1007) }

    // The app is in front: its own pop-up and sound do the announcing; the notification only goes to the list.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.list])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let hub = info["hub"] as? String, key = info["key"] as? String
        DispatchQueue.main.async {
            if let hub {
                if let open = self.onOpen { open(hub, key) } else { self.tapped = (hub, key) }
            }
            completionHandler()
        }
    }
}
