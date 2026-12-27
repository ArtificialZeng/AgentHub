package com.agenthub.app

import android.content.Context
import android.content.SharedPreferences
import android.graphics.BitmapFactory
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.eclipse.paho.client.mqttv3.IMqttDeliveryToken
import org.eclipse.paho.client.mqttv3.MqttAsyncClient
import org.eclipse.paho.client.mqttv3.MqttCallbackExtended
import org.eclipse.paho.client.mqttv3.MqttConnectOptions
import org.eclipse.paho.client.mqttv3.MqttMessage
import org.eclipse.paho.client.mqttv3.persist.MemoryPersistence
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap

enum class Conn { OFF, CONNECTING, ONLINE }

data class SearchHit(val agent: String, val thread: String, val msg: Msg)
/** Where a forward goes: a conversation (or, with an empty thread, a new one) with an agent on one of the computers. */
data class ForwardTarget(val hub: String, val agent: String, val thread: String)
/** Pop-up shown inside the app when something arrives for a conversation that is not on screen. */
data class Banner(val hub: String, val key: String, val title: String, val text: String, val attention: Boolean, val at: Long)

/** How far the complete copy of all conversations on this phone is. */
data class Backup(val running: Boolean = false, val done: Int = 0, val total: Int = 0, val messages: Long = 0, val at: Long = 0, val error: String = "")
/** What the computer answered when it could not do something; the text is meant for the user. */
class RpcError(message: String) : Exception(message)

private const val TAG = "AgentHub"

private val HOME_TOPICS = setOf("runs", "gates", "projects", "agents", "automations", "settings")

/**
 * One paired computer: its own relay connection, its own conversations. Talks to AgentHub on that computer through the
 * relay (see Core.kt for the encryption); neither side ever learns the other's address.
 * All state changes happen on Hub's single background thread.
 */
class HubSession(val id: String, val pairing: Pairing) {
    private val app get() = Hub.app
    private val prefs get() = Hub.prefs
    private val scope get() = Hub.scope
    private val db = MsgDb(Hub.app, "cache-$id.db")

    val conn = MutableStateFlow(Conn.OFF)
    val hubOnline = MutableStateFlow(false)
    val hubName = MutableStateFlow(pairing.hubName)
    val agents = MutableStateFlow<List<AgentInfo>>(emptyList())
    val threads = MutableStateFlow<List<ThreadInfo>>(emptyList())
    val messages = MutableStateFlow<Map<String, List<Msg>>>(emptyMap())
    val hasMore = MutableStateFlow<Map<String, Boolean>>(emptyMap())
    val loading = MutableStateFlow<Set<String>>(emptySet())
    val unread = MutableStateFlow<Map<String, Int>>(emptyMap())
    val readTs = MutableStateFlow<Map<String, Long>>(emptyMap())
    val readAllBefore = MutableStateFlow(0L)
    val attn = MutableStateFlow<List<Attn>>(emptyList())
    val typing = MutableStateFlow<Map<String, String>>(emptyMap())
    val lastSync = MutableStateFlow(0L)
    /** Avatar of each agent: the icon of its own app as installed on that computer. */
    val icons = MutableStateFlow<Map<String, ImageBitmap>>(emptyMap())
    /** Per agent: the models and thinking efforts that can be picked for a conversation. */
    val options = MutableStateFlow<Map<String, AgentOpts>>(emptyMap())
    /** Everything syncs by default. These are the exceptions the user switched off in settings: single agents… */
    val syncOff = MutableStateFlow<Set<String>>(emptySet())
    /** …or this whole computer (the pairing stays, the connection is closed until it is switched on again). */
    val paused = MutableStateFlow(false)
    private var rawThreads: List<ThreadInfo> = emptyList() // as sent by the computer, before the per-agent switch is applied
    /** Version of AgentHub running on that computer. */
    val hubVersion = MutableStateFlow("")
    /** The computer's own account of how complete its copy of each agent's conversations is. */
    val syncReport = MutableStateFlow<List<SyncLine>>(emptyList())
    /** Conversations whose newest messages are still being fetched in the background. */
    val preloadLeft = MutableStateFlow(0)
    /** Does AgentHub on that computer have the workbench (projects, tasks, review, terminals…)? */
    val workbench = MutableStateFlow(false)
    /** What the workbench tab shows: open questions, tasks, projects, agents. Kept from last time while offline. */
    val home = MutableStateFlow<JSONObject?>(null)
    /** Goes up whenever the computer says that something of this kind changed ("runs", "worktrees", "terminals"…). */
    val wbRev = MutableStateFlow<Map<String, Int>>(emptyMap())
    val backup = MutableStateFlow(Backup())
    val autoBackup = MutableStateFlow(false)
    private var backupJob: Job? = null
    private var backupResume = false // it was cut off: go on when the computer is back
    private val backed = HashMap<String, Long>() // conversations copied completely, up to this message
    private var homeJob: Job? = null
    // Which version of the conversation list we hold (from the last complete reply of this run of the computer's hub):
    // on reconnect only what changed since is asked for.
    private var epoch = 0L
    private var seq = 0L
    private val cachedHi = HashMap<String, Long>()          // newest item cached per conversation
    private val preloadQueue = LinkedHashSet<String>()
    private var preloadJob: Job? = null
    private val refreshing = HashSet<String>()
    /** What a message of ours that is still on its way (or failed) was made of, so it can be sent again as it was. */
    private val localDraft = HashMap<Long, Pair<String, List<Attachment>>>()

    @Volatile var openKey: String? = null
        private set

    private var client: MqttAsyncClient? = null
    private var keys: RelayKeys? = null
    private var offset = 0L                 // computer clock − phone clock
    private var generation = 0
    private var connectJob: Job? = null
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JSONObject>>()
    private val stateParts = HashMap<String, MutableList<JSONObject>>()
    private val fullParts = HashMap<String, Array<String?>>()
    private val fetched = HashSet<String>()
    private val typingAt = HashMap<String, Long>()
    private var localId = -1L
    private var presenceSince = 0L
    private var lastClockRetry = 0L
    private var lastStateSave = 0L
    private var iconsAsked = false

    private fun now() = System.currentTimeMillis()
    private fun split(key: String): Pair<String, String> { val i = key.indexOf(':'); return key.substring(0, i) to key.substring(i + 1) }
    private fun pk(name: String) = "$id.$name"
    private fun stateFile() = File(app.filesDir, "state-$id.json")
    private fun iconFile() = File(app.filesDir, "icons-$id.json")
    private fun homeFile() = File(app.filesDir, "home-$id.json")
    private fun backedFile() = File(app.filesDir, "backup-$id.json")

    private fun <T> loadMap(name: String, conv: (Long) -> T): Map<String, T> = try {
        val o = JSONObject(prefs.getString(pk(name), "{}") ?: "{}")
        o.keys().asSequence().associateWith { conv(o.getLong(it)) }
    } catch (e: Exception) { emptyMap() }
    private fun saveMap(name: String, m: Map<String, Number>) { prefs.edit().putString(pk(name), JSONObject(m as Map<*, *>).toString()).apply() }

    fun start() {
        readAllBefore.value = prefs.getLong(pk("readAllBefore"), 0)
        unread.value = loadMap("unread") { it.toInt() }
        readTs.value = loadMap("readTs") { it }
        syncOff.value = try { JSONArray(prefs.getString(pk("syncOff"), "[]")).let { a -> (0 until a.length()).map { a.getString(it) }.toSet() } } catch (e: Exception) { emptySet() }
        paused.value = prefs.getBoolean(pk("paused"), false)
        autoBackup.value = prefs.getBoolean(pk("autoBackup"), false)
        try { if (homeFile().exists()) { home.value = JSONObject(homeFile().readText()); workbench.value = true; learnNames() } } catch (e: Exception) {}
        try { if (backedFile().exists()) { val o = JSONObject(backedFile().readText()); for (k in o.keys()) backed[k] = o.getLong(k) } } catch (e: Exception) {}
        backup.value = Backup(done = backed.size, messages = try { db.count() } catch (e: Exception) { 0 }, at = prefs.getLong(pk("backupAt"), 0))
        loadStateCache()
        try { cachedHi.putAll(db.maxIds()) } catch (e: Exception) { Log.w(TAG, "cache unreadable", e) }
        try { if (iconFile().exists()) setIcons(JSONObject(iconFile().readText())) } catch (e: Exception) {}
        connect()
    }

