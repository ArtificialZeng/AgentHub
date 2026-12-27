// One conversation: bubbles with a time under every message, Markdown, files, the long-press menu, multi-select,
// loading older pages, the model + thinking pickers of a new conversation. Port of ui/Chat.kt.
import SwiftUI
import UIKit

/** Bubbles stop growing here so long replies stay readable on an iPad. */
private let bubbleMax: CGFloat = 640

struct ChatScreen: View {
    let key: String
    let showBack: Bool
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    @State private var selecting = false
    @State private var selected: Set<Int64> = []
    @State private var expanded: Set<Int64> = []
    // model + thinking effort: picked here for a new conversation, changed from the menu for an existing one
    @State private var pickModel = ""
    @State private var pickEffort = ""
    @State private var menuFor: Msg?
    @State private var moreVisible = false
    @State private var jumpToNewest = 0
    @StateObject private var stop = Act()

    private struct Row: Identifiable {
        let m: Msg
        let showTime: Bool
        var id: Int64 { m.id }
    }

    var body: some View {
        let (agent, thread) = splitKey(key)
        let draft = thread.isEmpty
        let s = app.hub.current
        let threads = s?.threads ?? []
        let t = threads.first { $0.key == key }
        let opts = s?.options[agent]

        VStack(spacing: 0) {
            if selecting {
                selectionHeader
            } else {
                header(agent: agent, thread: thread, t: t, threads: threads, opts: opts)
            }
            ForEach((s?.attn ?? []).filter { $0.key == key }) { a in AttnRow(a: a) {} }

            messages(agent: agent, draft: draft, all: s?.messages[key] ?? [], typing: s?.typing[key], loading: s?.loading.contains(key) ?? false, hasMore: s?.hasMore[key] == true)

            if selecting {
                SelectionBar(enabled: !selected.isEmpty, onForward: {
                    app.show(.forward(src: key, ids: selected.sorted(), done: { ok in if ok { leaveSelection() } }))
                }, onCopy: {
                    let byId = Dictionary((app.hub.current?.messages[key] ?? []).map { ($0.id, $0.text) }, uniquingKeysWith: { a, _ in a })
                    copyToClipboard(selected.sorted().compactMap { byId[$0] }.joined(separator: "\n\n"))
                    app.say("已复制")
                    leaveSelection()
                })
            } else {
                // every conversation takes messages, whichever app it was started in
                VStack(spacing: 0) {
                    // a new conversation: choose the model and how hard it should think before the first message
                    if draft, let opts { OptionsBar(opts: opts, model: $pickModel, effort: $pickEffort) }
                    InputBar(hint: draft ? "发消息开始新对话" : agent == "hub" ? "发给主 agent，或 @codex @claude …" : "发消息", files: agent != "hub") { text, files in
                        let app = self.app
                        app.hub.current?.send(agent: agent, thread: thread, text: text, model: draft ? pickModel : "", effort: draft ? pickEffort : "", files: files) { tid in
                            // the new conversation takes the place of the draft (without sliding in as if it were another
                            // screen), if the draft is still what is on screen
                            guard !tid.isBlank, app.openKey == "\(agent):" else { return }
                            var quiet = Transaction()
                            quiet.disablesAnimations = true
                            withTransaction(quiet) { app.open("\(agent):\(tid)") }
                        }
                        jumpToNewest += 1 // what I just sent is always shown, wherever I had scrolled to
                    }
                }
            }
        }
        .background(p.bg)
        #if (targetEnvironment(macCatalyst) || targetEnvironment(simulator)) && DEBUG
        .onAppear { if let ids = DebugTour.selectOnOpen { selecting = true; selected = ids } } // see DebugTour.swift: not part of the iPhone app
        #endif
        .confirmationDialog("", isPresented: Binding(get: { menuFor != nil }, set: { if !$0 { menuFor = nil } }), titleVisibility: .hidden, presenting: menuFor) { m in
            // long-press: what every messenger offers — copy, forward, select several
            Button("复制") { copyToClipboard(m.text); app.say("已复制") }
            if m.id > 0 {
                Button("转发") { app.show(.forward(src: key, ids: [m.id], done: { _ in })) }
                Button("多选") { selecting = true; selected.insert(m.id) }
            }
            if m.failed != nil { Button("重发") { app.hub.current?.retry(key, m) } }
            Button("取消", role: .cancel) {}
        }
    }

