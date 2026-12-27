// The dialogs: rename, new conversation, forward, model and thinking, full name, computers, pairing.
// Port of ui/Dialogs.kt (and the pairing / unpair dialogs of ui/Root.kt and ui/Screens.kt).
import SwiftUI

/** A dialog card in the middle of the screen, over a dimmed app. */
struct DialogCard<Content: View>: View {
    let title: String
    var agent: String? = nil
    var onOutsideTap: (() -> Void)? = nil
    @ViewBuilder var content: () -> Content
    @Environment(\.palette) private var p

    var body: some View {
        ZStack {
            Color.black.opacity(0.45).ignoresSafeArea().onTapGesture { onOutsideTap?() }
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    if let agent { AgentAvatar(agent: agent, size: 30) }
                    Text(title).font(.system(size: 19, weight: .semibold)).foregroundColor(p.text)
                }
                content()
            }
            .padding(22)
            .frame(maxWidth: 420, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(p.surface))
            .padding(.horizontal, 28)
        }
    }
}

struct DialogButton: View {
    let label: String
    var color: Color? = nil
    var enabled = true
    let action: () -> Void
    @Environment(\.palette) private var p
    var body: some View {
        Button(action: action) {
            Text(label).font(.system(size: 15, weight: .semibold)).foregroundColor(enabled ? (color ?? p.brand) : p.faint)
                .padding(.horizontal, 10).padding(.vertical, 8).contentShape(Rectangle())
        }
        .disabled(!enabled)
    }
}

/** The row of buttons at the bottom of a dialog, right-aligned. */
struct DialogButtons<Content: View>: View {
    @ViewBuilder var content: () -> Content
    var body: some View {
        HStack(spacing: 2) {
            Spacer(minLength: 0)
            content()
        }
        .padding(.top, 2).padding(.trailing, -8).padding(.bottom, -6)
    }
}

struct DialogField: View {
    @Binding var text: String
    var placeholder = ""
    var lines = 1
    var autofocus = true
    @Environment(\.palette) private var p
    @FocusState private var focused: Bool

    var body: some View {
        TextField("", text: $text, prompt: Text(placeholder).foregroundColor(p.faint), axis: lines > 1 ? .vertical : .horizontal)
            .lineLimit(lines > 1 ? 1...lines : 1...1)
            .font(.system(size: 16)).foregroundColor(p.text)
            .autocorrectionDisabled()
            .focused($focused)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(focused ? p.brand : p.faint, lineWidth: focused ? 1.5 : 1))
            .onAppear {
                guard autofocus else { return }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { focused = true }
            }
    }
}

struct DialogHost: View {
    let request: DialogRequest
    @EnvironmentObject private var app: AppModel

    var body: some View {
        switch request.kind {
        case .rename(let t): RenameDialog(t: t)
        case .newChat: NewChatDialog()
        case .forward(let src, let ids, let done): ForwardDialog(srcKey: src, ids: ids, onDone: done)
        case .fullName(let t): FullNameDialog(t: t)
        case .threadOptions(let t, let opts): ThreadOptionsDialog(t: t, opts: opts)
        case .renameComputer(let s): RenameComputerDialog(session: s)
        case .unpair(let s): UnpairDialog(session: s)
        case .paste: PasteDialog()
        case .ask(let a): AskDialog(a: a)
        case .sendTo(let d): SendToDialog(d: d)
        case .addProject(let f): AddProjectDialog(onAdd: f)
        case .automation(let a, let f): AutomationDialog(a: a, onSave: f)
        }
    }
}

