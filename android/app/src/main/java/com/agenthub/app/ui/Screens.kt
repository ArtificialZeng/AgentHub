package com.agenthub.app.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Refresh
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.Conn
import com.agenthub.app.Hub
import com.agenthub.app.HubSession
import com.agenthub.app.SearchHit
import com.agenthub.app.agentLabel
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ---------------------------------------------------------------------------------------------------------------------
// 动态: the newest reply of every conversation, newest first — a feed of what the agents have been saying.
// ---------------------------------------------------------------------------------------------------------------------
@Composable
fun MomentsScreen() {
    val p = LocalPalette.current
    val threads by Hub.threads.collectAsStateWithLifecycle()
    val counts by Hub.unread.collectAsStateWithLifecycle()
    val read by Hub.readTs.collectAsStateWithLifecycle()
    val allBefore by Hub.readAllBefore.collectAsStateWithLifecycle()
    val feed = remember(threads) { threads.filter { !it.isSub && it.lastAgentTs > 0 && it.lastAgentText.isNotBlank() }.sortedByDescending { it.lastAgentTs } }
    // the feed comes back where it was left (see Nav)
    val feedState = rememberLazyListState(Nav.momentsIndex, Nav.momentsOffset)
    LaunchedEffect(feedState) { snapshotFlow { feedState.firstVisibleItemIndex to feedState.firstVisibleItemScrollOffset }.collect { Nav.momentsIndex = it.first; Nav.momentsOffset = it.second } }
    Column(Modifier.fillMaxSize().background(p.bg)) {
        TopBar("动态", "每个对话的最新回复") {
            IconButton(onClick = { Hub.resync() }) { Icon(Icons.Filled.Refresh, "刷新", tint = p.text) }
        }
        if (feed.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) { Text("还没有回复。agent 回复后，摘要会出现在这里。", color = p.sub, fontSize = 15.sp, textAlign = TextAlign.Center) }
        } else LazyColumn(Modifier.fillMaxSize().background(p.surface), state = feedState) {
            items(feed, key = { it.key }) { t ->
                Column(Modifier.fillMaxWidth().clickable { Nav.open(t.key) }) {
                    Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 16.dp, top = 14.dp, bottom = 12.dp)) {
                        AgentAvatar(t.agent, 42.dp)
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(t.name, color = p.name, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Spacer(Modifier.height(4.dp))
                            Text(plainText(t.lastAgentText, oneLine = false), color = p.text, fontSize = 15.sp, lineHeight = 22.sp, maxLines = 7, overflow = TextOverflow.Ellipsis)
                            Spacer(Modifier.height(8.dp))
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(ago(t.lastAgentTs), color = p.faint, fontSize = 12.sp)
                                if (t.running) Text("  ·  仍在继续", color = p.brand, fontSize = 12.sp)
                                Spacer(Modifier.weight(1f))
                                if (Hub.unreadOf(t, counts, read, allBefore) > 0) Box(Modifier.size(8.dp).clip(CircleShape).background(p.danger))
                            }
                        }
                    }
                    Box(Modifier.fillMaxWidth().padding(start = 68.dp).height(0.5.dp).background(p.divider))
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// 我: connection, notifications, pairing
// ---------------------------------------------------------------------------------------------------------------------
@Composable
fun MeScreen() {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val sessions by Hub.sessions.collectAsStateWithLifecycle()
    val current by Hub.current.collectAsStateWithLifecycle()
    val agents by Hub.agents.collectAsStateWithLifecycle()
    val hubName by Hub.hubName.collectAsStateWithLifecycle()
    val showTools by Hub.showTools.collectAsStateWithLifecycle()
    val sound by Hub.sound.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val syncOff by Hub.syncOff.collectAsStateWithLifecycle()
    val report by Hub.syncReport.collectAsStateWithLifecycle()
    val preloadLeft by Hub.preloadLeft.collectAsStateWithLifecycle()
    val hubVersion by Hub.hubVersion.collectAsStateWithLifecycle()
    LaunchedEffect(Unit) { Hub.refreshSyncInfo() }
    var syncing by remember { mutableStateOf(setOf<String>()) }
    var unpairing by remember { mutableStateOf<HubSession?>(null) }
    var naming by remember { mutableStateOf<HubSession?>(null) }
    var paste by remember { mutableStateOf(false) }
    var code by remember { mutableStateOf("") }
    var notifOk by remember { mutableStateOf(Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) }
    val askNotif = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { notifOk = it }
    val scan = rememberLauncherForActivityResult(ScanContract()) { r -> r.contents?.let { Nav.pendingPair = it } }

    Column(Modifier.fillMaxSize().background(p.bg)) {
        TopBar("我")
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
            Row(Modifier.fillMaxWidth().background(p.surface).padding(18.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(56.dp).clip(RoundedCornerShape(12.dp)).background(Color(0xFF0F9D6E)), contentAlignment = Alignment.Center) { Icon(AhIcons.Chats, null, tint = Color.White, modifier = Modifier.size(30.dp)) }
                Spacer(Modifier.width(14.dp))
                Column {
                    Text("AgentHub", color = p.text, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                    Text("与AI对话 · v${com.agenthub.app.BuildConfig.VERSION_NAME}", color = p.sub, fontSize = 14.sp)
                }
            }

            Section("电脑")
            for (s in sessions) ComputerRow(s, s === current, onSelect = { Nav.switchTo(s.id); Nav.tab = 0 }, onRename = { naming = s }, onUnpair = { unpairing = s })
            Action("添加电脑（扫码）") { scan.launch(scanOptions()) }
            Action("粘贴配对码") { paste = true }
            Action("立即同步") { Hub.resync(); Toast.makeText(ctx, "已请求同步", Toast.LENGTH_SHORT).show() }
            Text("每台电脑默认同步，关掉开关后这台电脑的内容不再到这台手机，配对保留。手机和每台电脑都只连到中继，互相不知道对方的 IP；内容在两端加密，中继只看到密文。", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp))

            if (agents.isNotEmpty()) {
                Section("${hubName.ifBlank { "电脑" }} 上的 agent")
                for (a in agents) {
                    val state = when (a.status) { "running" -> "正在工作"; "idle" -> "空闲"; "error" -> "出错 ${a.detail}".trim(); "starting" -> "启动中"; else -> a.status }
                    val busy = a.id in syncing
                    val on = a.id !in syncOff
                    Column(Modifier.fillMaxWidth().background(p.surface)) {
                        Row(Modifier.fillMaxWidth().padding(start = 18.dp, end = 8.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            AgentAvatar(a.id, 34.dp)
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(agentLabel(a.id), color = p.text, fontSize = 16.sp)
                                Text(if (on) state else "同步已关闭", color = if (a.status == "error" && on) p.danger else p.sub, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                // what the computer has mirrored of this agent: so "is everything here?" has an answer
                                val r = report.firstOrNull { it.agent == a.id }
                                if (on && r != null) {
                                    val main = r.threads - r.subs
                                    Text("$main 个对话" + (if (r.subs > 0) " + ${r.subs} 个子对话" else "") + " · 已同步内容 ${r.withItems} 个 · ${r.items} 条" + (if (r.pending > 0) " · 还在读取 ${r.pending} 个" else ""),
                                        color = if (r.pending > 0) p.amber else p.sub, fontSize = 12.sp)
                                    for (n in r.notes) Text(n, color = p.faint, fontSize = 11.sp)
                                }
                            }
                            // sync just this agent again, now
                            if (on) Text(if (busy) "同步中…" else "立即同步", color = if (busy) p.faint else p.brand, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(enabled = !busy) {
                                    syncing = syncing + a.id
                                    scope.launch { val msg = Hub.syncAgent(a.id); syncing = syncing - a.id; Toast.makeText(ctx, msg, Toast.LENGTH_SHORT).show() }
                                }.padding(horizontal = 12.dp, vertical = 8.dp))
                            // on by default; off = this agent's conversations no longer come to this phone
                            Switch(checked = on, onCheckedChange = { Hub.setSync(a.id, it) }, colors = SwitchDefaults.colors(checkedTrackColor = p.brand))
                            Spacer(Modifier.width(10.dp))
                        }
                        Box(Modifier.fillMaxWidth().padding(start = 64.dp).height(0.5.dp).background(p.divider))
                    }
                }
                Text("默认全部同步：电脑在后台把每个 agent 的每个对话完整读进来，手机再把每个对话最新的消息提前取好，点开不用等。" + (if (preloadLeft > 0) "手机还在预取 $preloadLeft 个对话。" else "") + "「立即同步」让这个 agent 马上重新同步一遍；关掉右边的开关后，它的对话不再同步到这台手机。", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp))
            }

            Section("手机上的备份")
            val bk by Hub.backup.collectAsStateWithLifecycle()
            val auto by Hub.autoBackup.collectAsStateWithLifecycle()
            Line("已存到这台手机", "${bk.messages} 条消息" + if (bk.at > 0) " · 完整备份于${ago(bk.at)}" else "", p.sub)
            if (bk.running) Action("正在备份 ${bk.done}/${bk.total} 个对话，点这里暂停", p.amber) { current?.stopBackup() }
            else Action(if (bk.at > 0) "把新内容也备份过来" else "把全部对话完整备份到手机") { current?.startBackup() }
            if (bk.error.isNotBlank()) Text(bk.error, color = p.amber, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 6.dp))
            Toggle("自动保持完整备份", auto) { current?.setAutoBackup(it) }
            Text("每个对话最近的消息总是会存一份。完整备份把全部历史逐条取到手机，电脑关机或没有网络时也能翻看和搜索。数据只存在这台手机里，断开电脑时一起清除。", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp))

            Section("通知")
            if (!notifOk) Action("允许通知（回复和授权请求会弹窗提醒）") { if (Build.VERSION.SDK_INT >= 33) askNotif.launch(Manifest.permission.POST_NOTIFICATIONS) }
            else Line("通知", "已开启", p.brand)
            Toggle("App 打开时的提示音", sound) { Hub.setSound(it) }
            Action("通知声音和弹窗样式（系统设置）") {
                try { ctx.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) {}
            }
            Action("允许后台运行（否则锁屏后可能收不到）") {
                try { ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) {}
            }
            Text("在系统设置里把 AgentHub 的电池策略设为「无限制」，并允许自启动。", color = p.sub, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp))

            Section("显示")
            Toggle("显示工具调用和思考过程", showTools) { Hub.setShowTools(it) }

            Section("关于")
            val about = remember { aboutInfo(ctx) }
            for ((k, v) in about) Line(k, v, p.sub)
            if (hubVersion.isNotBlank()) Line("电脑端 AgentHub", "$hubVersion（${hubName.ifBlank { "电脑" }}）", p.sub)
            Action("复制版本信息") {
                val text = "AgentHub " + about.joinToString(" · ") { "${it.first} ${it.second}" }
                (ctx.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager).setPrimaryClip(android.content.ClipData.newPlainText("AgentHub", text))
                Toast.makeText(ctx, "已复制", Toast.LENGTH_SHORT).show()
            }
            Spacer(Modifier.height(32.dp))
        }
    }
    unpairing?.let { s ->
        AlertDialog(
            onDismissRequest = { unpairing = null },
            title = { Text("断开「${s.hubName.value.ifBlank { "电脑" }}」？") },
            text = { Text("这台手机将不再接收它的对话，从它缓存的内容也会清空。之后可以重新扫码添加。") },
            confirmButton = { TextButton(onClick = { unpairing = null; if (Nav.openKey != null) Nav.close(); Hub.unpair(s.id) }) { Text("断开", color = p.danger) } },
            dismissButton = { TextButton(onClick = { unpairing = null }) { Text("取消") } },
        )
    }
    naming?.let { s -> RenameComputerDialog(s) { naming = null } }
    if (paste) AlertDialog(
        onDismissRequest = { paste = false },
        title = { Text("粘贴配对码") },
        text = { OutlinedTextField(value = code, onValueChange = { code = it }, placeholder = { Text("agenthub://pair?…") }, maxLines = 4, modifier = Modifier.fillMaxWidth()) },
        confirmButton = { TextButton(enabled = code.isNotBlank(), onClick = { paste = false; Nav.pendingPair = code.trim(); code = "" }) { Text("下一步") } },
        dismissButton = { TextButton(onClick = { paste = false }) { Text("取消") } },
    )
}

