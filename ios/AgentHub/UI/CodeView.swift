// Projects on the computer, their worktrees, and what was changed in them: read the diff, remark on lines, ship it.
// Port of ui/Code.kt.
import SwiftUI
import UIKit

private let mono = Font.system(size: 12, design: .monospaced)

struct ProjectsPage: View {
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()

    var body: some View {
        Remote(m: "worktrees", topics: ["worktrees", "projects", "runs"], conv: { ($0 as? [Any])?.compactMap { $0 as? JObj } }) { list, error, reload in
            Page(title: "代码", subtitle: "项目和独立工作区", onBack: onBack, actions: { BarButton(symbol: "plus", label: "添加项目") { add(reload) } }) {
                if let list {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            if list.isEmpty {
                                Hint("还没有项目。添加电脑上的一个 git 仓库，agent 就能在各自独立的工作区里干活。")
                                Btn("添加项目", primary: true) { add(reload) }.frame(maxWidth: .infinity)
                            }
                            ForEach(items(list)) { pr in
                                head(pr.o)
                                ForEach(items(pr.o.objs("worktrees"))) { row($0.o) }
                            }
                            Spacer().frame(height: 24)
                        }
                    }
                } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }

    private func add(_ reload: @escaping () -> Void) {
        app.show(.addProject { path in act.call(app, "project.add", ["path": path], "已添加") { _ in app.hub.current?.refreshHome(); reload() } })
    }

    private func head(_ pr: JObj) -> some View {
        let pid = pr.str("id")
        return HStack {
            VStack(alignment: .leading, spacing: 1) {
                Text(pr.str("name")).font(.system(size: 17, weight: .bold)).foregroundColor(p.text)
                if !pr.str("error").isBlank { Text(pr.str("error")).font(.system(size: 13)).foregroundColor(p.danger) }
            }
            Spacer()
            MoreMenu {
                Button("派一个任务") { app.push(.newTask(pid)) }
                Button("新建工作区") {
                    app.ask("新建工作区", note: "从 \(pr.str("base")) 开一个新分支，放在单独的文件夹里。", hint: "要做什么（用作名字）", ok: "新建") { act.call(app, "worktree.create", ["project": pid, "title": $0]) { r in app.push(.tree(r.str("id"))) } }
                }
                Button("改默认分支") { app.ask("默认从哪个分支开始", hint: "main", initial: pr.str("base"), ok: "保存") { act.call(app, "project.update", ["id": pid, "base": $0], "已保存") } }
                Button("从列表移除", role: .destructive) { app.ask("移除 \(pr.str("name"))？", note: "只是不再显示；仓库、工作区和分支都不会动。", ok: "移除", danger: true) { _ in act.call(app, "project.remove", ["id": pid]) } }
            }
        }
        .padding(.leading, 18).padding(.trailing, 4).padding(.top, 10)
    }

    private func row(_ w: JObj) -> some View {
        var agents: [String] = []
        for t in w.objs("threads") ?? [] where !agents.contains(t.str("agent")) { agents.append(t.str("agent")) }
        let last = w.obj("last")?.long("ts") ?? 0
        let bits = [w.int("dirty") > 0 ? "\(w.int("dirty")) 处未提交" : "", w.int("ahead") > 0 ? "领先 \(w.int("ahead"))" : "", w.int("behind") > 0 ? "落后 \(w.int("behind"))" : "", w.obj("pr").map { "PR #\($0.int("number"))" } ?? "", last > 0 ? ago(last) : ""].filter { !$0.isEmpty }
        return VStack(spacing: 0) {
            HStack(spacing: 4) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(w.bool("main") ? "项目目录" : w.str("title")).font(.system(size: 16)).foregroundColor(p.text).lineLimit(1)
                    Text(w.str("branch")).font(mono).foregroundColor(p.sub).lineLimit(1)
                    if !bits.isEmpty { Text(bits.joined(separator: " · ")).font(.system(size: 12)).foregroundColor(p.sub) }
                }
                Spacer(minLength: 4)
                ForEach(agents.prefix(4), id: \.self) { AgentAvatar(agent: $0, size: 24) }
            }
            .padding(.horizontal, 18).padding(.vertical, 11)
            Hairline(leading: 18)
        }
        .background(p.surface).contentShape(Rectangle()).onTapGesture { app.push(.tree(w.str("id"))) }
        .accessibilityAddTraits(.isButton)
    }
}