/** Rename a conversation. The agent is shown by the avatar; the name is free (project name, a number…). */
private struct RenameDialog: View {
    let t: ThreadInfo
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        DialogCard(title: "重命名对话", onOutsideTap: { if !busy { app.dialog = nil } }) {
            DialogField(text: $name)
                .onChange(of: name) { v in if v.count > 60 { name = String(v.prefix(60)) } }
            VStack(alignment: .leading, spacing: 4) {
                Text("名称随意改，比如项目名加编号。它是 \(agentLabel(t.agent)) 的对话这一点由头像表示，不用写进名字里。").font(.system(size: 13)).foregroundColor(p.sub)
                if !t.alias.isBlank { Text("原名：\(t.title)").font(.system(size: 12)).foregroundColor(p.faint) }
                if let error { Text(error).font(.system(size: 13)).foregroundColor(p.danger).padding(.top, 2) }
            }
            DialogButtons {
                if !t.alias.isBlank { DialogButton(label: "恢复原名", enabled: !busy) { save("") } }
                DialogButton(label: "取消", enabled: !busy) { app.dialog = nil }
                DialogButton(label: busy ? "保存中…" : "保存", enabled: !busy && !name.isBlank) { save(name) }
            }
        }
        .onAppear { name = t.name }
    }

    private func save(_ v: String) {
        guard let s = app.hub.current else { error = "未连接"; return }
        busy = true
        error = nil
        Task {
            let e = await s.rename(t.key, v)
            busy = false
            if let e { error = e } else { app.dialog = nil }
        }
    }
}

private struct NewChatDialog: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let s = app.hub.current
        let agents = (s?.agents ?? []).filter { !(s?.syncOff.contains($0.id) ?? false) }
        DialogCard(title: "和谁开新对话？", onOutsideTap: { app.dialog = nil }) {
            VStack(alignment: .leading, spacing: 0) {
                if agents.isEmpty { Text("还没有从电脑同步到 agent 列表。").font(.system(size: 15)).foregroundColor(p.sub) }
                ForEach(agents) { a in
                    HStack(spacing: 12) {
                        AgentAvatar(agent: a.id, size: 40)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(agentLabel(a.id)).font(.system(size: 16)).foregroundColor(p.text)
                            Text(a.status == "running" ? "正在工作" : a.status == "idle" ? "空闲" : a.status == "error" ? "出错：\(a.detail)" : a.status)
                                .font(.system(size: 12)).foregroundColor(a.status == "error" ? p.danger : p.sub).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 8).padding(.horizontal, 4)
                    .contentShape(Rectangle())
                    .onTapGesture {
                        app.dialog = nil
                        app.open("\(a.id):")
                    }
                }
            }
            DialogButtons { DialogButton(label: "取消") { app.dialog = nil } }
        }
    }
}

/**
 * Forward messages to other conversations — on this computer or any other paired one. ids = the selected messages;
 * ids == nil = the whole conversation (on the same computer long histories are saved as a file the agent can read;
 * for another computer the phone carries the text across).
 */
