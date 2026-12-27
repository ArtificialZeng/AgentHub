@file:OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)

package com.agenthub.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.basicMarquee
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.Banner
import com.agenthub.app.Hub
import com.agenthub.app.Pairing
import kotlinx.coroutines.delay

/** Where the user is. One conversation can be open at a time; on a wide screen it sits next to the list. */
object Nav {
    var tab by mutableStateOf(0)
    var openKey by mutableStateOf<String?>(null)
        private set
    var searching by mutableStateOf(false)
    // Kept here (not inside the screens) so that going into a conversation and back returns to exactly the same list:
    // the agent chip that was selected, the scroll position, the search that was typed.
    var filter by mutableStateOf("")
    var listIndex = 0
    var listOffset = 0
    var momentsIndex = 0
    var momentsOffset = 0
    var searchQuery by mutableStateOf("")
    /** The conversation whose sub-conversations (its agent's sub-agents) are being listed, if any. */
    var subsOf by mutableStateOf<String?>(null)
    /** Pairing code (scanned, pasted or opened as a link) waiting for the user's confirmation. */
    var pendingPair by mutableStateOf<String?>(null)

    /** Pages of the workbench, opened one on top of the other (see Work.kt). An open conversation lies above them. */
    var work by mutableStateOf<List<Work>>(emptyList())
    fun push(w: Work) { if (openKey != null) close(); work = work + w }
    fun pop() { work = work.dropLast(1) }
    fun replace(w: Work) { work = work.dropLast(1) + w }

    fun open(key: String) { openKey = key; Hub.open(key) }
    /** Open a conversation that lives on a specific computer (notification, pop-up). */
    fun openOn(hubId: String, key: String) { if (Hub.openOn(hubId, key)) { searching = false; openKey = key } }
    fun close() { openKey = null; Hub.close() }
    /** From a conversation (or its row) to the list of its sub-conversations. */
    fun showSubs(key: String) { if (openKey != null) close(); searching = false; tab = 0; subsOf = key }
    /** Look at another computer's conversations. */
    fun switchTo(hubId: String) { if (openKey != null) close(); work = emptyList(); searching = false; subsOf = null; filter = ""; listIndex = 0; listOffset = 0; momentsIndex = 0; momentsOffset = 0; Hub.select(hubId) }
}

fun splitKey(key: String): Pair<String, String> { val i = key.indexOf(':'); return key.substring(0, i) to key.substring(i + 1) }

@Composable
fun Root() {
    val p = LocalPalette.current
    val sessions by Hub.sessions.collectAsStateWithLifecycle()
    val banner by Hub.banner.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(p.bg)) {
        if (sessions.isEmpty()) PairScreen() else MainScreen()
        // pop-up for something that arrived in a conversation which is not on screen
        val b = banner
        LaunchedEffect(b?.at) { if (b != null) { delay(4500); if (Hub.banner.value?.at == b.at) Hub.banner.value = null } }
        AnimatedVisibility(
            visible = b != null, modifier = Modifier.align(Alignment.TopCenter),
            enter = slideInVertically { -it } + fadeIn(), exit = slideOutVertically { -it } + fadeOut(),
        ) { if (b != null) BannerCard(b) }
    }
    Nav.pendingPair?.let { link ->
        val pairing = remember(link) { Pairing.parse(link) }
        if (pairing == null) AlertDialog(
            onDismissRequest = { Nav.pendingPair = null },
            title = { Text("这不是 AgentHub 的配对码") },
            text = { Text("请扫描电脑上 AgentHub 网页「手机配对」里的二维码。") },
            confirmButton = { TextButton(onClick = { Nav.pendingPair = null }) { Text("好") } },
        ) else AlertDialog(
            onDismissRequest = { Nav.pendingPair = null },
            title = { Text(if (sessions.isEmpty()) "与这台电脑配对？" else "添加这台电脑？") },
            text = { Text("「${pairing.hubName}」上的 AgentHub。" + if (sessions.isNotEmpty()) "已有的电脑不受影响，点左上角的 AgentHub 可以切换。" else "") },
            confirmButton = { TextButton(onClick = { Nav.pendingPair = null; if (Nav.openKey != null) Nav.close(); Nav.tab = 0; Hub.pair(link) }) { Text("配对") } },
            dismissButton = { TextButton(onClick = { Nav.pendingPair = null }) { Text("取消") } },
        )
    }
}

