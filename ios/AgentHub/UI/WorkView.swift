// The workbench: tasks for agents, what they changed, terminals, schedules. All of it lives on the computer; these
// screens call its methods (src/workbench/index.ts) through the relay and are redrawn when it says something changed.
// Port of ui/Work.kt.
import SwiftUI

/** A page of the workbench. */
enum Work: Hashable {
    case newTask(String)
    case run(String)
    case projects
    case tree(String)
    case files(String, String)
    case file(String, String)
    case terminals
    case terminal(String)
    case autos
    case usage
}

struct WorkPage: View {
    let work: Work
    let onBack: () -> Void
    var body: some View {
        switch work {
        case .newTask(let project): NewTaskPage(given: project, onBack: onBack)
        case .run(let id): RunPage(id: id, onBack: onBack)
        case .projects: ProjectsPage(onBack: onBack)
        case .tree(let id): TreePage(id: id, onBack: onBack)
        case .files(let id, let path): FilesPage(id: id, path: path, onBack: onBack)
        case .file(let id, let path): FilePage(id: id, path: path, onBack: onBack)
        case .terminals: TerminalsPage(onBack: onBack)
        case .terminal(let id): TerminalPage(id: id, onBack: onBack)
        case .autos: AutosPage(onBack: onBack)
        case .usage: UsagePage(onBack: onBack)
        }
    }
}

// ---------------------------------------------------------------- calling the computer
/** A JSON object in a list: what the computer sends is shown as it is, without a type for every shape. */
struct Item: Identifiable {
    let o: JObj
    let id: String
    init(_ o: JObj, _ key: String = "id") { self.o = o; id = o.str(key) }
}
func items(_ l: [JObj]?, _ key: String = "id") -> [Item] { (l ?? []).map { Item($0, key) } }

/** Runs a method when a button is pressed: one at a time, with the outcome as a short message on screen. */
@MainActor
final class Act: ObservableObject {
    @Published private(set) var busy = false
    func run(_ app: AppModel, _ done: String = "", _ block: @escaping (HubSession) async throws -> Void) {
        guard !busy, let s = app.hub.current else { return }
        busy = true
        Task {
            do {
                try await block(s)
                if !done.isEmpty { app.say(done) }
            } catch { app.say((error as? RpcError)?.message ?? "没有成功") }
            busy = false
        }
    }
    func call(_ app: AppModel, _ m: String, _ p: JObj = [:], _ done: String = "", then: @escaping (JObj) -> Void = { _ in }) {
        run(app, done) { s in then((try await s.rpc(m, p, timeout: 90)) as? JObj ?? [:]) }
    }
}

/** What a method returns, fetched again whenever one of `topics` changes on the computer. */
struct Remote<T, Content: View>: View {
    let m: String
    var p: JObj = [:]
    var topics: [String] = []
    var key = ""
    let conv: (Any?) -> T?
    @ViewBuilder let content: (T?, String, @escaping () -> Void) -> Content
    @EnvironmentObject private var app: AppModel
    @State private var value: T?
    @State private var error = ""
    @State private var again = 0

    var body: some View {
        let s = app.hub.current
        let rev = topics.map { String(s?.wbRev[$0] ?? 0) }.joined(separator: ",")
        content(value, error) { again += 1 }
            .task(id: "\(m)|\(key)|\(rev)|\(s?.hubOnline ?? false)|\(again)") {
                guard let s = app.hub.current else { return }
                do {
                    let r = conv(try await s.rpc(m, p))
                    if !Task.isCancelled { value = r; error = "" }
                } catch let e as RpcError { if !Task.isCancelled { error = e.message } } catch {}
            }
    }
}

// ---------------------------------------------------------------- pieces used by all pages
struct Card<Content: View>: View {
    var highlight = false
    var color: Color?
    var onTap: (() -> Void)?
    @ViewBuilder var content: () -> Content
    @Environment(\.palette) private var p
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 0, content: content)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14).padding(.vertical, 12)
            .background(shape.fill(color ?? p.surface))
            .overlay { if highlight { shape.stroke(p.brand, lineWidth: 1.5) } }
            .contentShape(Rectangle())
            .onTapGesture { onTap?() }
    }
}