private struct ForwardDialog: View {
    let srcKey: String
    let ids: [Int64]?
    let onDone: (Bool) -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var picked: [ForwardTarget] = [] // empty thread = a new conversation with that agent
    @State private var note = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        let current = app.hub.current
        // the computer being looked at first, then the others
        let groups = ([current].compactMap { $0 } + app.hub.sessions.filter { $0 !== current })
        let can = !picked.isEmpty && !busy
        ZStack {
            Color.black.opacity(0.45).ignoresSafeArea().onTapGesture { close() }
            VStack(spacing: 0) {
                HStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(ids.map { "转发 \($0.count) 条消息" } ?? "转发全部对话").font(.system(size: 18, weight: .semibold)).foregroundColor(p.text)
                        Text("来自 \(app.hub.displayName(srcKey))").font(.system(size: 12)).foregroundColor(p.sub).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    BarButton(symbol: "xmark", label: "关闭") { close() }.disabled(busy)
                }
                .padding(.leading, 18).padding(.trailing, 6).padding(.top, 8)
                DialogField(text: $note, placeholder: "附言（可选），例如：请基于这段对话继续", lines: 3, autofocus: false)
                    .onChange(of: note) { v in if v.count > 300 { note = String(v.prefix(300)) } }
                    .padding(.horizontal, 16).padding(.vertical, 8)

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(groups) { s in
                            let online = s.conn == .online && s.hubOnline
                            if groups.count > 1 {
                                HStack(spacing: 8) {
                                    Circle().fill(online ? p.brand : p.faint).frame(width: 8, height: 8)
                                    Text(s.hubName.or("电脑") + (s === current ? "（当前电脑）" : !online ? "（离线）" : "")).font(.system(size: 13, weight: .semibold)).foregroundColor(p.text)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 18).padding(.vertical, 7)
                                .background(p.bg)
                            }
                            Text("开新对话").font(.system(size: 12)).foregroundColor(p.sub).padding(.leading, 18).padding(.top, 8).padding(.bottom, 6)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(s.agents) { a in
                                        let target = ForwardTarget(hub: s.id, agent: a.id, thread: "")
                                        let on = picked.contains(target)
                                        HStack(spacing: 6) {
                                            AgentAvatar(agent: a.id, size: 24, hubId: s.id)
                                            Text(agentLabel(a.id)).font(.system(size: 13)).foregroundColor(on ? p.onBrand : p.text)
                                        }
                                        .padding(.leading, 5).padding(.trailing, 12).padding(.vertical, 5)
                                        .background(Capsule().fill(on ? p.brand : p.chip))
                                        .contentShape(Capsule())
                                        .onTapGesture { toggle(target) }
                                    }
                                }
                                .padding(.horizontal, 16)
                            }
                            let threads = s.threads.filter { !(s === current && $0.key == srcKey) && $0.agent != "hub" && !$0.isSub }
                            if !threads.isEmpty { Text("已有对话").font(.system(size: 12)).foregroundColor(p.sub).padding(.leading, 18).padding(.top, 12).padding(.bottom, 2) }
                            ForEach(threads) { th in
                                let target = ForwardTarget(hub: s.id, agent: th.agent, thread: th.threadId)
                                let on = picked.contains(target)
                                HStack(spacing: 12) {
                                    AgentAvatar(agent: th.agent, size: 38, hubId: s.id)
                                    Text(th.name).font(.system(size: 15)).foregroundColor(p.text).lineLimit(1)
                                    Spacer(minLength: 8)
                                    ZStack {
                                        Circle().fill(on ? p.brand : p.chip)
                                        if on { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundColor(p.onBrand) }
                                    }
                                    .frame(width: 22, height: 22)
                                }
                                .padding(.horizontal, 16).padding(.vertical, 8)
                                .contentShape(Rectangle())
                                .onTapGesture { toggle(target) }
                            }
                        }
                    }
                }
                .scrollDismissesKeyboard(.immediately)
                if let error { Text("没转发成功：\(error)").font(.system(size: 13)).foregroundColor(p.danger).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.vertical, 4) }
                Button(action: send) {
                    HStack(spacing: 8) {
                        if busy { ProgressView().tint(p.sub) }
                        Text(busy ? "正在转发…" : picked.isEmpty ? "选择要转发到的对话" : "转发到 \(picked.count) 个对话").font(.system(size: 16, weight: .semibold)).foregroundColor(can ? p.onBrand : p.faint)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 13)
                    .background(RoundedRectangle(cornerRadius: 10).fill(can ? p.brand : p.chip))
                }
                .disabled(!can)
                .padding(16)
            }
            .frame(maxWidth: 560, maxHeight: .infinity)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(p.surface))
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .padding(.horizontal, 16).padding(.vertical, 28)
        }
    }

    private func toggle(_ t: ForwardTarget) {
        if let i = picked.firstIndex(of: t) { picked.remove(at: i) } else if picked.count < 10 { picked.append(t) }
    }

    private func close() {
        if busy { return }
        app.dialog = nil
        onDone(false)
    }

    private func send() {
        let dst = picked
        busy = true
        error = nil
        Task {
            let e = await app.hub.forward(srcKey, ids, dst, note)
            busy = false
            if let e { error = e } else {
                app.say("已转发到 \(dst.count) 个对话")
                app.dialog = nil
                onDone(true)
            }
        }
    }
}

