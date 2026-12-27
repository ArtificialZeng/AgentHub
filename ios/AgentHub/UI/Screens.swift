// 动态, 我, the first-run pairing screen and search. Port of ui/Screens.kt.
import SwiftUI

// ---------------------------------------------------------------------------------------------------------------------
// 动态: the newest reply of every conversation, newest first — a feed of what the agents have been saying.
// ---------------------------------------------------------------------------------------------------------------------
struct MomentsScreen: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let s = app.hub.current
        let feed = (s?.threads ?? []).filter { !$0.isSub && $0.lastAgentTs > 0 && !$0.lastAgentText.isBlank }.sorted { $0.lastAgentTs > $1.lastAgentTs }
        VStack(spacing: 0) {
            TopBar(title: "动态", subtitle: "每个对话的最新回复") {
                BarButton(symbol: "arrow.clockwise", label: "刷新") { app.hub.resync() }
            }
            if feed.isEmpty {
                Text("还没有回复。agent 回复后，摘要会出现在这里。").font(.system(size: 15)).foregroundColor(p.sub).multilineTextAlignment(.center)
                    .padding(32).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(feed) { t in
                            VStack(spacing: 0) {
                                HStack(alignment: .top, spacing: 12) {
                                    AgentAvatar(agent: t.agent, size: 42)
                                    VStack(alignment: .leading, spacing: 0) {
                                        Text(t.name).font(.system(size: 15, weight: .semibold)).foregroundColor(p.name).lineLimit(1)
                                        Text(plainText(String(t.lastAgentText.prefix(1200)), oneLine: false)).font(.system(size: 15)).foregroundColor(p.text).lineSpacing(4).lineLimit(7)
                                            .padding(.top, 4)
                                        HStack(spacing: 0) {
                                            Text(ago(t.lastAgentTs)).font(.system(size: 12)).foregroundColor(p.faint)
                                            if t.running { Text("  ·  仍在继续").font(.system(size: 12)).foregroundColor(p.brand) }
                                            Spacer(minLength: 0)
                                            if let s, app.hub.unreadOf(t, in: s) > 0 { Circle().fill(p.danger).frame(width: 8, height: 8) }
                                        }
                                        .padding(.top, 8)
                                    }
                                }
                                .padding(.leading, 14).padding(.trailing, 16).padding(.top, 14).padding(.bottom, 12)
                                Hairline(leading: 68)
                            }
                            .contentShape(Rectangle())
                            .onTapGesture { app.open(t.key) }
                        }
                        Spacer().frame(height: 24)
                    }
                }
                .background(p.surface)
            }
        }
        .background(p.bg)
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// 我: computers, per-agent sync, notifications, about
// ---------------------------------------------------------------------------------------------------------------------
struct MeScreen: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var syncing: Set<String> = []

    var body: some View {
        let s = app.hub.current
        let agents = s?.agents ?? []
        let hubName = (s?.hubName ?? "").or("电脑")
        let about = AppModel.aboutInfo()
        VStack(spacing: 0) {
            TopBar(title: "我")
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 14) {
                        ZStack {
                            iconGreen
                            Image(systemName: "bubble.left.fill").font(.system(size: 26)).foregroundColor(.white)
                        }
                        .frame(width: 56, height: 56).clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            Text("AgentHub").font(.system(size: 20, weight: .bold)).foregroundColor(p.text)
                            Text("与AI对话 · v\(AppModel.version)").font(.system(size: 14)).foregroundColor(p.sub)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(18)
                    .background(p.surface)

                    SectionTitle("电脑")
                    ForEach(app.hub.sessions) { c in
                        ComputerRow(s: c, current: c === s, onSelect: { app.switchTo(c.id); app.tab = 0 }, onRename: { app.show(.renameComputer(c)) }, onUnpair: { app.show(.unpair(c)) })
                    }
                    ActionRow(label: "添加电脑（扫码）") { app.scanning = true }
                    ActionRow(label: "粘贴配对码") { app.show(.paste) }
                    ActionRow(label: "立即同步") { app.hub.resync(); app.say("已请求同步") }
                    Footnote("每台电脑默认同步，关掉开关后这台电脑的内容不再到这台手机，配对保留。手机和每台电脑都只连到中继，互相不知道对方的 IP；内容在两端加密，中继只看到密文。")

                    if let s, !agents.isEmpty {
                        SectionTitle("\(hubName) 上的 agent")
                        ForEach(agents) { a in agentRow(a, s) }
                        Footnote("默认全部同步：电脑在后台把每个 agent 的每个对话完整读进来，手机再把每个对话最新的消息提前取好，点开不用等。" + (s.preloadLeft > 0 ? "手机还在预取 \(s.preloadLeft) 个对话。" : "") + "「立即同步」让这个 agent 马上重新同步一遍；关掉右边的开关后，它的对话不再同步到这台手机。")
                    }

                    if let s {
                        let b = s.backup
                        SectionTitle("手机上的备份")
                        LineRow(label: "已完整备份", value: b.at == 0 && b.messages == 0 ? "还没有" : "\(b.messages) 条消息" + (b.at > 0 ? " · \(ago(b.at))" : ""), color: p.sub)
                        if b.running { ActionRow(label: "正在备份 \(b.done)/\(b.total) 个对话，点这里暂停") { s.stopBackup() } }
                        else { ActionRow(label: b.at > 0 ? "把新内容也备份过来" : "把全部对话完整备份到手机") { s.startBackup() } }
                        if !b.error.isEmpty { Footnote(b.error) }
                        ToggleRow(label: "自动保持完整备份", on: s.autoBackup) { s.setAutoBackup($0) }
                        Footnote("每个对话最近的消息总是会存一份。完整备份把全部历史逐条取到手机，电脑关机或没有网络时也能翻看和搜索。数据只存在这台手机里，断开电脑时一起清除。")
                    }

                    SectionTitle("通知")
                    if app.notificationsAllowed == true { LineRow(label: "通知", value: "已开启", color: p.brand) }
                    else {
                        ActionRow(label: "允许通知（回复和授权请求会弹窗提醒）") {
                            if app.notificationsAllowed == nil { app.askForNotifications() } else { app.openSystemSettings(notifications: true) }
                        }
                    }
                    ToggleRow(label: "App 打开时的提示音", on: app.hub.sound) { app.hub.setSound($0) }
                    ActionRow(label: "通知声音和弹窗样式（系统设置）") { app.openSystemSettings(notifications: true) }

                    SectionTitle("显示")
                    ToggleRow(label: "显示工具调用和思考过程", on: app.hub.showTools) { app.hub.setShowTools($0) }

                    SectionTitle("关于")
                    ForEach(0..<about.count, id: \.self) { i in LineRow(label: about[i].0, value: about[i].1, color: p.sub) }
                    if let v = s?.hubVersion, !v.isBlank { LineRow(label: "电脑端 AgentHub", value: "\(v)（\(hubName)）", color: p.sub) }
                    ActionRow(label: "复制版本信息") {
                        copyToClipboard("AgentHub " + about.map { "\($0.0) \($0.1)" }.joined(separator: " · "))
                        app.say("已复制")
                    }
                    // the one thing that differs from the Android app, said plainly
                    Footnote("iOS 会在 App 离开前台后不久把它挂起，所以只有 App 开着或刚切到后台的那一小会儿能收到回复和授权请求的通知，回到 App 时会自动重连并补上这段时间的内容。")
                    Spacer().frame(height: 32)
                }
            }
        }
        .background(p.bg)
        .task(id: app.tab) { if app.tab == 3 { await app.hub.current?.fetchSyncInfo() } }
    }

    private func agentRow(_ a: AgentInfo, _ s: HubSession) -> some View {
        let state = a.status == "running" ? "正在工作" : a.status == "idle" ? "空闲" : a.status == "error" ? "出错 \(a.detail)".trimmed : a.status == "starting" ? "启动中" : a.status
        let busy = syncing.contains(a.id)
        let on = !s.syncOff.contains(a.id)
        // what the computer has mirrored of this agent: so "is everything here?" has an answer
        let r = s.syncReport.first { $0.agent == a.id }
        return VStack(spacing: 0) {
            HStack(spacing: 0) {
                AgentAvatar(agent: a.id, size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text(agentLabel(a.id)).font(.system(size: 16)).foregroundColor(p.text)
                    Text(on ? state : "同步已关闭").font(.system(size: 12)).foregroundColor(a.status == "error" && on ? p.danger : p.sub).lineLimit(1)
                    if on, let r {
                        Text("\(r.threads - r.subs) 个对话" + (r.subs > 0 ? " + \(r.subs) 个子对话" : "") + " · 已同步内容 \(r.withItems) 个 · \(r.items) 条" + (r.pending > 0 ? " · 还在读取 \(r.pending) 个" : ""))
                            .font(.system(size: 12)).foregroundColor(r.pending > 0 ? p.amber : p.sub).fixedSize(horizontal: false, vertical: true)
                        ForEach(0..<r.notes.count, id: \.self) { i in Text(r.notes[i]).font(.system(size: 11)).foregroundColor(p.faint).fixedSize(horizontal: false, vertical: true) }
                    }
                }
                .padding(.leading, 12)
                Spacer(minLength: 4)
                // sync just this agent again, now
                if on {
                    Button {
                        syncing.insert(a.id)
                        Task {
                            let msg = await s.syncAgent(a.id)
                            syncing.remove(a.id)
                            app.say(msg)
                        }
                    } label: {
                        Text(busy ? "同步中…" : "立即同步").font(.system(size: 14, weight: .semibold)).foregroundColor(busy ? p.faint : p.brand).padding(.horizontal, 10).padding(.vertical, 8)
                    }
                    .disabled(busy)
                }
                // on by default; off = this agent's conversations no longer come to this phone
                Toggle("", isOn: Binding(get: { on }, set: { s.setSync(a.id, $0) })).labelsHidden().tint(p.brand)
            }
            .padding(.leading, 18).padding(.trailing, 14).padding(.vertical, 8)
            Hairline(leading: 64)
        }
        .background(p.surface)
    }
}

