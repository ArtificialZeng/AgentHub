@file:OptIn(ExperimentalFoundationApi::class)

package com.agenthub.app.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.basicMarquee
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.AgentInfo
import com.agenthub.app.Attn
import com.agenthub.app.Conn
import com.agenthub.app.Hub
import com.agenthub.app.ThreadInfo
import com.agenthub.app.previewText
import com.agenthub.app.agentLabel
import com.journeyapps.barcodescanner.ScanContract
import kotlinx.coroutines.launch

@Composable
fun connectionText(): String {
    val conn by Hub.conn.collectAsStateWithLifecycle()
    val online by Hub.hubOnline.collectAsStateWithLifecycle()
    return when {
        Hub.paused.collectAsStateWithLifecycle().value -> "同步已关闭"
        conn == Conn.CONNECTING -> "正在连接…"
        conn == Conn.OFF -> "未连接"
        online -> "在线"
        else -> "离线"
    }
}

@Composable
fun ChatListScreen() {
    val p = LocalPalette.current
    val threads by Hub.threads.collectAsStateWithLifecycle()
    val agents by Hub.agents.collectAsStateWithLifecycle()
    val counts by Hub.unread.collectAsStateWithLifecycle()
    val read by Hub.readTs.collectAsStateWithLifecycle()
    val allBefore by Hub.readAllBefore.collectAsStateWithLifecycle()
    val attn by Hub.attn.collectAsStateWithLifecycle()
    val conn by Hub.conn.collectAsStateWithLifecycle()
    val online by Hub.hubOnline.collectAsStateWithLifecycle()
    val lastSync by Hub.lastSync.collectAsStateWithLifecycle()
    val hubName by Hub.hubName.collectAsStateWithLifecycle()
    val filter = Nav.filter
    val scope = rememberCoroutineScope()
    var newChat by remember { mutableStateOf(false) }
    var computers by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf<ThreadInfo?>(null) }
    var forwarding by remember { mutableStateOf<ThreadInfo?>(null) }
    var fullName by remember { mutableStateOf<ThreadInfo?>(null) }

    val syncOff by Hub.syncOff.collectAsStateWithLifecycle()
    val paused by Hub.paused.collectAsStateWithLifecycle()
    // the list comes back where it was left (see Nav)
    val listState = rememberLazyListState(Nav.listIndex, Nav.listOffset)
    LaunchedEffect(listState) { snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }.collect { Nav.listIndex = it.first; Nav.listOffset = it.second } }
    val agentIds = remember(agents, threads, syncOff) { (agents.map { it.id } + threads.map { it.agent }).distinct().filter { it !in syncOff } }
    // Sub-conversations (an agent's sub-agents) are folded into the conversation that started them.
    val tree = remember(threads) { SubTree(threads) }
    val shown = remember(threads, filter) { tree.top.let { l -> if (filter.isEmpty()) l else l.filter { it.agent == filter } } }

    Column(Modifier.fillMaxSize().background(p.bg)) {
        Box {
            // the title is the computer switcher: every paired computer, and "add another one"
            TopBar("AgentHub", "与AI对话 · ${hubName.ifBlank { "电脑" }} ${connectionText()}", onTitleClick = { computers = true }) {
                IconButton(onClick = { Nav.searching = true }) { Icon(Icons.Filled.Search, "搜索", tint = p.text) }
                // with an agent chip selected, "+" means "a new conversation with that agent": no need to ask which one
                IconButton(onClick = { if (filter.isNotEmpty() && filter != "hub") Nav.open("$filter:") else newChat = true }) { Icon(Icons.Filled.Add, if (filter.isNotEmpty()) "和 ${agentLabel(filter)} 开新对话" else "新建对话", tint = p.text) }
            }
            ComputerMenu(computers) { computers = false }
        }
        if (paused) Notice("这台电脑的同步已关闭，在「我」里可以重新打开。")
        else if (conn == Conn.ONLINE && !online && lastSync == 0L) Notice("已连上中继，但这台电脑上的 AgentHub 不在线。")
        else if (conn != Conn.ONLINE || !online) Notice(if (conn != Conn.ONLINE) "未连接，显示的是上次同步的内容。" else "这台电脑离线，显示的是上次同步的内容。")
        for (a in attn) AttnRow(a) { if (a.thread.isNotEmpty()) Nav.open(a.key) }

        AgentChips(agentIds, agents, filter) { Nav.filter = it; Nav.listIndex = 0; Nav.listOffset = 0; scope.launch { listState.scrollToItem(0) } }

        if (shown.isEmpty()) {
            Column(Modifier.fillMaxSize().padding(32.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                Text(if (lastSync == 0L) "正在等待电脑同步对话…" else "这里还没有对话", color = p.sub, fontSize = 15.sp)
                if (lastSync != 0L) { Spacer(Modifier.height(6.dp)); Text(if (filter.isNotEmpty()) "点右上角 + 和 ${agentLabel(filter)} 开始聊" else "点右上角 + 和一个 agent 开始聊", color = p.faint, fontSize = 13.sp) }
            }
        } else {
            // When something new lands on top (a reply, a pin) and the list was at its start, stay at the start.
            LaunchedEffect(shown.firstOrNull()?.key) { if (listState.firstVisibleItemIndex <= 1) listState.scrollToItem(0) }
            LazyColumn(Modifier.fillMaxSize().background(p.surface), state = listState) {
                items(shown, key = { it.key }) { t ->
                    ThreadRow(
                        t, Hub.unreadOf(t, counts, read, allBefore), selected = Nav.openKey == t.key, subs = tree.count(t.key),
                        onClick = { Nav.open(t.key) }, onRename = { renaming = t }, onForwardAll = { forwarding = t }, onFullName = { fullName = t },
                    )
                }
                item { Spacer(Modifier.height(24.dp)) }
            }
        }
    }

    if (newChat) NewChatDialog(onDismiss = { newChat = false }) { agent -> newChat = false; Nav.open("$agent:") }
    renaming?.let { RenameDialog(it) { renaming = null } }
    forwarding?.let { ForwardDialog(it.key, null) { forwarding = null } }
    fullName?.let { FullNameDialog(it) { fullName = null } }
}

