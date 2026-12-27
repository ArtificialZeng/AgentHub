// 对话: every conversation of the selected computer — agent chips, pinned first, unread counts, previews,
// sub-conversations folded under their parent. Port of ui/ChatList.kt.
import SwiftUI

@MainActor
func connectionText(_ s: HubSession?) -> String {
    guard let s else { return "未连接" }
    if s.paused { return "同步已关闭" }
    switch s.conn {
    case .connecting: return "正在连接…"
    case .off: return "未连接"
    case .online: return s.hubOnline ? "在线" : "离线"
    }
}

extension String {
    func or(_ fallback: String) -> String { isBlank ? fallback : self }
}

/** Each value once, in the order of first appearance. */
func distinct(_ list: [String]) -> [String] {
    var seen = Set<String>()
    return list.filter { seen.insert($0).inserted }
}

struct ChatListScreen: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let s = app.hub.current
        let threads = s?.threads ?? []
        let agents = s?.agents ?? []
        let syncOff = s?.syncOff ?? []
        let filter = app.filter
        let agentIds = distinct(agents.map { $0.id } + threads.map { $0.agent }).filter { !syncOff.contains($0) }
        // Sub-conversations (an agent's sub-agents) are folded into the conversation that started them.
        let tree = SubTree(threads)
        let shown = filter.isEmpty ? tree.top : tree.top.filter { $0.agent == filter }
        let online = s?.hubOnline ?? false, conn = s?.conn ?? .off, lastSync = s?.lastSync ?? 0

        VStack(spacing: 0) {
            // the title is the computer switcher: every paired computer, and "add another one"
            TopBar(title: "AgentHub", subtitle: "与AI对话 · \((s?.hubName ?? "").or("电脑")) \(connectionText(s))", hasMenu: true, titleMenu: { ComputerMenu() }, actions: {
                BarButton(symbol: "magnifyingglass", label: "搜索") { app.searching = true }
                // with an agent chip selected, "+" means "a new conversation with that agent": no need to ask which one
                BarButton(symbol: "plus", label: filter.isEmpty ? "新建对话" : "和 \(agentLabel(filter)) 开新对话") {
                    if !filter.isEmpty && filter != "hub" { app.open("\(filter):") } else { app.show(.newChat) }
                }
            })
            if s?.paused == true { Notice(text: "这台电脑的同步已关闭，在「我」里可以重新打开。") }
            else if conn == .online && !online && lastSync == 0 { Notice(text: "已连上中继，但这台电脑上的 AgentHub 不在线。") }
            else if conn != .online || !online { Notice(text: conn != .online ? "未连接，显示的是上次同步的内容。" : "这台电脑离线，显示的是上次同步的内容。") }
            ForEach(s?.attn ?? []) { a in AttnRow(a: a) { if !a.thread.isEmpty { app.open(a.key) } } }

            ScrollViewReader { proxy in
              VStack(spacing: 0) {
                AgentChips(ids: agentIds, agents: agents, filter: filter) { id in
                    app.filter = id
                    proxy.scrollTo("list-top", anchor: .top)
                }
                if shown.isEmpty {
                    VStack(spacing: 6) {
                        Text(lastSync == 0 ? "正在等待电脑同步对话…" : "这里还没有对话").font(.system(size: 15)).foregroundColor(p.sub)
                        if lastSync != 0 {
                            Text(filter.isEmpty ? "点右上角 + 和一个 agent 开始聊" : "点右上角 + 和 \(agentLabel(filter)) 开始聊").font(.system(size: 13)).foregroundColor(p.faint)
                        }
                    }
                    .padding(32)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            Color.clear.frame(height: 0).id("list-top")
                            ForEach(shown) { t in
                                ThreadRow(t: t, unread: s.map { app.hub.unreadOf(t, in: $0) } ?? 0, selected: app.openKey == t.key, subs: tree.count(t.key),
                                          onOpen: { app.open(t.key) }, onSubs: { app.showSubs(t.key) }, onPin: { s?.pin(t.key, t.pin == 0) },
                                          onRename: { app.show(.rename(t)) }, onForwardAll: { app.show(.forward(src: t.key, ids: nil, done: { _ in })) }, onFullName: { app.show(.fullName(t)) })
                                    .equatable()
                            }
                            Spacer().frame(height: 24)
                        }
                    }
                    .background(p.surface)
                }
              }
            }
        }
        .background(p.bg)
    }
}

/** Menu under the "AgentHub" title: pick which computer to look at, or add one. */
private struct ComputerMenu: View {
    @EnvironmentObject private var app: AppModel