/** One line on the screen of the review: a file's header, a hunk's header, a line of code, or a remark. */
private struct DRow: Identifiable {
    enum Kind { case file, hunk, note, line, text }
    let id: String
    let kind: Kind
    let file: String
    var o: JObj = [:]
    var text = ""
}

struct TreePage: View {
    let id: String
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @StateObject private var act = Act()
    @State private var tab = "diff"
    @State private var open: Set<String> = []
    @State private var diffs: [String: JObj] = [:]
    @State private var commands: [JObj] = []
    @State private var started = false

    var body: some View {
        Remote(m: "review.status", p: ["id": id], topics: ["worktrees", "review", "runs"], key: id + (busy ? "*" : ""), conv: { v -> JObj? in v as? JObj }) { s, error, reload in
            Page(title: s?.str("title") ?? "工作区", subtitle: s.map { "\($0.str("project")) · \($0.str("branch"))" }, onBack: onBack, actions: { if let s { MoreMenu { menu(s, reload) } } }) {
                if let s { content(s, reload) } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
            .task(id: signature(s)) {
                guard let s else { return }
                threadKeys = Set((s.objs("threads") ?? []).map { "\($0.str("agent")):\($0.str("id"))" })
                let files = (s.objs("files") ?? []).map { $0.str("p") }
                if !started { started = true; open = Set(files.prefix(3)) }
                await withTaskGroup(of: Void.self) { g in for f in files where open.contains(f) { g.addTask { await load(f) } } }
                if commands.isEmpty, let l = (try? await app.hub.current?.rpc("projects")) as? [Any] { commands = l.compactMap { $0 as? JObj }.first { $0.str("id") == s.str("projectId") }?.objs("commands") ?? [] }
            }
        }
    }

    // fetched again when the agent in this worktree starts or stops working
    @State private var threadKeys: Set<String> = []
    private var busy: Bool { (app.hub.current?.threads ?? []).contains { $0.running && threadKeys.contains($0.key) } }
    private func signature(_ s: JObj?) -> String {
        guard let s else { return "" }
        return (s.objs("files") ?? []).map { "\($0.str("p"))\($0.int("add"))-\($0.int("del"))" }.joined() + "\((s.objs("commits") ?? []).first?.str("h") ?? "")\(s.int("dirty"))\(busy)"
    }
    @MainActor private func load(_ f: String) async { if let d = (try? await app.hub.current?.rpc("review.file", ["id": id, "file": f])) as? JObj { diffs[f] = d } }

    private func choose(_ title: String, _ s: JObj, ok: String, hint: String, required: Bool, _ then: @escaping (String, String, String) -> Void) {
        app.show(.sendTo(SendTo(title: title, ok: ok, hint: hint, required: required, threads: s.objs("threads") ?? [], agents: (app.hub.current?.home?.objs("agents") ?? []).filter { $0.bool("folder") }, onOk: then)))
    }

    @ViewBuilder private func menu(_ s: JObj, _ reload: @escaping () -> Void) -> some View {
        let main = s.bool("main"), branch = s.str("branch"), remote = s.bool("remote")
        Button("交代一件事") {
            choose("在这个工作区里交代一件事", s, ok: "发送", hint: "要做什么", required: true) { a, t, x in
                act.call(app, "worktree.send", ["id": id, "agent": a, "thread": t, "text": x]) { r in if !r.str("threadId").isBlank { app.open("\(a):\(r.str("threadId"))") } }
            }
        }
        Button("在这里打开终端") { act.call(app, "terminal.open", ["wt": id]) { r in app.push(.terminal(r.str("id"))) } }
        if s.int("dirty") > 0 { Button("提交改动") { app.ask("提交全部改动", hint: "提交说明", initial: main ? "" : s.str("title"), ok: "提交") { act.call(app, "git.commit", ["id": id, "message": $0], "已提交") { _ in reload() } } } }
        if remote { Button("推送") { app.ask("推送 \(branch)？", note: "分支会上传到远程仓库。", ok: "推送") { _ in act.call(app, "git.push", ["id": id], "已推送") { _ in reload() } } } }
        if !main && remote && s.obj("pr") == nil { Button("建 PR") { app.ask("推送并在 GitHub 上建 PR", hint: "标题", initial: s.str("title"), ok: "创建") { act.call(app, "git.pr", ["wt": id, "title": $0], "PR 已创建") { _ in reload() } } } }
        if let pr = s.obj("pr") {
            Button("PR #\(pr.int("number")) 状态") {
                act.run(app) { h in
                    guard let o = ((try await h.rpc("git.prstatus", ["id": id])) as? JObj)?.obj("pr") else { app.say("没有找到 PR"); return }
                    let c = o.objs("checks") ?? []
                    app.say("PR #\(o.int("number")) \(o.str("state"))" + (c.isEmpty ? "" : " · 检查 \(c.filter { $0.str("st") == "success" }.count)/\(c.count) 通过"))
                }
            }
            if let u = URL(string: pr.str("url")), u.scheme == "https" { Button("在浏览器里打开 PR") { UIApplication.shared.open(u) } }
        }
        if !main {
            Button("合并到 \(s.str("base"))") {
                app.ask("合并到 \(s.str("base"))？", note: "没提交的改动会先提交。有冲突时不会合并，什么都不变。", ok: "合并") { _ in
                    act.run(app) { h in
                        let o = (try await h.rpc("worktree.merge", ["id": id], timeout: 120)) as? JObj ?? [:]
                        app.say(o.bool("already") ? "\(o.str("into")) 里已经有这些改动" : "已合并到 \(o.str("into"))")
                    }
                }
            }
        }
        if s.bool("mine") {
            Button("删除工作区", role: .destructive) {
                app.ask("删除这个工作区？", note: "文件夹会删除；没合并的分支会保留。里面正在进行的对话会先停止。", ok: "删除", danger: true) { _ in
                    act.run(app) { h in
                        do {
                            let o = (try await h.rpc("worktree.remove", ["id": id], timeout: 60)) as? JObj ?? [:]
                            app.say(o.str("branchKept").isBlank ? "已删除" : "已删除，分支 \(o.str("branchKept")) 保留")
                            onBack()
                        } catch let e as RpcError where e.message.contains("没有提交") {
                            app.ask("还有没提交的改动", note: "\(e.message)\n\n仍然删除的话，这些改动会丢失，无法恢复。", ok: "丢弃并删除", danger: true) { _ in act.call(app, "worktree.remove", ["id": id, "force": true], "已删除") { _ in onBack() } }
                        }
                    }
                }
            }
        }
    }

    private func content(_ s: JObj, _ reload: @escaping () -> Void) -> some View {
        let files = s.objs("files") ?? [], notes = s.objs("notes") ?? [], commits = s.objs("commits") ?? []
        let unsent = notes.filter { $0.long("sent") == 0 }.count
        return VStack(spacing: 0) {
            VStack(spacing: 8) {
                Seg(items: [("diff", "改动 \(s.int("total"))"), ("notes", "批注 \(notes.count)"), ("commits", "提交 \(commits.count)"), ("files", "文件")], on: tab) { if $0 == "files" { app.push(.files(id, "")) } else { tab = $0 } }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if unsent > 0 {
                            Btn("把 \(unsent) 条批注发给 agent", primary: true, enabled: !act.busy) {
                                choose("把 \(unsent) 条批注发给谁？", s, ok: "发送", hint: "补充说明（可以不填）", required: false) { a, t, x in act.call(app, "note.send", ["wt": id, "agent": a, "thread": t, "note": x], "已发送") { _ in reload() } }
                            }
                        }
                        Stat(files: files.count, add: files.reduce(0) { $0 + $1.int("add") }, del: files.reduce(0) { $0 + $1.int("del") })
                        if busy { Text("agent 正在这里工作").font(.system(size: 13)).foregroundColor(p.amber) }
                        ForEach(items(s.objs("threads")).prefix(4)) { t in Btn("\(agentLabel(t.o.str("agent"))) 的对话") { app.open("\(t.o.str("agent")):\(t.id)") } }
                        ForEach(items(commands, "name")) { c in Btn("▶ \(c.id)") { act.call(app, "terminal.open", ["wt": id, "cmd": c.o.str("cmd"), "title": c.id]) { r in app.push(.terminal(r.str("id"))) } } }
                    }
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if tab == "diff" {
                        if files.isEmpty { Hint("没有改动") }
                        ForEach(rows(files, notes)) { row($0, reload) }
                        if !files.isEmpty { Text("点任意一行写批注，攒在一起发给 agent。").font(.system(size: 12)).foregroundColor(p.faint).frame(maxWidth: .infinity).padding(16) }
                    } else if tab == "notes" {
                        if notes.isEmpty { Hint("在改动里点任意一行就能写批注") }
                        ForEach(items(notes)) { note($0.o, where: true, reload) }
                    } else {
                        if commits.isEmpty { Hint("还没有提交") }
                        ForEach(items(commits, "h")) { c in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(c.o.str("x")).font(.system(size: 15)).foregroundColor(p.text)
                                Text("\(c.id) · \(ago(c.o.long("ts")))").font(mono).foregroundColor(p.sub)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.vertical, 10).background(p.surface)
                        }
                    }
                }
            }
        }
    }

    private func rows(_ files: [JObj], _ notes: [JObj]) -> [DRow] {
        var out: [DRow] = []
        for f in files {
            let name = f.str("p")
            out.append(DRow(id: "f\(name)", kind: .file, file: name, o: f))
            guard open.contains(name) else { continue }
            guard let d = diffs[name] else { out.append(DRow(id: "w\(name)", kind: .text, file: name, text: "正在读取…")); continue }
            if d.bool("binary") { out.append(DRow(id: "b\(name)", kind: .text, file: name, text: "二进制文件")); continue }
            for (hi, h) in (d.objs("hunks") ?? []).enumerated() {
                out.append(DRow(id: "h\(name)\(hi)", kind: .hunk, file: name, text: h.str("h")))
                for (li, l) in (h.objs("lines") ?? []).enumerated() {
                    out.append(DRow(id: "l\(name)\(hi).\(li)", kind: .line, file: name, o: l))
                    let old = l.str("t") == "-", n = old ? l.int("o") : l.int("n")
                    for x in notes where x.str("file") == name && x.int("line") == n && (x.str("side") == "old") == old { out.append(DRow(id: "n\(x.str("id"))", kind: .note, file: name, o: x)) }
                }
            }
            if d.bool("cut") { out.append(DRow(id: "c\(name)", kind: .text, file: name, text: "文件太长，只显示前面一部分")) }
        }
        return out
    }

    @ViewBuilder private func row(_ r: DRow, _ reload: @escaping () -> Void) -> some View {
        switch r.kind {
        case .file:
            let st = r.o.str("s")
            HStack(spacing: 8) {
                Text(["A": "新", "?": "新", "D": "删", "R": "移"][st] ?? "改").font(.system(size: 12)).foregroundColor(p.sub)
                Text(r.file).font(.system(size: 13, weight: .semibold, design: .monospaced)).foregroundColor(p.text).lineLimit(1).truncationMode(.head)
                Spacer(minLength: 4)
                (Text("+\(r.o.int("add")) ").foregroundColor(p.brand) + Text("−\(r.o.int("del"))").foregroundColor(p.danger)).font(.system(size: 12)).fixedSize()
            }
            .padding(.horizontal, 12).padding(.vertical, 10).background(p.chip).padding(.top, 8).contentShape(Rectangle())
            .onTapGesture { if open.contains(r.file) { open.remove(r.file) } else { open.insert(r.file); if diffs[r.file] == nil { Task { await load(r.file) } } } }
            .accessibilityAddTraits(.isButton)
        case .hunk:
            Text(r.text.isBlank ? "···" : r.text).font(.system(size: 11, design: .monospaced)).foregroundColor(p.sub).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 4).background(p.codeBg)
        case .text:
            Text(r.text).font(.system(size: 13)).foregroundColor(p.sub).frame(maxWidth: .infinity, alignment: .leading).padding(12).background(p.surface)
        case .note:
            note(r.o, where: false, reload)
        case .line:
            let t = r.o.str("t"), n = t == "-" ? r.o.int("o") : r.o.int("n"), code = r.o.str("x")
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text("\(n)").font(.system(size: 10, design: .monospaced)).foregroundColor(p.faint).frame(width: 32, alignment: .trailing).padding(.trailing, 4)
                Text(t).font(mono).foregroundColor(p.sub).frame(width: 12, alignment: .leading)
                Text(code.isEmpty ? " " : code.replacingOccurrences(of: "\t", with: "  ")).font(mono).foregroundColor(p.text).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 6)
            }
            .padding(.vertical, 1)
            .background(t == "+" ? Color(hex: p.dark ? 0x14301F : 0xE3F6E8) : t == "-" ? Color(hex: p.dark ? 0x3A1D1F : 0xFDEAEA) : p.surface)
            .contentShape(Rectangle())
            .onTapGesture {
                app.ask("\(r.file.components(separatedBy: "/").last ?? "") 第 \(n) 行", note: String(code.trimmed.prefix(200)), hint: "要它改什么？", ok: "添加批注") {
                    act.call(app, "note.add", ["wt": id, "file": r.file, "line": n, "side": t == "-" ? "old" : "new", "code": code, "text": $0]) { _ in reload() }
                }
            }
        }
    }

    private func note(_ n: JObj, where w: Bool, _ reload: @escaping () -> Void) -> some View {
        let head = [w ? "\(n.str("file")):\(n.int("line"))" : "", n.long("sent") > 0 ? "已发送" : ""].filter { !$0.isEmpty }.joined(separator: " · ")
        return HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 1) {
                if !head.isEmpty { Text(head).font(.system(size: 11)).foregroundColor(p.amber) }
                Text(n.str("text")).font(.system(size: 14)).foregroundColor(p.text).lineSpacing(2)
            }
            Spacer(minLength: 4)
            Button { act.call(app, "note.del", ["id": n.str("id")]) { _ in reload() } } label: { Text("删除").font(.system(size: 13)).foregroundColor(p.sub).padding(10) }
        }
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 4).background(p.amberBg)
    }
}

