@file:OptIn(ExperimentalFoundationApi::class)

package com.agenthub.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.AgentOpts
import com.agenthub.app.Attachment
import com.agenthub.app.FileRef
import com.agenthub.app.fmtSize
import com.agenthub.app.splitAttachments
import com.agenthub.app.Hub
import com.agenthub.app.effortLabel
import com.agenthub.app.Msg
import com.agenthub.app.agentLabel
import kotlinx.coroutines.launch

@Composable
fun ChatScreen(key: String, showBack: Boolean, onBack: () -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val (agent, thread) = remember(key) { splitKey(key) }
    val draft = thread.isEmpty()

    val threads by Hub.threads.collectAsStateWithLifecycle()
    val t = remember(threads, key) { threads.firstOrNull { it.key == key } }
    val all by Hub.messages.collectAsStateWithLifecycle()
    val showTools by Hub.showTools.collectAsStateWithLifecycle()
    val typingAll by Hub.typing.collectAsStateWithLifecycle()
    val loadingSet by Hub.loading.collectAsStateWithLifecycle()
    val moreMap by Hub.hasMore.collectAsStateWithLifecycle()
    val attnAll by Hub.attn.collectAsStateWithLifecycle()

    val msgs = remember(all, key, showTools) {
        val l = all[key].orEmpty()
        (if (showTools) l else l.filter { it.role != "tool" && it.role != "reasoning" }).asReversed()
    }
    val typing = typingAll[key]
    val loading = key in loadingSet
    val hasMore = moreMap[key] == true

    var selecting by remember { mutableStateOf(false) }
    val selected = remember { mutableStateListOf<Long>() }
    var menu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var forwardIds by remember { mutableStateOf<List<Long>?>(null) }
    var forwardOpen by remember { mutableStateOf(false) }
    // model + thinking effort: picked here for a new conversation, changed from the menu for an existing one
    val optsAll by Hub.options.collectAsStateWithLifecycle()
    val opts = optsAll[agent]
    var pickModel by rememberSaveable { mutableStateOf("") }
    var pickEffort by rememberSaveable { mutableStateOf("") }
    var optionsOpen by remember { mutableStateOf(false) }
    var fullNameOpen by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()

    fun leaveSelection() { selecting = false; selected.clear() }
    BackHandler(enabled = selecting) { leaveSelection() }

    // Like any messenger: while the newest message is in view, stay with the newest one as more arrive.
    val scope = rememberCoroutineScope()
    val newest = msgs.firstOrNull()?.id
    LaunchedEffect(newest, typing != null) { if (listState.firstVisibleItemIndex <= 2) listState.scrollToItem(0) }

    // reaching the top of what is loaded -> fetch the page before it
    val nearTop by remember { derivedStateOf { val last = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0; last >= listState.layoutInfo.totalItemsCount - 4 } }
    LaunchedEffect(nearTop, hasMore, msgs.size) { if (nearTop && hasMore && msgs.isNotEmpty()) Hub.loadOlder(key) }

    Column(Modifier.fillMaxSize().background(p.bg).imePadding()) {
        if (selecting) {
            Row(Modifier.fillMaxWidth().background(p.bar).statusBarsPadding().height(56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { leaveSelection() }) { Icon(Icons.Filled.Close, "取消", tint = p.text) }
                Text("已选择 ${selected.size} 条", color = p.text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
            }
        } else {
            val title = if (draft) "新对话" else t?.name ?: thread.take(8)
            val sub = when {
                draft -> "和 ${agentLabel(agent)} 的新对话 · 发出第一条消息后开始"
                t?.running == true -> "正在回复…"
                agent == "hub" -> "agent 发来的通知；在这里发消息会交给主 agent，或用 @codex @claude 指定"
                t != null && t.isSub -> "子对话" + (if (t.sub.isNotBlank() && t.sub != t.name) " · ${t.sub}" else "") + (threads.firstOrNull { it.key == t.parentKey }?.let { " · 属于「${it.name}」" } ?: "")
                t != null && t.cwd.isNotBlank() -> t.cwd
                else -> null
            }
            val subCount = remember(threads, key) { SubTree(threads).count(key) }
            TopBar(title, sub, onBack = if (showBack) onBack else null, agent = agent, caret = false, onTitleClick = if (t != null) ({ fullNameOpen = true }) else null) {
                val wb by Hub.workbench.collectAsStateWithLifecycle()
                if (t?.running == true && wb && agent != "hub") {
                    val run = rememberAct()
                    Text(if (run.busy) "正在停止" else "停止", color = p.danger, fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(enabled = !run.busy) { run("agent.stop", "已发出停止请求", "agent" to agent, "thread" to thread) }.padding(horizontal = 10.dp, vertical = 8.dp))
                }
                if (!draft) Box {
                    IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, "更多", tint = p.text) }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        DropdownMenuItem(text = { Text("转发全部对话") }, onClick = { menu = false; forwardIds = null; forwardOpen = true })
                        DropdownMenuItem(text = { Text("显示全名") }, onClick = { menu = false; fullNameOpen = true })
                        if (subCount > 0) DropdownMenuItem(text = { Text("子对话（$subCount）") }, onClick = { menu = false; Nav.showSubs(key) })
                        if (t != null && t.isSub && threads.any { it.key == t.parentKey }) DropdownMenuItem(text = { Text("打开上级对话") }, onClick = { menu = false; Nav.open(t.parentKey) })
                        DropdownMenuItem(text = { Text("选择消息") }, onClick = { menu = false; selecting = true })
                        DropdownMenuItem(text = { Text(if ((t?.pin ?: 0L) > 0) "取消置顶" else "置顶") }, onClick = { menu = false; Hub.pin(key, (t?.pin ?: 0L) == 0L) })
                        DropdownMenuItem(text = { Text("重命名") }, onClick = { menu = false; renaming = true })
                        if (opts != null && !opts.newOnly) DropdownMenuItem(text = { Text("模型与思考") }, onClick = { menu = false; optionsOpen = true })
                        DropdownMenuItem(text = { Text(if (showTools) "隐藏工具调用和思考" else "显示工具调用和思考") }, onClick = { menu = false; Hub.setShowTools(!showTools) })
                        if (agent != "hub") {
                            HorizontalDivider()
                            DropdownMenuItem(text = { Text("和 ${agentLabel(agent)} 开新对话") }, onClick = { menu = false; Nav.open("$agent:") })
                        }
                    }
                }
            }
        }
        for (a in attnAll) if (a.key == key) AttnRow(a) {}

        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (msgs.isEmpty() && typing == null) {
                Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                    if (loading) CircularProgressIndicator(color = p.brand, strokeWidth = 2.dp, modifier = Modifier.size(24.dp))
                    else Text(if (draft) "给 ${agentLabel(agent)} 发第一条消息" else "还没有消息", color = p.sub, fontSize = 15.sp)
                }
            } else {
                LazyColumn(Modifier.fillMaxSize(), state = listState, reverseLayout = true, contentPadding = PaddingValues(vertical = 10.dp)) {
                    if (typing != null) item(key = "typing") { TypingRow(agent, typing) }
                    itemsIndexed(msgs, key = { _, m -> m.id }) { i, m ->
                        val older = msgs.getOrNull(i + 1)
                        Column {
                            if (older == null || m.ts - older.ts > 5 * 60_000) TimeSeparator(m.ts)
                            MessageRow(
                                key, agent, m, selecting, m.id in selected,
                                onToggle = { if (m.id > 0) { if (m.id in selected) selected.remove(m.id) else selected.add(m.id) } },
                                onMultiSelect = { if (m.id > 0 && !selecting) { selecting = true; selected.add(m.id) } },
                                onCopy = { copyText(ctx, m.text) },
                                onForward = { if (m.id > 0) { forwardIds = listOf(m.id); forwardOpen = true } },
                            )
                        }
                    }
                    if (hasMore) item(key = "more") {
                        Box(Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(color = p.faint, strokeWidth = 2.dp, modifier = Modifier.size(18.dp)) }
                    }
                }
            }
        }

        when {
            selecting -> SelectionBar(
                enabled = selected.isNotEmpty(),
                onForward = { forwardIds = selected.sorted(); forwardOpen = true },
                onCopy = {
                    val byId = all[key].orEmpty().associateBy { it.id }
                    copyText(ctx, selected.sorted().mapNotNull { byId[it]?.text }.joinToString("\n\n"))
                    leaveSelection()
                },
            )
            // every conversation takes messages, whichever app it was started in
            else -> Column {
              // a new conversation: choose the model and how hard it should think before the first message
              if (draft && opts != null) OptionsBar(opts, pickModel, pickEffort, onModel = { pickModel = it; if (pickEffort !in opts.effortsFor(it)) pickEffort = "" }, onEffort = { pickEffort = it })
              InputBar(hint = if (draft) "发消息开始新对话" else if (agent == "hub") "发给主 agent，或 @codex @claude …" else "发消息", files = agent != "hub") { text, files ->
                Hub.send(agent, thread, text, if (draft) pickModel else "", if (draft) pickEffort else "", files) { tid -> if (tid.isNotBlank()) Nav.open("$agent:$tid") }
                scope.launch { listState.scrollToItem(0) } // what I just sent is always shown, wherever I had scrolled to
              }
            }
        }
    }

    if (renaming && t != null) RenameDialog(t) { renaming = false }
    if (fullNameOpen && t != null) FullNameDialog(t) { fullNameOpen = false }
    if (optionsOpen && t != null && opts != null) ThreadOptionsDialog(t, opts) { optionsOpen = false }
    if (forwardOpen) ForwardDialog(key, forwardIds) { ok -> forwardOpen = false; if (ok) leaveSelection() }
}