/** One paired computer: tap to look at it, plus the sync switch, rename and disconnect. */
private struct ComputerRow: View {
    let s: HubSession
    let current: Bool
    let onSelect: () -> Void
    let onRename: () -> Void
    let onUnpair: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let live = s.conn == .online && s.hubOnline
        let state = s.paused ? "同步已关闭" : s.conn != .online ? "正在连接中继…" : s.hubOnline ? "在线" : "离线"
        let relay = s.pairing.broker.components(separatedBy: "://").last ?? s.pairing.broker
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Circle().fill(live ? p.brand : p.faint).frame(width: 10, height: 10)
                VStack(alignment: .leading, spacing: 1) {
                    Text(s.hubName.or("电脑") + (current ? "（当前）" : "")).font(.system(size: 16, weight: current ? .semibold : .regular)).foregroundColor(p.text).lineLimit(1)
                    Text("\(state) · 中继 \(relay)" + (s.lastSync > 0 ? " · \(ago(s.lastSync))同步" : "")).font(.system(size: 12)).foregroundColor(p.sub).lineLimit(1)
                }
                .padding(.leading, 12)
                Spacer(minLength: 4)
                // on by default; off = nothing from this computer comes to this phone until it is switched on again
                Toggle("", isOn: Binding(get: { !s.paused }, set: { s.setPaused(!$0) })).labelsHidden().tint(p.brand)
                Button(action: onRename) { Text("改名").font(.system(size: 14)).foregroundColor(p.brand).padding(.horizontal, 8).padding(.vertical, 8) }
                Button(action: onUnpair) { Text("断开").font(.system(size: 14)).foregroundColor(p.danger).padding(.horizontal, 8).padding(.vertical, 8) }
            }
            .padding(.leading, 18).padding(.trailing, 6).padding(.vertical, 10)
            .contentShape(Rectangle())
            .onTapGesture(perform: onSelect)
            Hairline(leading: 18)
        }
        .background(p.surface)
    }
}