struct Btn: View {
    let text: String
    var primary = false
    var danger = false
    var enabled = true
    let action: () -> Void
    @Environment(\.palette) private var p
    init(_ text: String, primary: Bool = false, danger: Bool = false, enabled: Bool = true, action: @escaping () -> Void) {
        self.text = text; self.primary = primary; self.danger = danger; self.enabled = enabled; self.action = action
    }
    var body: some View {
        Button(action: action) {
            Text(text).font(.system(size: 14, weight: primary ? .semibold : .medium)).lineLimit(1)
                .foregroundColor(!enabled ? p.faint : primary ? p.onBrand : danger ? p.danger : p.text)
                .padding(.horizontal, 16).frame(minHeight: 40)
                .background(Capsule().fill(primary && enabled ? p.brand : p.chip))
        }
        .buttonStyle(.plain).disabled(!enabled)
    }
}

/** Puts its children side by side and starts a new line when there is no more room. */
struct Flow: Layout {
    var spacing: CGFloat = 8
    private func place(_ width: CGFloat, _ subviews: Subviews) -> (CGSize, [CGPoint]) {
        var at: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for v in subviews {
            let s = v.sizeThatFits(.unspecified)
            if x > 0 && x + s.width > width { x = 0; y += row + spacing; row = 0 }
            at.append(CGPoint(x: x, y: y))
            x += s.width + spacing; row = max(row, s.height); widest = max(widest, x - spacing)
        }
        return (CGSize(width: min(widest, width), height: y + row), at)
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize { place(proposal.width ?? .infinity, subviews).0 }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (v, pt) in zip(subviews, place(bounds.width, subviews).1) {
            let s = v.sizeThatFits(.unspecified)
            v.place(at: CGPoint(x: bounds.minX + pt.x, y: bounds.minY + pt.y), proposal: ProposedViewSize(width: min(s.width, bounds.width), height: s.height))
        }
    }
}

struct Seg: View {
    let items: [(String, String)]
    let on: String
    let onPick: (String) -> Void
    @Environment(\.palette) private var p
    var body: some View {
        HStack(spacing: 0) {
            ForEach(items, id: \.0) { k, v in
                Text(v).font(.system(size: 14, weight: k == on ? .semibold : .regular)).lineLimit(1).minimumScaleFactor(0.8)
                    .foregroundColor(k == on ? p.text : p.sub)
                    .frame(maxWidth: .infinity).padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 8).fill(k == on ? p.surface : .clear))
                    .contentShape(Rectangle()).onTapGesture { onPick(k) }
                    .accessibilityAddTraits(k == on ? [.isButton, .isSelected] : .isButton)
            }
        }
        .padding(3).background(RoundedRectangle(cornerRadius: 10).fill(p.chip))
    }
}

/** "交给 · Claude ▾" */
struct Choice: View {
    let label: String
    let value: String
    let choices: [(String, String)]
    let onPick: (String) -> Void
    @Environment(\.palette) private var p
    var body: some View {
        Menu {
            ForEach(choices, id: \.0) { c in Button(c.1) { onPick(c.0) } }
        } label: {
            HStack(spacing: 4) {
                Text(label + " · ").font(.system(size: 14)).foregroundColor(p.sub) + Text(value).font(.system(size: 14, weight: .semibold)).foregroundColor(p.text)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)).foregroundColor(p.sub)
            }
            .lineLimit(1).padding(.horizontal, 14).frame(minHeight: 40).background(Capsule().fill(p.surface)).overlay(Capsule().stroke(p.divider, lineWidth: 1))
        }
    }
}

struct Page<Actions: View, Content: View>: View {
    let title: String
    var subtitle: String?
    var onBack: (() -> Void)?
    @ViewBuilder var actions: () -> Actions
    @ViewBuilder var content: () -> Content
    @Environment(\.palette) private var p
    var body: some View {
        VStack(spacing: 0) {
            TopBar(title: title, subtitle: subtitle, onBack: onBack, actions: actions)
            content().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .background(p.bg.ignoresSafeArea())
        .edgeSwipeBack(enabled: onBack != nil) { onBack?() }
    }
}
struct Hint: View {
    let text: String
    init(_ text: String) { self.text = text }
    @Environment(\.palette) private var p
    var body: some View { Text(text).font(.system(size: 14)).foregroundColor(p.sub).lineSpacing(4).multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.horizontal, 32).padding(.vertical, 28) }
}
struct MoreMenu<Content: View>: View {
    @ViewBuilder var content: () -> Content
    @Environment(\.palette) private var p
    var body: some View {
        Menu(content: content) { Image(systemName: "ellipsis").font(.system(size: 19, weight: .medium)).foregroundColor(p.text).frame(width: 42, height: 44).contentShape(Rectangle()) }.accessibilityLabel("更多")
    }
}

