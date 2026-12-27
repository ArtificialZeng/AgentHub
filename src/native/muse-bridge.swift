// AgentHub ⇄ Muse desktop app, through macOS Accessibility.
//
// Muse keeps its conversations on Meta's servers and offers no local API, but its window describes itself to assistive
// tools: the list of conversations, every message of the open one, and pending approvals. This helper reads that, and
// can switch conversation (in the background) and send a message: for that Muse comes to the front for about two
// seconds — only during a pause in keyboard and mouse use — the message is pasted into the message box and sent, and
// the app that was in front, the clipboard and the pointer are put back (see deliver()).
//
// Protocol (JSON lines):  stdout: {"t":"state",…} every few seconds and after each command, {"t":"result","id":…}
//                         stdin : {"id":1,"cmd":"open","title":…} | {"cmd":"send","title":…,"text":…} | {"cmd":"new","text":…}
//                                 | {"cmd":"dump"} | {"cmd":"prompt"}
// It never presses anything in Muse's approval panels.
import ApplicationServices
import AppKit
import Foundation

let BUNDLE = "com.meta.endo"

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? { var v: AnyObject?; return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil }
func str(_ e: AXUIElement, _ name: String) -> String { (attr(e, name) as? String) ?? "" }
func role(_ e: AXUIElement) -> String { str(e, kAXRoleAttribute as String) }
func title(_ e: AXUIElement) -> String { str(e, kAXTitleAttribute as String) }
func desc(_ e: AXUIElement) -> String { str(e, kAXDescriptionAttribute as String) }
func value(_ e: AXUIElement) -> String { (attr(e, kAXValueAttribute as String) as? String) ?? "" }
func classes(_ e: AXUIElement) -> [String] { (attr(e, "AXDOMClassList") as? [String]) ?? [] }
func kids(_ e: AXUIElement) -> [AXUIElement] { (attr(e, kAXChildrenAttribute as String) as? [AXUIElement]) ?? [] }
func all(_ e: AXUIElement, _ out: inout [AXUIElement], _ depth: Int = 0) { out.append(e); if depth < 45 { for c in kids(e) { all(c, &out, depth + 1) } } }
func flat(_ e: AXUIElement) -> [AXUIElement] { var o: [AXUIElement] = []; all(e, &o); return o }
func rect(_ e: AXUIElement) -> CGRect {
  var p = CGPoint.zero, s = CGSize.zero
  if let pv = attr(e, kAXPositionAttribute as String) { AXValueGetValue(pv as! AXValue, .cgPoint, &p) }
  if let sv = attr(e, kAXSizeAttribute as String) { AXValueGetValue(sv as! AXValue, .cgSize, &s) }
  return CGRect(origin: p, size: s)
}
func emit(_ obj: [String: Any]) {
  guard let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) else { return }
  FileHandle.standardOutput.write((s + "\n").data(using: .utf8)!)
}

/// The row under the pointer (or the open one) also reads its date and its "…" button: "Title Oct 15 More thread actions".
func cleanRowTitle(_ t: String) -> String {
  let tail = " More thread actions"
  var s = t
  let hovered = s.hasSuffix(tail)
  if hovered { s = String(s.dropLast(tail.count)) }
  // a row with something new also reads "Unread updates", one that has just changed "just now": not part of the name
  for _ in 0..<2 { for extra in [" Unread updates", " just now"] where s.hasSuffix(extra) { s = String(s.dropLast(extra.count)) } }
  guard hovered else { return s }
  let date = #" ((Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}(, \d{4})?|Yesterday|Today|\d{1,2}:\d{2} ?(AM|PM)|\d{1,2}[smhdw]|(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*)$"#
  if let r = s.range(of: date, options: .regularExpression) { s.removeSubrange(r) }
  return s
}

struct Muse {
  let pid: pid_t
  let app: AXUIElement
  let win: AXUIElement
  let els: [AXUIElement]

  static func attach() -> Muse? {
    guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: BUNDLE).first else { return nil }
    let ax = AXUIElementCreateApplication(running.processIdentifier)
    // Web content only describes itself once an assistive client asks for it.
    AXUIElementSetAttributeValue(ax, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    guard let w = (attr(ax, kAXWindowsAttribute as String) as? [AXUIElement])?.first else { return nil }
    return Muse(pid: running.processIdentifier, app: ax, win: w, els: flat(w))
  }