/** Bubbles stop growing here so long replies stay readable on a tablet. */
private val BUBBLE_MAX = 640.dp

/** "模型 ▾  思考 ▾" above the input of a new conversation. "默认" leaves the choice to the agent. */
@Composable
private fun OptionsBar(opts: AgentOpts, model: String, effort: String, onModel: (String) -> Unit, onEffort: (String) -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().background(p.bar).padding(start = 10.dp, end = 10.dp, top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (opts.models.isNotEmpty()) Picker("模型", if (model.isEmpty()) "默认" else opts.modelLabel(model), listOf("" to "默认") + opts.models.map { it.id to it.label }, model, onModel)
        val efforts = opts.effortsFor(model)
        if (efforts.isNotEmpty()) Picker("思考", if (effort.isEmpty()) "默认" else effortLabel(effort), listOf("" to "默认") + efforts.map { it to effortLabel(it) }, effort, onEffort)
    }
}

@Composable
fun Picker(label: String, value: String, choices: List<Pair<String, String>>, selected: String, onPick: (String) -> Unit) {
    val p = LocalPalette.current
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.clip(RoundedCornerShape(16.dp)).background(p.surface).clickable { open = true }.padding(start = 12.dp, end = 6.dp, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("$label · ", color = p.sub, fontSize = 13.sp)
            Text(value, color = p.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Icon(Icons.Filled.KeyboardArrowDown, null, tint = p.sub, modifier = Modifier.size(18.dp))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for ((id, name) in choices) DropdownMenuItem(
                text = { Text(name, fontWeight = if (id == selected) FontWeight.SemiBold else FontWeight.Normal, color = if (id == selected) p.brand else p.text) },
                onClick = { open = false; onPick(id) },
            )
        }
    }
}