private let states = ["pending": "等待", "running": "进行中", "completed": "完成", "failed": "失败", "blocked": "被挡住", "cancelled": "已取消", "planning": "正在拆解", "review": "等你确认"]
private let marks = ["pending": "○", "running": "◐", "completed": "✓", "failed": "✗", "blocked": "‖", "cancelled": "–", "planning": "◐", "review": "!"]
private let kinds = ["single": "单个任务", "race": "竞赛", "plan": "计划"]
struct StateText: View {
    let s: String
    @Environment(\.palette) private var p
    var body: some View {
        Text("\(marks[s] ?? "") \(states[s] ?? s)").font(.system(size: 13, weight: .semibold)).lineLimit(1).fixedSize()
            .foregroundColor(s == "completed" ? p.brand : ["failed", "blocked"].contains(s) ? p.danger : ["running", "planning", "review"].contains(s) ? p.amber : p.sub)
    }
}
struct Stat: View {
    let files: Int, add: Int, del: Int
    @Environment(\.palette) private var p
    init(_ o: JObj) { files = o.int("files"); add = o.int("add"); del = o.int("del") }
    init(files: Int, add: Int, del: Int) { self.files = files; self.add = add; self.del = del }
    var body: some View {
        (Text("\(files) 个文件  ").foregroundColor(p.sub) + Text("+\(add) ").foregroundColor(p.brand) + Text("−\(del)").foregroundColor(p.danger)).font(.system(size: 13)).lineLimit(1).fixedSize()
    }
}

/** Questions and plans that wait for the human (number on the tab). */
@MainActor
func workWaiting(_ app: AppModel) -> Int {
    guard let h = app.hub.current?.home else { return 0 }
    return (h.objs("gates") ?? []).count + (h.objs("runs") ?? []).filter { $0.str("state") == "review" }.count
}

// ---------------------------------------------------------------- the tab
struct WorkScreen: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let s = app.hub.current
        let h = s?.home
        Page(title: "工作台", subtitle: s?.hubName, onBack: nil, actions: {
            if h != nil { BarButton(symbol: "plus", label: "新任务") { app.push(.newTask("")) } }
        }) {
            if let h, s?.workbench == true {
                let gates = items(h.objs("gates")), runs = items(h.objs("runs")), projects = (h.objs("projects") ?? []).count
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(gates) { GateCard(g: $0.o) }
                        HStack(spacing: 10) {
                            entry("代码", projects == 0 ? "添加项目" : "\(projects) 个项目", .projects)
                            entry("终端", h.str("terminal") == "on" ? "可用" : h.str("terminal") == "off" ? "未开启" : "不可用", .terminals)
                            entry("自动化", "\(h.int("automations")) 个", .autos)
                            entry("用量", "近 14 天", .usage)
                        }
                        HStack {
                            Text("任务").font(.system(size: 13)).foregroundColor(p.sub)
                            Spacer()
                            Button { app.push(.newTask("")) } label: { Text("新任务").font(.system(size: 14, weight: .semibold)).foregroundColor(p.brand).padding(8) }
                        }
                        .padding(.leading, 4).padding(.top, 6)
                        if runs.isEmpty { Hint("还没有任务。\n让一个 agent 在独立的工作区里干活，或者让几个 agent 同时做同一件事，你来挑最好的一份。") }
                        ForEach(runs) { runCard($0.o) }
                    }
                    .padding(14)
                }
            } else { Hint(s?.workbench == true ? "正在读取…" : "工作台需要电脑上的 AgentHub 1.0 或更新的版本。\n\n连上之后，可以在这里派任务给多个 agent、看它们改了什么、在手机上用电脑的终端。") }
        }
        .task(id: app.tab) { if app.tab == 1 { app.hub.current?.refreshHome() } }
    }

    private func entry(_ title: String, _ sub: String, _ w: Work) -> some View {
        Button { app.push(w) } label: {
            VStack(spacing: 2) {
                Text(title).font(.system(size: 15, weight: .semibold)).foregroundColor(p.text)
                Text(sub).font(.system(size: 11)).foregroundColor(p.sub).lineLimit(1)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 13).background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(p.surface))
        }
        .buttonStyle(.plain)
    }

    private func runCard(_ r: JObj) -> some View {
        let tasks = r.objs("tasks") ?? []
        var agents: [String] = []
        for t in tasks where !agents.contains(t.str("agent")) { agents.append(t.str("agent")) }
        let bits = [kinds[r.str("kind")] ?? "", r.str("projectName"), tasks.count > 1 ? "\(tasks.filter { $0.str("state") == "completed" }.count)/\(tasks.count)" : ""].filter { !$0.isBlank }
        return Card(onTap: { app.push(.run(r.str("id"))) }) {
            HStack(spacing: 8) {
                Text(r.str("title")).font(.system(size: 16, weight: .semibold)).foregroundColor(p.text).lineLimit(1)
                Spacer(minLength: 0)
                Text(ago(r.long("at"))).font(.system(size: 12)).foregroundColor(p.faint)
            }
            HStack(spacing: 4) {
                StateText(s: r.str("state")).padding(.trailing, 4)
                Text(bits.joined(separator: " · ")).font(.system(size: 13)).foregroundColor(p.sub).lineLimit(1)
                Spacer(minLength: 0)
                ForEach(agents.prefix(5), id: \.self) { AgentAvatar(agent: $0, size: 22) }
            }
            .padding(.top, 7)
        }
        .accessibilityAddTraits(.isButton)
    }
}