    /** Stop talking to this computer. With [forget], also tell it and wipe everything cached from it. */
    suspend fun shutdown(forget: Boolean) {
        if (forget) { publish("bye", JSONObject()); delay(300) }
        generation++
        connectJob?.cancel(); backupJob?.cancel()
        closeClient()
        conn.value = Conn.OFF
        if (forget) {
            db.clear(); db.close()
            app.deleteDatabase("cache-$id.db")
            stateFile().delete(); iconFile().delete(); homeFile().delete(); backedFile().delete()
            prefs.edit().remove(pk("unread")).remove(pk("readTs")).remove(pk("readAllBefore")).remove(pk("syncOff")).remove(pk("paused")).remove(pk("autoBackup")).remove(pk("backupAt")).apply()
        }
    }

    // ---------------------------------------------------------------- connection
    private fun brokerUri(b: String) = when {
        b.startsWith("mqtts://") -> "ssl://" + b.removePrefix("mqtts://")
        b.startsWith("mqtt://") -> "tcp://" + b.removePrefix("mqtt://")
        else -> b
    }
    private fun topic(s: String) = "ah1/${keys!!.room}/$s"

    private fun closeClient() {
        val c = client; client = null
        if (c != null) Thread { try { c.disconnectForcibly(500, 1000) } catch (e: Exception) {}; try { c.close(true) } catch (e: Exception) {} }.start()
    }

    fun connect() {
        if (paused.value) return
        val p = pairing
        val gen = ++generation
        connectJob?.cancel()
        closeClient()
        val k = try { Crypto.derive(p.secret) } catch (e: Exception) { return }
        keys = k
        conn.value = Conn.CONNECTING
        connectJob = scope.launch {
            var wait = 1000L
            while (isActive && gen == generation) {
                var c: MqttAsyncClient? = null
                try {
                    val cl = MqttAsyncClient(brokerUri(p.broker), "ah-dev-${Hub.devId}-${now() % 100000}", MemoryPersistence())
                    c = cl
                    cl.setCallback(object : MqttCallbackExtended {
                        override fun connectComplete(reconnect: Boolean, serverURI: String?) { scope.launch { if (gen == generation) onConnected(cl) } }
                        override fun connectionLost(cause: Throwable?) { scope.launch { if (gen == generation) conn.value = Conn.CONNECTING } }
                        override fun messageArrived(topic: String?, message: MqttMessage) {
                            val json = try { Crypto.open(k, "h2d", message.payload) } catch (e: Exception) { return } // not ours
                            scope.launch { if (gen == generation) try { onMessage(JSONObject(json)) } catch (e: Exception) { Log.w(TAG, "bad message", e) } }
                        }
                        override fun deliveryComplete(token: IMqttDeliveryToken?) {}
                    })
                    val opts = MqttConnectOptions().apply {
                        isCleanSession = true; isAutomaticReconnect = true; keepAliveInterval = 40; connectionTimeout = 15
                        maxInflight = 100; maxReconnectDelay = 20000
                    }
                    withContext(Dispatchers.IO) { cl.connect(opts).waitForCompletion(20000) }
                    if (gen != generation) { withContext(Dispatchers.IO) { try { cl.disconnectForcibly(500, 1000); cl.close(true) } catch (e: Exception) {} }; return@launch }
                    client = cl
                    return@launch // from here on Paho reconnects by itself
                } catch (e: Exception) {
                    Log.i(TAG, "relay connect failed: ${e.message}")
                    val dead = c
                    if (dead != null) withContext(Dispatchers.IO) { try { dead.close(true) } catch (x: Exception) {} }
                    delay(wait); wait = minOf(wait * 2, 20000)
                }
            }
        }
    }

    private fun onConnected(c: MqttAsyncClient) {
        client = c
        try { c.subscribe(arrayOf(topic("d/${Hub.devId}"), topic("ev"), topic("hub")), intArrayOf(1, 1, 1)) } catch (e: Exception) { Log.w(TAG, "subscribe failed", e) }
        conn.value = Conn.ONLINE
        scope.launch { delay(250); hello() }
    }

    private fun publish(t: String, body: JSONObject, id: String = Hub.newId()): Boolean {
        val c = client ?: return false
        val k = keys ?: return false
        return try {
            body.put("t", t).put("id", id).put("dev", Hub.devId).put("ts", now() + offset)
            c.publish(topic("up"), Crypto.seal(k, "d2h", body.toString()), 1, false)
            true
        } catch (e: Exception) { false }
    }

    private suspend fun request(t: String, body: JSONObject = JSONObject(), timeoutMs: Long = 20000): JSONObject? {
        val id = Hub.newId()
        val d = CompletableDeferred<JSONObject>()
        pending[id] = d
        if (!publish(t, body, id)) { pending.remove(id); return null }
        return try { withTimeoutOrNull(timeoutMs) { d.await() } } finally { pending.remove(id) }
    }

    // ---------------------------------------------------------------- workbench
    /** Call a workbench method on the computer (see src/workbench/index.ts there). Throws RpcError with a text for the user. */
    suspend fun rpc(m: String, p: JSONObject = JSONObject(), timeoutMs: Long = 45000): Any? {
        if (conn.value != Conn.ONLINE) throw RpcError("未连接到中继，稍后重试")
        val r = request("rpc", JSONObject().put("m", m).put("p", p), timeoutMs) ?: throw RpcError(if (hubOnline.value) "电脑没有及时响应" else "电脑离线")
        if (r.optString("t") != "rpc") throw RpcError(if (r.optString("error").startsWith("unknown request")) "电脑上的 AgentHub 版本较旧，升级到 1.0 后才能使用工作台" else r.optString("error").ifBlank { "电脑没有响应" })
        val o = JSONObject(r.optString("x"))
        if (!o.optBoolean("ok")) throw RpcError(o.optString("error").ifBlank { "没有成功" })
        return o.opt("r").takeIf { it != JSONObject.NULL }
    }

    private fun learnNames() {
        val a = home.value?.optJSONArray("agents") ?: return
        for (i in 0 until a.length()) { val o = a.getJSONObject(i); agentNames[o.optString("id")] = o.optString("label") }
    }

    fun refreshHome(waitMs: Long = 0) {
        if (!workbench.value) return
        homeJob?.cancel()
        homeJob = scope.launch {
            delay(waitMs)
            val o = try { rpc("home") as? JSONObject } catch (e: RpcError) { null } ?: return@launch
            home.value = o; learnNames()
            try { homeFile().writeText(o.toString()) } catch (e: Exception) {}
        }
    }

    // ---------------------------------------------------------------- complete copy of all conversations
    fun setAutoBackup(on: Boolean) { autoBackup.value = on; prefs.edit().putBoolean(pk("autoBackup"), on).apply(); if (on) startBackup() }
    fun stopBackup() { backupResume = false; backupJob?.cancel(); backup.update { it.copy(running = false) } }

    /**
     * Copy every message of every conversation of this computer to the phone. What was copied completely before is only
     * continued from where it ended, so running it again is quick; when the connection breaks it goes on by itself later.
     */
    fun startBackup() {
        if (backupJob?.isActive == true) return
        backupResume = true
        backupJob = scope.launch {
            val todo = threads.value.filter { it.hi > (backed[it.key] ?: 0L) }.sortedBy { it.isSub }
            var done = 0; var next = 0; var cutOff = false
            backup.value = Backup(running = true, done = 0, total = todo.size, messages = db.count(), at = backup.value.at)
            // a few at a time: most of the time is spent waiting for the answers to travel
            (0 until 3).map { launch {
                while (isActive && !cutOff) {
                    val t = todo.getOrNull(next++) ?: break
                    if (!backupOne(t)) { if (conn.value != Conn.ONLINE || !hubOnline.value) cutOff = true; continue }
                    done++
                    backup.update { it.copy(done = done, messages = db.count()) }
                }
            } }.joinAll()
            if (cutOff) { backup.update { it.copy(running = false, error = "连接断了，恢复后会自动接着备份") }; return@launch }
            backupResume = false
            prefs.edit().putLong(pk("backupAt"), now()).apply()
            backup.value = Backup(running = false, done = backed.size, total = threads.value.size, messages = db.count(), at = now(), error = if (done < todo.size) "${todo.size - done} 个对话没有取完，稍后可以再点一次" else "")
        }
    }