  var sheetOpen: Bool { els.contains { role($0) == "AXSheet" } }

  /// The message box: a button whose label starts with its placeholder and names its own controls. Nothing else qualifies.
  var messageBox: AXUIElement? { els.first { role($0) == "AXButton" && title($0).hasPrefix("Message") && title($0).contains("Attach file") } }
  /// Same, without relying on the placeholder.
  var anyBox: AXUIElement? { els.first { role($0) == "AXButton" && title($0).contains("Attach file") } }

  /// A side chat opens inside the chat area and says so in its message box ("Message in <title>").
  var openSideChat: String? {
    guard let b = messageBox else { return nil }
    let t = title(b).replacingOccurrences(of: "\n", with: " ")
    guard t.hasPrefix("Message in ") else { return nil }
    let rest = t.dropFirst("Message in ".count)
    guard let r = rest.range(of: " Attach file") else { return nil }
    return String(rest[..<r.lowerBound]).trimmingCharacters(in: .whitespaces)
  }

  /// Conversations in the side panel, in order: main chat, channels, side chats.
  func chats() -> [(el: AXUIElement, title: String, kind: String, current: Bool)] {
    guard let side = els.first(where: { desc($0) == "Side chats" }) else {
      // The list is collapsed: only the open conversation can be told, from its message box ("Message in <title>" is a
      // side chat; a plain "Message" without the "Back to main chat" button is the main chat).
      if let t = openSideChat { return [(win, t, "side", true)] }
      if messageBox != nil, !els.contains(where: { role($0) == "AXButton" && (desc($0) == "Back to main chat" || title($0) == "Back to main chat") }) { return [(win, "Main chat", "main", true)] }
      return []
    }
    var out: [(AXUIElement, String, String, Bool)] = []
    let side_open = openSideChat
    var kind = "main"
    let headings = Set(flat(side).filter { role($0) == "AXHeading" }.map { title($0) })
    for e in flat(side) {
      let r = role(e), t = cleanRowTitle(title(e))
      if r == "AXHeading" { kind = t == "Channels" ? "channel" : t == "Side chats" ? "side" : kind; continue }
      if r != "AXButton" || t.isEmpty || headings.contains(t) || !desc(e).isEmpty { continue } // section toggles and "New side chat" carry a description
      // which one is on screen: the open side chat if there is one, otherwise the row the page marks as current
      let current = side_open != nil ? (kind == "side" && t == side_open) : str(e, "AXARIACurrent") == "page"
      out.append((e, t, kind, current))
    }
    return out
  }

  /// The open conversation, oldest first. Messages scrolled out of view are one labelled text each; the ones on screen
  /// are rendered and have to be put back together from their pieces.
  func blocks() -> [[String: String]] {
    guard let area = els.first(where: { desc($0) == "Chat messages" }) else { return [] }
    var out: [[String: String]] = []
    let controls: Set<String> = ["React", "Reply", "More options", "Copy response"]
    for b in kids(area) {
      if role(b) == "AXStaticText" {
        let v = value(b)
        if v.hasPrefix("User message: ") { out.append(["k": "user", "x": String(v.dropFirst("User message: ".count))]) }
        else if v.hasPrefix("Assistant message: ") { out.append(["k": "agent", "x": String(v.dropFirst("Assistant message: ".count))]) }
        continue
      }
      let cls = classes(b)
      let sub = flat(b)
      let texts = sub.filter { role($0) == "AXStaticText" }.map { value($0) }
      if cls.contains("text-center") { if let t = texts.first, !t.isEmpty { out.append(["k": "time", "x": t]) }; continue }
      if cls.contains(where: { $0.hasPrefix("hatch-chat-groupable-bubble") }) {
        var parts = texts; if parts.first == "You:" { parts.removeFirst() }
        let x = parts.joined().trimmingCharacters(in: .whitespacesAndNewlines)
        if !x.isEmpty { out.append(["k": "user", "x": x]) }
        continue
      }
      if !cls.contains("flex-col") { continue }
      // a rendered reply: paragraphs are the children of the first node that has several of them
      var node = b
      while kids(node).count == 1, role(kids(node)[0]) != "AXStaticText" { node = kids(node)[0] }
      var paras: [String] = []
      for p in kids(node) {
        let inner = flat(p)
        if inner.contains(where: { ["AXPopUpButton"].contains(role($0)) || controls.contains(desc($0)) }) { continue }
        let t = inner.filter { role($0) == "AXStaticText" }.map { value($0) }.joined().trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { paras.append(t) }
      }
      let buttons = sub.filter { role($0) == "AXButton" && !title($0).isEmpty && desc($0).isEmpty }.map { title($0).replacingOccurrences(of: "\n", with: " ") }
      var x = paras.joined(separator: "\n")
      if x.isEmpty && !buttons.isEmpty && texts.isEmpty { x = buttons.map { "[附件] \($0)" }.joined(separator: "\n") }
      else if buttons.count >= 2 && texts.count <= 2 { x += (x.isEmpty ? "" : "\n") + "[选项] " + buttons.joined(separator: " ｜ ") }
      if !x.isEmpty { out.append(["k": "agent", "x": x]) }
    }
    return out
  }