/** An agent asked something and waits for the answer. */
struct GateCard: View {
    let g: JObj
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()

    var body: some View {
        let agent = g.str("agent")
        Card(color: p.amberBg) {
            HStack(spacing: 8) {
                AgentAvatar(agent: agent, size: 24)
                Text("\(agentLabel(agent)) 在等你决定").font(.system(size: 14, weight: .semibold)).foregroundColor(p.amber)
                Spacer(minLength: 0)
                Text(ago(g.long("at"))).font(.system(size: 12)).foregroundColor(p.amber)
            }
            if !g.str("task").isBlank { Text(g.str("task")).font(.system(size: 12)).foregroundColor(p.amber).padding(.top, 4) }
            Text(g.str("q")).font(.system(size: 16)).foregroundColor(p.text).lineSpacing(3).padding(.top, 6)
            Flow {
                ForEach(g.strs("options"), id: \.self) { o in Btn(o, enabled: !act.busy) { answer(o) } }
                Btn("自己写…", enabled: !act.busy) { app.ask("你的回答", hint: "写给 \(agentLabel(agent))", ok: "发送") { answer($0) } }
                if !g.str("thread").isBlank { Btn("看对话") { app.open("\(agent):\(g.str("thread"))") } }
            }
            .padding(.top, 10)
        }
    }
    private func answer(_ a: String) { act.call(app, "gate.answer", ["id": g.str("id"), "answer": a], "已回答") }
}

// ---------------------------------------------------------------- new task
struct AgentPicker: View {
    let agents: [JObj]
    let picked: [String]
    let onToggle: (String) -> Void
    @Environment(\.palette) private var p
    var body: some View {
        Flow {
            ForEach(items(agents)) { a in
                let on = picked.contains(a.id)
                HStack(spacing: 7) {
                    AgentAvatar(agent: a.id, size: 26)
                    Text(agentLabel(a.id)).font(.system(size: 14, weight: on ? .semibold : .regular)).foregroundColor(p.text).lineLimit(1)
                }
                .padding(.leading, 6).padding(.trailing, 13).padding(.vertical, 6)
                .background(Capsule().fill(p.surface)).overlay(Capsule().stroke(on ? p.brand : p.divider, lineWidth: on ? 1.5 : 1))
                .contentShape(Rectangle()).onTapGesture { onToggle(a.id) }
                .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
            }
        }
    }
}

private struct NewTaskPage: View {
    let given: String
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()
    @State private var kind = "single"
    @State private var goal = ""
    @State private var chosen: String?
    @State private var picked: [String] = []