@Composable
private fun TimeSeparator(ts: Long) {
    val p = LocalPalette.current
    Text(fullTime(ts), color = p.faint, fontSize = 12.sp, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp))
}

@Composable
private fun TypingRow(agent: String, text: String) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 56.dp, top = 4.dp, bottom = 4.dp)) {
        AgentAvatar(agent, 38.dp)
        Spacer(Modifier.width(8.dp))
        Column(Modifier.clip(RoundedCornerShape(8.dp)).background(p.bubbleAgent).padding(horizontal = 12.dp, vertical = 9.dp)) {
            if (text.isNotBlank()) Text(text.takeLast(600), color = p.onBubbleAgent, fontSize = 16.sp, lineHeight = 23.sp, maxLines = 10, overflow = TextOverflow.Ellipsis)
            Text("正在输入…", color = p.brand, fontSize = 12.sp)
        }
    }
}

private fun copyText(ctx: Context, text: String) {
    (ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("AgentHub", text))
    Toast.makeText(ctx, "已复制", Toast.LENGTH_SHORT).show()
}

/** One message. Long-press opens the menu every messenger has: copy, forward, select several. */
@Composable
private fun MessageRow(key: String, agent: String, m: Msg, selecting: Boolean, selected: Boolean, onToggle: () -> Unit, onMultiSelect: () -> Unit, onCopy: () -> Unit, onForward: () -> Unit) {
    val p = LocalPalette.current
    var expanded by rememberSaveable(m.id) { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    val press = Modifier.combinedClickable(
        interactionSource = remember { MutableInteractionSource() }, indication = null,
        onClick = { if (selecting) onToggle() else if (m.role == "tool" || m.role == "reasoning") expanded = !expanded else if (m.failed != null) Hub.retry(key, m) },
        onLongClick = { if (selecting) onToggle() else menu = true },
    )
    Box(Modifier.fillMaxWidth()) {
    // anchored at the side the bubble is on
    Box(Modifier.align(if (m.role == "user") Alignment.TopEnd else Alignment.TopStart).padding(horizontal = 56.dp)) {
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text("复制") }, onClick = { menu = false; onCopy() })
            if (m.id > 0) {
                DropdownMenuItem(text = { Text("转发") }, onClick = { menu = false; onForward() })
                DropdownMenuItem(text = { Text("多选") }, onClick = { menu = false; onMultiSelect() })
            }
            if (m.failed != null) DropdownMenuItem(text = { Text("重发") }, onClick = { menu = false; Hub.retry(key, m) })
        }
    }
    Row(Modifier.fillMaxWidth().background(if (selected) p.chip else if (menu) p.chip.copy(alpha = 0.5f) else androidx.compose.ui.graphics.Color.Transparent).then(press).padding(vertical = 4.dp), verticalAlignment = Alignment.Top) {
        if (selecting) {
            Box(Modifier.padding(start = 12.dp, top = 9.dp).size(20.dp).clip(CircleShape).background(if (selected) p.brand else p.chip), contentAlignment = Alignment.Center) {
                if (selected) Icon(Icons.Filled.Check, null, tint = p.onBrand, modifier = Modifier.size(14.dp))
            }
        }
        when (m.role) {
            "user" -> {
                Spacer(Modifier.width(56.dp))
                Column(Modifier.weight(1f).padding(end = 12.dp), horizontalAlignment = Alignment.End) {
                    val (body, files) = remember(m.text) { splitAttachments(m.text) }
                    Column(Modifier.widthIn(max = BUBBLE_MAX).alpha(if (m.pending) 0.6f else 1f).clip(RoundedCornerShape(8.dp)).background(p.bubbleMe).padding(horizontal = 12.dp, vertical = 9.dp)) {
                        if (body.isNotBlank() || files.isEmpty()) MarkdownText(body, p.onBubbleMe)
                        for (f in files) FileCard(f, top = body.isNotBlank() || f !== files.first())
                        if (m.fullLen > 0) FullLink(key, m, p.onBubbleMe)
                    }
                    val note = when {
                        m.failed != null -> null
                        m.note != null -> m.note
                        m.pending -> "发送中…"
                        m.origin == "app" -> "在电脑上发出"
                        m.origin == "agent" -> "来自其他 agent"
                        m.origin == "web" -> "在网页端发出"
                        else -> null
                    }
                    // every message carries its time, as it does on the computer
                    val line = listOfNotNull(if (m.failed == null && !m.pending) fullTime(m.ts) else null, note).joinToString(" · ")
                    if (line.isNotEmpty()) Text(line, color = p.faint, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp))
                    if (m.failed != null) Row(Modifier.padding(top = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.Warning, null, tint = p.danger, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("没发出去：${m.failed.lineSequence().firstOrNull { it.isNotBlank() }?.take(160) ?: ""}　点一下重发", color = p.danger, fontSize = 12.sp, maxLines = 4, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            "agent" -> {
                Spacer(Modifier.width(12.dp))
                AgentAvatar(agent, 38.dp)
                Spacer(Modifier.width(8.dp))
                Column(Modifier.weight(1f).padding(end = 44.dp)) {
                    Column(Modifier.widthIn(max = BUBBLE_MAX).clip(RoundedCornerShape(8.dp)).background(p.bubbleAgent).padding(horizontal = 12.dp, vertical = 9.dp)) {
                        MarkdownText(m.text, p.onBubbleAgent)
                        if (m.fullLen > 0) FullLink(key, m, p.onBubbleAgent)
                    }
                    Text(fullTime(m.ts), color = p.faint, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp, start = 2.dp))
                }
            }
            "tool", "reasoning" -> {
                Spacer(Modifier.width(58.dp))
                Box(Modifier.weight(1f).padding(end = 44.dp)) {
                    Text(
                        (if (m.role == "reasoning") "思考  " else "") + m.text,
                        color = p.sub, fontSize = 12.sp, lineHeight = 17.sp,
                        fontFamily = if (m.role == "tool") FontFamily.Monospace else FontFamily.Default,
                        fontStyle = if (m.role == "reasoning") FontStyle.Italic else FontStyle.Normal,
                        maxLines = if (expanded) Int.MAX_VALUE else 2, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = BUBBLE_MAX).fillMaxWidth().clip(RoundedCornerShape(6.dp)).background(if (p.dark) p.surface else androidx.compose.ui.graphics.Color(0xFFE4E4E4)).padding(horizontal = 9.dp, vertical = 6.dp),
                    )
                }
            }
            "error" -> {
                Spacer(Modifier.width(58.dp))
                Text(m.text, color = p.danger, fontSize = 13.sp, modifier = Modifier.weight(1f).padding(end = 44.dp).clip(RoundedCornerShape(6.dp)).background(p.surface).padding(horizontal = 10.dp, vertical = 7.dp))
            }
            else -> Text(m.text, color = p.faint, fontSize = 12.sp, textAlign = TextAlign.Center, maxLines = if (expanded) Int.MAX_VALUE else 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(horizontal = 32.dp))
        }
    }
    }
}

