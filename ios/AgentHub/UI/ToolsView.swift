// Terminals, schedules, usage. Port of ui/Tools.kt.
import SwiftUI
import UIKit

// ---------------------------------------------------------------- terminals
struct TerminalsPage: View {
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()

    var body: some View {
        Remote(m: "terminals", topics: ["terminals", "settings"], conv: { $0 as? JObj }) { r, error, reload in
            Page(title: "终端", subtitle: "直接操作电脑", onBack: onBack, actions: { if r != nil { BarButton(symbol: "plus", label: "新终端") { new() } } }) {
                if let r {
                    let list = items(r.objs("list")), no = r.str("unavailable")
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            if list.isEmpty {
                                Hint(no.isBlank ? "还没有打开的终端。它在电脑上一直运行，关掉手机也不会停。" : no)
                                if no.isBlank { Btn("打开终端", primary: true, enabled: !act.busy) { new() } }
                            }
                            ForEach(list) { t in
                                VStack(spacing: 0) {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(t.o.str("title").isBlank ? t.o.str("cwd").components(separatedBy: "/").last ?? "" : t.o.str("title")).font(.system(size: 16)).foregroundColor(p.text)
                                            Text("\(t.o.str("cmd")) · \(ago(t.o.long("act")))有动静").font(.system(size: 12)).foregroundColor(p.sub)
                                        }
                                        Spacer()
                                        Button { act.call(app, "terminal.close", ["id": t.id]) { _ in reload() } } label: { Text("关闭").font(.system(size: 14)).foregroundColor(p.danger).padding(10) }
                                    }
                                    .padding(.leading, 18).padding(.trailing, 8).padding(.vertical, 6)
                                    Hairline(leading: 18)
                                }
                                .background(p.surface).contentShape(Rectangle()).onTapGesture { app.push(.terminal(t.id)) }
                            }
                        }
                    }
                } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }
    private func new() { act.call(app, "terminal.open") { r in app.push(.terminal(r.str("id"))) } }
}

private let termBg = Color(hex: 0x0C0E12), termFg = Color(hex: 0xD7DAE0)
/** The finished screen (colour codes only) as styled text, with a block where the cursor is. */
enum Ansi {
    private static let base: [UInt32] = [0x3B4048, 0xE06C75, 0x98C379, 0xE5C07B, 0x61AFEF, 0xC678DD, 0x56B6C2, 0xC8CCD4, 0x6B7280, 0xFF7B86, 0xB5E890, 0xFFD787, 0x82C4FF, 0xE19BF5, 0x7FDBE6, 0xFFFFFF]
    private static func color(_ n: Int) -> Color {
        if n < 16 { return Color(hex: base[max(n, 0)]) }
        if n >= 232 { let v = UInt32(min(8 + (n - 232) * 10, 255)); return Color(hex: v << 16 | v << 8 | v) }
        func c(_ d: Int) -> UInt32 { let v = (n - 16) / d % 6; return v > 0 ? UInt32(55 + v * 40) : 0 }
        return Color(hex: c(36) << 16 | c(6) << 8 | c(1))
    }
    private static let esc = try! NSRegularExpression(pattern: "\u{1b}\\[([\\d;:]*)m|\u{1b}\\][^\u{07}\u{1b}]*(?:\u{07}|\u{1b}\\\\)|\u{1b}[()][A-Z0-9]|\u{1b}\\[[\\d;?]*[A-Za-ln-z]|[\u{0e}\u{0f}]")
    private static func wide(_ u: Unicode.Scalar) -> Bool {
        let v = u.value
        return (0x1100...0x115F).contains(v) || (0x2E80...0xA4CF).contains(v) || (0xAC00...0xD7A3).contains(v) || (0xF900...0xFAFF).contains(v) || (0xFE30...0xFE6F).contains(v) || (0xFF00...0xFF60).contains(v) || (0xFFE0...0xFFE6).contains(v) || (0x1F300...0x1FAFF).contains(v)
    }