private struct ToggleRow: View {
    let label: String
    let on: Bool
    let onChange: (Bool) -> Void
    @Environment(\.palette) private var p
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(label).font(.system(size: 16)).foregroundColor(p.text)
                Spacer(minLength: 8)
                Toggle("", isOn: Binding(get: { on }, set: onChange)).labelsHidden().tint(p.brand)
            }
            .padding(.horizontal, 18).padding(.vertical, 8)
            Hairline(leading: 18)
        }
        .background(p.surface)
    }
}

struct SectionTitle: View {
    let title: String
    init(_ title: String) { self.title = title }
    @Environment(\.palette) private var p
    var body: some View {
        Text(title).font(.system(size: 13)).foregroundColor(p.sub).frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 18).padding(.top, 18).padding(.bottom, 6)
    }
}

private struct Footnote: View {
    let text: String
    init(_ text: String) { self.text = text }
    @Environment(\.palette) private var p
    var body: some View {
        Text(text).font(.system(size: 12)).foregroundColor(p.sub).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.vertical, 8)
    }
}

private struct LineRow: View {
    let label: String
    let value: String
    let color: Color
    @Environment(\.palette) private var p
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Text(label).font(.system(size: 16)).foregroundColor(p.text)
                Spacer(minLength: 0)
                Text(value).font(.system(size: 14)).foregroundColor(color).lineLimit(1).multilineTextAlignment(.trailing)
            }
            .padding(.horizontal, 18).padding(.vertical, 13)
            Hairline(leading: 18)
        }
        .background(p.surface)
    }
}