@Composable
private fun BannerCard(b: Banner) {
    val p = LocalPalette.current
    val icons = remember(b.hub) { Hub.session(b.hub)?.icons?.value ?: emptyMap() }
    Row(
        Modifier.statusBarsPadding().padding(horizontal = 10.dp, vertical = 8.dp).widthIn(max = 560.dp).fillMaxWidth()
            .shadow(10.dp, RoundedCornerShape(14.dp)).clip(RoundedCornerShape(14.dp)).background(if (b.attention) p.amberBg else p.surface)
            .border(0.5.dp, p.divider, RoundedCornerShape(14.dp))
            .clickable { Hub.banner.value = null; if (b.key == "hub:notify" && Hub.home.value != null) { Nav.switchTo(b.hub); Nav.tab = 1 } else { Nav.tab = 0; Nav.openOn(b.hub, b.key) } }.padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (b.attention) Icon(Icons.Filled.Warning, null, tint = p.amber, modifier = Modifier.size(38.dp).padding(6.dp))
        else AgentAvatar(b.key.substringBefore(':'), 38.dp, icons = icons)
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(b.title, color = if (b.attention) p.amber else p.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(b.text.replace('\n', ' '), color = if (b.attention) p.amber else p.sub, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun MainScreen() {
    // Replies and permission requests are worth nothing if they cannot be shown: ask once, right after pairing.
    val ctx = LocalContext.current
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    LaunchedEffect(Unit) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) ask.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (maxWidth >= 720.dp) WideLayout() else NarrowLayout()
    }
}

/** Phone: one thing at a time, like a messenger. */
@Composable
private fun NarrowLayout() {
    val open = Nav.openKey
    // one step back at a time: conversation -> the list / search / feed it was opened from -> (search) -> the tabs
    val subs = Nav.subsOf
    val work = Nav.work
    BackHandler(enabled = open != null || Nav.searching || subs != null || work.isNotEmpty()) { if (open != null) Nav.close() else if (work.isNotEmpty()) Nav.pop() else if (subs != null) Nav.subsOf = null else { Nav.searching = false; Nav.searchQuery = "" } }
    when {
        open != null -> key(open) { ChatScreen(open, showBack = true, onBack = { Nav.close() }) }
        work.isNotEmpty() -> key(work.size, work.last()) { WorkPage(work.last()) { Nav.pop() } }
        subs != null -> key(subs) { SubListScreen(subs, onBack = { Nav.subsOf = null }) }
        Nav.searching -> SearchScreen(onBack = { Nav.searching = false; Nav.searchQuery = "" })
        else -> Column(Modifier.fillMaxSize()) {
            Box(Modifier.weight(1f)) { TabContent(Nav.tab) }
            BottomBar()
        }
    }
}

/** Tablet / unfolded: conversations on the left, the open one on the right. */
@Composable
private fun WideLayout() {
    val p = LocalPalette.current
    val open = Nav.openKey
    val subs = Nav.subsOf
    val work = Nav.work
    BackHandler(enabled = Nav.searching || subs != null || work.isNotEmpty()) { if (work.isNotEmpty()) { if (open != null) Nav.close() else Nav.pop() } else if (subs != null) Nav.subsOf = null else Nav.searching = false }
    Row(Modifier.fillMaxSize()) {
        Rail()
        Box(Modifier.width(380.dp).fillMaxHeight()) {
            if (subs != null) key(subs) { SubListScreen(subs, onBack = { Nav.subsOf = null }) }
            else if (Nav.searching) SearchScreen(onBack = { Nav.searching = false }) else TabContent(Nav.tab)
        }
        Box(Modifier.width(1.dp).fillMaxHeight().background(p.divider))
        Box(Modifier.weight(1f).fillMaxHeight()) {
            if (open != null) key(open) { ChatScreen(open, showBack = work.isNotEmpty(), onBack = { Nav.close() }) }
            else if (work.isNotEmpty()) key(work.size, work.last()) { WorkPage(work.last()) { Nav.pop() } }
            else Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                Icon(AhIcons.Chats, null, tint = p.faint, modifier = Modifier.size(56.dp))
                Spacer(Modifier.height(12.dp))
                Text("选择左侧的一个对话", color = p.sub, fontSize = 15.sp)
            }
        }
    }
}

@Composable
private fun TabContent(tab: Int) {
    when (tab) {
        0 -> ChatListScreen()
        1 -> WorkScreen()
        2 -> MomentsScreen()
        else -> MeScreen()
    }
}

private data class TabDef(val label: String, val icon: ImageVector)
private val TABS = listOf(TabDef("对话", AhIcons.Chats), TabDef("工作台", AhIcons.Work), TabDef("动态", AhIcons.Moments), TabDef("我", Icons.Filled.Person))

@Composable
private fun totalUnread(): Int {
    val threads by Hub.threads.collectAsStateWithLifecycle()
    val counts by Hub.unread.collectAsStateWithLifecycle()
    val read by Hub.readTs.collectAsStateWithLifecycle()
    val all by Hub.readAllBefore.collectAsStateWithLifecycle()
    return remember(threads, counts, read, all) { threads.sumOf { Hub.unreadOf(it, counts, read, all) } }
}

@Composable
private fun BottomBar() {
    val p = LocalPalette.current
    val unread = totalUnread()
    val waiting = workWaiting()
    Column(Modifier.fillMaxWidth().background(p.bar)) {
        Box(Modifier.fillMaxWidth().height(0.5.dp).background(p.divider))
        Row(Modifier.fillMaxWidth().navigationBarsPadding().height(56.dp)) {
            TABS.forEachIndexed { i, t ->
                val on = Nav.tab == i
                Column(
                    Modifier.weight(1f).fillMaxHeight().clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { Nav.tab = i },
                    verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Box {
                        Icon(t.icon, t.label, tint = if (on) p.brand else p.sub, modifier = Modifier.size(24.dp))
                        val n = if (i == 0) unread else if (i == 1) waiting else 0
                        if (n > 0) Badge(n, Modifier.align(Alignment.TopEnd).padding(start = 18.dp))
                    }
                    Text(t.label, color = if (on) p.brand else p.sub, fontSize = 11.sp, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal)
                }
            }
        }
    }
}

@Composable
private fun Rail() {
    val p = LocalPalette.current
    val unread = totalUnread()
    val waiting = workWaiting()
    Column(Modifier.width(72.dp).fillMaxHeight().background(p.bar).statusBarsPadding().navigationBarsPadding().padding(top = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        TABS.forEachIndexed { i, t ->
            val on = Nav.tab == i
            Column(
                Modifier.fillMaxWidth().height(64.dp).clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { Nav.tab = i },
                verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box {
                    Icon(t.icon, t.label, tint = if (on) p.brand else p.sub, modifier = Modifier.size(26.dp))
                    val n = if (i == 0) unread else if (i == 1) waiting else 0
                    if (n > 0) Badge(n, Modifier.align(Alignment.TopEnd).padding(start = 20.dp))
                }
                Text(t.label, color = if (on) p.brand else p.sub, fontSize = 11.sp, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal)
            }
        }
    }
}

@Composable
fun Badge(n: Int, modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    Box(modifier) {
        Box(Modifier.clip(CircleShape).background(p.danger).padding(horizontal = 5.dp, vertical = 1.dp), contentAlignment = Alignment.Center) {
            Text(if (n > 99) "99+" else n.toString(), color = Color.White, fontSize = 10.sp, fontWeight = FontWeight.Bold, lineHeight = 13.sp)
        }
    }
}

/**
 * Top bar used by every screen: title, optional subtitle, back arrow, actions. `agent` puts that agent's avatar before
 * the title (so the title needs no agent name). A title that does not fit scrolls sideways a couple of times instead of
 * being cut. `caret` adds the ▾ that marks the title as a menu.
 */
@Composable
fun TopBar(
    title: String, subtitle: String? = null, onBack: (() -> Unit)? = null, onTitleClick: (() -> Unit)? = null,
    agent: String? = null, caret: Boolean = true, actions: @Composable RowScope.() -> Unit = {},
) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().background(p.bar).statusBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            if (onBack != null) IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回", tint = p.text) } else Spacer(Modifier.width(4.dp))
            if (agent != null) { AgentAvatar(agent, 34.dp); Spacer(Modifier.width(4.dp)) }
            Column(
                Modifier.weight(1f).clip(RoundedCornerShape(8.dp))
                    .then(if (onTitleClick != null) Modifier.clickable(onClick = onTitleClick) else Modifier).padding(horizontal = 8.dp, vertical = 4.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title, color = p.text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                        modifier = Modifier.weight(1f, fill = false).basicMarquee(iterations = 2, initialDelayMillis = 900, velocity = 36.dp))
                    if (onTitleClick != null && caret) Icon(Icons.Filled.KeyboardArrowDown, "选择电脑", tint = p.sub, modifier = Modifier.size(20.dp))
                }
                if (!subtitle.isNullOrBlank()) Text(subtitle, color = p.sub, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            actions()
        }
        Box(Modifier.fillMaxWidth().height(0.5.dp).background(p.divider))
    }
}
