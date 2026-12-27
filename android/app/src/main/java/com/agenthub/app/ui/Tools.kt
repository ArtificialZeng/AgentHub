package com.agenthub.app.ui

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.Hub
import com.agenthub.app.RpcError
import com.agenthub.app.agentLabel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

// Terminals, schedules, usage.

// ---------------------------------------------------------------- terminals
@Composable
internal fun TerminalsPage(onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct()
    val rem = remote("terminals", topics = listOf("terminals", "settings")) { it as? JSONObject }
    fun new() = act("terminal.open") { r -> r?.str("id")?.let { Nav.push(Work.Terminal(it)) } }
    Page("终端", "直接操作电脑", onBack, actions = { if (rem.value != null) IconButton(onClick = { new() }) { Icon(Icons.Filled.Add, "新终端", tint = p.text) } }) {
        val list = rem.value?.list("list")
        if (list == null) { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        LazyColumn(Modifier.fillMaxSize()) {
            if (list.isEmpty()) item { Hint(rem.value.str("unavailable").ifBlank { "还没有打开的终端。它在电脑上一直运行，关掉手机也不会停。" }); if (rem.value.str("unavailable").isBlank()) Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { Btn("打开终端", primary = true, enabled = !act.busy) { new() } } }
            items(list, key = { it.str("id") }) { t ->
                Column(Modifier.fillMaxWidth().background(p.surface).clickable { Nav.push(Work.Terminal(t.str("id"))) }) {
                    Row(Modifier.padding(start = 18.dp, end = 8.dp, top = 10.dp, bottom = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) { Text(t.str("title").ifBlank { t.str("cwd").substringAfterLast('/') }, color = p.text, fontSize = 16.sp); Text("${t.str("cmd")} · ${ago(t.optLong("act"))}有动静", color = p.sub, fontSize = 12.sp) }
                        Text("关闭", color = p.danger, fontSize = 14.sp, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { act("terminal.close", "", "id" to t.str("id")) { rem.reload() } }.padding(10.dp))
                    }
                    Box(Modifier.fillMaxWidth().padding(start = 18.dp).height(0.5.dp).background(p.divider))
                }
            }
        }
    }
}

private val TERM_BG = Color(0xFF0C0E12); private val TERM_FG = Color(0xFFD7DAE0)
private val ANSI = longArrayOf(0xFF3B4048, 0xFFE06C75, 0xFF98C379, 0xFFE5C07B, 0xFF61AFEF, 0xFFC678DD, 0xFF56B6C2, 0xFFC8CCD4, 0xFF6B7280, 0xFFFF7B86, 0xFFB5E890, 0xFFFFD787, 0xFF82C4FF, 0xFFE19BF5, 0xFF7FDBE6, 0xFFFFFFFF)
private fun ansiColor(n: Int): Color = when {
    n < 16 -> Color(ANSI[n.coerceAtLeast(0)])
    n >= 232 -> { val v = 8 + (n - 232) * 10; Color(v, v, v) }
    else -> { fun c(d: Int): Int { val v = (n - 16) / d % 6; return if (v > 0) 55 + v * 40 else 0 }; Color(c(36), c(6), c(1)) }
}
private val ESC = Regex("\u001b\\[([\\d;:]*)m|\u001b\\][^\u0007\u001b]*(?:\u0007|\u001b\\\\)|\u001b[()][A-Z0-9]|\u001b\\[[\\d;?]*[A-Za-ln-z]|[\u000e\u000f]")

/** The finished screen (colour codes only) as styled text, with a block where the cursor is. */
internal fun ansi(text: String, cx: Int, cy: Int): AnnotatedString = buildAnnotatedString {
    var fg: Color? = null; var bg: Color? = null; var bold = false; var dim = false; var italic = false; var under = false; var inv = false
    var line = 0; var col = 0; var cursorDone = false
    fun wide(cp: Int) = cp in 0x1100..0x115F || cp in 0x2E80..0xA4CF || cp in 0xAC00..0xD7A3 || cp in 0xF900..0xFAFF || cp in 0xFE30..0xFE6F || cp in 0xFF00..0xFF60 || cp in 0xFFE0..0xFFE6 || cp in 0x1F300..0x1FAFF
    fun put(s: String) {
        if (s.isEmpty()) return
        val f = (if (inv) bg ?: TERM_BG else fg) ?: TERM_FG; val b = if (inv) fg ?: TERM_FG else bg
        pushStyle(SpanStyle(color = if (dim) f.copy(alpha = 0.6f) else f, background = b ?: Color.Unspecified, fontWeight = if (bold) FontWeight.Bold else null, fontStyle = if (italic) FontStyle.Italic else null, textDecoration = if (under) TextDecoration.Underline else null))
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i); val n = Character.charCount(cp)
            if (cp == 10) { if (line == cy && !cursorDone) { while (col < cx) { append(' '); col++ }; pushStyle(SpanStyle(background = TERM_FG)); append(' '); pop(); cursorDone = true }; line++; col = 0; append('\n') }
            else { if (line == cy && col >= cx && !cursorDone) { cursorDone = true; pushStyle(SpanStyle(color = TERM_BG, background = TERM_FG)); append(s, i, i + n); pop() } else append(s, i, i + n); col += if (wide(cp)) 2 else 1 }
            i += n
        }
        pop()
    }
    var at = 0
    for (m in ESC.findAll(text)) {
        put(text.substring(at, m.range.first)); at = m.range.last + 1
        val g = m.groups[1] ?: continue
        val c = g.value.split(';', ':').map { it.toIntOrNull() ?: 0 }; var i = 0
        while (i < c.size) {
            when (val x = c[i]) {
                0 -> { fg = null; bg = null; bold = false; dim = false; italic = false; under = false; inv = false }
                1 -> bold = true; 2 -> dim = true; 3 -> italic = true; 4 -> under = true; 7 -> inv = true
                22 -> { bold = false; dim = false }; 23 -> italic = false; 24 -> under = false; 27 -> inv = false; 39 -> fg = null; 49 -> bg = null
                in 30..37 -> fg = ansiColor(x - 30); in 40..47 -> bg = ansiColor(x - 40); in 90..97 -> fg = ansiColor(x - 82); in 100..107 -> bg = ansiColor(x - 92)
                38, 48 -> { val v = if (c.getOrNull(i + 1) == 5) ansiColor(c.getOrNull(i + 2) ?: 7) else Color((c.getOrNull(i + 2) ?: 0).coerceIn(0, 255), (c.getOrNull(i + 3) ?: 0).coerceIn(0, 255), (c.getOrNull(i + 4) ?: 0).coerceIn(0, 255)); i += if (c.getOrNull(i + 1) == 5) 2 else 4; if (x == 38) fg = v else bg = v }
            }
            i++
        }
    }
    put(text.substring(at)); if (!cursorDone && line == cy) { while (col < cx) { append(' '); col++ }; pushStyle(SpanStyle(background = TERM_FG)); append(' '); pop() }
}