    var body: some View {
        Section("选择电脑") {
            ForEach(app.hub.sessions) { s in
                let current = s === app.hub.current
                let unread = app.hub.unreadTotal(s)
                let state = s.conn != .online ? (s.paused ? "同步已关闭" : "正在连接…") : s.hubOnline ? "在线 · \(s.threads.count) 个对话" : "离线"
                // one line per computer: name, state, unread — and a tick on the one being looked at
                Button {
                    if !current { app.switchTo(s.id) }
                } label: {
                    let line = "\(s.hubName.or("电脑")) · \(state)" + (unread > 0 ? " · \(unread) 条未读" : "")
                    if current { Label(line, systemImage: "checkmark") } else { Text(line) }
                }
            }
        }
        Button { app.scanning = true } label: { Label("添加电脑（扫码）", systemImage: "plus") }
    }
}

struct Notice: View {
    let text: String
    @Environment(\.palette) private var p
    var body: some View {
        Text(text).font(.system(size: 13)).foregroundColor(p.amber)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.vertical, 8)
            .background(p.amberBg)
    }
}

/** An agent is blocked on the human: shown above everything until it is answered on the computer. */
struct AttnRow: View {
    let a: Attn
    let onTap: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 17)).foregroundColor(p.amber)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(app.hub.displayName(a.key)) \(a.kind == "permission" ? "正在等待授权" : "需要你回应")").font(.system(size: 14, weight: .semibold)).foregroundColor(p.amber).lineLimit(1)
                if !a.text.isBlank { Text(a.text).font(.system(size: 13)).foregroundColor(p.amber).lineLimit(2) }
            }
            Spacer(minLength: 0)
            Button { app.hub.current?.dismissAttn(a) } label: {
                Text("知道了").font(.system(size: 13, weight: .semibold)).foregroundColor(p.amber).padding(8)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(p.amberBg)
        .contentShape(Rectangle())
        .onTapGesture(perform: onTap)
    }
}

/**
 * "全部" + one chip per agent. Tap = filter. Hold a chip to change the order (the Android app drags the chip sideways;
 * here it is a menu); the order is remembered on this phone.
 */
private struct AgentChips: View {
    let ids: [String]
    let agents: [AgentInfo]
    let filter: String
    let onFilter: (String) -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let saved = app.hub.chipOrder
        let order = saved.filter { ids.contains($0) } + ids.filter { !saved.contains($0) }
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Chip(label: "全部", on: filter.isEmpty, status: nil).onTapGesture { onFilter("") }
                ForEach(order, id: \.self) { id in
                    Chip(label: agentLabel(id), on: filter == id, status: agents.first { $0.id == id }?.status ?? "")
                        .onTapGesture { onFilter(filter == id ? "" : id) }
                        .contextMenu {
                            if let i = order.firstIndex(of: id) {
                                if i > 0 {
                                    Button { move(order, i, to: 0) } label: { Label("移到最前", systemImage: "arrow.left.to.line") }
                                    Button { move(order, i, to: i - 1) } label: { Label("往前移", systemImage: "arrow.left") }
                                }
                                if i < order.count - 1 {
                                    Button { move(order, i, to: i + 1) } label: { Label("往后移", systemImage: "arrow.right") }
                                }
                            }
                        }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
        }
        .background(p.bg)
    }

    private func move(_ order: [String], _ from: Int, to: Int) {
        var o = order
        o.insert(o.remove(at: from), at: to)
        app.hub.setChipOrder(o)
    }
}

private struct Chip: View {
    let label: String
    let on: Bool
    let status: String?
    @Environment(\.palette) private var p

