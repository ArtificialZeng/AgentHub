package com.agenthub.app.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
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
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

// The workbench: tasks for agents, what they changed, terminals, schedules. All of it lives on the computer; these
// screens call its methods (src/workbench/index.ts) through the relay and are redrawn when it says something changed.

/** A page of the workbench. */
sealed interface Work {
    data class NewTask(val project: String = "") : Work
    data class Run(val id: String) : Work
    data object Projects : Work
    data class Tree(val id: String) : Work
    data class Files(val id: String, val path: String = "") : Work
    data class FileView(val id: String, val path: String) : Work
    data object Terminals : Work
    data class Terminal(val id: String) : Work
    data object Autos : Work
    data object Usage : Work
}

@Composable
fun WorkPage(w: Work, onBack: () -> Unit) {
    when (w) {
        is Work.NewTask -> NewTaskPage(w.project, onBack)
        is Work.Run -> RunPage(w.id, onBack)
        is Work.Projects -> ProjectsPage(onBack)
        is Work.Tree -> TreePage(w.id, onBack)
        is Work.Files -> FilesPage(w.id, w.path, onBack)
        is Work.FileView -> FileViewPage(w.id, w.path, onBack)
        is Work.Terminals -> TerminalsPage(onBack)
        is Work.Terminal -> TerminalPage(w.id, onBack)
        is Work.Autos -> AutosPage(onBack)
        is Work.Usage -> UsagePage(onBack)
    }
}

// ---------------------------------------------------------------- JSON without a class for every shape
fun JSONObject.str(k: String): String = if (isNull(k)) "" else optString(k)
fun JSONObject.list(k: String): List<JSONObject> = optJSONArray(k).objects()
fun JSONObject.strings(k: String): List<String> = optJSONArray(k)?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
fun json(vararg p: Pair<String, Any?>) = JSONObject().apply { for ((k, v) in p) if (v != null) put(k, if (v is List<*>) JSONArray(v) else v) }

/** Runs a method when a button is pressed: one at a time, with the outcome as a short message on screen. */
class Act(private val launch: (suspend () -> Unit) -> Unit, private val say: (String) -> Unit) {
    var busy by mutableStateOf(false)
        private set
    fun run(done: String = "", block: suspend () -> Unit) {
        if (busy) return
        busy = true
        launch { try { block(); if (done.isNotEmpty()) say(done) } catch (e: RpcError) { say(e.message ?: "没有成功") } finally { busy = false } }
    }
    operator fun invoke(m: String, done: String = "", vararg p: Pair<String, Any?>, then: (JSONObject?) -> Unit = {}) = run(done) { then(Hub.rpc(m, json(*p), 90000) as? JSONObject) }
    fun tell(text: String) = say(text)
}
@Composable
fun rememberAct(): Act {
    val scope = rememberCoroutineScope(); val ctx = LocalContext.current
    return remember { Act({ b -> scope.launch { b() } }, { Toast.makeText(ctx, it, if (it.length > 20) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show() }) }
}

/** What a method returns, fetched again whenever one of `topics` changes on the computer (and when `key` does). */
class Remote<T>(val value: T?, val error: String, val reload: () -> Unit)
@Composable
fun <T> remote(m: String, p: JSONObject = JSONObject(), topics: List<String> = emptyList(), key: Any? = null, conv: (Any?) -> T?): Remote<T> {
    val rev by Hub.wbRev.collectAsStateWithLifecycle()
    val online by Hub.hubOnline.collectAsStateWithLifecycle()
    var value by remember(m, key) { mutableStateOf<T?>(null) }
    var error by remember(m, key) { mutableStateOf("") }
    var again by remember { mutableStateOf(0) }
    LaunchedEffect(m, key, again, online, topics.map { rev[it] ?: 0 }) {
        try { value = conv(Hub.rpc(m, p)); error = "" } catch (e: RpcError) { error = e.message ?: "没有成功" }
    }
    return Remote(value, error) { again++ }
}

// ---------------------------------------------------------------- pieces used by all pages
@Composable
fun Card(modifier: Modifier = Modifier, highlight: Boolean = false, color: Color = LocalPalette.current.surface, onClick: (() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    val p = LocalPalette.current; val shape = RoundedCornerShape(12.dp)
    Column(
        modifier.fillMaxWidth().clip(shape).background(color).then(if (highlight) Modifier.border(1.5.dp, p.brand, shape) else Modifier)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier).padding(horizontal = 14.dp, vertical = 12.dp),
        content = content,
    )
}
@Composable
fun Btn(text: String, primary: Boolean = false, danger: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val p = LocalPalette.current
    val fg = if (!enabled) p.faint else if (primary) p.onBrand else if (danger) p.danger else p.text
    Box(Modifier.heightIn(min = 40.dp).clip(RoundedCornerShape(20.dp)).background(if (primary && enabled) p.brand else p.chip).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 16.dp, vertical = 9.dp), contentAlignment = Alignment.Center) {
        Text(text, color = fg, fontSize = 14.sp, fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Medium, maxLines = 1)
    }
}
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun Buttons(content: @Composable () -> Unit) { FlowRow(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { content() } }

@Composable
fun Seg(items: List<Pair<String, String>>, on: String, onPick: (String) -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.chip).padding(3.dp)) {
        for ((k, v) in items) Box(Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).background(if (k == on) p.surface else Color.Transparent).clickable { onPick(k) }.padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
            Text(v, color = if (k == on) p.text else p.sub, fontSize = 14.sp, fontWeight = if (k == on) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1)
        }
    }
}