    /** One conversation, newest page first, back to where the copy on this phone is already complete. */
    private suspend fun backupOne(t: ThreadInfo): Boolean {
        val until = backed[t.key] ?: 0L
        var before = 0L; var top = 0L; var fails = 0
        while (true) {
            val b = JSONObject().put("agent", t.agent).put("thread", t.id).put("limit", 100).put("copy", 1)
            if (before > 0) b.put("before", before)
            val r = if (conn.value == Conn.ONLINE && hubOnline.value) request("items", b, 30000) else null
            if (r == null || r.optString("t") != "items") { if (++fails >= 3) return false; delay(2000L * fails); continue }
            fails = 0
            val arr = r.optJSONArray("items") ?: JSONArray()
            val page = (0 until arr.length()).map { Msg.from(arr.getJSONObject(it)) }
            db.putIfAbsent(t.key, page)
            if (top == 0L) top = r.optLong("hi")
            if (page.isEmpty() || !r.optBoolean("more")) break
            // history the computer read in later sits below: only stop early when nothing is missing
            if (page.all { it.id <= until } && db.count(t.key) >= r.optLong("n")) break
            before = page.first().id
        }
        // long messages travel shortened: fetch the rest of those too
        for (m in db.shortened(t.key)) {
            val r = request("full", JSONObject().put("itemId", m.id), 60000)
            if (r?.optString("t") != "full") return false
            db.put(t.key, listOf(m.copy(text = r.optString("x"), fullLen = 0)))
        }
        backed[t.key] = maxOf(top, until)
        try { backedFile().writeText(JSONObject(backed as Map<*, *>).toString()) } catch (e: Exception) {}
        return true
    }

    /** Ask for the conversation list: everything, or — when we hold a list from this run of the computer's hub — what changed. */
    private fun hello(full: Boolean = false) {
        val o = JSONObject().put("name", "${Build.MANUFACTURER} ${Build.MODEL}".trim()).put("skip", JSONArray(syncOff.value.toList())).put("v", BuildConfig.VERSION_CODE)
        if (!full && epoch != 0L && rawThreads.isNotEmpty()) o.put("have", JSONObject().put("e", epoch).put("s", seq))
        publish("hello", o)
    }

    /** Settings switch for one agent (default on). Off: its conversations are neither shown nor announced on this phone. */
    fun setSync(agent: String, on: Boolean) {
        scope.launch {
            syncOff.value = if (on) syncOff.value - agent else syncOff.value + agent
            prefs.edit().putString(pk("syncOff"), JSONArray(syncOff.value.toList()).toString()).apply()
            if (!on) {
                unread.update { m -> m.filterKeys { !it.startsWith("$agent:") } }; saveMap("unread", unread.value)
                attn.update { l -> l.filter { it.agent != agent } }
            }
            setThreads(rawThreads)
            if (on) hello(full = true) // fetch what was left out while it was off
        }
    }
    private fun synced(key: String) = key.substringBefore(':') !in syncOff.value

    /** Settings switch for this whole computer (default on). Off: the connection is closed; nothing arrives from it. */
    fun setPaused(v: Boolean) {
        scope.launch {
            if (paused.value == v) return@launch
            paused.value = v
            prefs.edit().putBoolean(pk("paused"), v).apply()
            if (v) { generation++; connectJob?.cancel(); closeClient(); conn.value = Conn.OFF; hubOnline.value = false }
            else connect()
        }
    }

    /**
     * Sync one agent again, right now: the computer re-reads that agent's list of conversations and their latest
     * messages and sends what changed. Returns a line to show the user.
     */
    suspend fun syncAgent(agent: String): String {
        val r = request("sync", JSONObject().put("agent", agent), 60000)
        return if (r?.optBoolean("ok") == true) "${agentLabel(agent)} 已同步：${r.optInt("threads")} 个对话" else "${agentLabel(agent)} 没同步成功：${failure(r)}"
    }

    fun resync() { scope.launch { if (conn.value == Conn.ONLINE) { hello(full = true); fetchSyncInfo() } else connect() } }

    /** Called every ~45 s and when the app comes to the front. */
    fun tick(pingNow: Boolean, front: Boolean) {
        if (conn.value == Conn.ONLINE) {
            if (pingNow) publish("ping", JSONObject()) // the computer stops sending to phones it has not heard from
            if (front) openKey?.let { sendFocus(it) }
        }
        val t = now()
        val stale = typingAt.filterValues { t - it > 20_000 }.keys.toSet()
        if (stale.isNotEmpty()) { stale.forEach { typingAt.remove(it) }; typing.update { it - stale } }
    }

    fun onForeground(isCurrent: Boolean) {
        if (paused.value) return
        if (conn.value == Conn.OFF) connect()
        else if (conn.value == Conn.ONLINE && now() - lastSync.value > 30_000) hello()
        if (isCurrent) openKey?.let { markRead(it); sendFocus(it) }
    }

    // ---------------------------------------------------------------- incoming
    private fun onMessage(o: JSONObject) {
        val hubTime = o.optLong("hubTime")
        if (hubTime > 0) offset = hubTime - now()
        when (o.optString("t")) {
            "hub" -> {
                val since = o.optLong("since"); val online = o.optBoolean("online")
                o.optString("name").takeIf { it.isNotBlank() }?.let { if (since >= presenceSince) setName(it) }
                if (since > presenceSince) {
                    val wasOnline = hubOnline.value
                    presenceSince = since; hubOnline.value = online
                    if (online && !wasOnline && lastSync.value > 0) hello() // the computer came back: catch up
                } else if (since == presenceSince && !online) hubOnline.value = false
            }
            "ev" -> applyEvent(o)
            "state" -> statePart(o)
            "err" -> {
                // our clock differs from the computer's: `offset` is corrected above, so just ask again
                if (o.optString("code") == "clock" && now() - lastClockRetry > 10_000) { lastClockRetry = now(); hello(full = true) }
                pending[o.optString("re")]?.complete(o)
            }
            "full", "rpc" -> {
                val re = o.optString("re"); val n = o.optInt("n", 1)
                val parts = fullParts.getOrPut(re) { arrayOfNulls(n) }
                val i = o.optInt("i"); if (i in parts.indices) parts[i] = o.optString("x")
                if (parts.all { it != null }) { fullParts.remove(re); pending[re]?.complete(JSONObject().put("t", o.optString("t")).put("x", parts.joinToString(""))) }
            }
            else -> pending[o.optString("re")]?.complete(o)
        }
    }

    private fun setName(n: String) { if (hubName.value != n) { hubName.value = n; Hub.saveHubs() } }

    private fun parseAgents(arr: JSONArray?): List<AgentInfo> {
        if (arr == null) return agents.value
        return (0 until arr.length()).map { arr.getJSONObject(it) }.map { AgentInfo(it.optString("id"), it.optString("label"), it.optString("st"), it.optString("detail"), it.optInt("folder") == 1) }.also { l -> for (a in l) agentNames[a.id] = a.label }
    }

    /** Pinned conversations first, then by latest activity. */
    private fun setThreads(list: Collection<ThreadInfo>) {
        rawThreads = list.toList()
        threads.value = rawThreads.filter { it.agent !in syncOff.value }.sortedWith(compareByDescending<ThreadInfo> { it.pin > 0 }.thenByDescending { it.activity })
    }

    /**
     * The computer corrected messages it had already sent (their time, or how they are worded): our copy of those
     * conversations is dropped and fetched again.
     */
    private fun dropStale(incoming: Collection<ThreadInfo>, before: Map<String, ThreadInfo>) {
        for (t in incoming) {
            val old = before[t.key] ?: continue
            if (old.rt == t.rt) continue
            try { db.clearKey(t.key); backed.remove(t.key) } catch (e: Exception) {}
            cachedHi.remove(t.key); fetched.remove(t.key)
            if (t.key == openKey) messages.update { it + (t.key to it[t.key].orEmpty().filter { m -> m.id < 0 }) }
            else messages.update { it - t.key }
        }
    }