/** The name a computer goes by in this app. It is stored on that computer, so every phone sees the same name. */
private struct RenameComputerDialog: View {
    let session: HubSession
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        DialogCard(title: "给这台电脑起名", onOutsideTap: { if !busy { app.dialog = nil } }) {
            DialogField(text: $name)
                .onChange(of: name) { v in if v.count > 40 { name = String(v.prefix(40)) } }
            VStack(alignment: .leading, spacing: 4) {
                Text("比如「办公室 Mac」「家里台式机」。电脑多了以后靠它区分。").font(.system(size: 13)).foregroundColor(p.sub)
                if let error { Text(error).font(.system(size: 13)).foregroundColor(p.danger).padding(.top, 2) }
            }
            DialogButtons {
                DialogButton(label: "取消", enabled: !busy) { app.dialog = nil }
                DialogButton(label: busy ? "保存中…" : "保存", enabled: !busy && !name.isBlank) {
                    busy = true
                    error = nil
                    Task {
                        let e = await session.renameHub(name)
                        busy = false
                        if let e { error = e } else { app.dialog = nil }
                    }
                }
            }
        }
        .onAppear { name = session.hubName }
    }
}

/**
 * Model and thinking effort of an existing conversation. "沿用电脑上的设置" keeps whatever the conversation uses on the
 * computer; anything else applies to the messages sent from now on.
 */
private struct ThreadOptionsDialog: View {
    let t: ThreadInfo
    let opts: AgentOpts
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var model = ""
    @State private var effort = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        let keepModel = "沿用电脑上的设置" + (t.ownModel.isBlank ? "" : "（\(opts.modelLabel(t.ownModel))）")
        let keepEffort = "沿用电脑上的设置" + (t.ownEffort.isBlank ? "" : "（\(effortLabel(t.ownEffort))）")
        let efforts = opts.effortsFor(model)
        DialogCard(title: "模型与思考", onOutsideTap: { if !busy { app.dialog = nil } }) {
            VStack(alignment: .leading, spacing: 12) {
                if !opts.models.isEmpty {
                    PickerChip(label: "模型", value: model.isEmpty ? keepModel : opts.modelLabel(model), choices: [("", keepModel)] + opts.models.map { ($0.id, $0.label) }, selected: model) { id in
                        model = id
                        if !effort.isEmpty && !opts.effortsFor(id).contains(effort) { effort = "" }
                    }
                }
                if !efforts.isEmpty {
                    PickerChip(label: "思考", value: effort.isEmpty ? keepEffort : effortLabel(effort), choices: [("", keepEffort)] + efforts.map { ($0, effortLabel($0)) }, selected: effort) { effort = $0 }
                }
                Text("对之后从手机发出的消息生效。").font(.system(size: 13)).foregroundColor(p.sub)
                if let error { Text(error).font(.system(size: 13)).foregroundColor(p.danger) }
            }
            .environment(\.palette, chipPalette)
            DialogButtons {
                DialogButton(label: "取消", enabled: !busy) { app.dialog = nil }
                DialogButton(label: busy ? "保存中…" : "保存", enabled: !busy) {
                    guard let s = app.hub.current else { error = "未连接"; return }
                    busy = true
                    error = nil
                    Task {
                        let e = await s.setOptions(t.key, model: model, effort: effort)
                        busy = false
                        if let e { error = e } else { app.dialog = nil }
                    }
                }
            }
        }
        .onAppear { model = t.model; effort = t.effort }
    }

    /** The pickers sit on the dialog's surface here, so their own background is the chip colour. */
    private var chipPalette: Palette {
        Palette(dark: p.dark, bg: p.bg, surface: p.chip, bar: p.bar, text: p.text, sub: p.sub, faint: p.faint, divider: p.divider, brand: p.brand, onBrand: p.onBrand,
                bubbleMe: p.bubbleMe, onBubbleMe: p.onBubbleMe, bubbleAgent: p.bubbleAgent, onBubbleAgent: p.onBubbleAgent, chip: p.chip, codeBg: p.codeBg, danger: p.danger, amber: p.amber, amberBg: p.amberBg, name: p.name)
    }
}

