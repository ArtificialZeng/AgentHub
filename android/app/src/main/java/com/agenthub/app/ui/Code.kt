package com.agenthub.app.ui

import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.Hub
import com.agenthub.app.RpcError
import com.agenthub.app.agentLabel
import com.agenthub.app.fmtSize
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

// Projects on the computer, their worktrees, and what was changed in them: read the diff, remark on lines, ship it.

@Composable
internal fun ProjectsPage(onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct()
    val rem = remote("worktrees", topics = listOf("worktrees", "projects", "runs")) { (it as? JSONArray).objects() }
    val list = rem.value
    var adding by remember { mutableStateOf(false) }
    var ask by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    val close = { ask = null }
    Page("代码", "项目和独立工作区", onBack, actions = { IconButton(onClick = { adding = true }) { Icon(Icons.Filled.Add, "添加项目", tint = p.text) } }) {
        if (list == null) { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        LazyColumn(Modifier.fillMaxSize()) {
            if (list.isEmpty()) item { Hint("还没有项目。添加电脑上的一个 git 仓库，agent 就能在各自独立的工作区里干活。"); Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { Btn("添加项目", primary = true) { adding = true } } }
            for (pr in list) {
                val pid = pr.str("id")
                item(key = pid) {
                    Row(Modifier.fillMaxWidth().padding(start = 18.dp, end = 4.dp, top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) { Text(pr.str("name"), color = p.text, fontSize = 17.sp, fontWeight = FontWeight.Bold); if (pr.str("error").isNotBlank()) Text(pr.str("error"), color = p.danger, fontSize = 13.sp) }
                        Menu(listOf(
                            "派一个任务" to { Nav.push(Work.NewTask(pid)) },
                            "新建工作区" to { ask = { AskDialog("新建工作区", "从 ${pr.str("base")} 开一个新分支，放在单独的文件夹里。", hint = "要做什么（用作名字）", ok = "新建", onClose = close) { act("worktree.create", "", "project" to pid, "title" to it) { r -> r?.str("id")?.let { id -> Nav.push(Work.Tree(id)) } } } } },
                            "改默认分支" to { ask = { AskDialog("默认从哪个分支开始", hint = "main", initial = pr.str("base"), ok = "保存", onClose = close) { act("project.update", "已保存", "id" to pid, "base" to it) } } },
                            "从列表移除" to { ask = { AskDialog("移除 ${pr.str("name")}？", "只是不再显示；仓库、工作区和分支都不会动。", ok = "移除", danger = true, onClose = close) { act("project.remove", "", "id" to pid) } } },
                        ))
                    }
                }
                items(pr.list("worktrees"), key = { it.str("id") }) { w ->
                    Column(Modifier.fillMaxWidth().background(p.surface).clickable { Nav.push(Work.Tree(w.str("id"))) }) {
                        Row(Modifier.padding(horizontal = 18.dp, vertical = 11.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(if (w.optBoolean("main")) "项目目录" else w.str("title"), color = p.text, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(w.str("branch"), color = p.sub, fontSize = 12.sp, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                val bits = listOf(if (w.optInt("dirty") > 0) "${w.optInt("dirty")} 处未提交" else "", if (w.optInt("ahead") > 0) "领先 ${w.optInt("ahead")}" else "", if (w.optInt("behind") > 0) "落后 ${w.optInt("behind")}" else "", w.optJSONObject("pr")?.let { "PR #${it.optInt("number")}" } ?: "", ago(w.optJSONObject("last")?.optLong("ts") ?: 0)).filter { it.isNotBlank() }
                                Text(bits.joinToString(" · "), color = p.sub, fontSize = 12.sp)
                            }
                            for (a in w.list("threads").map { it.str("agent") }.distinct().take(4)) { Spacer(Modifier.width(4.dp)); AgentAvatar(a, 24.dp) }
                        }
                        Box(Modifier.fillMaxWidth().padding(start = 18.dp).height(0.5.dp).background(p.divider))
                    }
                }
            }
            item { Spacer(Modifier.navigationBarsPadding().height(20.dp)) }
        }
    }
    if (adding) AddProjectDialog({ adding = false }) { path -> adding = false; act("project.add", "已添加", "path" to path) { Hub.refreshHome(); rem.reload() } }
    ask?.invoke()
}

@Composable
private fun AddProjectDialog(onClose: () -> Unit, onAdd: (String) -> Unit) {
    val p = LocalPalette.current
    var path by remember { mutableStateOf("") }
    val sug = remote("project.suggest") { (it as? JSONArray).objects() }
    AlertDialog(
        onDismissRequest = onClose, title = { Text("添加项目", fontSize = 18.sp) },
        text = {
            LazyColumn {
                item { Text(if (sug.value == null) "正在查找电脑上的项目…" else if (sug.value.isEmpty()) "输入电脑上 git 仓库的完整路径。" else "agent 最近工作过的仓库，点一下添加：", color = p.sub, fontSize = 14.sp) }
                items(sug.value ?: emptyList(), key = { it.str("path") }) { s -> Column(Modifier.fillMaxWidth().clickable { onAdd(s.str("path")) }.padding(vertical = 9.dp)) { Text(s.str("name"), color = p.text, fontSize = 16.sp); Text(s.str("path"), color = p.sub, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.StartEllipsis) } }
                item { OutlinedTextField(path, { path = it }, placeholder = { Text("或输入完整路径") }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) }
            }
        },
        confirmButton = { TextButton(enabled = path.isNotBlank(), onClick = { onAdd(path.trim()) }) { Text("添加") } }, dismissButton = { TextButton(onClick = onClose) { Text("取消", color = p.sub) } },
    )
}

/** One line on the screen of the review: a file's header, a hunk's header, a line of code, or a remark. */
private class DRow(val key: String, val type: Char, val file: String = "", val a: JSONObject? = null, val text: String = "")

@Composable
internal fun TreePage(id: String, onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct(); val ctx = LocalContext.current
    val rem = remote("review.status", json("id" to id), listOf("worktrees", "review", "runs"), id) { it as? JSONObject }
    val s = rem.value
    val threadsAll by Hub.threads.collectAsStateWithLifecycle()
    val home by Hub.home.collectAsStateWithLifecycle()
    var ask by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    val close = { ask = null }
    var tab by remember { mutableStateOf("diff") }
    val open = remember { mutableStateMapOf<String, Boolean>() }
    val diffs = remember { mutableStateMapOf<String, JSONObject>() }
    // fetched again when the agent in this worktree goes on working
    val busy = s?.list("threads")?.any { t -> threadsAll.any { it.agent == t.str("agent") && it.id == t.str("id") && it.running } } == true
    LaunchedEffect(busy) { if (s != null) rem.reload() }
    val files = s?.list("files") ?: emptyList(); val notes = s?.list("notes") ?: emptyList(); val unsent = notes.count { it.optLong("sent") == 0L }
    LaunchedEffect(s) {
        if (s == null) return@LaunchedEffect
        if (open.isEmpty()) files.take(3).forEach { open[it.str("p")] = true }
        for (f in files) if (open[f.str("p")] == true) launch { try { (Hub.rpc("review.file", json("id" to id, "file" to f.str("p"))) as? JSONObject)?.let { diffs[f.str("p")] = it } } catch (e: RpcError) {} }
    }
    val main = s?.optBoolean("main") == true; val branch = s?.str("branch") ?: ""
    fun chooseAgent(title: String, ok: String, hint: String?, required: Boolean, then: (String, String, String) -> Unit) { ask = { SendToDialog(title, ok, hint, required, s?.list("threads") ?: emptyList(), home?.list("agents")?.filter { it.optBoolean("folder") } ?: emptyList(), close, then) } }
    Page(s?.str("title") ?: "工作区", s?.let { it.str("project") + " · " + branch }, onBack, actions = {
        if (s != null) Menu(buildList {
            add("交代一件事" to { chooseAgent("在这个工作区里交代一件事", "发送", "要做什么", true) { a, t, x -> act("worktree.send", "", "id" to id, "agent" to a, "thread" to t, "text" to x) { r -> r?.str("threadId")?.takeIf { it.isNotBlank() }?.let { Nav.open("$a:$it") } } } })
            add("在这里打开终端" to { act("terminal.open", "", "wt" to id) { r -> r?.str("id")?.let { Nav.push(Work.Terminal(it)) } } })
            if (s.optInt("dirty") > 0) add("提交改动" to { ask = { AskDialog("提交全部改动", hint = "提交说明", initial = if (main) "" else s.str("title"), ok = "提交", onClose = close) { act("git.commit", "已提交", "id" to id, "message" to it) { rem.reload() } } } })
            if (s.optBoolean("remote")) add("推送" to { ask = { AskDialog("推送 $branch？", "分支会上传到远程仓库。", ok = "推送", onClose = close) { act("git.push", "已推送", "id" to id) { rem.reload() } } } })
            if (!main && s.optBoolean("remote") && s.optJSONObject("pr") == null) add("建 PR" to { ask = { AskDialog("推送并在 GitHub 上建 PR", hint = "标题", initial = s.str("title"), ok = "创建", onClose = close) { act("git.pr", "PR 已创建", "wt" to id, "title" to it) { rem.reload() } } } })
            s.optJSONObject("pr")?.let { pr -> add("PR #${pr.optInt("number")} 状态" to { act.run { val o = (Hub.rpc("git.prstatus", json("id" to id)) as? JSONObject)?.optJSONObject("pr"); val c = o?.list("checks") ?: emptyList(); act.tell(if (o == null) "没有找到 PR" else "PR #${o.optInt("number")} ${o.str("state")}" + if (c.isEmpty()) "" else " · 检查 ${c.count { it.str("st") == "success" }}/${c.size} 通过") } }); if (pr.str("url").startsWith("https://")) add("在浏览器里打开 PR" to { try { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(pr.str("url")))) } catch (e: Exception) { act.tell("没有可用的浏览器") } }) }
            if (!main) add("合并到 ${s.str("base")}" to { ask = { AskDialog("合并到 ${s.str("base")}？", "没提交的改动会先提交。有冲突时不会合并，什么都不变。", ok = "合并", onClose = close) { act.run { val o = Hub.rpc("worktree.merge", json("id" to id), 120000) as? JSONObject; act.tell(if (o?.optBoolean("already") == true) "${o.str("into")} 里已经有这些改动" else "已合并到 ${o?.str("into")}") } } } })
            if (s.optBoolean("mine")) add("删除工作区" to { ask = { AskDialog("删除这个工作区？", "文件夹会删除；没合并的分支会保留。里面正在进行的对话会先停止。", ok = "删除", danger = true, onClose = close) {
                act.run {
                    try { val o = Hub.rpc("worktree.remove", json("id" to id), 60000) as? JSONObject; act.tell(o?.str("branchKept")?.takeIf { it.isNotBlank() }?.let { "已删除，分支 $it 保留" } ?: "已删除"); onBack() }
                    catch (e: RpcError) { if (e.message?.contains("没有提交") != true) throw e; ask = { AskDialog("还有没提交的改动", "${e.message}\n\n仍然删除的话，这些改动会丢失，无法恢复。", ok = "丢弃并删除", danger = true, onClose = close) { act("worktree.remove", "已删除", "id" to id, "force" to true) { onBack() } } } }
                }
            } } })
        })
    }) {
        if (s == null) { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        val cmds = remember { mutableStateOf<List<JSONObject>>(emptyList()) }
        LaunchedEffect(Unit) { try { cmds.value = (Hub.rpc("projects") as? JSONArray).objects().firstOrNull { it.str("id") == s.str("projectId") }?.list("commands") ?: emptyList() } catch (e: RpcError) {} }
        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp)) {
            Seg(listOf("diff" to "改动 ${s.optInt("total")}", "notes" to "批注 ${notes.size}", "commits" to "提交 ${s.list("commits").size}", "more" to "文件"), tab) { if (it == "more") Nav.push(Work.Files(id)) else tab = it }
            Row(Modifier.fillMaxWidth().padding(top = 8.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (unsent > 0) Btn("把 $unsent 条批注发给 agent", primary = true, enabled = !act.busy) { chooseAgent("把 $unsent 条批注发给谁？", "发送", "补充说明（可以不填）", false) { a, t, x -> act("note.send", "已发送", "wt" to id, "agent" to a, "thread" to t, "note" to x) { rem.reload() } } }
                Stat(json("files" to files.size, "add" to files.sumOf { it.optInt("add") }, "del" to files.sumOf { it.optInt("del") }))
                if (busy) Text("agent 正在这里工作", color = p.amber, fontSize = 13.sp)
                for (t in s.list("threads").take(4)) Btn("${agentLabel(t.str("agent"))} 的对话") { Nav.open("${t.str("agent")}:${t.str("id")}") }
                for (c in cmds.value) Btn("▶ ${c.str("name")}") { act("terminal.open", "", "wt" to id, "cmd" to c.str("cmd"), "title" to c.str("name")) { r -> r?.str("id")?.let { Nav.push(Work.Terminal(it)) } } }
            }
        }
        val add = if (p.dark) Color(0xFF14301F) else Color(0xFFE3F6E8); val del = if (p.dark) Color(0xFF3A1D1F) else Color(0xFFFDEAEA)
        when (tab) {
            "diff" -> {
                val rows = ArrayList<DRow>()
                for (f in files) {
                    val name = f.str("p"); rows.add(DRow("f$name", 'f', name, f)); if (open[name] != true) continue
                    val d = diffs[name]; if (d == null) { rows.add(DRow("w$name", 'm', name, text = "正在读取…")); continue }
                    if (d.optBoolean("binary")) { rows.add(DRow("b$name", 'm', name, text = "二进制文件")); continue }
                    d.list("hunks").forEachIndexed { hi, h ->
                        rows.add(DRow("h$name$hi", 'h', name, text = h.str("h")))
                        h.list("lines").forEachIndexed { li, l ->
                            rows.add(DRow("l$name$hi.$li", 'l', name, l)); val old = l.str("t") == "-"; val n = if (old) l.optInt("o") else l.optInt("n")
                            for (x in notes) if (x.str("file") == name && x.optInt("line") == n && (x.str("side") == "old") == old) rows.add(DRow("n${x.str("id")}", 'n', name, x))
                        }
                    }
                    if (d.optBoolean("cut")) rows.add(DRow("c$name", 'm', name, text = "文件太长，只显示前面一部分"))
                }
                if (rows.isEmpty()) Hint("没有改动")
                LazyColumn(Modifier.fillMaxSize()) {
                    items(rows, key = { it.key }, contentType = { it.type }) { r ->
                        when (r.type) {
                            'f' -> Row(Modifier.padding(top = 8.dp).fillMaxWidth().background(p.chip).clickable {
                                val now = open[r.file] != true; open[r.file] = now
                                if (now && diffs[r.file] == null) act.run { (Hub.rpc("review.file", json("id" to id, "file" to r.file)) as? JSONObject)?.let { diffs[r.file] = it } }
                            }.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                                val st = r.a!!.str("s")
                                Text(when (st) { "A", "?" -> "新"; "D" -> "删"; "R" -> "移"; else -> "改" }, color = p.sub, fontSize = 12.sp); Spacer(Modifier.width(8.dp))
                                Text(r.file, color = p.text, fontSize = 13.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.StartEllipsis, modifier = Modifier.weight(1f))
                                Text("+${r.a.optInt("add")} ", color = p.brand, fontSize = 12.sp); Text("−${r.a.optInt("del")}", color = p.danger, fontSize = 12.sp)
                            }
                            'h' -> Text(r.text.ifBlank { "···" }, color = p.sub, fontSize = 11.sp, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.fillMaxWidth().background(p.codeBg).padding(horizontal = 12.dp, vertical = 4.dp))
                            'm' -> Text(r.text, color = p.sub, fontSize = 13.sp, modifier = Modifier.fillMaxWidth().background(p.surface).padding(12.dp))
                            'n' -> NoteRow(r.a!!) { act("note.del", "", "id" to r.a.str("id")) { rem.reload() } }
                            else -> {
                                val l = r.a!!; val t = l.str("t"); val n = if (t == "-") l.optInt("o") else l.optInt("n")
                                Row(Modifier.fillMaxWidth().background(if (t == "+") add else if (t == "-") del else p.surface).clickable {
                                    ask = { AskDialog("${r.file.substringAfterLast('/')} 第 $n 行", l.str("x").trim().take(200), hint = "要它改什么？", ok = "添加批注", onClose = close) { act("note.add", "", "wt" to id, "file" to r.file, "line" to n, "side" to (if (t == "-") "old" else "new"), "code" to l.str("x"), "text" to it) { rem.reload() } } }
                                }) {
                                    Text("$n", color = p.faint, fontSize = 10.sp, lineHeight = 17.sp, fontFamily = FontFamily.Monospace, textAlign = TextAlign.End, modifier = Modifier.width(34.dp).padding(end = 4.dp))
                                    Text(t, color = p.sub, fontSize = 12.sp, lineHeight = 17.sp, fontFamily = FontFamily.Monospace, modifier = Modifier.width(12.dp))
                                    Text(l.str("x").replace("\t", "  ").ifEmpty { " " }, color = p.text, fontSize = 12.sp, lineHeight = 17.sp, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f).padding(end = 6.dp))
                                }
                            }
                        }
                    }
                    item { Text("点任意一行写批注，攒在一起发给 agent。", color = p.faint, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().navigationBarsPadding().padding(16.dp)) }
                }
            }
            "notes" -> LazyColumn(Modifier.fillMaxSize()) { if (notes.isEmpty()) item { Hint("在改动里点任意一行就能写批注") }; items(notes, key = { it.str("id") }) { n -> NoteRow(n, true) { act("note.del", "", "id" to n.str("id")) { rem.reload() } } } }
            else -> LazyColumn(Modifier.fillMaxSize()) {
                if (s.list("commits").isEmpty()) item { Hint("还没有提交") }
                items(s.list("commits"), key = { it.str("h") }) { c -> Column(Modifier.fillMaxWidth().background(p.surface).padding(horizontal = 18.dp, vertical = 10.dp)) { Text(c.str("x"), color = p.text, fontSize = 15.sp); Text("${c.str("h")} · ${ago(c.optLong("ts"))}", color = p.sub, fontSize = 12.sp, fontFamily = FontFamily.Monospace) } }
            }
        }
    }
    ask?.invoke()
}