    private func leaveSelection() { selecting = false; selected.removeAll() }

    private var selectionHeader: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                BarButton(symbol: "xmark", label: "取消") { leaveSelection() }
                Text("已选择 \(selected.count) 条").font(.system(size: 17, weight: .semibold)).foregroundColor(p.text)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 4).frame(height: 56)
            Hairline()
        }
        .background(p.bar.ignoresSafeArea(edges: .top))
    }

    private func header(agent: String, thread: String, t: ThreadInfo?, threads: [ThreadInfo], opts: AgentOpts?) -> some View {
        let draft = thread.isEmpty
        let title = draft ? "新对话" : t?.name ?? String(thread.prefix(8))
        var sub: String?
        if draft { sub = "和 \(agentLabel(agent)) 的新对话 · 发出第一条消息后开始" }
        else if t?.running == true { sub = "正在回复…" }
        else if agent == "hub" { sub = "agent 发来的通知；在这里发消息会交给主 agent，或用 @codex @claude 指定" }
        else if let t, t.isSub {
            sub = "子对话" + (!t.sub.isBlank && t.sub != t.name ? " · \(t.sub)" : "") + (threads.first { $0.key == t.parentKey }.map { " · 属于「\($0.name)」" } ?? "")
        } else if let t, !t.cwd.isBlank { sub = t.cwd }
        let subCount = draft ? 0 : SubTree(threads).count(key)
        let showTools = app.hub.showTools
        let pinned = (t?.pin ?? 0) > 0
        let parentKey = t.flatMap { th in th.isSub && threads.contains { $0.key == th.parentKey } ? th.parentKey : nil }
        return TopBar(title: title, subtitle: sub, onBack: showBack ? onBack : nil, agent: agent, onTitleTap: t.map { th in { app.show(.fullName(th)) } }) {
            if t?.running == true && app.hub.current?.workbench == true && agent != "hub" {
                Button { stop.call(app, "agent.stop", ["agent": agent, "thread": thread], "已发出停止请求") } label: {
                    Text(stop.busy ? "正在停止" : "停止").font(.system(size: 15, weight: .semibold)).foregroundColor(p.danger).padding(.horizontal, 8).padding(.vertical, 8)
                }
                .disabled(stop.busy)
            }
            if !draft {
                Menu {
                    Button("转发全部对话") { app.show(.forward(src: key, ids: nil, done: { _ in })) }
                    if let t { Button("显示全名") { app.show(.fullName(t)) } }
                    if subCount > 0 { Button("子对话（\(subCount)）") { app.showSubs(key) } }
                    if let parentKey { Button("打开上级对话") { app.open(parentKey) } }
                    Button("选择消息") { selecting = true }
                    Button(pinned ? "取消置顶" : "置顶") { app.hub.current?.pin(key, !pinned) }
                    if let t { Button("重命名") { app.show(.rename(t)) } }
                    // some agents only take the choice when a conversation is started: nothing to change afterwards
                    if let t, let opts, !opts.newOnly { Button("模型与思考") { app.show(.threadOptions(t, opts)) } }
                    Button(showTools ? "隐藏工具调用和思考" : "显示工具调用和思考") { app.hub.setShowTools(!showTools) }
                    if agent != "hub" {
                        Divider()
                        Button("和 \(agentLabel(agent)) 开新对话") { app.open("\(agent):") }
                    }
                } label: {
                    Image(systemName: "ellipsis").font(.system(size: 19, weight: .medium)).foregroundColor(p.text).frame(width: 42, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("更多")
            }
        }
    }

    // ---------------------------------------------------------------- the messages
    // The list is turned upside down (and every row turned back): it starts at the newest message, stays there while
    // more arrive and when the keyboard opens, and older pages join at the far end without moving what is being read.
    private func messages(agent: String, draft: Bool, all: [Msg], typing: String?, loading: Bool, hasMore: Bool) -> some View {
        let shown = app.hub.showTools ? all : all.filter { $0.role != "tool" && $0.role != "reasoning" }
        var rows: [Row] = []
        rows.reserveCapacity(shown.count)
        var prev: Int64?
        for m in shown {
            rows.append(Row(m: m, showTime: prev.map { m.ts - $0 > 5 * 60_000 } ?? true))
            prev = m.ts
        }
        rows.reverse()
        let count = rows.count
        return Group {
            if rows.isEmpty && typing == nil {
                VStack {
                    if loading { ProgressView().tint(p.brand) }
                    else { Text(draft ? "给 \(agentLabel(agent)) 发第一条消息" : "还没有消息").font(.system(size: 15)).foregroundColor(p.sub) }
                }
                .padding(32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            Color.clear.frame(height: 1).id("newest")
                            if let typing { TypingRow(agent: agent, text: typing).flipped() }
                            ForEach(rows) { row in
                                VStack(spacing: 0) {
                                    if row.showTime { TimeSeparator(ts: row.m.ts) }
                                    MessageRow(agent: agent, m: row.m, selecting: selecting, selected: selected.contains(row.m.id), expanded: expanded.contains(row.m.id),
                                               onTap: { tap(row.m) }, onHold: { hold(row.m) }, onFull: { app.hub.current?.loadFull(key, row.m) })
                                        .equatable()
                                }
                                .flipped()
                            }
                            // reaching the far end of what is loaded -> fetch the page before it
                            if hasMore {
                                ProgressView().tint(p.faint).padding(12).frame(maxWidth: .infinity).flipped()
                                    .onAppear { moreVisible = true; app.hub.current?.loadOlder(key) }
                                    .onDisappear { moreVisible = false }
                            }
                        }
                        .padding(.vertical, 10)
                    }
                    .flipped()
                    .scrollDismissesKeyboard(.immediately)
                    .onChange(of: jumpToNewest) { _ in proxy.scrollTo("newest", anchor: .top) }
                    .onChange(of: count) { _ in if moreVisible && hasMore { app.hub.current?.loadOlder(key) } }
                    .onChange(of: loading) { busy in if !busy && moreVisible && hasMore { app.hub.current?.loadOlder(key) } }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .edgeSwipeBack(enabled: showBack && !selecting, onBack)
    }

    private func toggle(_ m: Msg) {
        guard m.id > 0 else { return }
        if selected.contains(m.id) { selected.remove(m.id) } else { selected.insert(m.id) }
    }

    private func tap(_ m: Msg) {
        if selecting { toggle(m) }
        else if m.failed != nil { app.hub.current?.retry(key, m) }
        else if m.role != "user" && m.role != "agent" {
            if expanded.contains(m.id) { expanded.remove(m.id) } else { expanded.insert(m.id) }
        }
    }

    private func hold(_ m: Msg) {
        if selecting { toggle(m); return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        menuFor = m
    }
}

/** "模型 ▾  思考 ▾" above the input of a new conversation. "默认" leaves the choice to the agent. */
private struct OptionsBar: View {
    let opts: AgentOpts
    @Binding var model: String
    @Binding var effort: String
    @Environment(\.palette) private var p

    var body: some View {
        let efforts = opts.effortsFor(model)
        HStack(spacing: 8) {
            if !opts.models.isEmpty {
                PickerChip(label: "模型", value: model.isEmpty ? "默认" : opts.modelLabel(model), choices: [("", "默认")] + opts.models.map { ($0.id, $0.label) }, selected: model) { id in
                    model = id
                    if !opts.effortsFor(id).contains(effort) { effort = "" }
                }
            }
            if !efforts.isEmpty {
                PickerChip(label: "思考", value: effort.isEmpty ? "默认" : effortLabel(effort), choices: [("", "默认")] + efforts.map { ($0, effortLabel($0)) }, selected: effort) { effort = $0 }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10).padding(.top, 8)
        .background(p.bar)
    }
}

struct PickerChip: View {
    let label: String
    let value: String
    let choices: [(String, String)]
    let selected: String
    let onPick: (String) -> Void
    @Environment(\.palette) private var p

    var body: some View {
        Menu {
            ForEach(0..<choices.count, id: \.self) { i in
                Button { onPick(choices[i].0) } label: {
                    if choices[i].0 == selected { Label(choices[i].1, systemImage: "checkmark") } else { Text(choices[i].1) }
                }
            }
        } label: {
            HStack(spacing: 3) {
                Text("\(label) · ").font(.system(size: 13)).foregroundColor(p.sub)
                Text(value).font(.system(size: 13, weight: .semibold)).foregroundColor(p.text).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold)).foregroundColor(p.sub)
            }
            .padding(.leading, 12).padding(.trailing, 9).padding(.vertical, 6)
            .background(Capsule().fill(p.surface))
        }
    }
}

private struct TimeSeparator: View {
    let ts: Int64
    @Environment(\.palette) private var p
    var body: some View {
        Text(fullTime(ts)).font(.system(size: 12)).foregroundColor(p.faint).frame(maxWidth: .infinity).padding(.vertical, 8)
    }
}

private struct TypingRow: View {
    let agent: String
    let text: String
    @Environment(\.palette) private var p
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            AgentAvatar(agent: agent, size: 38)
            VStack(alignment: .leading, spacing: 2) {
                if !text.isBlank { Text(String(text.suffix(600))).font(.system(size: 16)).foregroundColor(p.onBubbleAgent).lineSpacing(3).lineLimit(10) }
                Text("正在输入…").font(.system(size: 12)).foregroundColor(p.brand)
            }
            .padding(.horizontal, 12).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 8).fill(p.bubbleAgent))
            Spacer(minLength: 0)
        }
        .padding(.leading, 12).padding(.trailing, 56).padding(.vertical, 4)
    }
}

