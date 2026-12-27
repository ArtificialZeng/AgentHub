package com.agenthub.app.ui

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.AgentInfo
import com.agenthub.app.AgentOpts
import com.agenthub.app.effortLabel
import com.agenthub.app.Conn
import com.agenthub.app.ForwardTarget
import com.agenthub.app.Hub
import com.agenthub.app.HubSession
import com.agenthub.app.ThreadInfo
import com.agenthub.app.agentLabel
import kotlinx.coroutines.launch

/** Rename a conversation. The agent prefix is fixed; what follows is free (project name, a number…). */
@Composable
fun RenameDialog(t: ThreadInfo, onDone: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var field by remember { mutableStateOf(TextFieldValue(t.name, TextRange(t.name.length))) } // cursor at the end
    val name = field.text
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun save(v: String) { busy = true; error = null; scope.launch { val e = Hub.rename(t.key, v); busy = false; if (e == null) onDone() else error = e } }
    AlertDialog(
        onDismissRequest = { if (!busy) onDone() },
        title = { Text("重命名对话") },
        text = {
            Column {
                OutlinedTextField(value = field, onValueChange = { field = if (it.text.length > 60) it.copy(text = it.text.take(60), selection = TextRange(60)) else it }, singleLine = true, modifier = Modifier.fillMaxWidth())
                Spacer(Modifier.height(8.dp))
                Text("名称随意改，比如项目名加编号。它是 ${agentLabel(t.agent)} 的对话这一点由头像表示，不用写进名字里。", color = p.sub, fontSize = 13.sp)
                if (t.alias.isNotBlank()) Text("原名：${t.title}", color = p.faint, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
                error?.let { Text(it, color = p.danger, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp)) }
            }
        },
        confirmButton = { TextButton(enabled = !busy && name.isNotBlank(), onClick = { save(name) }) { Text(if (busy) "保存中…" else "保存") } },
        dismissButton = {
            Row {
                if (t.alias.isNotBlank()) TextButton(enabled = !busy, onClick = { save("") }) { Text("恢复原名") }
                TextButton(enabled = !busy, onClick = onDone) { Text("取消") }
            }
        },
    )
}