@Composable
private fun NoteRow(n: JSONObject, where: Boolean = false, onDelete: () -> Unit) {
    val p = LocalPalette.current; val sent = n.optLong("sent") > 0
    Row(Modifier.fillMaxWidth().background(p.amberBg).padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            if (where || sent) Text(listOf(if (where) "${n.str("file")}:${n.optInt("line")}" else "", if (sent) "已发送" else "").filter { it.isNotBlank() }.joinToString(" · "), color = p.amber, fontSize = 11.sp)
            Text(n.str("text"), color = p.text, fontSize = 14.sp, lineHeight = 20.sp)
        }
        Text("删除", color = p.sub, fontSize = 13.sp, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = onDelete).padding(10.dp))
    }
}

/** Pick who gets something: a conversation that already works in the worktree, or a new one with any agent. */
@Composable
private fun SendToDialog(title: String, ok: String, hint: String?, required: Boolean, threads: List<JSONObject>, agents: List<JSONObject>, onClose: () -> Unit, onOk: (String, String, String) -> Unit) {
    val p = LocalPalette.current
    val choices = threads.map { "${it.str("agent")}|${it.str("id")}" to "${agentLabel(it.str("agent"))} · 接着聊" } + agents.map { "${it.str("id")}|" to "${it.str("label")} · 新对话" }
    var to by remember { mutableStateOf(choices.firstOrNull()?.first ?: "") }
    var text by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onClose, title = { Text(title, fontSize = 18.sp) },
        text = { Column { Picker("发给", choices.firstOrNull { it.first == to }?.second ?: "", choices, to) { to = it }; if (hint != null) { Spacer(Modifier.height(10.dp)); OutlinedTextField(text, { text = it }, placeholder = { Text(hint) }, maxLines = 8, modifier = Modifier.fillMaxWidth()) } } },
        confirmButton = { TextButton(enabled = to.isNotBlank() && (!required || text.isNotBlank()), onClick = { onClose(); onOk(to.substringBefore('|'), to.substringAfter('|'), text.trim()) }) { Text(ok, color = p.brand) } },
        dismissButton = { TextButton(onClick = onClose) { Text("取消", color = p.sub) } },
    )
}