/** Drop-down under the "AgentHub" title: pick which computer to look at, or add one. */
@Composable
private fun ComputerMenu(expanded: Boolean, onDismiss: () -> Unit) {
    val p = LocalPalette.current
    val sessions by Hub.sessions.collectAsStateWithLifecycle()
    val current by Hub.current.collectAsStateWithLifecycle()
    val scan = rememberLauncherForActivityResult(ScanContract()) { r -> r.contents?.let { Nav.pendingPair = it } }
    DropdownMenu(expanded = expanded, onDismissRequest = onDismiss) {
        Text("选择电脑", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
        for (s in sessions) {
            val c by s.conn.collectAsStateWithLifecycle()
            val on by s.hubOnline.collectAsStateWithLifecycle()
            val name by s.hubName.collectAsStateWithLifecycle()
            val th by s.threads.collectAsStateWithLifecycle()
            val un by s.unread.collectAsStateWithLifecycle()
            val unread = remember(th, un) { Hub.unreadTotal(s) }
            DropdownMenuItem(
                text = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(9.dp).clip(CircleShape).background(if (c == Conn.ONLINE && on) p.brand else p.faint))
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.width(190.dp)) {
                            Text(name.ifBlank { "电脑" }, color = p.text, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = if (s === current) FontWeight.SemiBold else FontWeight.Normal)
                            Text(if (c != Conn.ONLINE) "正在连接…" else if (on) "在线 · ${th.size} 个对话" else "离线", color = p.sub, fontSize = 12.sp)
                        }
                        if (unread > 0) Badge(unread)
                        if (s === current) { Spacer(Modifier.width(8.dp)); Icon(Icons.Filled.Check, "当前", tint = p.brand, modifier = Modifier.size(18.dp)) }
                    }
                },
                onClick = { onDismiss(); if (s !== current) Nav.switchTo(s.id) },
            )
        }
        HorizontalDivider()
        DropdownMenuItem(text = { Text("＋ 添加电脑（扫码）", color = p.brand) }, onClick = { onDismiss(); scan.launch(scanOptions()) })
    }
}

@Composable
fun Notice(text: String) {
    val p = LocalPalette.current
    Text(text, color = p.amber, fontSize = 13.sp, modifier = Modifier.fillMaxWidth().background(p.amberBg).padding(horizontal = 16.dp, vertical = 8.dp))
}