    var body: some View {
        let h = app.hub.current?.home ?? [:]
        let projects = h.objs("projects") ?? []
        let project = chosen ?? (given.isEmpty ? projects.first?.str("id") ?? "" : given)
        let can = (h.objs("agents") ?? []).filter { (project.isEmpty && kind != "plan") || $0.bool("folder") }
        let valid = picked.filter { id in can.contains { $0.str("id") == id } }
        let sel = kind == "single" ? Array(valid.prefix(1)) : valid
        let ready = !goal.isBlank && !sel.isEmpty && (kind != "race" || sel.count > 1) && (kind != "plan" || !project.isEmpty) && !act.busy
        let choices = (kind == "plan" ? [] : [("", "不关联（只对话）")]) + projects.map { ($0.str("id"), $0.str("name")) }
        Page(title: "新任务", onBack: onBack, actions: { EmptyView() }) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Seg(items: [("single", "单个"), ("race", "竞赛"), ("plan", "先出计划")], on: kind) { kind = $0 }
                    Text(kind == "race" ? "几个 agent 各自在自己的工作区里做同一件事，互不影响，你比较后采用最好的一份。" : kind == "plan" ? "第一个选中的 agent 先看代码、把目标拆成几步，你确认后再由选中的 agent 分工并行。" : "一个 agent 在独立的工作区里完成，不影响电脑上正在用的目录。")
                        .font(.system(size: 13)).foregroundColor(p.sub).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                    TextField("", text: $goal, prompt: Text("要做什么？写清目标、涉及的文件、怎样算完成").foregroundColor(p.faint), axis: .vertical)
                        .lineLimit(6...14).font(.system(size: 15)).foregroundColor(p.text).padding(12)
                        .background(RoundedRectangle(cornerRadius: 10).fill(p.surface))
                    HStack {
                        Choice(label: "项目", value: choices.first { $0.0 == project }?.1 ?? "请选择", choices: choices) { chosen = $0 }
                        Spacer()
                        Button { app.push(.projects) } label: { Text("添加项目").font(.system(size: 14)).foregroundColor(p.brand).padding(8) }
                    }
                    Text(kind == "single" ? "交给" : "交给（可多选，按点选顺序）").font(.system(size: 13)).foregroundColor(p.sub)
                    AgentPicker(agents: can, picked: sel) { id in picked = kind == "single" ? [id] : sel.contains(id) ? sel.filter { $0 != id } : sel + [id] }
                    Button {
                        act.call(app, "run.create", ["kind": kind, "goal": goal.trimmed, "project": project, "agents": sel]) { r in
                            app.hub.current?.refreshHome()
                            app.replace(.run(r.str("id")))
                        }
                    } label: {
                        Text(act.busy ? "正在开始…" : kind == "race" && sel.count < 2 ? "至少选两个 agent" : "开始").font(.system(size: 16, weight: .semibold)).foregroundColor(ready ? p.onBrand : p.faint)
                            .frame(maxWidth: .infinity).padding(.vertical, 14).background(RoundedRectangle(cornerRadius: 12).fill(ready ? p.brand : p.chip))
                    }
                    .disabled(!ready)
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }
}

// ---------------------------------------------------------------- one task (or race, or plan)
private struct RunPage: View {
    let id: String
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()
    @State private var goalOpen = false