// ---------------------------------------------------------------- files
struct FilesPage: View {
    let id: String
    let path: String
    let onBack: () -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    var body: some View {
        Remote(m: "files.ls", p: ["id": id, "path": path], key: "\(id)/\(path)", conv: { ($0 as? JObj)?.objs("items") }) { list, error, _ in
            Page(title: path.isEmpty ? "文件" : path.components(separatedBy: "/").last ?? path, subtitle: path.isEmpty ? nil : path, onBack: onBack, actions: { EmptyView() }) {
                if let list {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(items(list, "p")) { f in
                                let dir = f.o.bool("dir")
                                VStack(spacing: 0) {
                                    HStack(spacing: 12) {
                                        Image(systemName: dir ? "folder.fill" : "doc").font(.system(size: 16)).foregroundColor(dir ? p.brand : p.sub).frame(width: 22)
                                        Text(f.o.str("name")).font(.system(size: 16)).foregroundColor(f.o.bool("ign") ? p.faint : p.text).lineLimit(1)
                                        Spacer(minLength: 4)
                                        if !dir { Text(fmtSize(f.o.long("size"))).font(.system(size: 12)).foregroundColor(p.faint) }
                                    }
                                    .padding(.horizontal, 18).padding(.vertical, 12)
                                    Hairline(leading: 52)
                                }
                                .background(p.surface).contentShape(Rectangle()).onTapGesture { app.push(dir ? .files(id, f.id) : .file(id, f.id)) }
                            }
                        }
                    }
                } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }
}