/** What is installed on this phone: version, when it was built and installed, and the device it runs on. */
private fun aboutInfo(ctx: android.content.Context): List<Pair<String, String>> {
    val fmt = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.getDefault())
    val installed = try { fmt.format(java.util.Date(ctx.packageManager.getPackageInfo(ctx.packageName, 0).lastUpdateTime)) } catch (e: Exception) { "" }
    return listOf(
        "版本" to "${com.agenthub.app.BuildConfig.VERSION_NAME}（构建号 ${com.agenthub.app.BuildConfig.VERSION_CODE}）",
        "构建时间" to com.agenthub.app.BuildConfig.BUILD_TIME,
        "安装时间" to installed,
        "手机" to "${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE}",
        "包名" to ctx.packageName,
    )
}

/** One paired computer: tap to look at it, plus rename / disconnect. */
@Composable
private fun ComputerRow(s: HubSession, current: Boolean, onSelect: () -> Unit, onRename: () -> Unit, onUnpair: () -> Unit) {
    val p = LocalPalette.current
    val c by s.conn.collectAsStateWithLifecycle()
    val on by s.hubOnline.collectAsStateWithLifecycle()
    val name by s.hubName.collectAsStateWithLifecycle()
    val sync by s.lastSync.collectAsStateWithLifecycle()
    val paused by s.paused.collectAsStateWithLifecycle()
    Column(Modifier.fillMaxWidth().background(p.surface)) {
        Row(Modifier.fillMaxWidth().clickable(onClick = onSelect).padding(start = 18.dp, end = 6.dp, top = 10.dp, bottom = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).clip(CircleShape).background(if (c == Conn.ONLINE && on) p.brand else p.faint))
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(name.ifBlank { "电脑" } + if (current) "（当前）" else "", color = p.text, fontSize = 16.sp, fontWeight = if (current) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val state = if (paused) "同步已关闭" else if (c != Conn.ONLINE) "正在连接中继…" else if (on) "在线" else "离线"
                Text("$state · 中继 ${s.pairing.broker.substringAfter("://")}" + if (sync > 0) " · ${ago(sync)}同步" else "", color = p.sub, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            // on by default; off = nothing from this computer comes to this phone until it is switched on again
            Switch(checked = !paused, onCheckedChange = { Hub.setPaused(s.id, !it) }, colors = SwitchDefaults.colors(checkedTrackColor = p.brand))
            Spacer(Modifier.width(4.dp))
            Text("改名", color = p.brand, fontSize = 14.sp, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = onRename).padding(horizontal = 10.dp, vertical = 8.dp))
            Text("断开", color = p.danger, fontSize = 14.sp, modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClick = onUnpair).padding(horizontal = 10.dp, vertical = 8.dp))
        }
        Box(Modifier.fillMaxWidth().padding(start = 18.dp).height(0.5.dp).background(p.divider))
    }
}