// ---------------------------------------------------------------- files
@Composable
internal fun FilesPage(id: String, path: String, onBack: () -> Unit) {
    val p = LocalPalette.current
    val rem = remote("files.ls", json("id" to id, "path" to path), key = "$id/$path") { it as? JSONObject }
    Page(path.substringAfterLast('/').ifBlank { "文件" }, path.ifBlank { null }, onBack) {
        val list = rem.value?.list("items") ?: run { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        LazyColumn(Modifier.fillMaxSize()) {
            items(list, key = { it.str("p") }) { f ->
                val dir = f.optBoolean("dir")
                Column(Modifier.fillMaxWidth().background(p.surface).clickable { Nav.push(if (dir) Work.Files(id, f.str("p")) else Work.FileView(id, f.str("p"))) }) {
                    Row(Modifier.padding(horizontal = 18.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(if (dir) "📁" else "📄", fontSize = 16.sp); Spacer(Modifier.width(12.dp))
                        Text(f.str("name"), color = if (f.optBoolean("ign")) p.faint else p.text, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        if (!dir) Text(fmtSize(f.optLong("size")), color = p.faint, fontSize = 12.sp)
                    }
                    Box(Modifier.fillMaxWidth().padding(start = 48.dp).height(0.5.dp).background(p.divider))
                }
            }
            item { Spacer(Modifier.navigationBarsPadding().height(20.dp)) }
        }
    }
}

@Composable
internal fun FileViewPage(id: String, path: String, onBack: () -> Unit) {
    val p = LocalPalette.current
    val rem = remote("files.read", json("id" to id, "path" to path), key = "$id/$path") { it as? JSONObject }
    Page(path.substringAfterLast('/'), path, onBack) {
        val f = rem.value ?: run { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        when (f.str("kind")) {
            "image" -> { val bmp = remember(f) { try { Base64.decode(f.str("data"), Base64.DEFAULT).let { BitmapFactory.decodeByteArray(it, 0, it.size) }?.asImageBitmap() } catch (e: Exception) { null } }; if (bmp != null) Image(bmp, path, Modifier.fillMaxWidth().padding(12.dp)) else Hint("图片打不开") }
            "text" -> {
                val lines = remember(f) { f.str("text").split('\n') }
                SelectionContainer { LazyColumn(Modifier.fillMaxSize().background(p.surface)) {
                    itemsIndexed(lines) { i, l -> Row { Text("${i + 1}", color = p.faint, fontSize = 10.sp, lineHeight = 17.sp, fontFamily = FontFamily.Monospace, textAlign = TextAlign.End, modifier = Modifier.width(38.dp).padding(end = 6.dp)); Text(l.replace("\t", "  ").ifEmpty { " " }, color = p.text, fontSize = 12.sp, lineHeight = 17.sp, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f)) } }
                    item { Text(if (f.optBoolean("cut")) "只显示前 300 KB" else "", color = p.sub, fontSize = 12.sp, modifier = Modifier.navigationBarsPadding().padding(16.dp)) }
                } }
            }
            else -> Hint("二进制文件，不能预览（${fmtSize(f.optLong("size"))}）")
        }
    }
}