/** One message. Tap: open a tool line / send a failed message again. Long-press: copy, forward, select several. */
private struct MessageRow: View, Equatable {
    let agent: String
    let m: Msg
    let selecting: Bool
    let selected: Bool
    let expanded: Bool
    let onTap: () -> Void
    let onHold: () -> Void
    let onFull: () -> Void
    @Environment(\.palette) private var p

    static func == (a: MessageRow, b: MessageRow) -> Bool {
        a.m == b.m && a.agent == b.agent && a.selecting == b.selecting && a.selected == b.selected && a.expanded == b.expanded
    }

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            if selecting {
                ZStack {
                    Circle().fill(selected ? p.brand : p.chip)
                    if selected { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)).foregroundColor(p.onBrand) }
                }
                .frame(width: 20, height: 20)
                .padding(.leading, 12).padding(.top, 9)
            }
            content
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity)
        .background(selected ? p.chip : Color.clear)
        .contentShape(Rectangle())
        .onTapGesture(perform: onTap)
        .onLongPressGesture(minimumDuration: 0.4, perform: onHold)
    }

    @ViewBuilder private var content: some View {
        switch m.role {
        case "user": userRow
        case "agent": agentRow
        case "tool", "reasoning": toolRow
        case "error": errorRow
        default: systemRow
        }
    }

    private var userRow: some View {
        let parts = splitAttachments(m.text)
        var note: String?
        if m.failed != nil { note = nil }
        else if let n = m.note { note = n }
        else if m.pending { note = "发送中…" }
        else if m.origin == "app" { note = "在电脑上发出" }
        else if m.origin == "agent" { note = "来自其他 agent" }
        else if m.origin == "web" { note = "在网页端发出" }
        // every message carries its time, as it does on the computer
        let line = [m.failed == nil && !m.pending ? fullTime(m.ts) : nil, note].compactMap { $0 }.joined(separator: " · ")
        return HStack(spacing: 0) {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 2) {
                VStack(alignment: .leading, spacing: 6) {
                    if !parts.body.isBlank || parts.files.isEmpty { MarkdownText(text: parts.body, color: p.onBubbleMe) }
                    ForEach(0..<parts.files.count, id: \.self) { i in FileCard(f: parts.files[i]) }
                    if m.fullLen > 0 { FullLink(m: m, color: p.onBubbleMe, action: onFull) }
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 8).fill(p.bubbleMe))
                .opacity(m.pending ? 0.6 : 1)
                .frame(maxWidth: bubbleMax, alignment: .trailing)
                if !line.isEmpty { Text(line).font(.system(size: 11)).foregroundColor(p.faint) }
                if let failed = m.failed {
                    let why = failed.components(separatedBy: "\n").first { !$0.isBlank }.map { String($0.prefix(160)) } ?? ""
                    HStack(alignment: .top, spacing: 4) {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 12)).foregroundColor(p.danger)
                        Text("没发出去：\(why)　点一下重发").font(.system(size: 12)).foregroundColor(p.danger).lineLimit(4).multilineTextAlignment(.trailing)
                    }
                    .padding(.top, 1)
                }
            }
            .padding(.trailing, 12)
        }
    }

    private var agentRow: some View {
        HStack(alignment: .top, spacing: 0) {
            AgentAvatar(agent: agent, size: 38).padding(.leading, 12)
            VStack(alignment: .leading, spacing: 2) {
                VStack(alignment: .leading, spacing: 6) {
                    MarkdownText(text: m.text, color: p.onBubbleAgent)
                    if m.fullLen > 0 { FullLink(m: m, color: p.onBubbleAgent, action: onFull) }
                }
                .padding(.horizontal, 12).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 8).fill(p.bubbleAgent))
                .frame(maxWidth: bubbleMax, alignment: .leading)
                Text(fullTime(m.ts)).font(.system(size: 11)).foregroundColor(p.faint).padding(.leading, 2)
            }
            .padding(.leading, 8)
            Spacer(minLength: 44)
        }
    }

    private var toolRow: some View {
        HStack(spacing: 0) {
            Text((m.role == "reasoning" ? "思考  " : "") + m.text)
                .font(m.role == "tool" ? .system(size: 12, design: .monospaced) : .system(size: 12).italic())
                .foregroundColor(p.sub).lineSpacing(2).lineLimit(expanded ? nil : 2)
                .frame(maxWidth: bubbleMax, alignment: .leading)
                .padding(.horizontal, 9).padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 6).fill(p.dark ? p.surface : Color(hex: 0xE4E4E4)))
            Spacer(minLength: 0)
        }
        .padding(.leading, 58).padding(.trailing, 44)
    }

    private var errorRow: some View {
        HStack(spacing: 0) {
            Text(m.text).font(.system(size: 13)).foregroundColor(p.danger)
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 6).fill(p.surface))
            Spacer(minLength: 0)
        }
        .padding(.leading, 58).padding(.trailing, 44)
    }

    private var systemRow: some View {
        Text(m.text).font(.system(size: 12)).foregroundColor(p.faint).multilineTextAlignment(.center).lineLimit(expanded ? nil : 3)
            .frame(maxWidth: .infinity).padding(.horizontal, 32)
    }
}