/** A multi-line text field that looks like the rest of the app. */
@Composable
fun Field(value: String, hint: String, lines: Int = 1, mono: Boolean = false, onChange: (String) -> Unit) {
    val p = LocalPalette.current
    BasicTextField(
        value, onChange, textStyle = TextStyle(color = p.text, fontSize = 15.sp, lineHeight = 21.sp, fontFamily = if (mono) FontFamily.Monospace else null), cursorBrush = SolidColor(p.brand), singleLine = lines == 1,
        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.surface).heightIn(min = (24 + lines * 21).dp).padding(12.dp),
        decorationBox = { inner -> Box { if (value.isEmpty()) Text(hint, color = p.faint, fontSize = 15.sp, lineHeight = 21.sp); inner() } },
    )
}

/** Asks for one text (or, without `hint`, only for a yes). */
@Composable
fun AskDialog(title: String, note: String = "", hint: String? = null, initial: String = "", ok: String = "确定", danger: Boolean = false, required: Boolean = true, onClose: () -> Unit, onOk: (String) -> Unit) {
    val p = LocalPalette.current
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onClose, title = { Text(title, fontSize = 18.sp) },
        text = { Column { if (note.isNotBlank()) Text(note, color = p.sub, fontSize = 14.sp, lineHeight = 20.sp); if (hint != null) { if (note.isNotBlank()) Spacer(Modifier.height(10.dp)); OutlinedTextField(text, { text = it }, placeholder = { Text(hint) }, modifier = Modifier.fillMaxWidth(), maxLines = 10) } } },
        confirmButton = { TextButton(enabled = hint == null || !required || text.isNotBlank(), onClick = { onClose(); onOk(text.trim()) }) { Text(ok, color = if (danger) p.danger else p.brand, fontWeight = FontWeight.SemiBold) } },
        dismissButton = { TextButton(onClick = onClose) { Text("取消", color = p.sub) } },
    )
}

@Composable
fun Menu(items: List<Pair<String, () -> Unit>>) {
    var open by remember { mutableStateOf(false) }
    if (items.isNotEmpty()) Box {
        IconButton(onClick = { open = true }) { Icon(Icons.Filled.MoreVert, "更多", tint = LocalPalette.current.text) }
        DropdownMenu(open, { open = false }) { for ((label, f) in items) DropdownMenuItem(text = { Text(label) }, onClick = { open = false; f() }) }
    }
}