  /// A request waiting for the owner's decision (read only; this helper never answers it).
  func approval() -> [String: Any] {
    if let g = els.first(where: { desc($0) == "Needs review" }) {
      let texts = flat(g).filter { role($0) == "AXStaticText" }.map { value($0) }.filter { $0 != "Needs review" && !$0.isEmpty }
      let detail = flat(g).first(where: { role($0) == "AXButton" && title($0).count > 20 }).map { title($0) } ?? ""
      if flat(g).contains(where: { role($0) == "AXButton" && title($0) == "Allow once" }) { return ["pending": true, "title": texts.first ?? "", "detail": String(detail.prefix(400))] }
      return ["pending": false]
    }
    return ["pending": els.contains { desc($0).contains("needs approval") }, "title": "", "detail": ""]
  }
}

func state(_ trusted: Bool) -> [String: Any] {
  guard trusted else { return ["t": "state", "trusted": false, "running": !NSRunningApplication.runningApplications(withBundleIdentifier: BUNDLE).isEmpty] }
  guard let m = Muse.attach() else { return ["t": "state", "trusted": true, "running": !NSRunningApplication.runningApplications(withBundleIdentifier: BUNDLE).isEmpty, "window": false] }
  let chats = m.chats()
  return [
    "t": "state", "trusted": true, "running": true, "window": true,
    "chats": chats.map { ["title": $0.title, "kind": $0.kind, "current": $0.current] },
    "blocks": m.blocks(), "approval": m.approval(), "composer": m.messageBox != nil, "sheet": m.sheetOpen,
    "panel": m.els.contains(where: { desc($0) == "Side chats" }), // false: the list is collapsed, "chats" is only the open one
    "minimized": (attr(m.win, kAXMinimizedAttribute as String) as? Bool) ?? false,
    // is the person in Muse right now?
    "front": NSRunningApplication.runningApplications(withBundleIdentifier: BUNDLE).first?.isActive ?? false,
    // seconds since the person last touched the keyboard or mouse (hardware only; our own key events do not count)
    "idle": min(CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyDown), CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved), CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDown)),
  ]
}

// ---- actions ----
// Everything below reaches Muse without bringing it to the front: accessibility actions and attributes, and keyboard
// events posted to Muse's process only (they can never land in the app the user is working in). Mouse clicks are not
// used: synthetic clicks do not register in Muse's page while it is in the background.
let eventSource = CGEventSource(stateID: .combinedSessionState)

func key(_ pid: pid_t, _ code: CGKeyCode, _ flags: CGEventFlags = []) {
  for down in [true, false] { let e = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: down); e?.flags = flags; e?.postToPid(pid) }
  usleep(60_000)
}

/// The list of conversations can be collapsed (then only the open conversation is shown): open it with Muse's own
/// button. Clears a leftover filter in its search box too, which would hide the rows.
func showPanel() {
  guard let m = Muse.attach() else { return }
  if !m.els.contains(where: { desc($0) == "Side chats" }) {
    if let b = m.els.first(where: { role($0) == "AXButton" && (title($0).hasPrefix("Chats") || desc($0).contains("Open chat and side chats")) }) ?? m.els.first(where: { role($0) == "AXLink" && (title($0) == "Chat" || desc($0) == "Chat") }) {
      AXUIElementPerformAction(b, kAXPressAction as CFString)
      for _ in 0..<25 { usleep(100_000); if let n = Muse.attach(), n.els.contains(where: { desc($0) == "Side chats" }) { break } }
    }
  }
  if let n = Muse.attach(), let s = n.els.first(where: { role($0) == "AXTextField" && desc($0) == "Search" }), !value(s).isEmpty,
     let c = n.els.first(where: { role($0) == "AXButton" && desc($0) == "Clear search" }) { AXUIElementPerformAction(c, kAXPressAction as CFString); usleep(600_000) }
}