/** Very long messages arrive cut; this pulls the rest from the computer. */
@Composable
private fun FullLink(key: String, m: Msg, color: androidx.compose.ui.graphics.Color) {
    Text("… 显示全文（共 ${m.fullLen} 字）", color = color, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(top = 6.dp).clickable { Hub.loadFull(key, m) })
}

/** A file sent with a message, the way messengers show one: name and size. */
@Composable
private fun FileCard(f: FileRef, top: Boolean) {
    val p = LocalPalette.current
    Row(Modifier.padding(top = if (top) 6.dp else 0.dp).widthIn(min = 180.dp).clip(RoundedCornerShape(6.dp)).background(p.surface).padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(34.dp).clip(RoundedCornerShape(6.dp)).background(p.brand), contentAlignment = Alignment.Center) {
            Text(f.name.substringAfterLast('.', "").take(4).uppercase().ifEmpty { "FILE" }, color = p.onBrand, fontSize = 10.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.width(9.dp))
        Column {
            Text(f.name, color = p.text, fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(f.size, color = p.sub, fontSize = 11.sp)
        }
    }
}

/** Name and size of a picked document. */
private fun attachmentOf(ctx: Context, uri: Uri): Attachment {
    var name = uri.lastPathSegment?.substringAfterLast('/') ?: "file"; var size = -1L
    try {
        ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                c.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let { i -> c.getString(i)?.takeIf { it.isNotBlank() }?.let { name = it } }
                c.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 }?.let { i -> if (!c.isNull(i)) size = c.getLong(i) }
            }
        }
        if (size < 0) ctx.contentResolver.openAssetFileDescriptor(uri, "r")?.use { size = it.length }
    } catch (e: Exception) {}
    return Attachment(uri.toString(), name, size)
}