    static func text(_ s: String, cx: Int, cy: Int) -> AttributedString {
        var out = AttributedString()
        var fg: Color?, bg: Color?, bold = false, dim = false, italic = false, under = false, inv = false
        var line = 0, col = 0, cursor = false
        func add(_ t: String, _ f: Color, _ b: Color?) {
            if t.isEmpty { return }
            var a = AttributedString(t)
            a.foregroundColor = dim ? f.opacity(0.6) : f
            if let b { a.backgroundColor = b }
            var font = Font.system(size: 11, weight: bold ? .bold : .regular, design: .monospaced)
            if italic { font = font.italic() }
            a.font = font
            if under { a.underlineStyle = .single }
            out += a
        }
        func pad() { if col < cx { add(String(repeating: " ", count: cx - col), termFg, nil); col = cx } }
        func put(_ t: String) {
            if t.isEmpty { return }
            let f = (inv ? bg ?? termBg : fg) ?? termFg, b = inv ? fg ?? termFg : bg
            var run = ""
            for ch in t {
                if ch == "\n" {
                    if line == cy && !cursor { add(run, f, b); run = ""; pad(); add(" ", termBg, termFg); cursor = true }
                    line += 1; col = 0; run.append(ch)
                } else {
                    if line == cy && col >= cx && !cursor { add(run, f, b); run = ""; cursor = true; add(String(ch), termBg, termFg) } else { run.append(ch) }
                    col += ch.unicodeScalars.first.map(wide) == true ? 2 : 1
                }
            }
            add(run, f, b)
        }
        let ns = s as NSString
        var at = 0
        for m in esc.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            put(ns.substring(with: NSRange(location: at, length: m.range.location - at)))
            at = m.range.location + m.range.length
            guard m.range(at: 1).location != NSNotFound else { continue }
            let c = ns.substring(with: m.range(at: 1)).split(whereSeparator: { $0 == ";" || $0 == ":" }, omittingEmpty: false)
            var i = 0
            while i < c.count {
                let x = c[i]
                switch x {
                case 0: fg = nil; bg = nil; bold = false; dim = false; italic = false; under = false; inv = false
                case 1: bold = true
                case 2: dim = true
                case 3: italic = true
                case 4: under = true
                case 7: inv = true
                case 22: bold = false; dim = false
                case 23: italic = false
                case 24: under = false
                case 27: inv = false
                case 39: fg = nil
                case 49: bg = nil
                case 30...37: fg = color(x - 30)
                case 40...47: bg = color(x - 40)
                case 90...97: fg = color(x - 82)
                case 100...107: bg = color(x - 92)
                case 38, 48:
                    func v(_ k: Int) -> Int { i + k < c.count ? c[i + k] : 0 }
                    let short = v(1) == 5
                    func byte(_ k: Int) -> UInt32 { UInt32(min(max(v(k), 0), 255)) }
                    let clr = short ? color(min(v(2), 255)) : Color(hex: byte(2) << 16 | byte(3) << 8 | byte(4))
                    i += short ? 2 : 4
                    if x == 38 { fg = clr } else { bg = clr }
                default: break
                }
                i += 1
            }
        }
        put(ns.substring(from: at))
        if !cursor && line == cy { pad(); add(" ", termBg, termFg) }
        return out
    }
}
private extension String {
    func split(whereSeparator f: (Character) -> Bool, omittingEmpty: Bool) -> [Int] { split(maxSplits: .max, omittingEmptySubsequences: omittingEmpty, whereSeparator: f).map { Int($0) ?? 0 } }
}

struct TerminalPage: View {
    let id: String
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()
    @State private var screen: JObj?
    @State private var shown = AttributedString()
    @State private var error = ""
    @State private var input = ""
    @State private var ctrl = false
    @FocusState private var typing: Bool
    private static let cell: CGSize = {
        let f = UIFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        return CGSize(width: ("M" as NSString).size(withAttributes: [.font: f]).width, height: f.lineHeight)
    }()