@Composable
internal fun Toggle(label: String, on: Boolean, onChange: (Boolean) -> Unit) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().background(p.surface)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label, color = p.text, fontSize = 16.sp, modifier = Modifier.weight(1f))
            Switch(checked = on, onCheckedChange = onChange, colors = SwitchDefaults.colors(checkedTrackColor = p.brand))
        }
        Box(Modifier.fillMaxWidth().padding(start = 18.dp).height(0.5.dp).background(p.divider))
    }
}

@Composable
internal fun Section(title: String) {
    val p = LocalPalette.current
    Text(title, color = p.sub, fontSize = 13.sp, modifier = Modifier.padding(start = 18.dp, top = 18.dp, bottom = 6.dp))
}

@Composable
private fun Line(label: String, value: String, valueColor: Color) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().background(p.surface)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 13.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label, color = p.text, fontSize = 16.sp)
            Spacer(Modifier.width(12.dp))
            Text(value, color = valueColor, fontSize = 14.sp, textAlign = TextAlign.End, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        }
        Box(Modifier.fillMaxWidth().padding(start = 18.dp).height(0.5.dp).background(p.divider))
    }
}

@Composable
internal fun Action(label: String, color: Color = LocalPalette.current.brand, onClick: () -> Unit) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().background(p.surface).clickable(onClick = onClick)) {
        Text(label, color = color, fontSize = 16.sp, modifier = Modifier.padding(horizontal = 18.dp, vertical = 14.dp))
        Box(Modifier.fillMaxWidth().padding(start = 18.dp).height(0.5.dp).background(p.divider))
    }
}