/** The whole name of a conversation (lists cut long names), with where it lives. The text can be selected and copied. */
private struct FullNameDialog: View {
    let t: ThreadInfo
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let hubName = (app.hub.current?.hubName ?? "").or("电脑")
        DialogCard(title: "对话全名", agent: t.agent, onOutsideTap: { app.dialog = nil }) {
            VStack(alignment: .leading, spacing: 8) {
                Text(t.name).font(.system(size: 17)).foregroundColor(p.text).lineSpacing(4).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                Text("\(agentLabel(t.agent)) · \(hubName)" + (t.cwd.isBlank ? "" : " · 目录 \(t.cwd)")).font(.system(size: 13)).foregroundColor(p.sub)
                if !t.alias.isBlank && t.alias != t.title { Text("原名：\(t.title)").font(.system(size: 13)).foregroundColor(p.sub).textSelection(.enabled) }
            }
            DialogButtons {
                DialogButton(label: "复制") { copyToClipboard(t.name); app.say("已复制") }
                DialogButton(label: "关闭") { app.dialog = nil }
            }
        }
    }
}

private struct UnpairDialog: View {
    let session: HubSession
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        DialogCard(title: "断开「\(session.hubName.or("电脑"))」？", onOutsideTap: { app.dialog = nil }) {
            Text("这台手机将不再接收它的对话，从它缓存的内容也会清空。之后可以重新扫码添加。").font(.system(size: 15)).foregroundColor(p.text).lineSpacing(3)
            DialogButtons {
                DialogButton(label: "取消") { app.dialog = nil }
                DialogButton(label: "断开", color: p.danger) {
                    app.dialog = nil
                    if app.openKey != nil { app.close() }
                    app.subsOf = nil
                    app.hub.unpair(session.id)
                }
            }
        }
    }
}

private struct PasteDialog: View {
    @EnvironmentObject private var app: AppModel
    @State private var code = ""

    var body: some View {
        DialogCard(title: "粘贴配对码", onOutsideTap: { app.dialog = nil }) {
            DialogField(text: $code, placeholder: "agenthub://pair?…", lines: 4)
                .textInputAutocapitalization(.never)
            DialogButtons {
                DialogButton(label: "取消") { app.dialog = nil }
                DialogButton(label: "下一步", enabled: !code.isBlank) {
                    app.dialog = nil
                    app.pendingPair = code.trimmed
                }
            }
        }
    }
}

/** A pairing code was scanned, pasted or opened as a link: it is applied only after the user says so. */
struct PairConfirmDialog: View {
    let link: String
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        let first = app.hub.sessions.isEmpty
        if let pairing = Pairing.parse(link) {
            DialogCard(title: first ? "与这台电脑配对？" : "添加这台电脑？") {
                Text("「\(pairing.hubName)」上的 AgentHub。" + (first ? "" : "已有的电脑不受影响，点左上角的 AgentHub 可以切换。")).font(.system(size: 15)).foregroundColor(p.text).lineSpacing(3)
                DialogButtons {
                    DialogButton(label: "取消") { app.pendingPair = nil }
                    DialogButton(label: "配对") { app.confirmPairing(link) }
                }
            }
        } else {
            DialogCard(title: "这不是 AgentHub 的配对码") {
                Text("请扫描电脑上 AgentHub 网页「手机配对」里的二维码。").font(.system(size: 15)).foregroundColor(p.text).lineSpacing(3)
                DialogButtons { DialogButton(label: "好") { app.pendingPair = nil } }
            }
        }
    }
}