    var body: some View {
        let cwd = screen?.str("cwd").components(separatedBy: "/").last ?? ""
        Page(title: cwd.isEmpty ? "终端" : cwd, subtitle: screen?.str("cmd"), onBack: onBack, actions: {
            MoreMenu {
                Button("粘贴剪贴板") { if let t = UIPasteboard.general.string, !t.isEmpty { write(t) } }
                Button("关闭这个终端", role: .destructive) { act.call(app, "terminal.close", ["id": id]) { _ in onBack() } }
            }
        }) {
            VStack(spacing: 0) {
                if !error.isEmpty { Text(error).font(.system(size: 13)).foregroundColor(p.amber).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 14).padding(.vertical, 8).background(p.amberBg) }
                GeometryReader { geo in
                    // the terminal on the computer gets the size of this screen
                    let cols = Int((geo.size.width - 12) / Self.cell.width), rows = Int((geo.size.height - 8) / Self.cell.height)
                    ScrollViewReader { proxy in
                        ScrollView([.vertical, .horizontal]) {
                            VStack(alignment: .leading, spacing: 0) {
                                Text(shown).textSelection(.enabled).fixedSize().padding(.horizontal, 6).padding(.vertical, 4)
                                Color.clear.frame(width: 1, height: 1).id("end")
                            }
                            .frame(minWidth: geo.size.width, minHeight: geo.size.height, alignment: .topLeading)
                        }
                        .onChange(of: screen?.str("v")) { _ in proxy.scrollTo("end", anchor: .bottomLeading) }
                    }
                    .task(id: "\(cols)x\(rows)") {
                        try? await Task.sleep(nanoseconds: 350_000_000)
                        if !Task.isCancelled && cols > 10 && rows > 5 { _ = try? await app.hub.current?.rpc("terminal.resize", ["id": id, "cols": cols, "rows": max(rows, 10)]) }
                    }
                }
                .background(termBg)
                keys
            }
        }
        .task(id: id) { await read() }
    }

    private var keys: some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    key("Ctrl", on: ctrl) { ctrl.toggle() }
                    if ctrl { ForEach(Array("cdzlraeuwk"), id: \.self) { c in key(String(c)) { ctrl = false; write("", "C-\(c)") } } }
                    ForEach([("Esc", "Escape"), ("Tab", "Tab"), ("↑", "Up"), ("↓", "Down"), ("←", "Left"), ("→", "Right"), ("⏎", "Enter"), ("⌫", "BSpace"), ("^C", "C-c"), ("PgUp", "PageUp"), ("PgDn", "PageDown")], id: \.1) { l, k in key(l) { write("", k) } }
                }
                .padding(6)
            }
            HStack(spacing: 8) {
                TextField("", text: $input, prompt: Text("输入命令，发送即回车").foregroundColor(p.faint))
                    .font(.system(size: 15, design: .monospaced)).foregroundColor(p.text).autocorrectionDisabled().textInputAutocapitalization(.never).submitLabel(.send).focused($typing)
                    .onSubmit { submit(); typing = true }
                    .padding(.horizontal, 12).padding(.vertical, 10).background(RoundedRectangle(cornerRadius: 8).fill(p.surface))
                Btn("发送", primary: true) { submit() }
            }
            .padding(.horizontal, 8).padding(.bottom, 8)
        }
        .background(p.bar.ignoresSafeArea(edges: .bottom))
    }
    private func key(_ label: String, on: Bool = false, _ f: @escaping () -> Void) -> some View {
        Button(action: f) { Text(label).font(.system(size: 14, design: .monospaced)).foregroundColor(on ? p.onBrand : p.text).padding(.horizontal, 13).frame(minHeight: 36).background(RoundedRectangle(cornerRadius: 7).fill(on ? p.brand : p.surface)) }.buttonStyle(.plain)
    }

    private func write(_ text: String, _ keys: String...) {
        Task { do { try await app.hub.current?.rpc("terminal.write", ["id": id, "text": text, "keys": keys]) } catch { app.say((error as? RpcError)?.message ?? "没有成功") } }
    }
    private func submit() {
        let t = input
        input = ""
        if ctrl, t.count == 1, let c = t.lowercased().first, ("a"..."z").contains(c) { ctrl = false; write("", "C-\(c)") } else { write(t, "Enter") }
    }
    private func read() async {
        var have = "", fails = 0
        while !Task.isCancelled {
            do {
                guard let r = (try await app.hub.current?.rpc("terminal.read", ["id": id, "have": have, "lines": 300, "waitMs": 8000], timeout: 25)) as? JObj else { return }
                if Task.isCancelled { return }
                fails = 0
                error = ""
                if !r.bool("same") {
                    have = r.str("v")
                    var t = r.str("text")
                    while t.hasSuffix("\n") { t.removeLast() }
                    shown = Ansi.text(t, cx: r.int("cx"), cy: r.int("cy"))
                    screen = r
                }
            } catch {
                let m = (error as? RpcError)?.message ?? ""
                self.error = m
                fails += 1
                if m.contains("已经关闭") || m.contains("没有开启") || fails > 20 { return }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }
}

// ---------------------------------------------------------------- schedules
private let dayNames = ["日", "一", "二", "三", "四", "五", "六"]
func cronWords(_ cron: String) -> String {
    let f = cron.split(separator: " ").map(String.init)
    guard f.count == 5, Int(f[0]) != nil, f[2] == "*", f[3] == "*" else { return cron }
    if f[1] == "*" && f[4] == "*" { return "每小时第 \(f[0]) 分" }
    guard let h = Int(f[1]), let m = Int(f[0]) else { return cron }
    let at = String(format: "%02d:%02d", h, m)
    if f[4] == "*" { return "每天 \(at)" }
    if f[4] == "1-5" { return "工作日 \(at)" }
    let days = f[4].split(separator: ",").map { Int($0) }
    return days.contains { $0 == nil } ? cron : "每周\(days.map { dayNames[$0! % 7] }.joined(separator: "、")) \(at)"
}
private func stamp(_ ts: Int64, _ format: String) -> String { let f = DateFormatter(); f.dateFormat = format; return f.string(from: Date(timeIntervalSince1970: Double(ts) / 1000)) }

struct AutosPage: View {
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()

    var body: some View {
        Remote(m: "automations", topics: ["automations"], conv: { ($0 as? [Any])?.compactMap { $0 as? JObj } }) { list, error, reload in
            Page(title: "自动化", subtitle: "到点自动把一句话交给 agent", onBack: onBack, actions: { BarButton(symbol: "plus", label: "新建") { edit([:], reload) } }) {
                if let list {
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            if list.isEmpty { Hint("还没有自动化。\n比如：工作日早上 9 点，让 agent 总结昨天的提交。") }
                            ForEach(items(list)) { card($0.o, reload) }
                            Text("只在电脑开机、AgentHub 运行时触发；时间按电脑的时区。").font(.system(size: 12)).foregroundColor(p.faint).padding(6)
                        }
                        .padding(14)
                    }
                } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }
    private func edit(_ a: JObj, _ reload: @escaping () -> Void) { app.show(.automation(a) { body in act.call(app, "automation.save", body, "已保存") { _ in reload() } }) }

    private func card(_ a: JObj, _ reload: @escaping () -> Void) -> some View {
        let id = a.str("id"), on = a.bool("on"), runs = a.objs("runs") ?? []
        let project = (app.hub.current?.home?.objs("projects") ?? []).first { $0.str("id") == a.str("project") }
        return Card {
            HStack(spacing: 10) {
                AgentAvatar(agent: a.str("agent"), size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text(a.str("title")).font(.system(size: 16, weight: .semibold)).foregroundColor(p.text).lineLimit(1)
                    Text(cronWords(a.str("cron")) + (project.map { " · \($0.str("name"))" } ?? "") + (on && a.long("next") > 0 ? " · 下次 \(stamp(a.long("next"), "M/d HH:mm"))" : "")).font(.system(size: 12)).foregroundColor(p.sub)
                }
                Spacer(minLength: 4)
                Toggle("", isOn: Binding(get: { on }, set: { act.call(app, "automation.save", ["id": id, "on": $0]) { _ in reload() } })).labelsHidden().tint(p.brand)
            }
            Text(a.str("prompt")).font(.system(size: 14)).foregroundColor(p.text).lineSpacing(3).lineLimit(4).padding(.top, 6)
            if let r = runs.first {
                let st = r.str("st")
                Text("上次：\(st == "ok" ? "✓" : st == "missed" ? "错过" : "✗") \(ago(r.long("at")))" + (r.str("x").isBlank ? "" : " · \(r.str("x"))")).font(.system(size: 12)).foregroundColor(st == "ok" ? p.sub : p.amber).padding(.top, 6)
            }
            Flow {
                Btn("现在运行", enabled: !act.busy) { act.call(app, "automation.run", ["id": id], "已经开始") { _ in reload() } }
                if let r = runs.first(where: { !$0.str("run").isBlank || !$0.str("thread").isBlank }) { Btn("看结果") { if r.str("run").isBlank { app.open("\(a.str("agent")):\(r.str("thread"))") } else { app.push(.run(r.str("run"))) } } }
                Btn("修改") { edit(a, reload) }
                Btn("删除", danger: true) { app.ask("删除「\(a.str("title"))」？", ok: "删除", danger: true) { _ in act.call(app, "automation.remove", ["id": id]) { _ in reload() } } }
            }
            .padding(.top, 10)
        }
    }
}

struct AutomationDialog: View {
    let a: JObj
    let onSave: (JObj) -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var title = ""
    @State private var prompt = ""
    @State private var project = ""
    @State private var agent = ""
    @State private var days = "1-5"
    @State private var week: Set<Int> = [1]
    @State private var at = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var cron = "0 9 * * 1-5"
    @State private var reuse = false

    var body: some View {
        let h = app.hub.current?.home ?? [:]
        let projects = h.objs("projects") ?? []
        let agents = (h.objs("agents") ?? []).filter { project.isEmpty || $0.bool("folder") }
        let who = agents.contains { $0.str("id") == agent } ? agent : agents.first?.str("id") ?? ""
        let t = Calendar.current.dateComponents([.hour, .minute], from: at)
        let result = days == "cron" ? cron.trimmed : "\(t.minute ?? 0) \(t.hour ?? 9) * * \(days == "week" ? week.sorted().map(String.init).joined(separator: ",") : days)"
        let kinds = [("*", "每天"), ("1-5", "工作日"), ("week", "每周几"), ("cron", "自定义（cron）")]
        DialogCard(title: a.has("id") ? "修改自动化" : "新建自动化") {
            // scrolls only when it does not fit (small screen, keyboard open)
            ViewThatFits(in: .vertical) {
                form(projects, agents, who, kinds)
                ScrollView { form(projects, agents, who, kinds) }
            }

            DialogButtons {
                DialogButton(label: "取消", color: p.sub) { app.dialog = nil }
                DialogButton(label: "保存", enabled: !prompt.isBlank && !who.isEmpty && !result.isEmpty) {
                    app.dialog = nil
                    var o: JObj = ["title": title.trimmed, "prompt": prompt.trimmed, "project": project, "agent": who, "cron": result, "reuse": reuse]
                    if a.has("id") { o["id"] = a.str("id") }
                    onSave(o)
                }
            }
        }
        .onAppear {
            title = a.str("title"); prompt = a.str("prompt"); project = a.str("project"); agent = a.str("agent"); reuse = a.bool("reuse")
            guard a.has("cron") else { return }
            cron = a.str("cron")
            let f = cron.split(separator: " ").map(String.init)
            guard cronWords(cron) != cron, f.count == 5, let hh = Int(f[1]), let mm = Int(f[0]) else { days = "cron"; return }
            at = Calendar.current.date(bySettingHour: hh, minute: mm, second: 0, of: Date()) ?? at
            if f[4] == "*" || f[4] == "1-5" { days = f[4] } else { days = "week"; week = Set(f[4].split(separator: ",").compactMap { Int($0) }.map { $0 % 7 }) }
        }
    }

    private func form(_ projects: [JObj], _ agents: [JObj], _ who: String, _ kinds: [(String, String)]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            DialogField(text: $title, placeholder: "名字", autofocus: false)
            DialogField(text: $prompt, placeholder: "到时候说什么", lines: 6, autofocus: false)
            Choice(label: "项目", value: projects.first { $0.str("id") == project }?.str("name") ?? "不关联", choices: [("", "不关联（只发消息）")] + projects.map { ($0.str("id"), $0.str("name")) }) { project = $0 }
            Choice(label: "交给", value: agentLabel(who), choices: agents.map { ($0.str("id"), $0.str("label")) }) { agent = $0 }
            Choice(label: "重复", value: kinds.first { $0.0 == days }?.1 ?? "", choices: kinds) { days = $0 }
            if days == "week" {
                HStack(spacing: 5) {
                    ForEach([1, 2, 3, 4, 5, 6, 0], id: \.self) { i in
                        let on = week.contains(i)
                        Text(dayNames[i]).font(.system(size: 13)).foregroundColor(on ? p.onBrand : p.text).frame(width: 32, height: 32).background(Circle().fill(on ? p.brand : p.chip))
                            .onTapGesture { if on { if week.count > 1 { week.remove(i) } } else { week.insert(i) } }
                    }
                }
            }
            if days == "cron" { DialogField(text: $cron, placeholder: "分 时 日 月 周", autofocus: false) }
            else { DatePicker("时间", selection: $at, displayedComponents: .hourAndMinute).font(.system(size: 15)).foregroundColor(p.text) }
            if project.isEmpty { Toggle("一直用同一个对话", isOn: $reuse).font(.system(size: 15)).foregroundColor(p.text).tint(p.brand) }
        }
        .padding(1)
    }
}