    private fun statePart(o: JSONObject) {
        val re = o.optString("re"); val n = o.optInt("n", 1)
        val list = stateParts.getOrPut(re) { mutableListOf() }
        list.add(o)
        if (list.size < n) return
        stateParts.remove(re)
        val ts = ArrayList<ThreadInfo>()
        for (p in list.sortedBy { it.optInt("i") }) {
            val arr = p.optJSONArray("threads") ?: continue
            for (i in 0 until arr.length()) ts.add(ThreadInfo.from(arr.getJSONObject(i)))
        }
        val first = list.firstOrNull { it.optInt("i") == 0 } ?: o
        val partial = first.optInt("partial") == 1
        agents.value = parseAgents(first.optJSONArray("agents"))
        first.optString("hubName").takeIf { it.isNotBlank() }?.let { setName(it) }
        val at = first.optJSONArray("attn")
        val open = if (at != null) (0 until at.length()).map { Attn.from(at.getJSONObject(it)) } else emptyList()
        val shown = open.filter { synced(it.key) }
        for (a in shown) if (attn.value.none { it.id == a.id }) Hub.onAttention(this, a)
        attn.value = shown
        dropStale(ts, rawThreads.associateBy { it.key })
        if (partial) {
            // only what changed since the list we hold
            val map = LinkedHashMap(rawThreads.associateBy { it.key })
            for (t in ts) map[t.key] = t
            first.optJSONArray("gone")?.let { g -> for (i in 0 until g.length()) { val k = "${g.getJSONObject(i).optString("a")}:${g.getJSONObject(i).optString("id")}"; map.remove(k); forget(k) } }
            setThreads(map.values)
        } else {
            val keep = ts.map { it.key }.toHashSet()
            for (old in rawThreads) if (old.key !in keep && old.agent !in syncOff.value) forget(old.key) // gone from the computer
            setThreads(ts)
        }
        if (first.has("e")) { epoch = first.optLong("e"); seq = first.optLong("s") }
        first.optString("ver").takeIf { it.isNotBlank() }?.let { hubVersion.value = it }
        hubOnline.value = true
        lastSync.value = now()
        workbench.value = first.optInt("wb") == 1
        refreshHome()
        if (autoBackup.value || backupResume) startBackup()
        if (readAllBefore.value == 0L) { readAllBefore.value = now(); prefs.edit().putLong(pk("readAllBefore"), readAllBefore.value).apply() }
        saveStateCache(true)
        openKey?.let { k -> scope.launch { refreshOpen(k) } }
        if (!iconsAsked) { iconsAsked = true; scope.launch { fetchIcons() } }
        if (options.value.isEmpty()) scope.launch { fetchOptions() }
        schedulePreload()
        scope.launch { fetchSyncInfo() }
    }

    /** A conversation no longer exists on the computer: drop it and what was cached of it. */
    private fun forget(key: String) {
        try { db.clearKey(key); backed.remove(key) } catch (e: Exception) {}
        cachedHi.remove(key); preloadQueue.remove(key)
        messages.update { it - key }
        if ((unread.value[key] ?: 0) > 0) { unread.update { it - key }; saveMap("unread", unread.value) }
    }

    suspend fun fetchSyncInfo() {
        val r = request("syncinfo") ?: return
        val arr = r.optJSONArray("agents") ?: return
        r.optString("ver").takeIf { it.isNotBlank() }?.let { hubVersion.value = it }
        syncReport.value = (0 until arr.length()).map { arr.getJSONObject(it) }.map { o ->
            val notes = o.optJSONArray("notes")
            SyncLine(o.optString("a"), o.optInt("threads"), o.optInt("subs"), o.optInt("withItems"), o.optInt("items"), o.optInt("pending"), if (notes == null) emptyList() else (0 until notes.length()).map { notes.getString(it) })
        }
    }

    // ---------------------------------------------------------------- background preload
    // Every conversation's newest messages are fetched ahead of time (short copies, one conversation after another),
    // so opening a conversation shows it at once instead of waiting for the computer. Whenever the computer says a
    // conversation has something newer than what is cached here, it goes back into the queue.
    private fun behind(t: ThreadInfo) = t.hi > (cachedHi[t.key] ?: 0L)

    private fun schedulePreload() {
        // conversations before their sub-conversations, most recently active first
        val want = threads.value.filter { behind(it) && it.key != openKey }.sortedBy { it.isSub }.take(600)
        preloadQueue.addAll(want.map { it.key })
        preloadLeft.value = preloadQueue.size
        runPreload()
    }

    private fun runPreload() {
        if (preloadJob?.isActive == true) return
        preloadJob = scope.launch {
            var failures = 0
            while (isActive && conn.value == Conn.ONLINE && failures < 3) {
                val key = preloadQueue.firstOrNull() ?: break
                preloadQueue.remove(key)
                preloadLeft.value = preloadQueue.size
                val t = rawThreads.firstOrNull { it.key == key } ?: continue
                if (!behind(t) || key == openKey || !synced(key)) continue
                val (agent, thread) = split(key)
                val r = request("items", JSONObject().put("agent", agent).put("thread", thread).put("limit", 20).put("light", 1), 15000)
                if (r == null || r.optString("t") != "items") { failures++; preloadQueue.add(key); delay(2000); continue }
                failures = 0
                val arr = r.optJSONArray("items") ?: JSONArray()
                val page = (0 until arr.length()).map { Msg.from(arr.getJSONObject(it)) }
                try { db.putIfAbsent(key, page) } catch (e: Exception) {}
                cachedHi[key] = maxOf(cachedHi[key] ?: 0L, r.optLong("hi"), page.maxOfOrNull { it.id } ?: 0L)
                // already in memory (it was opened earlier): add what is new there too, without touching full messages
                if (messages.value.containsKey(key)) messages.update { cur -> val have = cur[key].orEmpty().map { it.id }.toHashSet(); cur + (key to merge(cur[key].orEmpty(), page.filter { it.id !in have })) }
                delay(60)
            }
            preloadLeft.value = preloadQueue.size
        }
    }

    private suspend fun fetchOptions() {
        val o = request("options")?.optJSONObject("agents") ?: return
        options.value = o.keys().asSequence().associateWith { AgentOpts.from(o.getJSONObject(it)) }
    }

    private suspend fun fetchIcons() {
        val r = request("icons") ?: run { iconsAsked = false; return }
        val o = r.optJSONObject("icons") ?: return
        setIcons(o)
        try { iconFile().writeText(o.toString()) } catch (e: Exception) {}
    }