@Composable
private fun InputBar(hint: String, files: Boolean = false, onSend: (String, List<Attachment>) -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    var text by rememberSaveable { mutableStateOf("") }
    val picked = remember { mutableStateListOf<Attachment>() }
    // any kind of file: PDF, pictures, documents… (the system's own picker, so no storage permission is needed)
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        for (u in uris.take(9 - picked.size)) {
            val a = attachmentOf(ctx, u)
            when {
                a.size <= 0 -> Toast.makeText(ctx, "读不到「${a.name}」", Toast.LENGTH_SHORT).show()
                a.size > 64L * 1024 * 1024 -> Toast.makeText(ctx, "「${a.name}」有 ${fmtSize(a.size)}，超过 64 MB 的上限", Toast.LENGTH_LONG).show()
                picked.none { it.uri == a.uri } -> picked.add(a)
            }
        }
    }
    Column(Modifier.fillMaxWidth().background(p.bar)) {
        Box(Modifier.fillMaxWidth().height(0.5.dp).background(p.divider))
        for (a in picked.toList()) {
            Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("📎", fontSize = 14.sp)
                Spacer(Modifier.width(6.dp))
                Text(a.name, color = p.text, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Text(fmtSize(a.size), color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 8.dp))
                Icon(Icons.Filled.Close, "移除", tint = p.sub, modifier = Modifier.size(30.dp).clip(CircleShape).clickable { picked.remove(a) }.padding(7.dp))
            }
        }
        Row(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.Bottom) {
            if (files) {
                Icon(Icons.Filled.Add, "发送文件", tint = p.text, modifier = Modifier.size(40.dp).clip(CircleShape).clickable { picker.launch(arrayOf("*/*")) }.padding(8.dp))
                Spacer(Modifier.width(4.dp))
            }
            BasicTextField(
                value = text, onValueChange = { text = it },
                textStyle = TextStyle(color = p.text, fontSize = 16.sp, lineHeight = 22.sp),
                cursorBrush = SolidColor(p.brand), maxLines = 6,
                modifier = Modifier.weight(1f).clip(RoundedCornerShape(8.dp)).background(p.surface).heightIn(min = 40.dp).padding(horizontal = 12.dp, vertical = 9.dp),
                decorationBox = { inner -> Box(contentAlignment = Alignment.CenterStart) { if (text.isEmpty()) Text(if (picked.isEmpty()) hint else "说点什么（可不填）", color = p.faint, fontSize = 16.sp); inner() } },
            )
            Spacer(Modifier.width(8.dp))
            val can = text.isNotBlank() || picked.isNotEmpty()
            Text("发送", color = if (can) p.onBrand else p.faint, fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(if (can) p.brand else p.chip).clickable(enabled = can) { onSend(text, picked.toList()); text = ""; picked.clear() }.padding(horizontal = 16.dp, vertical = 10.dp))
        }
    }
}

@Composable
private fun SelectionBar(enabled: Boolean, onForward: () -> Unit, onCopy: () -> Unit) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().background(p.bar)) {
        Box(Modifier.fillMaxWidth().height(0.5.dp).background(p.divider))
        Row(Modifier.fillMaxWidth().navigationBarsPadding().height(60.dp), horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.CenterVertically) {
            BarAction(AhIcons.Forward, "转发", enabled, onForward)
            BarAction(AhIcons.Copy, "复制", enabled, onCopy)
        }
    }
}

@Composable
private fun BarAction(icon: ImageVector, label: String, enabled: Boolean, onClick: () -> Unit) {
    val p = LocalPalette.current
    val c = if (enabled) p.text else p.faint
    Column(Modifier.clip(RoundedCornerShape(8.dp)).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 28.dp, vertical = 6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(icon, label, tint = c, modifier = Modifier.size(24.dp))
        Text(label, color = c, fontSize = 12.sp)
    }
}