/** An agent is blocked on the human: shown above everything until it is answered on the computer. */
@Composable
fun AttnRow(a: Attn, onClick: () -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().background(p.amberBg).clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Filled.Warning, null, tint = p.amber, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text("${Hub.displayName(a.key)} ${if (a.kind == "permission") "正在等待授权" else "需要你回应"}", color = p.amber, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (a.text.isNotBlank()) Text(a.text, color = p.amber, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        Text("知道了", color = p.amber, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable { Hub.dismissAttn(a) }.padding(8.dp))
    }
}

/**
 * "全部" + one chip per agent. Tap = filter. Long-press a chip and drag it sideways to change the order; the order is
 * remembered on this phone.
 */
@Composable
private fun AgentChips(ids: List<String>, agents: List<AgentInfo>, filter: String, onFilter: (String) -> Unit) {
    val p = LocalPalette.current
    val saved by Hub.chipOrder.collectAsStateWithLifecycle()
    var order by remember(ids, saved) { mutableStateOf(saved.filter { it in ids } + ids.filter { it !in saved }) }
    var dragging by remember { mutableStateOf<String?>(null) }
    var dragX by remember { mutableStateOf(0f) }
    val widths = remember { mutableStateMapOf<String, Int>() }
    val gap = with(LocalDensity.current) { 8.dp.toPx() }
    Row(
        Modifier.fillMaxWidth().background(p.bg).horizontalScroll(rememberScrollState(), enabled = dragging == null).padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Chip("全部", filter.isEmpty(), null) { onFilter("") }
        for (id in order) key(id) {
            val held = dragging == id
            Box(
                Modifier.zIndex(if (held) 1f else 0f)
                    .graphicsLayer { translationX = if (held) dragX else 0f; scaleX = if (held) 1.1f else 1f; scaleY = if (held) 1.1f else 1f; alpha = if (held) 0.9f else 1f }
                    .onGloballyPositioned { widths[id] = it.size.width }
                    .pointerInput(id) {
                        detectDragGesturesAfterLongPress(
                            onDragStart = { dragging = id; dragX = 0f },
                            onDragEnd = { dragging = null; dragX = 0f; Hub.setChipOrder(order) },
                            onDragCancel = { dragging = null; dragX = 0f },
                            onDrag = { change, amount ->
                                change.consume()
                                dragX += amount.x
                                val i = order.indexOf(id)
                                // past the middle of a neighbour: trade places with it, and keep the chip under the finger
                                if (dragX > 0 && i < order.lastIndex) {
                                    val step = (widths[order[i + 1]] ?: 0) + gap
                                    if (dragX > step / 2) { order = order.toMutableList().apply { add(i + 1, removeAt(i)) }; dragX -= step }
                                } else if (dragX < 0 && i > 0) {
                                    val step = (widths[order[i - 1]] ?: 0) + gap
                                    if (dragX < -step / 2) { order = order.toMutableList().apply { add(i - 1, removeAt(i)) }; dragX += step }
                                }
                            },
                        )
                    },
            ) {
                Chip(agentLabel(id), filter == id, agents.firstOrNull { it.id == id }?.status ?: "") { onFilter(if (filter == id) "" else id) }
            }
        }
    }
}

@Composable
private fun Chip(label: String, on: Boolean, status: String?, onClick: () -> Unit) {
    val p = LocalPalette.current
    Row(
        Modifier.clip(RoundedCornerShape(16.dp)).background(if (on) p.brand else p.chip).clickable(onClick = onClick).padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (status != null) {
            val dot = when (status) { "running" -> p.amber; "idle" -> if (on) p.onBrand else p.brand; "error" -> p.danger; else -> p.faint }
            Box(Modifier.size(7.dp).clip(CircleShape).background(dot)); Spacer(Modifier.width(6.dp))
        }
        Text(label, color = if (on) p.onBrand else p.text, fontSize = 13.sp)
    }
}

/** Conversations and the sub-conversations hanging under them. */
class SubTree(threads: List<ThreadInfo>) {
    private val keys = threads.map { it.key }.toHashSet()
    private val kids: Map<String, List<ThreadInfo>> = threads.filter { it.isSub && it.parentKey in keys }.groupBy { it.parentKey }
    /** What the conversation list shows: everything that is not somebody's sub-conversation. */
    val top: List<ThreadInfo> = threads.filter { !it.isSub || it.parentKey !in keys }
    fun count(key: String): Int = kids[key].orEmpty().sumOf { 1 + count(it.key) }
    /** All sub-conversations under a conversation, each with how deep it sits (1 = started by the conversation itself). */
    fun below(key: String, depth: Int = 1): List<Pair<ThreadInfo, Int>> = kids[key].orEmpty().sortedByDescending { it.activity }.flatMap { listOf(it to depth) + below(it.key, depth + 1) }
}

/** The sub-conversations of one conversation: what its agent's sub-agents were asked and what they reported. */
@Composable
fun SubListScreen(parentKey: String, onBack: () -> Unit) {
    val p = LocalPalette.current
    val threads by Hub.threads.collectAsStateWithLifecycle()
    val tree = remember(threads) { SubTree(threads) }
    val rows = remember(threads, parentKey) { tree.below(parentKey) }
    val parent = remember(threads, parentKey) { threads.firstOrNull { it.key == parentKey } }
    Column(Modifier.fillMaxSize().background(p.bg)) {
        TopBar(parent?.name ?: "子对话", "${rows.size} 个子对话 · 这个对话的 agent 派出的子代理", onBack = onBack, agent = parentKey.substringBefore(':'), caret = false)
        if (rows.isEmpty()) Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) { Text("没有子对话", color = p.sub, fontSize = 15.sp) }
        else LazyColumn(Modifier.fillMaxSize().background(p.surface)) {
            if (parent != null) item(key = "parent") {
                Text("上级对话：${parent.name}", color = p.brand, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.fillMaxWidth().clickable { Nav.open(parentKey) }.padding(horizontal = 16.dp, vertical = 12.dp))
            }
            items(rows, key = { it.first.key }) { (t, depth) ->
                Column(Modifier.fillMaxWidth().background(if (Nav.openKey == t.key) p.chip else p.surface).clickable { Nav.open(t.key) }) {
                    Row(Modifier.fillMaxWidth().padding(start = (14 + (depth - 1) * 18).dp, end = 14.dp, top = 10.dp, bottom = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        AgentAvatar(t.agent, 38.dp)
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(t.name, color = p.text, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                Spacer(Modifier.width(8.dp))
                                Text(shortTime(t.activity), color = p.faint, fontSize = 12.sp)
                            }
                            Spacer(Modifier.height(2.dp))
                            val preview = if (t.lastTs == 0L) (if (t.count > 0) "${t.count} 条记录" else "点开查看") else plainText(previewText(t.lastText))
                            Text((if (t.running) "正在工作… " else "") + preview, color = p.sub, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    Box(Modifier.fillMaxWidth().padding(start = (64 + (depth - 1) * 18).dp).height(0.5.dp).background(p.divider))
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
private fun ThreadRow(t: ThreadInfo, unread: Int, selected: Boolean, subs: Int = 0, onClick: () -> Unit, onRename: () -> Unit, onForwardAll: () -> Unit, onFullName: () -> Unit) {
    val p = LocalPalette.current
    var menu by remember { mutableStateOf(false) }
    val pinned = t.pin > 0
    Box {
        Row(
            // pinned conversations sit on a slightly darker row, like in a messenger
            Modifier.fillMaxWidth().background(if (selected) p.chip else if (pinned) p.bg else p.surface).combinedClickable(onClick = onClick, onLongClick = { menu = true }).padding(start = 14.dp, top = 11.dp, bottom = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box {
                AgentAvatar(t.agent, 48.dp)
                if (unread > 0) Badge(unread, Modifier.align(Alignment.TopEnd).offset(x = 6.dp, y = (-5).dp))
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f).padding(end = 14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    // The avatar says which agent it is, so this is the conversation's own name. While the row is
                    // held (its menu is open) a name that does not fit scrolls slowly from right to left.
                    Text(t.name, color = p.text, fontSize = 16.sp, maxLines = 1, overflow = if (menu) TextOverflow.Clip else TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).then(if (menu) Modifier.basicMarquee(iterations = Int.MAX_VALUE, initialDelayMillis = 250, velocity = 38.dp) else Modifier))
                    Spacer(Modifier.width(8.dp))
                    Text(shortTime(t.activity), color = p.faint, fontSize = 12.sp)
                }
                Spacer(Modifier.height(3.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (t.running) { Text("正在回复… ", color = p.brand, fontSize = 13.sp) }
                    val preview = when {
                        t.lastTs == 0L -> if (t.count > 0) "${t.count} 条记录" else "点开查看"
                        t.lastRole == "user" -> "你：" + plainText(previewText(t.lastText))
                        else -> plainText(previewText(t.lastText))
                    }
                    Text(preview, color = p.sub, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    // its agent's sub-agents: folded in here, one tap away
                    if (subs > 0) {
                        Spacer(Modifier.width(6.dp))
                        Text("子对话 $subs ›", color = p.brand, fontSize = 12.sp, modifier = Modifier.clip(RoundedCornerShape(10.dp)).background(p.chip).clickable { Nav.showSubs(t.key) }.padding(horizontal = 8.dp, vertical = 3.dp))
                    }
                    if (pinned) { Spacer(Modifier.width(6.dp)); Text("置顶", color = p.faint, fontSize = 11.sp) }
                }
            }
        }
        Box(Modifier.align(Alignment.BottomEnd).fillMaxWidth().padding(start = 74.dp).height(0.5.dp).background(p.divider))
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(text = { Text("显示全名") }, onClick = { menu = false; onFullName() })
            if (subs > 0) DropdownMenuItem(text = { Text("子对话（$subs）") }, onClick = { menu = false; Nav.showSubs(t.key) })
            DropdownMenuItem(text = { Text(if (pinned) "取消置顶" else "置顶") }, onClick = { menu = false; Hub.pin(t.key, !pinned) })
            DropdownMenuItem(text = { Text("重命名") }, onClick = { menu = false; onRename() })
            DropdownMenuItem(text = { Text("转发全部对话") }, onClick = { menu = false; onForwardAll() })
        }
    }
}