    private fun setIcons(o: JSONObject) {
        val m = HashMap<String, ImageBitmap>()
        for (k in o.keys()) try {
            val bytes = Base64.decode(o.getString(k), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { m[k] = it.asImageBitmap() }
        } catch (e: Exception) {}
        icons.value = m
    }

    private fun applyEvent(o: JSONObject) {
        o.optJSONArray("threads")?.let { arr ->
            val map = LinkedHashMap(rawThreads.associateBy { it.key })
            val changed = ArrayList<ThreadInfo>()
            for (i in 0 until arr.length()) { val t = ThreadInfo.from(arr.getJSONObject(i)); changed.add(t) }
            dropStale(changed, map)
            for (t in changed) map[t.key] = t
            setThreads(map.values)
            saveStateCache(false)
            // the computer has something newer than our copy (history it just loaded, or messages we missed)
            for (t in changed) if (behind(t) && synced(t.key)) {
                if (t.key == openKey) { if (t.key !in refreshing) scope.launch { refreshOpen(t.key) } }
                else { preloadQueue.add(t.key); preloadLeft.value = preloadQueue.size; runPreload() }
            }
        }
        o.optJSONArray("gone")?.let { arr ->
            val map = LinkedHashMap(rawThreads.associateBy { it.key })
            for (i in 0 until arr.length()) { val k = "${arr.getJSONObject(i).optString("a")}:${arr.getJSONObject(i).optString("id")}"; map.remove(k); forget(k) }
            setThreads(map.values)
            saveStateCache(true)
        }
        o.optJSONArray("agents")?.let { agents.value = parseAgents(it) }
        o.optJSONArray("items")?.let { arr ->
            val byKey = LinkedHashMap<String, MutableList<Msg>>()
            for (i in 0 until arr.length()) { val j = arr.getJSONObject(i); byKey.getOrPut("${j.optString("a")}:${j.optString("th")}") { mutableListOf() }.add(Msg.from(j)) }
            for ((k, ms) in byKey) if (synced(k)) addLive(k, ms)
        }
        o.optJSONArray("done")?.let { arr ->
            for (i in 0 until arr.length()) {
                val d = arr.getJSONObject(i)
                val k = "${d.optString("a")}:${d.optString("th")}"
                // sub-agent conversations are an agent's own working notes: readable, but they do not ring
                if (synced(k) && rawThreads.firstOrNull { it.key == k }?.isSub != true) Hub.onReply(this, k, d.optString("x"))
            }
        }
        o.optJSONArray("attn")?.let { arr ->
            val cur = attn.value.toMutableList()
            for (i in 0 until arr.length()) {
                val j = arr.getJSONObject(i); val a = Attn.from(j)
                val known = cur.any { it.id == a.id }
                cur.removeAll { it.id == a.id }
                if (j.optBoolean("open") && synced(a.key)) { cur.add(a); if (!known) Hub.onAttention(this, a) } else Notifier.cancel(app, "$id|attn:${a.id}")
            }
            attn.value = cur
        }
        o.optJSONArray("wb")?.let { arr ->
            val topics = (0 until arr.length()).map { arr.getString(it) }
            wbRev.update { m -> m + topics.map { it to (m[it] ?: 0) + 1 } }
            if (topics.any { it in HOME_TOPICS }) refreshHome(300)
        }
        o.optJSONArray("deltas")?.let { arr ->
            val m = HashMap(typing.value)
            for (i in 0 until arr.length()) { val d = arr.getJSONObject(i); val k = "${d.optString("a")}:${d.optString("th")}"; m[k] = d.optString("x"); typingAt[k] = now() }
            typing.value = m
        }
    }

    /** "Claude · 对话名" — the agent prefix is fixed, the rest is the (renamable) conversation name. */
    fun displayName(key: String): String {
        val (agent, thread) = split(key)
        val t = threads.value.firstOrNull { it.key == key }
        return if (t == null || thread.isEmpty()) agentLabel(agent) else "${agentLabel(agent)} · ${t.name}"
    }

    /** Just the conversation's name — for places where the agent's avatar is shown next to it. */
    fun threadName(key: String): String {
        val (agent, thread) = split(key)
        return threads.value.firstOrNull { it.key == key }?.name ?: if (thread.isEmpty()) "新对话" else agentLabel(agent)
    }

    private fun merge(existing: List<Msg>, incoming: List<Msg>): List<Msg> {
        val byId = LinkedHashMap<Long, Msg>()
        for (m in existing) if (m.id > 0) byId[m.id] = m
        var pend = existing.filter { it.id < 0 }
        for (m in incoming) {
            byId[m.id] = m
            if (m.role == "user") { // our own message coming back from the computer replaces the local "sending…" copy
                val i = pend.indexOfFirst { it.failed == null && it.text.trim() == m.text.trim() }
                if (i >= 0) pend = pend.filterIndexed { idx, _ -> idx != i }
            }
        }
        return byId.values.sortedWith(MsgOrder) + pend
    }

    private fun onScreen(key: String) = Hub.foreground && Hub.current.value === this && openKey == key

    private fun addLive(key: String, ms: List<Msg>) {
        db.put(key, ms)
        // contiguous with what we had (the usual case): our copy is still up to date
        ms.maxOfOrNull { it.id }?.let { cachedHi[key] = maxOf(cachedHi[key] ?: 0L, it) }
        if (messages.value.containsKey(key)) messages.update { it + (key to merge(it[key].orEmpty(), ms)) }
        if (ms.any { it.role == "agent" }) { typingAt.remove(key); typing.update { it - key } }
        val seen = onScreen(key)
        val n = ms.count { it.role == "agent" }
        if (n > 0 && !seen && rawThreads.firstOrNull { it.key == key }?.isSub != true) { unread.update { it + (key to ((it[key] ?: 0) + n)) }; saveMap("unread", unread.value) }
        if (seen) markRead(key)
    }

    // ---------------------------------------------------------------- conversations
    fun markRead(key: String) {
        if ((unread.value[key] ?: 0) > 0) { unread.update { it - key }; saveMap("unread", unread.value) }
        readTs.update { it + (key to now()) }
        saveMap("readTs", readTs.value)
        Notifier.cancel(app, "$id|$key")
    }

    private fun sendFocus(key: String?) {
        val o = JSONObject()
        if (key != null) { val (a, th) = split(key); if (th.isNotEmpty()) o.put("agent", a).put("thread", th) }
        publish("focus", o)
    }

    fun open(key: String) {
        openKey = key
        scope.launch {
            markRead(key)
            if (!messages.value.containsKey(key)) {
                val cached = db.latest(key, 80)
                messages.update { it + (key to cached) }
                if (cached.size == 80 && (conn.value != Conn.ONLINE || !hubOnline.value)) hasMore.update { it + (key to true) }
            }
            sendFocus(key)
            refreshOpen(key)
        }
    }

    fun close() {
        val k = openKey ?: return
        openKey = null
        scope.launch { markRead(k); sendFocus(null) }
    }

    /**
     * Bring the open conversation up to date: always the newest page as the computer has it (in time order), laid over
     * what is already shown. The cached copy is on screen meanwhile, so this only shows a spinner when there is nothing yet.
     */
    private suspend fun refreshOpen(key: String) {
        val (agent, thread) = split(key)
        if (thread.isEmpty() || conn.value != Conn.ONLINE || key in refreshing) return
        refreshing.add(key)
        if (messages.value[key].orEmpty().isEmpty()) loading.update { it + key }
        try {
            val first = key !in fetched
            val r = request("items", JSONObject().put("agent", agent).put("thread", thread).put("limit", 40))
            if (r == null || r.optString("t") != "items") return
            val arr = r.optJSONArray("items") ?: JSONArray()
            val page = (0 until arr.length()).map { Msg.from(arr.getJSONObject(it)) }
            db.put(key, page)
            cachedHi[key] = maxOf(cachedHi[key] ?: 0L, r.optLong("hi"), page.maxOfOrNull { it.id } ?: 0L)
            val floor = page.firstOrNull()
            messages.update { cur ->
                val old = cur[key].orEmpty()
                val ids = page.map { it.id }.toHashSet()
                // What is shown must be one unbroken stretch ending at the newest message. The first time, the cache may
                // have holes below this page; later, if the page does not touch what is shown, a hole lies between.
                val keepOlder = !first && old.any { it.id in ids }
                val kept = if (floor == null) old else old.filter { it.id < 0 || MsgOrder.compare(it, floor) >= 0 || keepOlder }
                cur + (key to merge(kept, page))
            }
            if (first || hasMore.value[key] == null) hasMore.update { it + (key to r.optBoolean("more")) }
            fetched.add(key)
            // the computer is still reading this conversation from the agent's own storage: the rest follows by itself
            if (page.isEmpty() && r.optInt("pend") == 1) { delay(4000); refreshing.remove(key); if (openKey == key) refreshOpen(key) }
            if (onScreen(key)) markRead(key)
        } finally { refreshing.remove(key); loading.update { it - key } }
    }

    fun loadOlder(key: String) {
        scope.launch {
            if (key in loading.value || hasMore.value[key] != true) return@launch
            val (agent, thread) = split(key)
            val oldest = messages.value[key].orEmpty().firstOrNull { it.id > 0 } ?: return@launch
            val min = oldest.id
            if (conn.value != Conn.ONLINE || !hubOnline.value) { // the computer cannot be asked: go on in the copy on this phone
                val page = db.older(key, oldest, 60)
                if (page.isNotEmpty()) messages.update { cur -> cur + (key to merge(cur[key].orEmpty(), page)) }
                hasMore.update { it + (key to (page.size == 60)) }
                return@launch
            }
            loading.update { it + key }
            val r = request("items", JSONObject().put("agent", agent).put("thread", thread).put("before", min).put("limit", 40))
            loading.update { it - key }
            if (r == null || r.optString("t") != "items") return@launch
            val arr = r.optJSONArray("items") ?: JSONArray()
            val page = (0 until arr.length()).map { Msg.from(arr.getJSONObject(it)) }
            db.put(key, page)
            messages.update { cur -> cur + (key to merge(cur[key].orEmpty(), page)) }
            hasMore.update { it + (key to (r.optBoolean("more") && page.isNotEmpty())) }
        }
    }

    private fun failure(r: JSONObject?) = r?.optString("error")?.takeIf { it.isNotBlank() }
        ?: if (conn.value != Conn.ONLINE) "未连接到中继，稍后重试" else "电脑没有响应（可能离线）"

    /**
     * Send a message into a conversation; an empty thread id starts a new conversation with that agent. Files go to the
     * computer first (encrypted, in pieces, through the relay); the agent is then told where they are.
     */
    fun send(agent: String, thread: String, text: String, model: String = "", effort: String = "", files: List<Attachment> = emptyList(), onNewThread: (String) -> Unit = {}) {
        val body = text.trim()
        if (body.isEmpty() && files.isEmpty()) return
        scope.launch {
            val key = "$agent:$thread"
            val shown = listOf(body, files.joinToString("\n") { "📎 ${it.name} (${fmtSize(it.size)})" }).filter { it.isNotEmpty() }.joinToString("\n\n")
            val local = Msg(localId--, "user", shown, now(), "phone", pending = true)
            localDraft[local.id] = body to files
            messages.update { it + (key to (it[key].orEmpty() + local)) }
            fun change(f: (Msg) -> Msg) = messages.update { cur -> cur + (key to cur[key].orEmpty().map { if (it.id == local.id) f(it) else it }) }
            val uids = ArrayList<String>()
            for (f in files) {
                val (uid, err) = uploadFile(f) { sent -> change { it.copy(note = "正在上传 ${f.name}　${sent * 100 / f.size}%") } }
                if (uid == null) { change { it.copy(pending = false, failed = err ?: "上传失败", note = null) }; return@launch }
                uids.add(uid)
            }
            if (files.isNotEmpty()) change { it.copy(note = null) }
            // model / effort only travel with the first message of a new conversation; later ones use what is stored for it
            val req = JSONObject().put("agent", agent).put("thread", thread).put("text", body).put("newThread", thread.isEmpty()).put("model", model).put("effort", effort)
            if (uids.isNotEmpty()) req.put("files", JSONArray(uids.map { JSONObject().put("uid", it) }))
            val r = request("send", req, 40000)
            if (r == null || !r.optBoolean("ok")) {
                val why = failure(r)
                change { it.copy(pending = false, failed = why, note = null) }
                return@launch
            }
            localDraft.remove(local.id)
            // with files the computer words the message (it adds where the files are): take its wording, so that the
            // copy coming back from the computer replaces this one
            r.optString("text").takeIf { it.isNotBlank() }?.let { full ->
                messages.update { cur ->
                    val l = cur[key].orEmpty()
                    // …or is already here, when it overtook this reply
                    if (l.any { it.id > 0 && it.role == "user" && it.text.trim() == full.trim() }) cur + (key to l.filter { it.id != local.id })
                    else cur + (key to l.map { if (it.id == local.id) it.copy(text = full) else it })
                }
            }
            if (thread.isEmpty()) {
                val tid = r.optString("threadId")
                messages.update { it - key }
                withContext(Dispatchers.Main) { onNewThread(tid) }
            } else if (r.optInt("queued") == 1) {
                // accepted, but that conversation is busy on the computer right now: it goes in when the current turn ends
                change { it.copy(note = "电脑上这个对话正在运行，这一轮结束后送达") }
            }
        }
    }

    /** Send one file to the computer, piece by piece (each piece is acknowledged). Returns (upload id, null) or (null, why not). */
    private suspend fun uploadFile(f: Attachment, progress: (Long) -> Unit): Pair<String?, String?> {
        if (f.size <= 0) return null to "读不到这个文件的大小"
        if (f.size > 64L * 1024 * 1024) return null to "文件太大（${fmtSize(f.size)}），上限 64 MB"
        if (conn.value != Conn.ONLINE) return null to failure(null)
        val uid = Hub.newId()
        val piece = 120 * 1024
        val n = ((f.size + piece - 1) / piece).toInt()
        return try {
            val input = withContext(Dispatchers.IO) { app.contentResolver.openInputStream(Uri.parse(f.uri)) } ?: return null to "打不开这个文件"
            input.use {
                val buf = ByteArray(piece)
                var i = 0; var sent = 0L
                while (i < n) {
                    val len = withContext(Dispatchers.IO) { var l = 0; while (l < piece) { val r = input.read(buf, l, piece - l); if (r < 0) break; l += r }; l }
                    if (len == 0) break
                    val data = Base64.encodeToString(buf, 0, len, Base64.NO_WRAP)
                    var done = false
                    for (attempt in 0 until 4) {
                        val r = request("upload", JSONObject().put("uid", uid).put("i", i).put("n", n).put("name", f.name).put("size", f.size).put("data", data), 30000)
                        if (r != null && r.optBoolean("ok")) { done = true; break }
                        if (r != null) return null to failure(r) // the computer refused it: repeating will not help
                        delay(1500L * (attempt + 1))
                    }
                    if (!done) return null to "上传中断：${failure(null)}"
                    sent += len; i++
                    progress(sent)
                }
                if (sent != f.size) null to "文件没有读完整（读到 ${fmtSize(sent)}）" else uid to null
            }
        } catch (e: Exception) { null to "读取文件失败：${e.message ?: e.javaClass.simpleName}" }
    }

    /** Same as [send] for callers that need the outcome (forwarding to this computer from another one). */
    suspend fun sendAwait(agent: String, thread: String, text: String): String? {
        val r = request("send", JSONObject().put("agent", agent).put("thread", thread).put("text", text).put("newThread", thread.isEmpty()), 40000)
        return if (r?.optBoolean("ok") == true) null else failure(r)
    }

    fun retry(key: String, m: Msg) {
        messages.update { cur -> cur + (key to cur[key].orEmpty().filter { it.id != m.id }) }
        val (a, th) = split(key)
        val d = localDraft.remove(m.id)
        send(a, th, d?.first ?: m.text, files = d?.second ?: emptyList())
    }

    suspend fun rename(key: String, alias: String): String? {
        val (a, th) = split(key)
        val r = request("rename", JSONObject().put("agent", a).put("thread", th).put("alias", alias.trim()))
        return if (r?.optBoolean("ok") == true) {
            setThreads(rawThreads.map { if (it.key == key) it.copy(alias = alias.trim()) else it })
            null
        } else failure(r)
    }

    /** Model / thinking effort for an existing conversation ("" = whatever it uses on the computer). */
    suspend fun setOptions(key: String, model: String, effort: String): String? {
        val (a, th) = split(key)
        val r = request("setopts", JSONObject().put("agent", a).put("thread", th).put("model", model).put("effort", effort))
        return if (r?.optBoolean("ok") == true) { setThreads(rawThreads.map { if (it.key == key) it.copy(model = model, effort = effort) else it }); null } else failure(r)
    }

    /** Give this computer a name; it is stored there, so every paired phone shows the same one. */
    suspend fun renameHub(name: String): String? {
        val r = request("hubname", JSONObject().put("name", name.trim()))
        return if (r?.optBoolean("ok") == true) { setName(name.trim()); null } else failure(r)
    }

    /** Pin / unpin; stored on the computer, so it holds on every device. */
    fun pin(key: String, on: Boolean) {
        setThreads(rawThreads.map { if (it.key == key) it.copy(pin = if (on) now() else 0L) else it })
        scope.launch { val (a, th) = split(key); request("pin", JSONObject().put("agent", a).put("thread", th).put("on", on)) }
    }

    /** Forward to conversations on this same computer (it has the full text, and saves long histories as a file). */
    suspend fun forwardLocal(srcKey: String, ids: List<Long>?, targets: List<ForwardTarget>, note: String): String? {
        val (a, th) = split(srcKey)
        val body = JSONObject().put("src", JSONObject().put("agent", a).put("thread", th)).put("note", note.trim())
        if (ids == null) body.put("all", true) else body.put("ids", JSONArray(ids))
        body.put("dst", JSONArray(targets.map { JSONObject().put("agent", it.agent).put("thread", it.thread) }))
        val r = request("forward", body, 60000)
        return if (r?.optBoolean("ok") == true) null else failure(r)
    }

    /** The text of a forward, for carrying it to another computer. */
    suspend fun compose(srcKey: String, ids: List<Long>?, note: String): String? {
        val (a, th) = split(srcKey)
        val body = JSONObject().put("src", JSONObject().put("agent", a).put("thread", th)).put("note", note.trim())
        if (ids == null) body.put("all", true) else body.put("ids", JSONArray(ids))
        val r = request("compose", body, 60000) ?: return null
        return r.optString("text").takeIf { r.optString("t") == "composed" && it.isNotBlank() }
    }

    suspend fun search(q: String): List<SearchHit>? {
        val r = (if (hubOnline.value) request("search", JSONObject().put("q", q)) else null)
            ?: return db.search(q, 100).map { (k, m) -> val (a, t) = split(k); SearchHit(a, t, m) } // the copy on this phone
        val arr = r.optJSONArray("items") ?: return emptyList()
        return (0 until arr.length()).map { arr.getJSONObject(it) }.map { SearchHit(it.optString("a"), it.optString("th"), Msg.from(it)) }
    }

    /** Fetch the rest of a message that was cut for transport. */
    fun loadFull(key: String, m: Msg) {
        scope.launch {
            val r = request("full", JSONObject().put("itemId", m.id), 60000) ?: return@launch
            if (r.optString("t") != "full") return@launch
            val full = m.copy(text = r.optString("x"), fullLen = 0)
            db.put(key, listOf(full))
            messages.update { cur -> cur + (key to cur[key].orEmpty().map { if (it.id == m.id) full else it }) }
        }
    }

    fun dismissAttn(a: Attn) {
        attn.update { l -> l.filter { it.id != a.id } }
        Notifier.cancel(app, "$id|attn:${a.id}")
        scope.launch { publish("attn", JSONObject().put("attnId", a.id)) }
    }

    // ---------------------------------------------------------------- state cache (instant start, offline reading)
    private fun saveStateCache(force: Boolean) {
        if (!force && now() - lastStateSave < 5000) return
        lastStateSave = now()
        try {
            val o = JSONObject()
            o.put("threads", JSONArray(rawThreads.map { it.toJson() }))
            o.put("e", epoch).put("s", seq).put("ver", hubVersion.value)
            o.put("agents", JSONArray(agents.value.map { JSONObject().put("id", it.id).put("label", it.label).put("st", it.status).put("detail", it.detail) }))
            stateFile().writeText(o.toString())
        } catch (e: Exception) { Log.w(TAG, "state cache not saved", e) }
    }

    private fun loadStateCache() {
        try {
            val f = stateFile(); if (!f.exists()) return
            val o = JSONObject(f.readText())
            val arr = o.optJSONArray("threads") ?: JSONArray()
            setThreads((0 until arr.length()).map { ThreadInfo.from(arr.getJSONObject(it)) })
            agents.value = parseAgents(o.optJSONArray("agents"))
            // lists saved by older versions of the app lack what this one needs (sub-conversations, counts): ask for all of it once
            if (o.has("e") && arr.length() > 0 && arr.getJSONObject(0).has("hi")) { epoch = o.optLong("e"); seq = o.optLong("s") }
            hubVersion.value = o.optString("ver")
        } catch (e: Exception) { Log.w(TAG, "state cache unreadable", e) }
    }
}

/**
 * The app's single source of state: every paired computer, and which one is being looked at. The flows below always
 * show the selected computer; all computers stay connected in the background so their notifications still arrive.
 */
@OptIn(ExperimentalCoroutinesApi::class)
object Hub {
    lateinit var app: Context
        private set
    lateinit var prefs: SharedPreferences
        private set
    var devId = ""
        private set
    private var started = false
    private val single = Dispatchers.Default.limitedParallelism(1)
    val scope = CoroutineScope(SupervisorJob() + single)
    private val rnd = SecureRandom()
    private val main = Handler(Looper.getMainLooper())