/** Very long messages arrive cut; this pulls the rest from the computer. */
private struct FullLink: View {
    let m: Msg
    let color: Color
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Text("… 显示全文（共 \(m.fullLen) 字）").font(.system(size: 13, weight: .semibold)).foregroundColor(color)
        }
        .buttonStyle(.plain)
    }
}

/** A file sent with a message, the way messengers show one: name and size. */
private struct FileCard: View {
    let f: FileRef
    @Environment(\.palette) private var p
    var body: some View {
        let name = f.name
        let ext = name.contains(".") ? String((name.split(separator: ".").last ?? "").prefix(4)).uppercased() : ""
        HStack(spacing: 9) {
            Text(ext.isEmpty ? "FILE" : ext).font(.system(size: 10, weight: .bold)).foregroundColor(p.onBrand)
                .frame(width: 34, height: 34).background(RoundedRectangle(cornerRadius: 6).fill(p.brand))
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.system(size: 14)).foregroundColor(p.text).lineLimit(2)
                Text(f.size).font(.system(size: 11)).foregroundColor(p.sub)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .frame(minWidth: 180)
        .background(RoundedRectangle(cornerRadius: 6).fill(p.surface))
    }
}

private struct InputBar: View {
    let hint: String
    let files: Bool
    let onSend: (String, [Attachment]) -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var text = ""
    @State private var picked: [Attachment] = []
    @State private var picking = false