struct FilePage: View {
    let id: String
    let path: String
    let onBack: () -> Void
    @Environment(\.palette) private var p
    var body: some View {
        Remote(m: "files.read", p: ["id": id, "path": path], key: "\(id)/\(path)", conv: { $0 as? JObj }) { f, error, _ in
            Page(title: path.components(separatedBy: "/").last ?? path, subtitle: path, onBack: onBack, actions: { EmptyView() }) {
                if let f { content(f) } else { Hint(error.isEmpty ? "正在读取…" : error) }
            }
        }
    }
    @ViewBuilder private func content(_ f: JObj) -> some View {
        if f.str("kind") == "image" {
            if let d = Data(base64Encoded: f.str("data")), let img = UIImage(data: d) { ScrollView { Image(uiImage: img).resizable().scaledToFit().padding(12) } } else { Hint("图片打不开") }
        } else if f.str("kind") == "text" {
            let lines = f.str("text").components(separatedBy: "\n")
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(lines.indices, id: \.self) { i in
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text("\(i + 1)").font(.system(size: 10, design: .monospaced)).foregroundColor(p.faint).frame(width: 36, alignment: .trailing)
                            Text(lines[i].isEmpty ? " " : lines[i].replacingOccurrences(of: "\t", with: "  ")).font(mono).foregroundColor(p.text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 1)
                    }
                    if f.bool("cut") { Text("只显示前 300 KB").font(.system(size: 12)).foregroundColor(p.sub).padding(16) }
                }
                .padding(.vertical, 6)
            }
            .background(p.surface)
        } else { Hint("二进制文件，不能预览（\(fmtSize(f.long("size")))）") }
    }
}