    val sessions = MutableStateFlow<List<HubSession>>(emptyList())
    private val currentId = MutableStateFlow<String?>(null)
    /** The computer whose conversations are on screen. */
    val current: StateFlow<HubSession?> = combine(sessions, currentId) { l, id -> l.firstOrNull { it.id == id } ?: l.firstOrNull() }.stateIn(scope, SharingStarted.Eagerly, null)
    private fun <T> cur(empty: T, sel: (HubSession) -> StateFlow<T>): StateFlow<T> =
        current.flatMapLatest { s -> if (s == null) flowOf(empty) else sel(s) }.stateIn(scope, SharingStarted.Eagerly, empty)

    val conn = cur(Conn.OFF) { it.conn }
    val hubOnline = cur(false) { it.hubOnline }
    val hubName = cur("") { it.hubName }
    val agents = cur(emptyList<AgentInfo>()) { it.agents }
    val threads = cur(emptyList<ThreadInfo>()) { it.threads }
    val messages = cur(emptyMap<String, List<Msg>>()) { it.messages }
    val hasMore = cur(emptyMap<String, Boolean>()) { it.hasMore }
    val loading = cur(emptySet<String>()) { it.loading }
    val unread = cur(emptyMap<String, Int>()) { it.unread }
    val readTs = cur(emptyMap<String, Long>()) { it.readTs }
    val readAllBefore = cur(0L) { it.readAllBefore }
    val attn = cur(emptyList<Attn>()) { it.attn }
    val typing = cur(emptyMap<String, String>()) { it.typing }
    val lastSync = cur(0L) { it.lastSync }
    val icons = cur(emptyMap<String, ImageBitmap>()) { it.icons }
    val options = cur(emptyMap<String, AgentOpts>()) { it.options }
    val syncOff = cur(emptySet<String>()) { it.syncOff }
    val paused = cur(false) { it.paused }
    val hubVersion = cur("") { it.hubVersion }
    val syncReport = cur(emptyList<SyncLine>()) { it.syncReport }
    val preloadLeft = cur(0) { it.preloadLeft }
    val workbench = cur(false) { it.workbench }
    val home = cur<JSONObject?>(null) { it.home }
    val wbRev = cur(emptyMap<String, Int>()) { it.wbRev }
    val backup = cur(Backup()) { it.backup }
    val autoBackup = cur(false) { it.autoBackup }
    /** A workbench method of the selected computer. Throws RpcError. */
    suspend fun rpc(m: String, p: JSONObject = JSONObject(), timeoutMs: Long = 45000): Any? = withContext(single) { (current.value ?: throw RpcError("还没有配对电脑")).rpc(m, p, timeoutMs) }
    fun refreshHome() { scope.launch { current.value?.refreshHome() } }
    fun refreshSyncInfo() { scope.launch { current.value?.fetchSyncInfo() } }