    var body: some View {
        Remote(m: "run.get", p: ["id": id], topics: ["runs", "gates"], key: id, conv: { $0 as? JObj }) { r, error, _ in
            let state = r?.str("state") ?? "", kind = r?.str("kind") ?? ""
            let sub = r.map { [kinds[kind] ?? "", $0.str("projectName"), ago($0.long("at"))].filter { !$0.isBlank }.joined(separator: " · ") }
            Page(title: r?.str("title") ?? "任务", subtitle: sub, onBack: onBack, actions: {
                if r != nil {
                    MoreMenu {
                        if ["running", "planning", "review"].contains(state) {
                            Button("停止整个任务", role: .destructive) { app.ask("停止整个任务？", note: "正在工作的 agent 会被中断，已经做的改动保留在工作区里。", ok: "停止", danger: true) { _ in act.call(app, "run.stop", ["id": id], "已停止") } }
                        } else {
                            Button("删除记录", role: .destructive) { app.ask("从列表里删除这个任务？", note: "只删除记录；工作区、分支和对话都保留。", ok: "删除", danger: true) { _ in act.call(app, "run.remove", ["id": id]) { _ in app.hub.current?.refreshHome(); onBack() } } }
                        }
                    }
                }
            }) {
                if let r { list(r, state, kind) } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }

    private func list(_ r: JObj, _ state: String, _ kind: String) -> some View {
        let tasks = r.objs("tasks") ?? []
        let judge = r.obj("judge")
        let ready = tasks.filter { $0.str("state") == "completed" && !$0.str("wt").isBlank }.count
        return ScrollView {
            LazyVStack(spacing: 10) {
                ForEach(items(app.hub.current?.home?.objs("gates")).filter { $0.o.str("runId") == id }) { GateCard(g: $0.o) }
                head(r, state, tasks.count)
                if let judge {
                    Card {
                        Text("\(agentLabel(judge.str("agent"))) 的评审").font(.system(size: 15, weight: .semibold)).foregroundColor(p.text)
                        if judge.str("state") == "running" { Text("正在比较几个版本…").font(.system(size: 14)).foregroundColor(p.sub) }
                        if judge.str("state") == "failed" { Text("评审没有完成").font(.system(size: 14)).foregroundColor(p.danger) }
                        if !judge.str("text").isBlank { MarkdownText(text: judge.str("text"), color: p.text).padding(.top, 6) }
                    }
                }
                ForEach(items(tasks)) { t in TaskCard(t: t.o, r: r, tasks: tasks, act: act) }
                if kind == "race" && ready > 1 && r.str("winner").isBlank && judge?.str("state") != "running" {
                    Card {
                        Text("让一个 agent 当评审，比较这 \(ready) 个版本：").font(.system(size: 14)).foregroundColor(p.sub).padding(.bottom, 10)
                        AgentPicker(agents: app.hub.current?.home?.objs("agents") ?? [], picked: []) { act.call(app, "run.judge", ["id": id, "agent": $0], "评审开始，完成后会通知你") }
                    }
                }
            }
            .padding(14)
        }
    }

    private func head(_ r: JObj, _ state: String, _ count: Int) -> some View {
        Card {
            StateText(s: state)
            if !r.str("error").isBlank { Text(r.str("error")).font(.system(size: 14)).foregroundColor(p.danger).padding(.top, 6) }
            Text(plainText(r.str("goal"), oneLine: false)).font(.system(size: 15)).foregroundColor(p.text).lineSpacing(3).lineLimit(goalOpen || count < 2 ? nil : 3).padding(.top, 6)
                .onTapGesture { goalOpen.toggle() }
            if state == "planning", let pl = r.obj("planner") {
                Text("\(agentLabel(pl.str("agent"))) 正在看代码并拆解任务…").font(.system(size: 13)).foregroundColor(p.sub).padding(.top, 8)
                if !pl.str("thread").isBlank { Btn("看它在做什么") { app.open("\(pl.str("agent")):\(pl.str("thread"))") }.padding(.top, 10) }
            }
            if state == "review" {
                Text("计划拆成了 \(count) 步。没有依赖关系的会同时进行，确认后才开始。").font(.system(size: 13)).foregroundColor(p.sub).lineSpacing(3).padding(.top, 8)
                Btn("确认，开始执行", primary: true, enabled: !act.busy) { act.call(app, "run.approve", ["id": id], "开始执行") }.padding(.top, 10)
            }
        }
    }
}

private struct TaskCard: View {
    let t: JObj, r: JObj, tasks: [JObj]
    @ObservedObject var act: Act
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var full = false

    var body: some View {
        let tid = t.str("id"), st = t.str("state"), agent = t.str("agent"), kind = r.str("kind")
        let pick = r.obj("judge")?.str("pick") == tid
        let after = t.strs("deps").compactMap { d in tasks.first { $0.str("id") == d }?.int("n") }.map(String.init).joined(separator: "、")
        let text = t.str("result").isBlank ? (kind == "plan" ? t.str("spec") : "") : t.str("result")
        Card(highlight: pick || r.str("winner") == tid) {
            HStack(spacing: 10) {
                AgentAvatar(agent: agent, size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text(kind == "race" ? agentLabel(agent) : (kind == "plan" ? "\(t.int("n")). " : "") + t.str("title")).font(.system(size: 16, weight: .semibold)).foregroundColor(p.text).lineLimit(2)
                    if kind != "race" { Text(agentLabel(agent) + (after.isEmpty ? "" : " · 在第 \(after) 步之后")).font(.system(size: 12)).foregroundColor(p.sub) }
                }
                Spacer(minLength: 4)
                if r.str("state") != "review" { StateText(s: st) }
            }
            if let s = t.obj("stat") { Stat(s).padding(.top, 6) }
            if t.bool("merged") { Text("已合并").font(.system(size: 13, weight: .semibold)).foregroundColor(p.brand).padding(.top, 4) }
            if pick { Text("评审推荐这一份").font(.system(size: 13, weight: .semibold)).foregroundColor(p.brand).padding(.top, 4) }
            if t.bool("stalled") { Text("很久没有动静，可能卡住了").font(.system(size: 13)).foregroundColor(p.amber).padding(.top, 4) }
            if !t.str("error").isBlank { Text(t.str("error")).font(.system(size: 14)).foregroundColor(p.danger).lineSpacing(3).padding(.top, 6) }
            if !text.isBlank {
                if full || tasks.count == 1 { MarkdownText(text: text, color: p.text).padding(.top, 8) }
                else { Text(plainText(text, oneLine: false)).font(.system(size: 14)).foregroundColor(p.text).lineSpacing(3).lineLimit(5).padding(.top, 8).onTapGesture { full = true } }
            }
            Flow { buttons(tid, st, agent, kind) }.padding(.top, 10)
        }
    }

    @ViewBuilder private func buttons(_ tid: String, _ st: String, _ agent: String, _ kind: String) -> some View {
        let wt = t.str("wt")
        if r.str("state") == "review" {
            Btn("改说明") { app.ask("第 \(t.int("n")) 步的说明", hint: "说明", initial: t.str("spec"), ok: "保存") { act.call(app, "task.edit", ["id": tid, "spec": $0]) } }
            Choice(label: "交给", value: agentLabel(agent), choices: (app.hub.current?.home?.objs("agents") ?? []).filter { $0.bool("folder") }.map { ($0.str("id"), $0.str("label")) }) { act.call(app, "task.edit", ["id": tid, "agent": $0]) }
            Btn("去掉", danger: true) { act.call(app, "task.edit", ["id": tid, "remove": true]) }
        }
        if st == "completed" && !wt.isBlank && !t.bool("merged") {
            Btn(kind == "race" ? "采用并合并" : "合并", primary: true, enabled: !act.busy) {
                app.ask(kind == "race" ? "采用 \(agentLabel(agent)) 的版本？" : "合并这一步的改动？", note: "改动会合并到基线分支。有冲突时不会合并，什么都不变。" + (kind == "race" ? "其他版本的工作区会删除，没合并的分支保留。" : ""), ok: "合并") { _ in
                    act.run(app) { s in
                        let o = (kind == "race" ? try await s.rpc("run.pick", ["task": tid, "clean": true], timeout: 120) : try await s.rpc("worktree.merge", ["id": wt], timeout: 120)) as? JObj ?? [:]
                        app.say(o.bool("already") ? "\(o.str("into")) 里已经有这些改动" : "已合并到 \(o.str("into"))")
                    }
                }
            }
        }
        if !wt.isBlank { Btn("看改动") { app.push(.tree(wt)) } }
        if !t.str("thread").isBlank { Btn("对话") { app.open("\(agent):\(t.str("thread"))") } }
        if st == "running" { Btn("停止", danger: true) { act.call(app, "task.stop", ["id": tid], "已停止") } }
        // its worktree was cleaned up: there is nothing left to go on with
        let gone = !r.str("project").isBlank && wt.isBlank && !t.str("thread").isBlank
        if !gone && ["failed", "cancelled", "completed"].contains(st) {
            Btn(st == "completed" ? "再改改" : "继续") {
                app.ask(st == "completed" ? "还要改什么？" : "让它继续", hint: st == "completed" ? "说明要改的地方" : "补充说明（可以不填）", ok: "发送", required: st == "completed") { act.call(app, "task.retry", ["id": tid, "text": $0], "已继续") }
            }
        }
    }
}