@Composable
fun Page(title: String, subtitle: String? = null, onBack: (() -> Unit)?, actions: @Composable RowScope.() -> Unit = {}, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().background(LocalPalette.current.bg).imePadding()) { TopBar(title, subtitle, onBack = onBack, actions = actions); content() }
}
@Composable
fun Hint(text: String, modifier: Modifier = Modifier) { Text(text, color = LocalPalette.current.sub, fontSize = 14.sp, lineHeight = 21.sp, textAlign = TextAlign.Center, modifier = modifier.fillMaxWidth().padding(horizontal = 32.dp, vertical = 28.dp)) }

private val STATES = mapOf("pending" to "等待", "running" to "进行中", "completed" to "完成", "failed" to "失败", "blocked" to "被挡住", "cancelled" to "已取消", "planning" to "正在拆解", "review" to "等你确认")
private val ICONS = mapOf("pending" to "○", "running" to "◐", "completed" to "✓", "failed" to "✗", "blocked" to "⏸", "cancelled" to "–", "planning" to "◐", "review" to "!")
private val KINDS = mapOf("single" to "单个任务", "race" to "竞赛", "plan" to "计划")
@Composable
fun StateText(s: String) {
    val p = LocalPalette.current
    val c = when (s) { "completed" -> p.brand; "failed", "blocked" -> p.danger; "running", "planning", "review" -> p.amber; else -> p.sub }
    Text("${ICONS[s] ?: ""} ${STATES[s] ?: s}", color = c, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
}
@Composable
fun Stat(o: JSONObject?) {
    val p = LocalPalette.current; if (o == null) return
    Row { Text("${o.optInt("files")} 个文件  ", color = p.sub, fontSize = 13.sp); Text("+${o.optInt("add")} ", color = p.brand, fontSize = 13.sp); Text("−${o.optInt("del")}", color = p.danger, fontSize = 13.sp) }
}

/** Questions and plans that wait for the human (number on the tab). */
@Composable
fun workWaiting(): Int { val h by Hub.home.collectAsStateWithLifecycle(); return remember(h) { (h?.list("gates")?.size ?: 0) + (h?.list("runs")?.count { it.str("state") == "review" } ?: 0) } }

// ---------------------------------------------------------------- the tab
@Composable
fun WorkScreen() {
    val p = LocalPalette.current
    val home by Hub.home.collectAsStateWithLifecycle()
    val has by Hub.workbench.collectAsStateWithLifecycle()
    val name by Hub.hubName.collectAsStateWithLifecycle()
    LaunchedEffect(Unit) { Hub.refreshHome() }
    Page("工作台", name.ifBlank { null }, null, actions = { if (home != null) IconButton(onClick = { Nav.push(Work.NewTask()) }) { Icon(Icons.Filled.Add, "新任务", tint = p.text) } }) {
        val h = home
        if (h == null || !has) { Hint(if (!has) "工作台需要电脑上的 AgentHub 1.0 或更新的版本。\n\n连上之后，可以在这里派任务给多个 agent、看它们改了什么、在手机上用电脑的终端。" else "正在读取…"); return@Page }
        val gates = h.list("gates"); val runs = h.list("runs")
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item { Spacer(Modifier.height(4.dp)) }
            items(gates, key = { "g" + it.str("id") }) { GateCard(it) }
            item {
                val off = h.str("terminal")
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Entry("代码", if (h.list("projects").isEmpty()) "添加项目" else "${h.list("projects").size} 个项目", Modifier.weight(1f)) { Nav.push(Work.Projects) }
                    Entry("终端", when (off) { "on" -> "可用"; "off" -> "未开启"; else -> "不可用" }, Modifier.weight(1f)) { Nav.push(Work.Terminals) }
                    Entry("自动化", "${h.optInt("automations")} 个", Modifier.weight(1f)) { Nav.push(Work.Autos) }
                    Entry("用量", "近 14 天", Modifier.weight(1f)) { Nav.push(Work.Usage) }
                }
            }
            item {
                Row(Modifier.fillMaxWidth().padding(top = 8.dp, start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("任务", color = p.sub, fontSize = 13.sp, modifier = Modifier.weight(1f))
                    Text("新任务", color = p.brand, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { Nav.push(Work.NewTask()) }.padding(8.dp))
                }
            }
            if (runs.isEmpty()) item { Hint("还没有任务。\n让一个 agent 在独立的工作区里干活，或者让几个 agent 同时做同一件事，你来挑最好的一份。") }
            items(runs, key = { it.str("id") }) { r -> RunCard(r) }
            item { Spacer(Modifier.height(20.dp)) }
        }
    }
}
@Composable
private fun Entry(title: String, sub: String, modifier: Modifier, onClick: () -> Unit) {
    val p = LocalPalette.current
    Column(modifier.clip(RoundedCornerShape(12.dp)).background(p.surface).clickable(onClick = onClick).padding(vertical = 13.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(title, color = p.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold); Spacer(Modifier.height(2.dp)); Text(sub, color = p.sub, fontSize = 11.sp, maxLines = 1)
    }
}
@Composable
private fun RunCard(r: JSONObject) {
    val p = LocalPalette.current; val tasks = r.list("tasks")
    Card(onClick = { Nav.push(Work.Run(r.str("id"))) }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(r.str("title"), color = p.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Spacer(Modifier.width(8.dp)); Text(ago(r.optLong("at")), color = p.faint, fontSize = 12.sp)
        }
        Spacer(Modifier.height(7.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            StateText(r.str("state")); Spacer(Modifier.width(8.dp))
            Text(listOf(KINDS[r.str("kind")] ?: "", r.str("projectName"), if (tasks.size > 1) "${tasks.count { it.str("state") == "completed" }}/${tasks.size}" else "").filter { it.isNotBlank() }.joinToString(" · "), color = p.sub, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            for (a in tasks.map { it.str("agent") }.distinct().take(5)) { Spacer(Modifier.width(4.dp)); AgentAvatar(a, 22.dp) }
        }
    }
}
@Composable
fun GateCard(g: JSONObject) {
    val p = LocalPalette.current; val act = rememberAct(); var own by remember { mutableStateOf(false) }
    fun answer(a: String) = act("gate.answer", "已回答", "id" to g.str("id"), "answer" to a)
    Card(color = p.amberBg) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            AgentAvatar(g.str("agent"), 24.dp); Spacer(Modifier.width(8.dp))
            Text("${agentLabel(g.str("agent"))} 在等你决定", color = p.amber, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f)); Text(ago(g.optLong("at")), color = p.amber, fontSize = 12.sp)
        }
        if (g.str("task").isNotBlank()) Text(g.str("task"), color = p.amber, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
        Text(g.str("q"), color = p.text, fontSize = 16.sp, lineHeight = 23.sp, modifier = Modifier.padding(top = 6.dp))
        Buttons { for (o in g.strings("options")) Btn(o, enabled = !act.busy) { answer(o) }; Btn("自己写…", enabled = !act.busy) { own = true }; if (g.str("thread").isNotBlank()) Btn("看对话") { Nav.open("${g.str("agent")}:${g.str("thread")}") } }
    }
    if (own) AskDialog("你的回答", hint = "写给 ${agentLabel(g.str("agent"))}", ok = "发送", onClose = { own = false }) { answer(it) }
}

// ---------------------------------------------------------------- new task
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AgentPicker(agents: List<JSONObject>, picked: List<String>, onToggle: (String) -> Unit) {
    val p = LocalPalette.current
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (a in agents) {
            val id = a.str("id"); val on = id in picked; val shape = RoundedCornerShape(20.dp)
            Row(Modifier.clip(shape).background(p.surface).border(1.5.dp, if (on) p.brand else Color.Transparent, shape).clickable { onToggle(id) }.padding(start = 6.dp, end = 13.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                AgentAvatar(id, 26.dp); Spacer(Modifier.width(7.dp)); Text(agentLabel(id), color = p.text, fontSize = 14.sp, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal)
            }
        }
    }
}
@Composable
private fun NewTaskPage(given: String, onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct()
    val home by Hub.home.collectAsStateWithLifecycle()
    val projects = home?.list("projects") ?: emptyList()
    var kind by rememberSaveable { mutableStateOf("single") }
    var goal by rememberSaveable { mutableStateOf("") }
    var project by rememberSaveable { mutableStateOf(given.ifBlank { projects.firstOrNull()?.str("id") ?: "" }) }
    var picked by rememberSaveable { mutableStateOf(listOf<String>()) }
    val can = (home?.list("agents") ?: emptyList()).filter { project.isBlank() && kind != "plan" || it.optBoolean("folder") }
    val sel = picked.filter { id -> can.any { it.str("id") == id } }.let { if (kind == "single") it.take(1) else it }
    Page("新任务", null, onBack) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp).navigationBarsPadding(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Seg(listOf("single" to "单个", "race" to "竞赛", "plan" to "先出计划"), kind) { kind = it }
            Text(when (kind) { "race" -> "几个 agent 各自在自己的工作区里做同一件事，互不影响，你比较后采用最好的一份。"; "plan" -> "第一个选中的 agent 先看代码、把目标拆成几步，你确认后再由选中的 agent 分工并行。"; else -> "一个 agent 在独立的工作区里完成，不影响电脑上正在用的目录。" }, color = p.sub, fontSize = 13.sp, lineHeight = 19.sp)
            Field(goal, "要做什么？写清目标、涉及的文件、怎样算完成", lines = 6) { goal = it }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { Picker("项目", projects.firstOrNull { it.str("id") == project }?.str("name") ?: "不关联（只对话）", (if (kind == "plan") emptyList() else listOf("" to "不关联（只对话）")) + projects.map { it.str("id") to it.str("name") }, project) { project = it } }
                Text("添加项目", color = p.brand, fontSize = 14.sp, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { Nav.push(Work.Projects) }.padding(8.dp))
            }
            Text(if (kind == "single") "交给" else "交给（可多选，按点选顺序）", color = p.sub, fontSize = 13.sp)
            AgentPicker(can, sel) { id -> picked = if (kind == "single") listOf(id) else if (id in sel) sel - id else sel + id }
            val ready = goal.isNotBlank() && sel.isNotEmpty() && (kind != "race" || sel.size > 1) && (kind != "plan" || project.isNotBlank())
            Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(if (ready && !act.busy) p.brand else p.chip).clickable(enabled = ready && !act.busy) {
                act("run.create", "", "kind" to kind, "goal" to goal.trim(), "project" to project, "agents" to sel) { r -> Hub.refreshHome(); r?.str("id")?.let { Nav.replace(Work.Run(it)) } }
            }.padding(vertical = 14.dp), contentAlignment = Alignment.Center) { Text(if (act.busy) "正在开始…" else if (kind == "race" && sel.size < 2) "至少选两个 agent" else "开始", color = if (ready && !act.busy) p.onBrand else p.faint, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) }
        }
    }
}