@Composable
internal fun TerminalPage(id: String, onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct(); val scope = rememberCoroutineScope(); val ctx = LocalContext.current
    var screen by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf("") }
    var input by remember { mutableStateOf("") }
    var ctrl by remember { mutableStateOf(false) }
    val scroll = rememberScrollState()
    val style = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 11.sp, lineHeight = 14.sp)
    fun write(text: String = "", vararg keys: String) { scope.launch { try { Hub.rpc("terminal.write", json("id" to id, "text" to text, "keys" to keys.toList())) } catch (e: RpcError) { act.tell(e.message ?: "") } } }
    fun submit() { val t = input; input = ""; if (ctrl && t.length == 1 && t[0].lowercaseChar() in 'a'..'z') { ctrl = false; write("", "C-${t.lowercase()}") } else write(t, "Enter") }
    LaunchedEffect(id) {
        var have = ""; var fails = 0
        while (true) {
            try {
                val r = Hub.rpc("terminal.read", json("id" to id, "have" to have, "lines" to 300, "waitMs" to 8000), 25000) as? JSONObject ?: break
                fails = 0; error = ""
                if (!r.optBoolean("same")) { have = r.str("v"); val stay = scroll.value >= scroll.maxValue - 80; screen = r; if (stay) { delay(30); scroll.scrollTo(scroll.maxValue) } }
            } catch (e: RpcError) { error = e.message ?: ""; if (error.contains("已经关闭") || error.contains("没有开启") || ++fails > 20) break; delay(2000) }
        }
    }
    Column(Modifier.fillMaxSize().background(TERM_BG)) {
        Page(screen?.str("cwd")?.substringAfterLast('/')?.ifBlank { "终端" } ?: "终端", screen?.str("cmd"), onBack, actions = { Menu(listOf("粘贴剪贴板" to { val c = (ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip?.getItemAt(0)?.coerceToText(ctx)?.toString().orEmpty(); if (c.isNotEmpty()) write(c) }, "关闭这个终端" to { act("terminal.close", "", "id" to id) { onBack() } })) }) {
            if (error.isNotBlank()) Text(error, color = p.amber, fontSize = 13.sp, modifier = Modifier.fillMaxWidth().background(p.amberBg).padding(horizontal = 14.dp, vertical = 8.dp))
            BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().background(TERM_BG)) {
                // the terminal on the computer gets the size of this screen
                val m = rememberTextMeasurer(); val d = LocalDensity.current
                val cell = remember(style, d) { m.measure("M".repeat(40), style).size }
                val cols = with(d) { ((maxWidth - 12.dp).toPx() / (cell.width / 40f)).toInt() }; val rows = with(d) { ((maxHeight - 8.dp).toPx() / cell.height).toInt() }
                LaunchedEffect(cols, rows) { delay(350); if (cols > 10 && rows > 5) try { Hub.rpc("terminal.resize", json("id" to id, "cols" to cols, "rows" to rows.coerceAtLeast(10))) } catch (e: RpcError) {} }
                val s = screen
                val text = remember(s) { if (s == null) AnnotatedString("") else ansi(s.str("text").trimEnd('\n'), s.optInt("cx"), s.optInt("cy")) }
                SelectionContainer { Text(text, style = style, color = TERM_FG, softWrap = false, modifier = Modifier.fillMaxSize().verticalScroll(scroll).horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp, vertical = 4.dp)) }
            }
            Column(Modifier.background(p.bar).navigationBarsPadding()) {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Key("Ctrl", on = ctrl) { ctrl = !ctrl }
                    if (ctrl) for (c in "cdzlraeuwk") Key("$c") { ctrl = false; write("", "C-$c") }
                    for ((l, k) in listOf("Esc" to "Escape", "Tab" to "Tab", "↑" to "Up", "↓" to "Down", "←" to "Left", "→" to "Right", "⏎" to "Enter", "⌫" to "BSpace", "^C" to "C-c", "PgUp" to "PageUp", "PgDn" to "PageDown")) Key(l) { write("", k) }
                }
                Row(Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    BasicTextField(
                        input, { input = it }, singleLine = true, textStyle = TextStyle(color = p.text, fontSize = 15.sp, fontFamily = FontFamily.Monospace), cursorBrush = SolidColor(p.brand),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Send), keyboardActions = KeyboardActions(onSend = { submit() }),
                        modifier = Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).background(p.surface).padding(horizontal = 12.dp, vertical = 11.dp),
                        decorationBox = { inner -> Box { if (input.isEmpty()) Text("输入命令，发送即回车", color = p.faint, fontSize = 15.sp); inner() } },
                    )
                    Spacer(Modifier.width(8.dp)); Btn("发送", primary = true) { submit() }
                }
            }
        }
    }
}
@Composable
private fun Key(label: String, on: Boolean = false, onClick: () -> Unit) {
    val p = LocalPalette.current
    Box(Modifier.heightIn(min = 36.dp).clip(RoundedCornerShape(7.dp)).background(if (on) p.brand else p.surface).clickable(onClick = onClick).padding(horizontal = 13.dp), contentAlignment = Alignment.Center) { Text(label, color = if (on) p.onBrand else p.text, fontSize = 14.sp, fontFamily = FontFamily.Monospace) }
}