internal fun scanOptions() = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("对准电脑上 AgentHub 显示的二维码").setBeepEnabled(false).setOrientationLocked(false)

// ---------------------------------------------------------------------------------------------------------------------
// First run: pair with the computer by scanning the QR code AgentHub shows there.
// ---------------------------------------------------------------------------------------------------------------------
@Composable
fun PairScreen() {
    val p = LocalPalette.current
    var paste by remember { mutableStateOf(false) }
    var code by remember { mutableStateOf("") }
    var bad by remember { mutableStateOf(false) }
    val scan = rememberLauncherForActivityResult(ScanContract()) { r -> r.contents?.let { Nav.pendingPair = it } }
    Column(Modifier.fillMaxSize().background(p.surface).statusBarsPadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 28.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Spacer(Modifier.height(72.dp))
        Box(Modifier.size(88.dp).clip(RoundedCornerShape(20.dp)).background(Color(0xFF0F9D6E)), contentAlignment = Alignment.Center) { Icon(AhIcons.Chats, null, tint = Color.White, modifier = Modifier.size(48.dp)) }
        Spacer(Modifier.height(18.dp))
        Text("AgentHub", color = p.text, fontSize = 30.sp, fontWeight = FontWeight.Bold)
        Text("与AI对话", color = p.sub, fontSize = 16.sp)
        Spacer(Modifier.height(36.dp))
        Column(Modifier.widthIn(max = 420.dp)) {
            Step("1", "在电脑上打开 AgentHub 网页，进入「手机配对」。")
            Step("2", "用下面的按钮扫描页面上的二维码。")
            Step("3", "之后在任何网络下打开 App，都能看到电脑上所有 agent 的对话并发消息。")
        }
        Spacer(Modifier.height(28.dp))
        Text("扫码配对", color = p.onBrand, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center,
            modifier = Modifier.widthIn(max = 420.dp).fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.brand).clickable { bad = false; scan.launch(scanOptions()) }.padding(vertical = 14.dp))
        Spacer(Modifier.height(10.dp))
        Text("粘贴配对码", color = p.brand, fontSize = 15.sp, modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable { bad = false; paste = true }.padding(10.dp))
        if (bad) Text("这不是 AgentHub 的配对码，请重新扫描。", color = p.danger, fontSize = 14.sp, modifier = Modifier.padding(top = 8.dp))
        Spacer(Modifier.height(24.dp))
        Text("手机和电脑互相不需要知道对方的 IP，所有内容端到端加密。", color = p.faint, fontSize = 12.sp, textAlign = TextAlign.Center)
        Spacer(Modifier.height(24.dp))
    }
    if (paste) AlertDialog(
        onDismissRequest = { paste = false },
        title = { Text("粘贴配对码") },
        text = { OutlinedTextField(value = code, onValueChange = { code = it }, placeholder = { Text("agenthub://pair?…") }, maxLines = 4, modifier = Modifier.fillMaxWidth()) },
        confirmButton = { TextButton(enabled = code.isNotBlank(), onClick = { paste = false; Nav.pendingPair = code.trim(); code = "" }) { Text("下一步") } },
        dismissButton = { TextButton(onClick = { paste = false }) { Text("取消") } },
    )
}