private struct ActionRow: View {
    let label: String
    let action: () -> Void
    @Environment(\.palette) private var p
    var body: some View {
        VStack(spacing: 0) {
            Text(label).font(.system(size: 16)).foregroundColor(p.brand).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.vertical, 14)
            Hairline(leading: 18)
        }
        .background(p.surface)
        .contentShape(Rectangle())
        .onTapGesture(perform: action)
        .accessibilityAddTraits(.isButton)
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// First run: pair with the computer by scanning the QR code AgentHub shows there.
// ---------------------------------------------------------------------------------------------------------------------
struct PairScreen: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                Spacer().frame(height: 72)
                ZStack {
                    iconGreen
                    Image(systemName: "bubble.left.fill").font(.system(size: 42)).foregroundColor(.white)
                }
                .frame(width: 88, height: 88).clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                Text("AgentHub").font(.system(size: 30, weight: .bold)).foregroundColor(p.text).padding(.top, 18)
                Text("与AI对话").font(.system(size: 16)).foregroundColor(p.sub)
                VStack(alignment: .leading, spacing: 12) {
                    step("1", "在电脑上打开 AgentHub 网页，进入「手机配对」。")
                    step("2", "用下面的按钮扫描页面上的二维码。")
                    step("3", "之后在任何网络下打开 App，都能看到电脑上所有 agent 的对话并发消息。")
                }
                .frame(maxWidth: 420, alignment: .leading)
                .padding(.top, 36)
                Button { app.scanning = true } label: {
                    Text("扫码配对").font(.system(size: 17, weight: .semibold)).foregroundColor(p.onBrand)
                        .frame(maxWidth: 420).padding(.vertical, 14)
                        .background(RoundedRectangle(cornerRadius: 10).fill(p.brand))
                }
                .padding(.top, 28)
                Button { app.show(.paste) } label: { Text("粘贴配对码").font(.system(size: 15)).foregroundColor(p.brand).padding(10) }
                    .padding(.top, 10)
                Text("手机和电脑互相不需要知道对方的 IP，所有内容端到端加密。").font(.system(size: 12)).foregroundColor(p.faint).multilineTextAlignment(.center)
                    .padding(.top, 24).padding(.bottom, 24)
            }
            .padding(.horizontal, 28)
            .frame(maxWidth: .infinity)
        }
        .background(p.surface.ignoresSafeArea())
    }

    private func step(_ n: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(n).font(.system(size: 12, weight: .bold)).foregroundColor(p.text).frame(width: 22, height: 22).background(Circle().fill(p.chip))
            Text(text).font(.system(size: 15)).foregroundColor(p.text).lineSpacing(4).fixedSize(horizontal: false, vertical: true)
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Search: conversation names (on the phone) + message text (on the computer, across every agent)
// ---------------------------------------------------------------------------------------------------------------------
struct SearchScreen: View {
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var hits: [SearchHit]? = []
    @State private var busy = false
    @FocusState private var focused: Bool

    var body: some View {
        let q = app.searchQuery.trimmed
        let threads = app.hub.current?.threads ?? []
        let named = q.isEmpty ? [] : Array(threads.filter { $0.name.localizedCaseInsensitiveContains(q) || agentLabel($0.agent).localizedCaseInsensitiveContains(q) }.prefix(8))
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    BarButton(symbol: "chevron.left", label: "返回", action: onBack)
                    TextField("", text: $app.searchQuery, prompt: Text("搜索对话和聊天记录").foregroundColor(p.faint))
                        .font(.system(size: 16)).foregroundColor(p.text)
                        .submitLabel(.search).autocorrectionDisabled().textInputAutocapitalization(.never)
                        .focused($focused)
                        .padding(.horizontal, 12).padding(.vertical, 9)
                        .background(RoundedRectangle(cornerRadius: 8).fill(p.surface))
                        .onChange(of: app.searchQuery) { v in if v.count > 80 { app.searchQuery = String(v.prefix(80)) } }
                }
                .padding(.leading, 4).padding(.trailing, 12).frame(height: 56)
                Hairline()
            }
            .background(p.bar.ignoresSafeArea(edges: .top))
            ScrollView {
                LazyVStack(spacing: 0) {
                    if !named.isEmpty {
                        SectionTitle("对话")
                        ForEach(named) { t in
                            HStack(spacing: 12) {
                                AgentAvatar(agent: t.agent, size: 38)
                                Text(t.name).font(.system(size: 15)).foregroundColor(p.text).lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 14).padding(.vertical, 9)
                            .background(p.surface)
                            .contentShape(Rectangle())
                            .onTapGesture { app.open(t.key) }
                        }
                    }
                    if q.count >= 2 {
                        SectionTitle(busy ? "聊天记录 · 搜索中…" : hits.map { "聊天记录 · \($0.count) 条" } ?? "聊天记录 · 电脑没有响应")
                        ForEach(hits ?? [], id: \.msg.id) { hit in
                            let k = "\(hit.agent):\(hit.thread)"
                            HStack(alignment: .top, spacing: 12) {
                                AgentAvatar(agent: hit.agent, size: 38)
                                VStack(alignment: .leading, spacing: 1) {
                                    HStack(spacing: 6) {
                                        Text(app.hub.threadName(k)).font(.system(size: 14, weight: .semibold)).foregroundColor(p.text).lineLimit(1)
                                        Spacer(minLength: 0)
                                        Text(shortTime(hit.msg.ts)).font(.system(size: 12)).foregroundColor(p.faint)
                                    }
                                    Text(snippet(hit.msg.text, q)).font(.system(size: 13)).foregroundColor(p.sub).lineLimit(2)
                                }
                            }
                            .padding(.horizontal, 14).padding(.vertical, 9)
                            .background(p.surface)
                            .contentShape(Rectangle())
                            .onTapGesture { app.open(k) }
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.immediately)
            .edgeSwipeBack(onBack)
        }
        .onAppear { DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { focused = true } }
        .task(id: q) {
            guard q.count >= 2 else { hits = []; busy = false; return }
            busy = true
            try? await Task.sleep(nanoseconds: 450_000_000) // wait for a pause in typing
            if Task.isCancelled { return }
            let found = await app.hub.current?.search(q)
            if Task.isCancelled { return }
            hits = found
            busy = false
        }
    }

    /** The part of the message around the match. */
    private func snippet(_ text: String, _ q: String) -> String {
        let flat = text.replacingOccurrences(of: "\n", with: " ")
        guard let r = flat.range(of: q, options: .caseInsensitive) else { return flat }
        let i = flat.distance(from: flat.startIndex, to: r.lowerBound)
        return i <= 30 ? flat : "…" + String(flat.dropFirst(i - 24))
    }
}