    var body: some View {
        let can = !text.isBlank || !picked.isEmpty
        VStack(spacing: 0) {
            Hairline()
            ForEach(picked, id: \.path) { a in
                HStack(spacing: 6) {
                    Text("📎").font(.system(size: 14))
                    Text(a.name).font(.system(size: 13)).foregroundColor(p.text).lineLimit(1)
                    Spacer(minLength: 0)
                    Text(fmtSize(a.size)).font(.system(size: 12)).foregroundColor(p.sub).padding(.horizontal, 8)
                    Button { remove(a) } label: {
                        Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).foregroundColor(p.sub).frame(width: 30, height: 30).contentShape(Rectangle())
                    }
                    .accessibilityLabel("移除")
                }
                .padding(.leading, 12).padding(.trailing, 4).padding(.top, 6)
            }
            HStack(alignment: .bottom, spacing: 0) {
                if files {
                    // any kind of file: PDF, pictures, documents… (the system's own picker, so no permission is needed)
                    Button { picking = true } label: {
                        Image(systemName: "plus").font(.system(size: 20)).foregroundColor(p.text).frame(width: 40, height: 40).contentShape(Rectangle())
                    }
                    .accessibilityLabel("发送文件")
                    .padding(.trailing, 4)
                }
                TextField("", text: $text, prompt: Text(picked.isEmpty ? hint : "说点什么（可不填）").foregroundColor(p.faint), axis: .vertical)
                    .lineLimit(1...6)
                    .font(.system(size: 16)).foregroundColor(p.text)
                    .padding(.horizontal, 12).padding(.vertical, 9)
                    .frame(minHeight: 40)
                    .background(RoundedRectangle(cornerRadius: 8).fill(p.surface))
                Button {
                    let t = text, f = picked
                    text = ""
                    picked = []
                    onSend(t, f)
                } label: {
                    Text("发送").font(.system(size: 15, weight: .semibold)).foregroundColor(can ? p.onBrand : p.faint)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(RoundedRectangle(cornerRadius: 8).fill(can ? p.brand : p.chip))
                }
                .disabled(!can)
                .padding(.leading, 8)
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
        }
        .background(p.bar.ignoresSafeArea(edges: .bottom))
        .sheet(isPresented: $picking) {
            DocumentPicker { urls in
                for u in urls.prefix(max(0, 9 - picked.count)) {
                    let a = AppModel.attachment(from: u)
                    if a.size <= 0 { app.say("读不到「\(a.name)」") }
                    else if a.size > 64 * 1024 * 1024 { app.say("「\(a.name)」有 \(fmtSize(a.size))，超过 64 MB 的上限"); try? FileManager.default.removeItem(atPath: a.path) }
                    else { picked.append(a) }
                }
            }
            .ignoresSafeArea()
        }
    }

    private func remove(_ a: Attachment) {
        picked.removeAll { $0.path == a.path }
        if a.temporary { try? FileManager.default.removeItem(atPath: a.path) }
    }
}

private struct SelectionBar: View {
    let enabled: Bool
    let onForward: () -> Void
    let onCopy: () -> Void
    @Environment(\.palette) private var p

    var body: some View {
        VStack(spacing: 0) {
            Hairline()
            HStack(spacing: 0) {
                action("arrowshape.turn.up.right.fill", "转发", onForward)
                action("doc.on.doc", "复制", onCopy)
            }
            .frame(height: 60)
        }
        .background(p.bar.ignoresSafeArea(edges: .bottom))
    }

    private func action(_ symbol: String, _ label: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            VStack(spacing: 3) {
                Image(systemName: symbol).font(.system(size: 20))
                Text(label).font(.system(size: 12))
            }
            .foregroundColor(enabled ? p.text : p.faint)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .disabled(!enabled)
    }
}