// ---------------------------------------------------------------- dialogs
/** Pick who gets something: a conversation that already works in the worktree, or a new one with any agent. */
struct SendTo { let title: String; let ok: String; let hint: String; let required: Bool; let threads: [JObj]; let agents: [JObj]; let onOk: (String, String, String) -> Void }
struct SendToDialog: View {
    let d: SendTo
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var to = ""
    @State private var text = ""
    var body: some View {
        let choices = d.threads.map { ("\($0.str("agent"))|\($0.str("id"))", "\(agentLabel($0.str("agent"))) · 接着聊") } + d.agents.map { ("\($0.str("id"))|", "\(agentLabel($0.str("id"))) · 新对话") }
        let sel = to.isEmpty ? choices.first?.0 ?? "" : to
        DialogCard(title: d.title, onOutsideTap: { app.dialog = nil }) {
            Choice(label: "发给", value: choices.first { $0.0 == sel }?.1 ?? "", choices: choices) { to = $0 }
            DialogField(text: $text, placeholder: d.hint, lines: 6)
            DialogButtons {
                DialogButton(label: "取消", color: p.sub) { app.dialog = nil }
                DialogButton(label: d.ok, enabled: !sel.isEmpty && (!d.required || !text.isBlank)) {
                    app.dialog = nil
                    let parts = sel.split(separator: "|", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
                    d.onOk(parts[0], parts.count > 1 ? parts[1] : "", text.trimmed)
                }
            }
        }
    }
}

struct AddProjectDialog: View {
    let onAdd: (String) -> Void
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var path = ""
    var body: some View {
        DialogCard(title: "添加项目", onOutsideTap: { app.dialog = nil }) {
            Remote(m: "project.suggest", conv: { ($0 as? [Any])?.compactMap { $0 as? JObj } }) { list, _, _ in
                VStack(alignment: .leading, spacing: 8) {
                    Text(list == nil ? "正在查找电脑上的项目…" : list!.isEmpty ? "输入电脑上 git 仓库的完整路径。" : "agent 最近工作过的仓库，点一下添加：").font(.system(size: 14)).foregroundColor(p.sub)
                    if let list, !list.isEmpty {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(items(list, "path")) { s in
                                    VStack(alignment: .leading, spacing: 1) {
                                        Text(s.o.str("name")).font(.system(size: 16)).foregroundColor(p.text)
                                        Text(s.id).font(.system(size: 12)).foregroundColor(p.sub).lineLimit(1).truncationMode(.head)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 8).contentShape(Rectangle())
                                    .onTapGesture { app.dialog = nil; onAdd(s.id) }
                                }
                            }
                        }
                        .frame(maxHeight: 260)
                    }
                }
            }
            DialogField(text: $path, placeholder: "或输入完整路径", autofocus: false)
            DialogButtons {
                DialogButton(label: "取消", color: p.sub) { app.dialog = nil }
                DialogButton(label: "添加", enabled: !path.isBlank) { app.dialog = nil; onAdd(path.trimmed) }
            }
        }
    }
}

/** Asks for one text (or, without `hint`, only for a yes). */
struct Ask { let title: String; var note = ""; var hint: String?; var initial = ""; var ok = "确定"; var danger = false; var required = true; let onOk: (String) -> Void }
struct AskDialog: View {
    let a: Ask
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p
    @State private var text = ""
    var body: some View {
        DialogCard(title: a.title, onOutsideTap: { app.dialog = nil }) {
            if !a.note.isBlank { Text(a.note).font(.system(size: 14)).foregroundColor(p.sub).lineSpacing(3).fixedSize(horizontal: false, vertical: true) }
            if let hint = a.hint { DialogField(text: $text, placeholder: hint, lines: 8) }
            DialogButtons {
                DialogButton(label: "取消", color: p.sub) { app.dialog = nil }
                DialogButton(label: a.ok, color: a.danger ? p.danger : p.brand, enabled: a.hint == nil || !a.required || !text.isBlank) { app.dialog = nil; a.onOk(text.trimmed) }
            }
        }
        .onAppear { text = a.initial }
    }
}