// ---------------------------------------------------------------- schedules
private val WEEKDAYS = listOf("日", "一", "二", "三", "四", "五", "六")
internal fun cronWords(cron: String): String {
    val f = cron.trim().split(Regex("\\s+")); if (f.size != 5) return cron
    val (m, h, d, mo, w) = f; val plain = Regex("\\d+")
    if (m.matches(plain) && h.matches(plain) && d == "*" && mo == "*") { val at = "${h.padStart(2, '0')}:${m.padStart(2, '0')}"; return when { w == "*" -> "每天 $at"; w == "1-5" -> "工作日 $at"; w.matches(Regex("\\d(,\\d)*")) -> "每周${w.split(',').joinToString("、") { WEEKDAYS[it.toInt() % 7] }} $at"; else -> cron } }
    if (m.matches(plain) && h == "*" && d == "*" && mo == "*" && w == "*") return "每小时第 $m 分"
    return cron
}

@Composable
internal fun AutosPage(onBack: () -> Unit) {
    val p = LocalPalette.current; val act = rememberAct()
    val home by Hub.home.collectAsStateWithLifecycle()
    val rem = remote("automations", topics = listOf("automations")) { (it as? JSONArray).objects() }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var ask by remember { mutableStateOf<(@Composable () -> Unit)?>(null) }
    Page("自动化", "到点自动把一句话交给 agent", onBack, actions = { IconButton(onClick = { editing = JSONObject() }) { Icon(Icons.Filled.Add, "新建", tint = p.text) } }) {
        val list = rem.value ?: run { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item { Spacer(Modifier.height(4.dp)) }
            if (list.isEmpty()) item { Hint("还没有自动化。\n比如：工作日早上 9 点，让 agent 总结昨天的提交。") }
            items(list, key = { it.str("id") }) { a ->
                val id = a.str("id"); val on = a.optBoolean("on")
                Card {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        AgentAvatar(a.str("agent"), 34.dp); Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(a.str("title"), color = p.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(cronWords(a.str("cron")) + (home?.list("projects")?.firstOrNull { it.str("id") == a.str("project") }?.let { " · ${it.str("name")}" } ?: "") + if (on && a.optLong("next") > 0) " · 下次 ${SimpleDateFormat("M/d HH:mm", Locale.getDefault()).format(Date(a.optLong("next")))}" else "", color = p.sub, fontSize = 12.sp)
                        }
                        Switch(on, { act("automation.save", "", "id" to id, "on" to it) { rem.reload() } }, colors = SwitchDefaults.colors(checkedTrackColor = p.brand))
                    }
                    Text(a.str("prompt"), color = p.text, fontSize = 14.sp, lineHeight = 21.sp, maxLines = 4, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 6.dp))
                    a.list("runs").firstOrNull()?.let { r -> Text("上次：${when (r.str("st")) { "ok" -> "✓"; "missed" -> "错过"; else -> "✗" }} ${ago(r.optLong("at"))}${r.str("x").takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""}", color = if (r.str("st") == "ok") p.sub else p.amber, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp)) }
                    Buttons {
                        Btn("现在运行", enabled = !act.busy) { act("automation.run", "已经开始", "id" to id) { rem.reload() } }
                        a.list("runs").firstOrNull { it.str("run").isNotBlank() || it.str("thread").isNotBlank() }?.let { r -> Btn("看结果") { if (r.str("run").isNotBlank()) Nav.push(Work.Run(r.str("run"))) else Nav.open("${a.str("agent")}:${r.str("thread")}") } }
                        Btn("修改") { editing = a }
                        Btn("删除", danger = true) { ask = { AskDialog("删除「${a.str("title")}」？", ok = "删除", danger = true, onClose = { ask = null }) { act("automation.remove", "", "id" to id) { rem.reload() } } } }
                    }
                }
            }
            item { Text("只在电脑开机、AgentHub 运行时触发；时间按电脑的时区。", color = p.faint, fontSize = 12.sp, modifier = Modifier.navigationBarsPadding().padding(6.dp)) }
        }
    }
    editing?.let { a -> AutoDialog(a, home, { editing = null }) { body -> editing = null; act.run("已保存") { Hub.rpc("automation.save", body); rem.reload() } } }
    ask?.invoke()
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AutoDialog(a: JSONObject, home: JSONObject?, onClose: () -> Unit, onSave: (JSONObject) -> Unit) {
    val p = LocalPalette.current
    val f = a.str("cron").ifBlank { "0 9 * * 1-5" }.split(Regex("\\s+"))
    val simple = cronWords(f.joinToString(" ")) != f.joinToString(" ") && f[1] != "*"
    var title by remember { mutableStateOf(a.str("title")) }
    var prompt by remember { mutableStateOf(a.str("prompt")) }
    var project by remember { mutableStateOf(a.str("project")) }
    val agents = home?.list("agents")?.filter { project.isBlank() || it.optBoolean("folder") } ?: emptyList()
    var agent by remember { mutableStateOf(a.str("agent").ifBlank { agents.firstOrNull()?.str("id") ?: "" }) }
    var days by remember { mutableStateOf(if (!simple) "cron" else if (f[4] == "*" || f[4] == "1-5") f[4] else "week") }
    var week by remember { mutableStateOf(if (days == "week") f[4].split(',').map { it.toInt() % 7 }.toSet() else setOf(1)) }
    var at by remember { mutableStateOf(if (simple) "${f[1].padStart(2, '0')}:${f[0].padStart(2, '0')}" else "09:00") }
    var cron by remember { mutableStateOf(f.joinToString(" ")) }
    var reuse by remember { mutableStateOf(a.optBoolean("reuse")) }
    val time = Regex("^([01]?\\d|2[0-3]):([0-5]\\d)$").find(at.trim().replace('：', ':'))
    val result = if (days == "cron") cron.trim() else time?.let { "${it.groupValues[2].toInt()} ${it.groupValues[1].toInt()} * * ${if (days == "week") week.sorted().joinToString(",") else days}" } ?: ""
    AlertDialog(
        onDismissRequest = onClose, title = { Text(if (a.has("id")) "修改自动化" else "新建自动化", fontSize = 18.sp) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(title, { title = it }, label = { Text("名字") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(prompt, { prompt = it }, label = { Text("到时候说什么") }, minLines = 3, maxLines = 8, modifier = Modifier.fillMaxWidth())
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Picker("项目", home?.list("projects")?.firstOrNull { it.str("id") == project }?.str("name") ?: "不关联", listOf("" to "不关联（只发消息）") + (home?.list("projects")?.map { it.str("id") to it.str("name") } ?: emptyList()), project) { project = it }
                    Picker("交给", agentLabel(agent), agents.map { it.str("id") to it.str("label") }, agent) { agent = it }
                    Picker("重复", when (days) { "*" -> "每天"; "1-5" -> "工作日"; "week" -> "每周"; else -> "自定义" }, listOf("*" to "每天", "1-5" to "工作日", "week" to "每周几", "cron" to "自定义（cron）"), days) { days = it }
                }
                if (days == "week") Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) { for (i in listOf(1, 2, 3, 4, 5, 6, 0)) Box(Modifier.size(34.dp).clip(RoundedCornerShape(17.dp)).background(if (i in week) p.brand else p.chip).clickable { week = if (i in week && week.size > 1) week - i else week + i }, contentAlignment = Alignment.Center) { Text(WEEKDAYS[i], color = if (i in week) p.onBrand else p.text, fontSize = 13.sp) } }
                if (days == "cron") OutlinedTextField(cron, { cron = it }, label = { Text("分 时 日 月 周") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                else OutlinedTextField(at, { at = it }, label = { Text("时间，如 09:00") }, singleLine = true, isError = time == null, modifier = Modifier.fillMaxWidth())
                if (project.isBlank()) Row(verticalAlignment = Alignment.CenterVertically) { Text("一直用同一个对话", color = p.text, fontSize = 15.sp, modifier = Modifier.weight(1f)); Switch(reuse, { reuse = it }, colors = SwitchDefaults.colors(checkedTrackColor = p.brand)) }
            }
        },
        confirmButton = { TextButton(enabled = prompt.isNotBlank() && agent.isNotBlank() && result.isNotBlank(), onClick = { onSave(json("id" to a.str("id").ifBlank { null }, "title" to title.trim(), "prompt" to prompt.trim(), "project" to project, "agent" to agent, "cron" to result, "reuse" to reuse)) }) { Text("保存") } },
        dismissButton = { TextButton(onClick = onClose) { Text("取消", color = p.sub) } },
    )
}

// ---------------------------------------------------------------- usage
// a fixed colour per agent, so that a quiet week never repaints them; anything else is "其他"
private val SLOTS = listOf("codex", "claude", "opencode", "antigravity", "deepseek", "gemini", "cursor", "other")
private val SLOT_LIGHT = longArrayOf(0xFF257DE0, 0xFFF47230, 0xFF00B894, 0xFFF2A600, 0xFFEE7FAC, 0xFF008A17, 0xFF6A4CE2, 0xFF9AA1AD)
private val SLOT_DARK = longArrayOf(0xFF338CED, 0xFFE76624, 0xFF00A888, 0xFFD28E05, 0xFFE24D8B, 0xFF0AAC23, 0xFF9887EF, 0xFF6B7280)
private fun slot(a: String) = SLOTS.indexOf(a).let { if (it < 0) SLOTS.size - 1 else it }
internal fun shortNum(n: Double): String = when { n >= 1e8 -> "%.1f亿".format(n / 1e8); n >= 1e6 -> "%.0f万".format(n / 1e4); n >= 1e4 -> "%.1f万".format(n / 1e4); else -> "%.0f".format(n) }

@Composable
internal fun UsagePage(onBack: () -> Unit) {
    val p = LocalPalette.current
    var days by remember { mutableStateOf("14") }
    val rem = remote("usage", json("days" to days.toInt()), listOf("usage"), days) { it as? JSONObject }
    Page("用量", "按电脑上的本地记录统计，不联网", onBack) {
        val u = rem.value ?: run { Hint(rem.error.ifBlank { "正在读取…" }); return@Page }
        val fmt = remember { SimpleDateFormat("yyyy-MM-dd", Locale.US) }
        val list = remember(days) { (days.toInt() - 1 downTo 0).map { fmt.format(Date(System.currentTimeMillis() - it * 86400_000L)) } }
        val rows = u.list("rows")
        val byDay = remember(u) { list.map { d -> DoubleArray(SLOTS.size).also { x -> for (r in rows) if (r.str("d") == d) x[slot(r.str("a"))] += r.optDouble("in") + r.optDouble("out") + r.optDouble("cw") } } }
        val used = SLOTS.indices.filter { i -> byDay.any { it[i] > 0 } }
        var pick by remember(days) { mutableStateOf(list.size - 1) }
        val colors = if (p.dark) SLOT_DARK else SLOT_LIGHT
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item { Spacer(Modifier.height(4.dp)); Seg(listOf("7" to "7 天", "14" to "14 天", "30" to "30 天"), days) { days = it } }
            items(u.list("limits")) { l ->
                val min = l.optInt("minutes"); val v = l.optDouble("used")
                Card {
                    Row { Text("${agentLabel(l.str("agent"))} ${if (min >= 1440) "${min / 1440} 天" else "${min / 60} 小时"}额度", color = p.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f)); Text("${v.toInt()}% 已用", color = if (v >= 90) p.danger else p.sub, fontSize = 13.sp) }
                    Box(Modifier.padding(vertical = 8.dp).fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp)).background(p.chip)) { Box(Modifier.fillMaxWidth((v / 100).toFloat().coerceIn(0f, 1f)).height(8.dp).clip(RoundedCornerShape(4.dp)).background(if (v >= 90) p.danger else Color(colors[0]))) }
                    if (l.optLong("resets") > 0) Text("${SimpleDateFormat("M月d日 HH:mm", Locale.getDefault()).format(Date(l.optLong("resets")))} 重置", color = p.sub, fontSize = 12.sp)
                }
            }
            item {
                Card {
                    Text("每天的 token", color = p.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold); Text("输入 + 输出 + 写入缓存，不含读取缓存", color = p.sub, fontSize = 12.sp)
                    val day = byDay.getOrNull(pick); val total = byDay.sumOf { it.sum() }
                    Text(shortNum(total), color = p.text, fontSize = 28.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 4.dp))
                    val top = remember(byDay) { val max = maxOf(1.0, byDay.maxOf { it.sum() }); val mag = Math.pow(10.0, Math.floor(Math.log10(max))); listOf(1.0, 2.0, 2.5, 5.0, 10.0).map { it * mag }.first { it >= max } }
                    Row(Modifier.fillMaxWidth().height(170.dp).padding(top = 6.dp)) {
                        Column(Modifier.width(44.dp).height(164.dp), verticalArrangement = Arrangement.SpaceBetween) { for (v in listOf(top, top / 2, 0.0)) Text(shortNum(v), color = p.sub, fontSize = 10.sp, lineHeight = 12.sp) }
                        val surface = p.surface
                        Canvas(Modifier.weight(1f).height(164.dp).pointerInput(days) { detectTapGestures { pick = (it.x / (size.width / list.size.toFloat())).toInt().coerceIn(0, list.size - 1) } }) {
                            val step = size.width / list.size; val bw = minOf(24.dp.toPx(), step * 0.64f); val pad = 6.dp.toPx(); val hh = size.height - 2 * pad
                            for (f in listOf(0f, 0.5f, 1f)) drawLine(if (f == 1f) p.sub else p.divider, Offset(0f, pad + hh * f), Offset(size.width, pad + hh * f), 1f)
                            byDay.forEachIndexed { i, v ->
                                if (i == pick) drawRect(p.chip.copy(alpha = 0.5f), Offset(step * i, pad), Size(step, hh))
                                var y = pad + hh; val x = step * i + (step - bw) / 2; val seg = used.filter { v[it] > 0 }
                                seg.forEachIndexed { k, s ->
                                    val h = maxOf(1f, (v[s] / top * hh).toFloat()); val gap = if (k > 0) 2.dp.toPx() else 0f; val r = Rect(x, y - h, x + bw, y - minOf(gap, h / 2))
                                    if (k == seg.size - 1) { val c = CornerRadius(minOf(4.dp.toPx(), r.height)); drawPath(Path().apply { addRoundRect(RoundRect(r, topLeft = c, topRight = c)) }, Color(colors[s])) } else drawRect(Color(colors[s]), r.topLeft, r.size)
                                    y -= h
                                }
                            }
                            drawRect(surface, Offset(0f, pad + hh + 1f), Size(size.width, pad))
                        }
                    }
                    Row(Modifier.padding(start = 44.dp).fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) { for (d in listOf(list.first(), list[list.size / 2], list.last())) Text(d.substring(5).replace('-', '/'), color = p.sub, fontSize = 10.sp) }
                    Spacer(Modifier.height(10.dp)); Text("${list[pick].substring(5).replace('-', '/')} · ${shortNum(day?.sum() ?: 0.0)}（点柱子看某一天）", color = p.sub, fontSize = 12.sp)
                    for (s in used) Row(Modifier.padding(top = 5.dp), verticalAlignment = Alignment.CenterVertically) { Box(Modifier.size(10.dp).clip(RoundedCornerShape(3.dp)).background(Color(colors[s]))); Spacer(Modifier.width(8.dp)); Text(if (SLOTS[s] == "other") "其他" else agentLabel(SLOTS[s]), color = p.text, fontSize = 14.sp, modifier = Modifier.weight(1f)); Text(shortNum(day?.get(s) ?: 0.0), color = p.text, fontSize = 14.sp) }
                }
            }
            item {
                Card {
                    Text("按模型", color = p.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    val agg = rows.groupBy { it.str("a") to it.str("m") }.map { (k, v) -> Triple(k, v.sumOf { it.optDouble("in") + it.optDouble("cw") }, v.sumOf { it.optDouble("out") }) }.sortedByDescending { it.second + it.third }
                    for ((k, i, o) in agg) Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) { AgentAvatar(k.first, 22.dp); Spacer(Modifier.width(8.dp)); Text(k.second.ifBlank { agentLabel(k.first) }, color = p.text, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f)); Text("入 ${shortNum(i)} · 出 ${shortNum(o)}", color = p.sub, fontSize = 13.sp, textAlign = TextAlign.End) }
                    if (agg.isEmpty()) Text(if (u.optLong("scanned") == 0L) "第一次统计还在进行，过一会再看。" else "这段时间没有记录。", color = p.sub, fontSize = 13.sp)
                }
            }
            item { Spacer(Modifier.navigationBarsPadding().height(20.dp)) }
        }
    }
}