    val showTools = MutableStateFlow(true)
    val sound = MutableStateFlow(true)
    /** The user's order of the agent chips above the conversation list. */
    val chipOrder = MutableStateFlow<List<String>>(emptyList())
    val banner = MutableStateFlow<Banner?>(null)
    /** One line for the ongoing notification of the background service. */
    val summary = MutableStateFlow("")

    @Volatile var foreground = false
        private set
    val openKey: String? get() = current.value?.openKey

    fun newId() = ByteArray(8).also { rnd.nextBytes(it) }.joinToString("") { "%02x".format(it) }
    private fun now() = System.currentTimeMillis()

    fun init(ctx: Context) {
        if (started) return
        started = true
        app = ctx.applicationContext
        prefs = app.getSharedPreferences("hub", Context.MODE_PRIVATE)
        devId = prefs.getString("dev", null) ?: newId().also { prefs.edit().putString("dev", it).apply() }
        showTools.value = prefs.getBoolean("showTools", true)
        sound.value = prefs.getBoolean("sound", true)
        chipOrder.value = try { JSONArray(prefs.getString("chipOrder", "[]")).let { a -> (0 until a.length()).map { a.getString(it) } } } catch (e: Exception) { emptyList() }
        migrate()
        val list = ArrayList<HubSession>()
        try {
            val arr = JSONArray(prefs.getString("hubs", "[]"))
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                list.add(HubSession(o.getString("id"), Pairing(o.getString("broker"), o.getString("secret"), o.optString("name"))))
            }
        } catch (e: Exception) { Log.w(TAG, "pairings unreadable", e) }
        sessions.value = list
        currentId.value = prefs.getString("current", null)
        scope.launch { for (s in list) s.start() }
        scope.launch {
            var tick = 0
            while (isActive) {
                delay(3000)
                tick++
                if (tick % 15 == 0) for (s in sessions.value) s.tick(pingNow = tick % 75 == 0, front = foreground && current.value === s)
                summary.value = describe()
            }
        }
    }

    /** Version 0.1 knew one computer; carry that pairing over so nobody has to scan again. */
    private fun migrate() {
        val b = prefs.getString("broker", null); val k = prefs.getString("secret", null)
        if (b == null || k == null) return
        try {
            val id = Crypto.derive(k).room.take(12)
            val arr = JSONArray().put(JSONObject().put("id", id).put("broker", b).put("secret", k).put("name", prefs.getString("hubName", "") ?: ""))
            prefs.edit().putString("hubs", arr.toString()).putString("current", id)
                .remove("broker").remove("secret").remove("hubName").remove("unread").remove("readTs").remove("readAllBefore").apply()
            app.deleteDatabase("cache.db"); File(app.filesDir, "state.json").delete()
        } catch (e: Exception) { Log.w(TAG, "old pairing not migrated", e) }
    }