@Composable
private fun Step(n: String, text: String) {
    val p = LocalPalette.current
    Row(Modifier.padding(vertical = 6.dp), verticalAlignment = Alignment.Top) {
        Box(Modifier.size(22.dp).clip(CircleShape).background(p.chip), contentAlignment = Alignment.Center) { Text(n, color = p.text, fontSize = 12.sp, fontWeight = FontWeight.Bold) }
        Spacer(Modifier.width(10.dp))
        Text(text, color = p.text, fontSize = 15.sp, lineHeight = 22.sp)
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Search: conversation names (on the phone) + message text (on the computer, across every agent)
// ---------------------------------------------------------------------------------------------------------------------
@Composable
fun SearchScreen(onBack: () -> Unit) {
    val p = LocalPalette.current
    val threads by Hub.threads.collectAsStateWithLifecycle()
    var q by Nav::searchQuery
    var hits by remember { mutableStateOf<List<SearchHit>?>(emptyList()) }
    var busy by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(q) {
        val query = q.trim()
        if (query.length < 2) { hits = emptyList(); busy = false; return@LaunchedEffect }
        busy = true
        delay(450) // wait for a pause in typing
        hits = Hub.search(query)
        busy = false
    }
    val named = remember(threads, q) { val s = q.trim(); if (s.isEmpty()) emptyList() else threads.filter { it.name.contains(s, true) || agentLabel(it.agent).contains(s, true) }.take(8) }

    Column(Modifier.fillMaxSize().background(p.bg)) {
        Row(Modifier.fillMaxWidth().background(p.bar).statusBarsPadding().height(56.dp).padding(end = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回", tint = p.text) }
            BasicTextField(
                value = q, onValueChange = { q = it.take(80) }, singleLine = true,
                textStyle = TextStyle(color = p.text, fontSize = 16.sp), cursorBrush = SolidColor(p.brand),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search), keyboardActions = KeyboardActions(onSearch = {}),
                modifier = Modifier.weight(1f).focusRequester(focus).clip(RoundedCornerShape(8.dp)).background(p.surface).padding(horizontal = 12.dp, vertical = 9.dp),
                decorationBox = { inner -> Box { if (q.isEmpty()) Text("搜索对话和聊天记录", color = p.faint, fontSize = 16.sp); inner() } },
            )
        }
        LazyColumn(Modifier.fillMaxSize()) {
            if (named.isNotEmpty()) {
                item { Section("对话") }
                items(named, key = { "t" + it.key }) { t ->
                    Row(Modifier.fillMaxWidth().background(p.surface).clickable { Nav.open(t.key) }.padding(horizontal = 14.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
                        AgentAvatar(t.agent, 38.dp); Spacer(Modifier.width(12.dp))
                        Text(t.name, color = p.text, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            val h = hits
            if (q.trim().length >= 2) {
                item { Section(if (busy) "聊天记录 · 搜索中…" else if (h == null) "聊天记录 · 电脑没有响应" else "聊天记录 · ${h.size} 条") }
                if (h != null) items(h, key = { "m" + it.msg.id }) { hit ->
                    val k = "${hit.agent}:${hit.thread}"
                    Row(Modifier.fillMaxWidth().background(p.surface).clickable { Nav.open(k) }.padding(horizontal = 14.dp, vertical = 9.dp), verticalAlignment = Alignment.Top) {
                        AgentAvatar(hit.agent, 38.dp); Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Row {
                                Text(Hub.threadName(k), color = p.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                Text(shortTime(hit.msg.ts), color = p.faint, fontSize = 12.sp)
                            }
                            Text(snippet(hit.msg.text, q.trim()), color = p.sub, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

/** The part of the message around the match. */
private fun snippet(text: String, q: String): String {
    val flat = text.replace('\n', ' ')
    val i = flat.indexOf(q, ignoreCase = true)
    return if (i <= 30) flat else "…" + flat.substring(i - 24)
}