// ---------------------------------------------------------------- usage
// a fixed colour per agent, so that a quiet week never repaints them; anything else is "其他"
private let slots = ["codex", "claude", "opencode", "antigravity", "deepseek", "gemini", "cursor", "other"]
private let slotLight: [UInt32] = [0x257DE0, 0xF47230, 0x00B894, 0xF2A600, 0xEE7FAC, 0x008A17, 0x6A4CE2, 0x9AA1AD]
private let slotDark: [UInt32] = [0x338CED, 0xE76624, 0x00A888, 0xD28E05, 0xE24D8B, 0x0AAC23, 0x9887EF, 0x6B7280]
private func slot(_ a: String) -> Int { slots.firstIndex(of: a) ?? slots.count - 1 }
private func num(_ o: JObj, _ k: String) -> Double { (o[k] as? NSNumber)?.doubleValue ?? 0 }
private func short(_ n: Double) -> String {
    if n >= 1e8 { return String(format: "%.1f亿", n / 1e8) }
    if n >= 1e6 { return String(format: "%.0f万", n / 1e4) }
    if n >= 1e4 { return String(format: "%.1f万", n / 1e4) }
    return String(format: "%.0f", n)
}

struct UsagePage: View {
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var days = "14"
    @State private var pick: Int?

    var body: some View {
        Remote(m: "usage", p: ["days": Int(days) ?? 14], topics: ["usage"], key: days, conv: { $0 as? JObj }) { u, error, _ in
            Page(title: "用量", subtitle: "按电脑上的本地记录统计，不联网", onBack: onBack, actions: { EmptyView() }) {
                if let u {
                    ScrollView {
                        VStack(spacing: 10) {
                            Seg(items: [("7", "7 天"), ("14", "14 天"), ("30", "30 天")], on: days) { days = $0; pick = nil }
                            ForEach(Array((u.objs("limits") ?? []).enumerated()), id: \.offset) { limit($0.element) }
                            chart(u)
                            models(u)
                        }
                        .padding(14)
                    }
                } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }

    private func limit(_ l: JObj) -> some View {
        let min = l.int("minutes"), v = num(l, "used")
        return Card {
            HStack {
                Text("\(agentLabel(l.str("agent"))) \(min >= 1440 ? "\(min / 1440) 天" : "\(min / 60) 小时")额度").font(.system(size: 15, weight: .semibold)).foregroundColor(p.text)
                Spacer()
                Text("\(Int(v))% 已用").font(.system(size: 13)).foregroundColor(v >= 90 ? p.danger : p.sub)
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(p.chip)
                    Capsule().fill(v >= 90 ? p.danger : Color(hex: (p.dark ? slotDark : slotLight)[0])).frame(width: g.size.width * Swift.min(Swift.max(v / 100, 0), 1))
                }
            }
            .frame(height: 8).padding(.vertical, 8)
            if l.long("resets") > 0 { Text("\(stamp(l.long("resets"), "M月d日 HH:mm")) 重置").font(.system(size: 12)).foregroundColor(p.sub) }
        }
    }

    private func chart(_ u: JObj) -> some View {
        let n = Int(days) ?? 14, rows = u.objs("rows") ?? []
        let list = (0..<n).reversed().map { stamp(nowMs() - Int64($0) * 86_400_000, "yyyy-MM-dd") }
        var by = [String: [Double]]()
        for r in rows { by[r.str("d"), default: Array(repeating: 0, count: slots.count)][slot(r.str("a"))] += num(r, "in") + num(r, "out") + num(r, "cw") }
        let data = list.map { by[$0] ?? Array(repeating: 0, count: slots.count) }
        let used = slots.indices.filter { i in data.contains { $0[i] > 0 } }
        let peak = Swift.max(1, data.map { $0.reduce(0, +) }.max() ?? 1), mag = pow(10, floor(log10(peak)))
        let top = [1, 2, 2.5, 5, 10].map { $0 * mag }.first { $0 >= peak } ?? peak
        let sel = Swift.min(pick ?? n - 1, n - 1), colors = (p.dark ? slotDark : slotLight).map { Color(hex: $0) }
        let day = { (s: String) in String(s.dropFirst(5)).replacingOccurrences(of: "-", with: "/") }
        return Card {
            Text("每天的 token").font(.system(size: 15, weight: .semibold)).foregroundColor(p.text)
            Text("输入 + 输出 + 写入缓存，不含读取缓存").font(.system(size: 12)).foregroundColor(p.sub)
            Text(short(data.reduce(0) { $0 + $1.reduce(0, +) })).font(.system(size: 28, weight: .bold)).foregroundColor(p.text).padding(.top, 4)
            HStack(alignment: .top, spacing: 0) {
                VStack(alignment: .leading) {
                    Text(short(top)); Spacer(); Text(short(top / 2)); Spacer(); Text("0")
                }
                .font(.system(size: 10)).foregroundColor(p.sub).frame(width: 44, height: 162, alignment: .leading)
                GeometryReader { g in
                    let step = g.size.width / CGFloat(n), bar = Swift.min(24, step * 0.64), high = g.size.height
                    ZStack(alignment: .topLeading) {
                        ForEach([0, 0.5, 1], id: \.self) { f in Rectangle().fill(f == 1 ? p.sub : p.divider).frame(height: 0.5).offset(y: high * f) }
                        ForEach(0..<n, id: \.self) { i in
                            let segs = used.filter { data[i][$0] > 0 }
                            VStack(spacing: 0) {
                                Spacer(minLength: 0)
                                // the topmost segment has the rounded end; a gap of the surface between two segments
                                ForEach(segs.reversed(), id: \.self) { s in
                                    let h = Swift.max(1, data[i][s] / top * high), last = s == segs.last
                                    RoundedCornersTop(r: last ? 4 : 0).fill(colors[s]).frame(width: bar, height: Swift.max(1, h - (s == segs.first ? 0 : 2))).padding(.bottom, s == segs.first ? 0 : 2)
                                }
                            }
                            .frame(width: step, height: high).background(i == sel ? p.chip.opacity(0.5) : .clear).contentShape(Rectangle())
                            .onTapGesture { pick = i }.offset(x: step * CGFloat(i))
                            .accessibilityLabel("\(day(list[i])) \(short(data[i].reduce(0, +)))")
                        }
                    }
                }
                .frame(height: 150).padding(.top, 6)
            }
            .padding(.top, 6)
            HStack { Text(day(list[0])); Spacer(); Text(day(list[n / 2])); Spacer(); Text(day(list[n - 1])) }.font(.system(size: 10)).foregroundColor(p.sub).padding(.leading, 44)
            Text("\(day(list[sel])) · \(short(data[sel].reduce(0, +)))（点柱子看某一天）").font(.system(size: 12)).foregroundColor(p.sub).padding(.top, 10)
            ForEach(used, id: \.self) { s in
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 3).fill(colors[s]).frame(width: 10, height: 10)
                    Text(slots[s] == "other" ? "其他" : agentLabel(slots[s])).font(.system(size: 14)).foregroundColor(p.text)
                    Spacer()
                    Text(short(data[sel][s])).font(.system(size: 14)).foregroundColor(p.text)
                }
                .padding(.top, 5)
            }
        }
    }

    private func models(_ u: JObj) -> some View {
        var agg: [String: (a: String, m: String, i: Double, o: Double)] = [:]
        for r in u.objs("rows") ?? [] {
            let k = "\(r.str("a"))|\(r.str("m"))"
            var e = agg[k] ?? (r.str("a"), r.str("m"), 0, 0)
            e.i += num(r, "in") + num(r, "cw"); e.o += num(r, "out")
            agg[k] = e
        }
        let list = agg.sorted { $0.value.i + $0.value.o > $1.value.i + $1.value.o }
        return Card {
            Text("按模型").font(.system(size: 15, weight: .semibold)).foregroundColor(p.text)
            ForEach(list, id: \.key) { e in
                HStack(spacing: 8) {
                    AgentAvatar(agent: e.value.a, size: 22)
                    Text(e.value.m.isBlank ? agentLabel(e.value.a) : e.value.m).font(.system(size: 14)).foregroundColor(p.text).lineLimit(1)
                    Spacer(minLength: 4)
                    Text("入 \(short(e.value.i)) · 出 \(short(e.value.o))").font(.system(size: 13)).foregroundColor(p.sub).fixedSize()
                }
                .padding(.top, 8)
            }
            if list.isEmpty { Text(u.long("scanned") == 0 ? "第一次统计还在进行，过一会再看。" : "这段时间没有记录。").font(.system(size: 13)).foregroundColor(p.sub) }
        }
    }
}
private struct RoundedCornersTop: Shape {
    let r: CGFloat
    func path(in b: CGRect) -> Path { Path(UIBezierPath(roundedRect: b, byRoundingCorners: [.topLeft, .topRight], cornerRadii: CGSize(width: min(r, b.height), height: min(r, b.height))).cgPath) }
}