// ---------------------------------------------------------------- one task (or race, or plan)
@Composable
private fun RunPage(id: String, onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct()
    val home by Hub.home.collectAsStateWithLifecycle()
    val rem = remote("run.get", json("id" to id), listOf("runs", "gates"), id) { it as? JSONObject }
    val r = rem.value
    var ask by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    val close = { ask = null }
    val tasks = r?.list("tasks") ?: emptyList(); val state = r?.str("state") ?: ""; val kind = r?.str("kind") ?: ""
    val live = state in setOf("running", "planning", "review")
    Page(r?.str("title") ?: "任务", r?.let { listOf(KINDS[kind] ?: "", it.str("projectName"), ago(it.optLong("at"))).filter { x -> x.isNotBlank() }.joinToString(" · ") }, onBack, actions = {
        if (r != null) Menu(if (live) listOf("停止整个任务" to { ask = { AskDialog("停止整个任务？", "正在工作的 agent 会被中断，已经做的改动保留在工作区里。", ok = "停止", danger = true, onClose = close) { act("run.stop", "已停止", "id" to id) } } })
        else listOf("删除记录" to { ask = { AskDialog("从列表里删除这个任务？", "只删除记录；工作区、分支和对话都保留。", ok = "删除", danger = true, onClose = close) { act("run.remove", "", "id" to id) { Hub.refreshHome(); onBack() } } } }))
    }) {
        if (r == null) { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        val pick = r.optJSONObject("judge")?.str("pick") ?: ""; val byId = tasks.associateBy { it.str("id") }
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item { Spacer(Modifier.height(4.dp)) }
            for (g in home?.list("gates")?.filter { it.str("runId") == id } ?: emptyList()) item(key = "g" + g.str("id")) { GateCard(g) }
            item {
                Card {
                    StateText(state)
                    if (r.str("error").isNotBlank()) Text(r.str("error"), color = p.danger, fontSize = 14.sp, modifier = Modifier.padding(top = 6.dp))
                    var open by remember { mutableStateOf(tasks.size < 2) }
                    val text = r.str("goal")
                    Text(plainText(text, oneLine = false), color = p.text, fontSize = 15.sp, lineHeight = 22.sp, maxLines = if (open) Int.MAX_VALUE else 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 6.dp).clickable { open = !open })
                    val pl = r.optJSONObject("planner")
                    if (state == "planning" && pl != null) { Text("${agentLabel(pl.str("agent"))} 正在看代码并拆解任务…", color = p.sub, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp)); if (pl.str("thread").isNotBlank()) Buttons { Btn("看它在做什么") { Nav.open("${pl.str("agent")}:${pl.str("thread")}") } } }
                    if (state == "review") { Text("计划拆成了 ${tasks.size} 步。没有依赖关系的会同时进行，确认后才开始。", color = p.sub, fontSize = 13.sp, lineHeight = 19.sp, modifier = Modifier.padding(top = 8.dp)); Buttons { Btn("确认，开始执行", primary = true, enabled = !act.busy) { act("run.approve", "开始执行", "id" to id) } } }
                }
            }
            r.optJSONObject("judge")?.let { j -> item {
                Card {
                    Text("${agentLabel(j.str("agent"))} 的评审", color = p.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    when (j.str("state")) { "running" -> Text("正在比较几个版本…", color = p.sub, fontSize = 14.sp); "failed" -> Text("评审没有完成", color = p.danger, fontSize = 14.sp) }
                    if (j.str("text").isNotBlank()) MarkdownText(j.str("text"), p.text, Modifier.padding(top = 6.dp))
                }
            } }
            items(tasks, key = { it.str("id") }) { t ->
                val tid = t.str("id"); val st = t.str("state"); val wt = t.str("wt"); val agent = t.str("agent")
                Card(highlight = pick == tid || r.str("winner") == tid) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        AgentAvatar(agent, 34.dp); Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(if (kind == "race") agentLabel(agent) else (if (kind == "plan") "${t.optInt("n")}. " else "") + t.str("title"), color = p.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            val after = t.strings("deps").mapNotNull { byId[it]?.optInt("n") }
                            if (kind != "race") Text(agentLabel(agent) + if (after.isNotEmpty()) " · 在第 ${after.joinToString("、")} 步之后" else "", color = p.sub, fontSize = 12.sp)
                        }
                        if (state != "review") StateText(st)
                    }
                    if (t.optJSONObject("stat") != null) { Spacer(Modifier.height(6.dp)); Stat(t.optJSONObject("stat")) }
                    for ((show, text) in listOf(t.optBoolean("merged") to "已合并", (pick == tid) to "评审推荐这一份")) if (show) Text(text, color = p.brand, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 4.dp))
                    if (t.optBoolean("stalled")) Text("很久没有动静，可能卡住了", color = p.amber, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp))
                    if (t.str("error").isNotBlank()) Text(t.str("error"), color = p.danger, fontSize = 14.sp, lineHeight = 20.sp, modifier = Modifier.padding(top = 6.dp))
                    var full by remember { mutableStateOf(tasks.size == 1) }
                    val body = t.str("result").ifBlank { if (kind == "plan") t.str("spec") else "" }
                    if (body.isNotBlank()) { if (full) MarkdownText(body, p.text, Modifier.padding(top = 8.dp)) else Text(plainText(body, oneLine = false), color = p.text, fontSize = 14.sp, lineHeight = 21.sp, maxLines = 5, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 8.dp).clickable { full = true }) }
                    Buttons {
                        if (state == "review") {
                            Btn("改说明") { ask = { AskDialog("第 ${t.optInt("n")} 步的说明", hint = "", initial = t.str("spec"), ok = "保存", onClose = close) { act("task.edit", "", "id" to tid, "spec" to it) } } }
                            val folder = home?.list("agents")?.filter { it.optBoolean("folder") } ?: emptyList()
                            Picker("交给", agentLabel(agent), folder.map { it.str("id") to it.str("label") }, agent) { act("task.edit", "", "id" to tid, "agent" to it) }
                            Btn("去掉", danger = true) { act("task.edit", "", "id" to tid, "remove" to true) }
                        }
                        if (st == "completed" && wt.isNotBlank() && !t.optBoolean("merged")) Btn(if (kind == "race") "采用并合并" else "合并", primary = true, enabled = !act.busy) {
                            ask = { AskDialog(if (kind == "race") "采用 ${agentLabel(agent)} 的版本？" else "合并这一步的改动？", "改动会合并到基线分支。有冲突时不会合并，什么都不变。" + if (kind == "race") "其他版本的工作区会删除，没合并的分支保留。" else "", ok = "合并", onClose = close) {
                                act.run { val o = (if (kind == "race") Hub.rpc("run.pick", json("task" to tid, "clean" to true), 120000) else Hub.rpc("worktree.merge", json("id" to wt), 120000)) as? JSONObject; act.tell(if (o?.optBoolean("already") == true) "${o.str("into")} 里已经有这些改动" else "已合并到 ${o?.str("into")}") }
                            } }
                        }
                        if (wt.isNotBlank()) Btn("看改动") { Nav.push(Work.Tree(wt)) }
                        if (t.str("thread").isNotBlank()) Btn("对话") { Nav.open("$agent:${t.str("thread")}") }
                        if (st == "running") Btn("停止", danger = true) { act("task.stop", "已停止", "id" to tid) }
                        // its worktree was cleaned up: there is nothing left to go on with
                        val gone = r.str("project").isNotBlank() && wt.isBlank() && t.str("thread").isNotBlank()
                        if (!gone && st in setOf("failed", "cancelled", "completed")) Btn(if (st == "completed") "再改改" else "继续") { ask = { AskDialog(if (st == "completed") "还要改什么？" else "让它继续", hint = if (st == "completed") "说明要改的地方" else "补充说明（可以不填）", required = st == "completed", ok = "发送", onClose = close) { act("task.retry", "已继续", "id" to tid, "text" to it) } } }
                    }
                }
            }
            val ready = tasks.count { it.str("state") == "completed" && it.str("wt").isNotBlank() }
            if (kind == "race" && ready > 1 && r.str("winner").isBlank() && r.optJSONObject("judge")?.str("state") != "running") item {
                Card {
                    Text("让一个 agent 当评审，比较这 $ready 个版本：", color = p.sub, fontSize = 14.sp); Spacer(Modifier.height(10.dp))
                    AgentPicker(home?.list("agents") ?: emptyList(), emptyList()) { act("run.judge", "评审开始，完成后会通知你", "id" to id, "agent" to it) }
                }
            }
            item { Spacer(Modifier.navigationBarsPadding().height(20.dp)) }
        }
    }
    ask?.invoke()
}