    var body: some View {
        HStack(spacing: 6) {
            if let status {
                Circle().fill(status == "running" ? p.amber : status == "idle" ? (on ? p.onBrand : p.brand) : status == "error" ? p.danger : p.faint).frame(width: 7, height: 7)
            }
            Text(label).font(.system(size: 13)).foregroundColor(on ? p.onBrand : p.text)
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(Capsule().fill(on ? p.brand : p.chip))
        .contentShape(Capsule())
    }
}

/** The sub-conversations of one conversation: what its agent's sub-agents were asked and what they reported. */
struct SubListScreen: View {
    let parentKey: String
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let threads = app.hub.current?.threads ?? []
        let rows = SubTree(threads).below(parentKey)
        let parent = threads.first { $0.key == parentKey }
        VStack(spacing: 0) {
            TopBar(title: parent?.name ?? "子对话", subtitle: "\(rows.count) 个子对话 · 这个对话的 agent 派出的子代理", onBack: onBack, agent: splitKey(parentKey).agent)
            if rows.isEmpty {
                Text("没有子对话").font(.system(size: 15)).foregroundColor(p.sub).padding(32).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        if let parent {
                            Text("上级对话：\(parent.name)").font(.system(size: 14)).foregroundColor(p.brand).lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 16).padding(.vertical, 12)
                                .contentShape(Rectangle())
                                .onTapGesture { app.open(parentKey) }
                        }
                        ForEach(rows, id: \.thread.key) { row in
                            let t = row.thread
                            let indent = CGFloat((row.depth - 1) * 18)
                            VStack(spacing: 0) {
                                HStack(spacing: 12) {
                                    AgentAvatar(agent: t.agent, size: 38)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 8) {
                                            Text(t.name).font(.system(size: 15)).foregroundColor(p.text).lineLimit(1)
                                            Spacer(minLength: 0)
                                            Text(shortTime(t.activity)).font(.system(size: 12)).foregroundColor(p.faint)
                                        }
                                        let preview = t.lastTs == 0 ? (t.count > 0 ? "\(t.count) 条记录" : "点开查看") : plainText(previewText(t.lastText))
                                        Text((t.running ? "正在工作… " : "") + preview).font(.system(size: 13)).foregroundColor(p.sub).lineLimit(1)
                                    }
                                }
                                .padding(.leading, 14 + indent).padding(.trailing, 14).padding(.vertical, 10)
                                Hairline(leading: 64 + indent)
                            }
                            .background(app.openKey == t.key ? p.chip : p.surface)
                            .contentShape(Rectangle())
                            .onTapGesture { app.open(t.key) }
                        }
                        Spacer().frame(height: 24)
                    }
                }
                .background(p.surface)
                .edgeSwipeBack(onBack)
            }
        }
        .background(p.bg)
    }
}

private struct ThreadRow: View, Equatable {
    let t: ThreadInfo
    let unread: Int
    let selected: Bool
    let subs: Int
    let onOpen: () -> Void
    let onSubs: () -> Void
    let onPin: () -> Void
    let onRename: () -> Void
    let onForwardAll: () -> Void
    let onFullName: () -> Void
    @Environment(\.palette) private var p

    static func == (a: ThreadRow, b: ThreadRow) -> Bool { a.t == b.t && a.unread == b.unread && a.selected == b.selected && a.subs == b.subs }

    var body: some View {
        let pinned = t.pin > 0
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                AgentAvatar(agent: t.agent, size: 48)
                    .overlay(alignment: .topTrailing) { if unread > 0 { Badge(n: unread).offset(x: 6, y: -5) } }
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        // The avatar says which agent it is, so this is the conversation's own name.
                        Text(t.name).font(.system(size: 16)).foregroundColor(p.text).lineLimit(1)
                        Spacer(minLength: 0)
                        Text(shortTime(t.activity)).font(.system(size: 12)).foregroundColor(p.faint)
                    }
                    HStack(spacing: 0) {
                        if t.running { Text("正在回复… ").font(.system(size: 13)).foregroundColor(p.brand) }
                        Text(preview).font(.system(size: 13)).foregroundColor(p.sub).lineLimit(1)
                        Spacer(minLength: 0)
                        // its agent's sub-agents: folded in here, one tap away
                        if subs > 0 {
                            Button(action: onSubs) {
                                Text("子对话 \(subs) ›").font(.system(size: 12)).foregroundColor(p.brand).padding(.horizontal, 8).padding(.vertical, 3).background(Capsule().fill(p.chip))
                            }
                            .buttonStyle(.plain)
                            .padding(.leading, 6)
                        }
                        if pinned { Text("置顶").font(.system(size: 11)).foregroundColor(p.faint).padding(.leading, 6) }
                    }
                }
            }
            .padding(.leading, 14).padding(.trailing, 14).padding(.vertical, 11)
            Hairline(leading: 74)
        }
        // pinned conversations sit on a slightly darker row, like in a messenger
        .background(selected ? p.chip : pinned ? p.bg : p.surface)
        .contentShape(Rectangle())
        .onTapGesture(perform: onOpen)
        .contextMenu {
            Button(action: onFullName) { Label("显示全名", systemImage: "text.justify.left") }
            if subs > 0 { Button(action: onSubs) { Label("子对话（\(subs)）", systemImage: "list.bullet.indent") } }
            Button(action: onPin) { Label(pinned ? "取消置顶" : "置顶", systemImage: pinned ? "pin.slash" : "pin") }
            Button(action: onRename) { Label("重命名", systemImage: "pencil") }
            Button(action: onForwardAll) { Label("转发全部对话", systemImage: "arrowshape.turn.up.right") }
        }
    }

    private var preview: String {
        if t.lastTs == 0 { return t.count > 0 ? "\(t.count) 条记录" : "点开查看" }
        let text = plainText(previewText(t.lastText))
        return t.lastRole == "user" ? "你：" + text : text
    }
}