    fun saveHubs() {
        val arr = JSONArray()
        for (s in sessions.value) arr.put(JSONObject().put("id", s.id).put("broker", s.pairing.broker).put("secret", s.pairing.secret).put("name", s.hubName.value))
        prefs.edit().putString("hubs", arr.toString()).apply()
    }

    private fun describe(): String {
        val l = sessions.value
        if (l.isEmpty()) return "未配对"
        if (l.size == 1) {
            val s = l[0]; val who = s.hubName.value.ifBlank { "电脑" }
            return when { s.paused.value -> "$who 的同步已关闭"; s.conn.value != Conn.ONLINE -> "正在连接中继…"; s.hubOnline.value -> "已连接 · $who 在线"; else -> "已连接中继 · $who 离线" }
        }
        val on = l.count { it.conn.value == Conn.ONLINE && it.hubOnline.value }
        val off = l.count { it.paused.value }
        return "${l.size} 台电脑 · $on 台在线" + if (off > 0) " · $off 台已关闭同步" else ""
    }

    // ---------------------------------------------------------------- computers
    /** Add (or refresh) a computer from the text of the QR code its AgentHub shows. Returns false if the text is not one. */
    fun pair(text: String): Boolean {
        val p = Pairing.parse(text) ?: return false
        val id = Crypto.derive(p.secret).room.take(12)
        scope.launch {
            sessions.value.firstOrNull { it.id == id }?.let { old -> old.shutdown(forget = false); sessions.value = sessions.value - old }
            val s = HubSession(id, p)
            sessions.value = sessions.value + s
            saveHubs()
            select(id)
            s.start()
        }
        SyncService.start(app)
        return true
    }

    fun unpair(id: String) {
        scope.launch {
            val s = sessions.value.firstOrNull { it.id == id } ?: return@launch
            s.shutdown(forget = true)
            sessions.value = sessions.value - s
            saveHubs()
            if (sessions.value.isEmpty()) withContext(Dispatchers.Main) { SyncService.stop(app) }
        }
    }

    fun select(id: String) { currentId.value = id; prefs.edit().putString("current", id).apply() }

    fun session(id: String) = sessions.value.firstOrNull { it.id == id }

    fun setForeground(fg: Boolean) {
        foreground = fg
        if (fg) scope.launch { for (s in sessions.value) s.onForeground(current.value === s) }
    }

    // ---------------------------------------------------------------- notifications, pop-ups, sound
    private fun label(s: HubSession, key: String) = s.displayName(key) + if (sessions.value.size > 1) "（${s.hubName.value}）" else ""

    private var lastSound = 0L
    private fun ding() {
        if (!sound.value || now() - lastSound < 1500) return
        lastSound = now()
        main.post { try { RingtoneManager.getRingtone(app, RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))?.play() } catch (e: Exception) {} }
    }

    /** An agent finished a reply. On screen already -> nothing; app in front -> pop-up + sound; otherwise a notification. */
    internal fun onReply(s: HubSession, key: String, text: String) {
        if (foreground && current.value === s && s.openKey == key) return
        val plain = com.agenthub.app.ui.plainText(text, oneLine = false)
        // the pop-up shows the agent's avatar, so its title is the conversation name alone
        if (foreground) { banner.value = Banner(s.id, key, s.threadName(key) + if (sessions.value.size > 1) "（${s.hubName.value}）" else "", plain, false, now()); ding() }
        else Notifier.reply(app, "${s.id}|$key", s.id, key, label(s, key), plain)
    }

    /** An agent is blocked on the human: always a notification, plus the pop-up when the app is in front. */
    internal fun onAttention(s: HubSession, a: Attn) {
        val what = (if (a.kind == "permission") "正在等待你授权" else "需要你回应") + if (a.text.isNotBlank()) "：${a.text}" else ""
        Notifier.attention(app, "${s.id}|attn:${a.id}", s.id, if (a.thread.isNotEmpty()) a.key else null, label(s, a.key), what)
        if (foreground) { banner.value = Banner(s.id, a.key, label(s, a.key), what, true, now()); ding() }
    }

    // ---------------------------------------------------------------- the selected computer
    fun displayName(key: String) = current.value?.displayName(key) ?: agentLabel(key.substringBefore(':'))
    fun threadName(key: String) = current.value?.threadName(key) ?: agentLabel(key.substringBefore(':'))
    fun open(key: String) { current.value?.open(key) }
    /** Open a conversation on a specific computer (from a notification or pop-up). */
    fun openOn(hubId: String, key: String): Boolean {
        val s = session(hubId) ?: return false
        if (current.value !== s) { current.value?.close(); select(hubId) }
        s.open(key)
        return true
    }
    fun close() { current.value?.close() }
    fun resync() { for (s in sessions.value) s.resync() }
    fun loadOlder(key: String) { current.value?.loadOlder(key) }
    fun send(agent: String, thread: String, text: String, model: String = "", effort: String = "", files: List<Attachment> = emptyList(), onNewThread: (String) -> Unit = {}) { current.value?.send(agent, thread, text, model, effort, files, onNewThread) }
    suspend fun setOptions(key: String, model: String, effort: String): String? = withContext(single) { val s = current.value; if (s == null) "未连接" else s.setOptions(key, model, effort) }
    fun retry(key: String, m: Msg) { current.value?.retry(key, m) }
    fun loadFull(key: String, m: Msg) { current.value?.loadFull(key, m) }
    fun dismissAttn(a: Attn) { current.value?.dismissAttn(a) }
    fun pin(key: String, on: Boolean) { current.value?.pin(key, on) }
    fun setSync(agent: String, on: Boolean) { current.value?.setSync(agent, on) }
    fun setPaused(hubId: String, v: Boolean) { session(hubId)?.setPaused(v) }
    /** "立即同步" next to an agent: sync just that agent again, now. */
    suspend fun syncAgent(agent: String): String = withContext(single) { current.value?.syncAgent(agent) ?: "未连接" }

    fun unreadOf(t: ThreadInfo, counts: Map<String, Int>, read: Map<String, Long>, allBefore: Long): Int {
        if (t.isSub) return 0 // an agent's sub-agent conversations do not count as unread
        val c = counts[t.key] ?: 0
        if (c > 0) return c
        return if (allBefore > 0 && t.lastAgentTs > maxOf(allBefore, read[t.key] ?: 0L)) 1 else 0
    }
    /** Unread conversations on one computer (for the list of computers). */
    fun unreadTotal(s: HubSession): Int = s.threads.value.sumOf { unreadOf(it, s.unread.value, s.readTs.value, s.readAllBefore.value) }

    suspend fun rename(key: String, alias: String): String? = withContext(single) { val s = current.value; if (s == null) "未连接" else s.rename(key, alias) }

    suspend fun search(q: String): List<SearchHit>? = withContext(single) { current.value?.search(q) }

    suspend fun renameComputer(hubId: String, name: String): String? = withContext(single) { val s = session(hubId); if (s == null) "这台电脑已不在列表里" else s.renameHub(name) }

    /**
     * Forward selected messages (ids) or a whole conversation (ids = null) of the selected computer to conversations on
     * any paired computer. Other computers get the text carried over by the phone.
     */
    suspend fun forward(srcKey: String, ids: List<Long>?, targets: List<ForwardTarget>, note: String): String? = withContext(single) {
        val src = current.value ?: return@withContext "未连接"
        val errors = ArrayList<String>()
        val here = targets.filter { it.hub == src.id }
        if (here.isNotEmpty()) src.forwardLocal(srcKey, ids, here, note)?.let { errors.add(it) }
        val elsewhere = targets.filter { it.hub != src.id }
        if (elsewhere.isNotEmpty()) {
            val text = src.compose(srcKey, ids, note)
            if (text == null) errors.add("没能从 ${src.hubName.value} 取到要转发的内容")
            else for (t in elsewhere) {
                val dst = session(t.hub) ?: continue
                dst.sendAwait(t.agent, t.thread, text)?.let { errors.add("${dst.hubName.value}：$it") }
            }
        }
        errors.takeIf { it.isNotEmpty() }?.joinToString("；")
    }

    fun setShowTools(v: Boolean) { showTools.value = v; prefs.edit().putBoolean("showTools", v).apply() }
    fun setSound(v: Boolean) { sound.value = v; prefs.edit().putBoolean("sound", v).apply() }
    fun setChipOrder(order: List<String>) { chipOrder.value = order; prefs.edit().putString("chipOrder", JSONArray(order).toString()).apply() }
}