@Composable
fun NewChatDialog(onDismiss: () -> Unit, onPick: (String) -> Unit) {
    val p = LocalPalette.current
    val allAgents by Hub.agents.collectAsStateWithLifecycle()
    val syncOff by Hub.syncOff.collectAsStateWithLifecycle()
    val agents = allAgents.filter { it.id !in syncOff }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("和谁开新对话？") },
        text = {
            Column {
                if (agents.isEmpty()) Text("还没有从电脑同步到 agent 列表。", color = p.sub)
                for (a in agents) {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable { onPick(a.id) }.padding(vertical = 8.dp, horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        AgentAvatar(a.id, 40.dp)
                        Spacer(Modifier.width(12.dp))
                        Column {
                            Text(agentLabel(a.id), color = p.text, fontSize = 16.sp)
                            Text(when (a.status) { "running" -> "正在工作"; "idle" -> "空闲"; "error" -> "出错：${a.detail}"; else -> a.status }, color = if (a.status == "error") p.danger else p.sub, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        },
        confirmButton = {},
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

private class TargetGroup(val hub: HubSession, val name: String, val online: Boolean, val agents: List<AgentInfo>, val threads: List<ThreadInfo>, val icons: Map<String, ImageBitmap>)

/**
 * Forward messages to other conversations — on this computer or any other paired one. ids = the selected messages;
 * ids == null = the whole conversation (on the same computer long histories are saved as a file the agent can read;
 * for another computer the phone carries the text across).
 */
@Composable
fun ForwardDialog(srcKey: String, ids: List<Long>?, onDone: (Boolean) -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val sessions by Hub.sessions.collectAsStateWithLifecycle()
    val current by Hub.current.collectAsStateWithLifecycle()
    val picked = remember { mutableStateListOf<ForwardTarget>() }   // empty thread = a new conversation with that agent
    var note by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // the computer being looked at first, then the others
    val groups = remember(sessions, current) {
        (listOfNotNull(current) + sessions.filter { it !== current }).map { s ->
            TargetGroup(s, s.hubName.value.ifBlank { "电脑" }, s.conn.value == Conn.ONLINE && s.hubOnline.value, s.agents.value,
                s.threads.value.filter { !(s === current && it.key == srcKey) && it.agent != "hub" && !it.isSub }, s.icons.value)
        }
    }
    fun toggle(t: ForwardTarget) { if (t in picked) picked.remove(t) else if (picked.size < 10) picked.add(t) }

    Dialog(onDismissRequest = { if (!busy) onDone(false) }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 28.dp).widthIn(max = 560.dp).fillMaxWidth().fillMaxHeight(0.9f).clip(RoundedCornerShape(14.dp)).background(p.surface)) {
            Row(Modifier.fillMaxWidth().padding(start = 18.dp, end = 6.dp, top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(if (ids == null) "转发全部对话" else "转发 ${ids.size} 条消息", color = p.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                    Text("来自 ${Hub.displayName(srcKey)}", color = p.sub, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                IconButton(enabled = !busy, onClick = { onDone(false) }) { Icon(Icons.Filled.Close, "关闭", tint = p.text) }
            }
            OutlinedTextField(value = note, onValueChange = { note = it.take(300) }, placeholder = { Text("附言（可选），例如：请基于这段对话继续") }, maxLines = 3,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp))

            LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
                for (g in groups) {
                    if (groups.size > 1) item(key = "h" + g.hub.id) {
                        Row(Modifier.fillMaxWidth().background(p.bg).padding(horizontal = 18.dp, vertical = 7.dp), verticalAlignment = Alignment.CenterVertically) {
                            Box(Modifier.size(8.dp).clip(CircleShape).background(if (g.online) p.brand else p.faint)); Spacer(Modifier.width(8.dp))
                            Text(g.name + if (g.hub === current) "（当前电脑）" else if (!g.online) "（离线）" else "", color = p.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                    item(key = "n" + g.hub.id) {
                        Column {
                            Text("开新对话", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(start = 18.dp, top = 8.dp, bottom = 6.dp))
                            LazyRow(contentPadding = PaddingValues(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                items(g.agents) { a ->
                                    val t = ForwardTarget(g.hub.id, a.id, ""); val on = t in picked
                                    Row(Modifier.clip(RoundedCornerShape(18.dp)).background(if (on) p.brand else p.chip).clickable { toggle(t) }.padding(start = 5.dp, end = 12.dp, top = 5.dp, bottom = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                                        AgentAvatar(a.id, 24.dp, icons = g.icons)
                                        Spacer(Modifier.width(6.dp))
                                        Text(agentLabel(a.id), color = if (on) p.onBrand else p.text, fontSize = 13.sp)
                                    }
                                }
                            }
                            if (g.threads.isNotEmpty()) Text("已有对话", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(start = 18.dp, top = 12.dp, bottom = 2.dp))
                        }
                    }
                    items(g.threads, key = { g.hub.id + "|" + it.key }) { th ->
                        val t = ForwardTarget(g.hub.id, th.agent, th.id); val on = t in picked
                        Row(Modifier.fillMaxWidth().clickable { toggle(t) }.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            AgentAvatar(th.agent, 38.dp, icons = g.icons)
                            Spacer(Modifier.width(12.dp))
                            Text(th.name, color = p.text, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                            Spacer(Modifier.width(8.dp))
                            Box(Modifier.size(22.dp).clip(CircleShape).background(if (on) p.brand else p.chip), contentAlignment = Alignment.Center) { if (on) Icon(Icons.Filled.Check, null, tint = p.onBrand, modifier = Modifier.size(15.dp)) }
                        }
                    }
                }
            }
            error?.let { Text("没转发成功：$it", color = p.danger, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 4.dp)) }
            val can = picked.isNotEmpty() && !busy
            Row(Modifier.fillMaxWidth().padding(16.dp).clip(RoundedCornerShape(10.dp)).background(if (can) p.brand else p.chip).clickable(enabled = can) {
                busy = true; error = null
                val dst = picked.toList()
                scope.launch {
                    val e = Hub.forward(srcKey, ids, dst, note)
                    busy = false
                    if (e == null) { Toast.makeText(ctx, "已转发到 ${dst.size} 个对话", Toast.LENGTH_SHORT).show(); onDone(true) } else error = e
                }
            }.padding(vertical = 13.dp), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                if (busy) { CircularProgressIndicator(color = p.sub, strokeWidth = 2.dp, modifier = Modifier.size(16.dp)); Spacer(Modifier.width(8.dp)) }
                Text(if (busy) "正在转发…" else if (picked.isEmpty()) "选择要转发到的对话" else "转发到 ${picked.size} 个对话", color = if (can) p.onBrand else p.faint, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/** The name a computer goes by in this app. It is stored on that computer, so every phone sees the same name. */
@Composable
fun RenameComputerDialog(hub: HubSession, onDone: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    val old = remember { hub.hubName.value }
    var field by remember { mutableStateOf(TextFieldValue(old, TextRange(old.length))) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    AlertDialog(
        onDismissRequest = { if (!busy) onDone() },
        title = { Text("给这台电脑起名") },
        text = {
            Column {
                OutlinedTextField(value = field, onValueChange = { field = if (it.text.length > 40) it.copy(text = it.text.take(40), selection = TextRange(40)) else it }, singleLine = true, modifier = Modifier.fillMaxWidth())
                Spacer(Modifier.height(8.dp))
                Text("比如「办公室 Mac」「家里台式机」。电脑多了以后靠它区分。", color = p.sub, fontSize = 13.sp)
                error?.let { Text(it, color = p.danger, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp)) }
            }
        },
        confirmButton = { TextButton(enabled = !busy && field.text.isNotBlank(), onClick = { busy = true; error = null; scope.launch { val e = Hub.renameComputer(hub.id, field.text); busy = false; if (e == null) onDone() else error = e } }) { Text(if (busy) "保存中…" else "保存") } },
        dismissButton = { TextButton(enabled = !busy, onClick = onDone) { Text("取消") } },
    )
}

/**
 * Model and thinking effort of an existing conversation. "沿用电脑上的设置" keeps whatever the conversation uses on the
 * computer; anything else applies to the messages sent from now on.
 */
@Composable
fun ThreadOptionsDialog(t: ThreadInfo, opts: AgentOpts, onDone: () -> Unit) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var model by remember { mutableStateOf(t.model) }
    var effort by remember { mutableStateOf(t.effort) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val keepModel = "沿用电脑上的设置" + if (t.ownModel.isNotBlank()) "（${opts.modelLabel(t.ownModel)}）" else ""
    val keepEffort = "沿用电脑上的设置" + if (t.ownEffort.isNotBlank()) "（${effortLabel(t.ownEffort)}）" else ""
    AlertDialog(
        onDismissRequest = { if (!busy) onDone() },
        title = { Text("模型与思考") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (opts.models.isNotEmpty()) Picker("模型", if (model.isEmpty()) keepModel else opts.modelLabel(model), listOf("" to keepModel) + opts.models.map { it.id to it.label }, model) { model = it; if (effort.isNotEmpty() && effort !in opts.effortsFor(it)) effort = "" }
                val efforts = opts.effortsFor(model)
                if (efforts.isNotEmpty()) Picker("思考", if (effort.isEmpty()) keepEffort else effortLabel(effort), listOf("" to keepEffort) + efforts.map { it to effortLabel(it) }, effort) { effort = it }
                Text("对之后从手机发出的消息生效。", color = p.sub, fontSize = 13.sp)
                error?.let { Text(it, color = p.danger, fontSize = 13.sp) }
            }
        },
        confirmButton = { TextButton(enabled = !busy, onClick = { busy = true; error = null; scope.launch { val e = Hub.setOptions(t.key, model, effort); busy = false; if (e == null) onDone() else error = e } }) { Text(if (busy) "保存中…" else "保存") } },
        dismissButton = { TextButton(enabled = !busy, onClick = onDone) { Text("取消") } },
    )
}

/** The whole name of a conversation (lists cut long names), with where it lives. The text can be selected and copied. */
@Composable
fun FullNameDialog(t: ThreadInfo, onDone: () -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val hubName by Hub.hubName.collectAsStateWithLifecycle()
    AlertDialog(
        onDismissRequest = onDone,
        title = { Row(verticalAlignment = Alignment.CenterVertically) { AgentAvatar(t.agent, 30.dp); Spacer(Modifier.width(10.dp)); Text("对话全名") } },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SelectionContainer { Text(t.name, color = p.text, fontSize = 17.sp, lineHeight = 24.sp) }
                Text("${agentLabel(t.agent)} · ${hubName.ifBlank { "电脑" }}" + if (t.cwd.isNotBlank()) " · 目录 ${t.cwd}" else "", color = p.sub, fontSize = 13.sp)
                if (t.alias.isNotBlank() && t.alias != t.title) SelectionContainer { Text("原名：${t.title}", color = p.sub, fontSize = 13.sp) }
            }
        },
        confirmButton = { TextButton(onClick = onDone) { Text("关闭") } },
        dismissButton = {
            TextButton(onClick = {
                (ctx.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager).setPrimaryClip(android.content.ClipData.newPlainText("AgentHub", t.name))
                Toast.makeText(ctx, "已复制", Toast.LENGTH_SHORT).show()
            }) { Text("复制") }
        },
    )
}