/// Show a conversation (nothing to do when it is the one on screen).
func openChat(_ want: String, _ kind: String?) -> String? {
  showPanel()
  guard let m = Muse.attach() else { return "Muse 没有打开" }
  guard let row = m.chats().first(where: { $0.title == want && (kind == nil || $0.kind == kind) }) else { return "nochat" }
  if row.current { return nil }
  if (attr(m.win, kAXMinimizedAttribute as String) as? Bool) == true { return "Muse 的窗口被最小化了，需要在电脑上把它展开" }
  func shown() -> Bool {
    for _ in 0..<45 { usleep(100_000); if let n = Muse.attach(), n.chats().contains(where: { $0.title == want && $0.current && (kind == nil || $0.kind == kind) }) { return true } }
    return false
  }
  // The main chat and channels answer to an accessibility "press". Side chats do not: they open when their row has
  // keyboard focus and Return is pressed.
  let press: () -> Bool = { AXUIElementPerformAction(row.el, kAXPressAction as CFString) == .success }
  let focusReturn: () -> Bool = {
    guard AXUIElementSetAttributeValue(row.el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else { return false }
    usleep(250_000); key(m.pid, 36); return true
  }
  for attempt in (row.kind == "side" ? [focusReturn, press] : [press, focusReturn]) {
    if attempt(), shown() { usleep(900_000); return nil }
  }
  return "切换对话超时"
}

let alnum: (String) -> String = { String($0.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.prefix(24)) }
func userBlocks() -> [String] { (Muse.attach()?.blocks() ?? []).filter { $0["k"] == "user" }.map { $0["x"] ?? "" } }
func isFront(_ a: AXUIElement) -> Bool { (attr(a, kAXFrontmostAttribute as String) as? Bool) ?? false }
/// Seconds since the person last touched the keyboard or the mouse (hardware only; our own events do not count).
func humanIdle() -> Double {
  min(CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyDown), CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved),
      CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDown), CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .scrollWheel))
}
/// Which process owns the topmost ordinary window at a point of the screen?
func ownerAt(_ p: CGPoint) -> pid_t {
  for w in (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? [] {
    guard (w[kCGWindowLayer as String] as? Int) == 0, let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
    let wr = CGRect(x: (b["X"] as? Double) ?? 0, y: (b["Y"] as? Double) ?? 0, width: (b["Width"] as? Double) ?? 0, height: (b["Height"] as? Double) ?? 0)
    if wr.contains(p) { return (w[kCGWindowOwnerPID as String] as? pid_t) ?? 0 }
  }
  return 0
}

/// Put a message into the message box of the conversation on screen and send it.
///
/// Muse's message box cannot be driven while Muse is in the background: it only takes the text cursor from a real
/// click (opening a conversation does not put it there, it refuses keyboard focus through accessibility, and clicks
/// posted to a background window are ignored), and simulated key presses are swallowed by an active Chinese input
/// method. So this does what a person would do, in about two seconds: wait for a pause in keyboard and mouse use, bring
/// Muse to the front, click the box (and check through accessibility that the cursor is in it), paste the text (paste
/// does not depend on the input method and keeps Chinese, punctuation and line breaks exactly), press Return, and put
/// everything back: a draft the person had in the box, the clipboard, the app that was in front, the mouse pointer.
func deliver(_ text: String, dry: Bool = false) -> String? {
  guard let m0 = Muse.attach() else { return "Muse 没有打开" }
  if (attr(m0.win, kAXMinimizedAttribute as String) as? Bool) == true { return "Muse 的窗口被最小化了，需要在电脑上把它展开" }
  if m0.sheetOpen { return "Muse 里开着一个对话框，先在电脑上关掉它" }
  guard m0.anyBox != nil else { return "这个对话在 Muse 里没有输入框（例如 WhatsApp 频道只能在 WhatsApp 里回复）" }
  // never take the keyboard away from someone who is typing: wait for a pause
  var waited = 0.0
  while humanIdle() < 1.5 && waited < 60 { usleep(200_000); waited += 0.2 }
  if humanIdle() < 1.5 { return "电脑上一直有人在打字或动鼠标，没法把 Muse 切到前台输入这条消息；等电脑空下来再发一次" }

  let before = userBlocks().count
  let want = alnum(text)
  let prev = NSWorkspace.shared.runningApplications.first { $0.activationPolicy == .regular && $0.processIdentifier != m0.pid && isFront(AXUIElementCreateApplication($0.processIdentifier)) }?.processIdentifier
  let mouse = CGEvent(source: nil)?.location ?? .zero
  let pb = NSPasteboard.general
  let clip: [[(NSPasteboard.PasteboardType, Data)]] = (pb.pasteboardItems ?? []).map { item in item.types.compactMap { t in item.data(forType: t).map { (t, $0) } } }
  var draft = ""
  var err: String?
  func restore() {
    pb.clearContents()
    let items = clip.filter { !$0.isEmpty }.map { pairs -> NSPasteboardItem in let it = NSPasteboardItem(); for (t, d) in pairs { it.setData(d, forType: t) }; return it }
    if !items.isEmpty { pb.writeObjects(items) }
    if let p = prev { AXUIElementSetAttributeValue(AXUIElementCreateApplication(p), kAXFrontmostAttribute as CFString, kCFBooleanTrue) }
    CGWarpMouseCursorPosition(mouse)
  }
  /// Click the text line of the message box for real; true when accessibility then reports the cursor in the box.
  func clickBox() -> Bool {
    guard let m = Muse.attach(), let box = m.anyBox else { return false }
    let r = rect(box); let pt = CGPoint(x: r.minX + r.width * 0.45, y: r.midY) // right of "+", left of the microphone
    guard ownerAt(pt) == m.pid else { return false } // something else is on top of it: do not click there
    for t in [CGEventType.leftMouseDown, .leftMouseUp] { let e = CGEvent(mouseEventSource: eventSource, mouseType: t, mouseCursorPosition: pt, mouseButton: .left); e?.setIntegerValueField(.mouseEventClickState, value: 1); e?.post(tap: .cghidEventTap); usleep(50_000) }
    usleep(250_000)
    guard let f = attr(m.app, kAXFocusedUIElementAttribute as String) else { return false }
    return title(f as! AXUIElement).contains("Attach file")
  }

  AXUIElementSetAttributeValue(m0.app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  AXUIElementPerformAction(m0.win, kAXRaiseAction as CFString)
  for _ in 0..<30 { if isFront(m0.app) { break }; usleep(40_000) }
  usleep(200_000)
  if !isFront(m0.app) { restore(); return "没能把 Muse 切到前台" }
  if !(clickBox() || clickBox()) { restore(); return "没能把光标放进 Muse 的输入框（窗口可能被别的窗口挡住了）" }
  if let again = Muse.attach(), again.sheetOpen { key(m0.pid, 53); restore(); return "点击输入框时 Muse 弹出了对话框，已关闭，没有发送" }

  // whatever the person had typed there and not sent is taken out (cut) and put back afterwards
  pb.clearContents()
  key(m0.pid, 0, .maskCommand); key(m0.pid, 7, .maskCommand) // select all, cut
  usleep(150_000)
  draft = pb.string(forType: .string) ?? ""
  pb.clearContents(); pb.setString(text, forType: .string)
  usleep(80_000)
  key(m0.pid, 9, .maskCommand) // paste
  usleep(350_000)
  var sent = false
  if dry { // rehearsal ("dry": true): everything except sending — the pasted text is taken out again
    usleep(700_000); key(m0.pid, 0, .maskCommand); key(m0.pid, 51); sent = true
  } else {
    key(m0.pid, 36)            // Return = send
    // it has been sent when it shows up as a new last message of the conversation
    for _ in 0..<60 {
      usleep(150_000)
      let u = userBlocks()
      if (u.count > before || before == 0), let last = u.last, alnum(last) == want { sent = true; break }
    }
  }
  if !sent { key(m0.pid, 0, .maskCommand); key(m0.pid, 51); err = "消息已粘贴进 Muse 的输入框，但没有发出去（已从输入框清掉）；请在电脑上看一下 Muse" }
  if !draft.isEmpty { // the person's unsent draft goes back where it was
    pb.clearContents(); pb.setString(draft, forType: .string); usleep(80_000)
    if clickBox() { key(m0.pid, 9, .maskCommand); usleep(250_000) }
  }
  restore()
  return err
}

func handle(_ cmd: [String: Any]) {
  let id = cmd["id"] ?? NSNull()
  var err: String?
  var extra: [String: Any] = [:]
  switch cmd["cmd"] as? String ?? "" {
  case "prompt":
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
  case "open":
    err = openChat(cmd["title"] as? String ?? "", cmd["kind"] as? String)
  case "send":
    let text = (cmd["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { err = "消息为空"; break }
    guard let t = cmd["title"] as? String, !t.isEmpty else { err = "没有指定对话"; break }
    err = openChat(t, cmd["kind"] as? String)
    if err == nil { err = deliver(text, dry: (cmd["dry"] as? Bool) ?? false) }
  case "new":
    let text = (cmd["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    showPanel()
    guard let m = Muse.attach() else { err = "Muse 没有打开"; break }
    let before = Set(m.chats().map { $0.title })
    guard let b = m.els.first(where: { role($0) == "AXButton" && desc($0) == "New side chat" }) else { err = "找不到「New side chat」按钮"; break }
    // same as a side chat row: keyboard focus + Return (a "press" may do nothing while Muse is in the background)
    if AXUIElementSetAttributeValue(b, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success { usleep(250_000); key(m.pid, 36) } else { AXUIElementPerformAction(b, kAXPressAction as CFString) }
    var ready = false
    for _ in 0..<50 { usleep(120_000); if let n = Muse.attach(), n.messageBox != nil, n.blocks().filter({ $0["k"] != "time" }).isEmpty { ready = true; break } }
    if !ready { err = "新对话没有打开"; break }
    err = deliver(text)
    if err == nil { // Muse names the conversation after the first message
      for _ in 0..<80 { usleep(150_000); if let n = Muse.attach(), let c = n.chats().first(where: { $0.current && !before.contains($0.title) }) { extra["title"] = c.title; extra["kind"] = c.kind; break } }
      if extra["title"] == nil { err = "消息已发出，但没等到 Muse 给新对话起名" }
    }
  case "panel": showPanel() // show the list of conversations if it is collapsed
  case "dump": break
  default: err = "unknown command"
  }
  if err == "nochat" { extra["code"] = "nochat"; err = "Muse 里找不到这个对话（可能刚被改名或删除）" }
  if cmd["id"] != nil { emit(["t": "result", "id": id, "ok": err == nil, "error": err ?? ""].merging(extra) { a, _ in a }) }
}

// ---- main loop: commands from stdin, a fresh state every few seconds ----
// "--trust": only say whether macOS lets this program use Accessibility (asked by the hub before it switches to a newly
// built helper), "--ask": also have macOS show its permission prompt for it.
if CommandLine.arguments.contains("--trust") || CommandLine.arguments.contains("--ask") {
  let ok = CommandLine.arguments.contains("--ask")
    ? AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    : AXIsProcessTrusted()
  emit(["t": "trust", "trusted": ok]); exit(0)
}
let queue = DispatchQueue(label: "cmd")
var pendingCommands: [[String: Any]] = []
if !CommandLine.arguments.contains("--once") { Thread {
  while let line = readLine(strippingNewline: true) {
    guard let d = line.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { continue }
    queue.sync { pendingCommands.append(o) }
  }
  exit(0) // the hub went away
}.start() }

let once = CommandLine.arguments.contains("--once")
var lastDump = Date.distantPast
while true {
  var cmds: [[String: Any]] = []
  queue.sync { cmds = pendingCommands; pendingCommands.removeAll() }
  let trusted = AXIsProcessTrusted()
  for c in cmds { if trusted || (c["cmd"] as? String) == "prompt" { handle(c) } else if c["id"] != nil { emit(["t": "result", "id": c["id"]!, "ok": false, "error": "AgentHub 还没有 macOS 的「辅助功能」权限，没法操作 Muse"]) } }
  if !cmds.isEmpty || Date().timeIntervalSince(lastDump) > 2.5 { emit(state(trusted)); lastDump = Date() }
  if once { exit(0) }
  usleep(200_000)
}
