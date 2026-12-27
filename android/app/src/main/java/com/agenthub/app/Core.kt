package com.agenthub.app

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.net.Uri
import android.util.Base64
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.SecureRandom
import java.util.zip.Deflater
import java.util.zip.Inflater
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// ---------------------------------------------------------------------------------------------------------------------
// End-to-end encryption — mirrors AgentHub's src/lib/relay-crypto.ts. The relay in the middle only sees opaque bytes.
//   secret ─ HKDF("room") → topic names        secret ─ HKDF("key") → AES-256-GCM key
//   message = nonce(12) ‖ AES-GCM(deflateRaw(json), aad = "ah1|<direction>") ‖ tag(16)
// ---------------------------------------------------------------------------------------------------------------------
class RelayKeys(val room: String, val key: ByteArray)

object Crypto {
    private val rnd = SecureRandom()

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }

    /** HKDF-SHA256 with one output block (len ≤ 32). */
    private fun hkdf(secret: ByteArray, info: String, len: Int): ByteArray {
        val prk = hmac("agenthub-relay-v1".toByteArray(), secret)
        return hmac(prk, info.toByteArray() + byteArrayOf(1)).copyOf(len)
    }

    fun derive(secretB64Url: String): RelayKeys {
        val secret = Base64.decode(secretB64Url, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
        require(secret.size >= 32) { "pairing secret too short" }
        return RelayKeys(hkdf(secret, "room", 16).joinToString("") { "%02x".format(it) }, hkdf(secret, "key", 32))
    }

    fun seal(k: RelayKeys, dir: String, json: String): ByteArray {
        val nonce = ByteArray(12).also { rnd.nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(k.key, "AES"), GCMParameterSpec(128, nonce))
        c.updateAAD("ah1|$dir".toByteArray())
        return nonce + c.doFinal(deflate(json.toByteArray(Charsets.UTF_8)))
    }

    /** Throws when the bytes were not produced with our key (someone else's traffic, tampering, wrong direction). */
    fun open(k: RelayKeys, dir: String, buf: ByteArray): String {
        require(buf.size > 28) { "short message" }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(k.key, "AES"), GCMParameterSpec(128, buf, 0, 12))
        c.updateAAD("ah1|$dir".toByteArray())
        return String(inflate(c.doFinal(buf, 12, buf.size - 12)), Charsets.UTF_8)
    }

    private fun deflate(data: ByteArray): ByteArray {
        val d = Deflater(Deflater.DEFAULT_COMPRESSION, true)
        d.setInput(data); d.finish()
        val out = ByteArrayOutputStream(data.size / 2 + 16)
        val buf = ByteArray(8192)
        while (!d.finished()) out.write(buf, 0, d.deflate(buf))
        d.end()
        return out.toByteArray()
    }

    private fun inflate(data: ByteArray): ByteArray {
        val i = Inflater(true)
        i.setInput(data + byteArrayOf(0)) // raw streams may want one trailing byte
        val out = ByteArrayOutputStream(data.size * 3)
        val buf = ByteArray(8192)
        while (!i.finished()) {
            val n = i.inflate(buf)
            if (n == 0 && (i.needsInput() || i.needsDictionary())) break
            out.write(buf, 0, n)
            require(out.size() <= 16 * 1024 * 1024) { "message too large" }
        }
        i.end()
        return out.toByteArray()
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------------------------------------------------
/** What the QR code on the computer carries: where to meet (the relay) and the shared secret. Never an IP address. */
data class Pairing(val broker: String, val secret: String, val hubName: String) {
    companion object {
        fun parse(text: String): Pairing? = try {
            val u = Uri.parse(text.trim())
            val b = u.getQueryParameter("b"); val k = u.getQueryParameter("k")
            if (u.scheme != "agenthub" || u.host != "pair" || b.isNullOrBlank() || k.isNullOrBlank()) null
            else { Crypto.derive(k); Pairing(b, k, u.getQueryParameter("n") ?: "我的电脑") }
        } catch (e: Exception) { null }
    }
}

/** `folder`: can be given a folder to work in, so it can take tasks in a project. */
data class AgentInfo(val id: String, val label: String, val status: String, val detail: String, val folder: Boolean = false)

data class ThreadInfo(
    val agent: String, val id: String, val title: String, val alias: String, val owner: String, val status: String,
    val updatedAt: Long, val writable: Boolean, val cwd: String,
    val lastRole: String, val lastText: String, val lastTs: Long,
    val lastAgentText: String, val lastAgentTs: Long,
    /** When it was pinned to the top (0 = not pinned). Stored on the computer. */
    val pin: Long = 0,
    /** Model / thinking effort chosen for this conversation from a phone ("" = not chosen)… */
    val model: String = "", val effort: String = "",
    /** …and what the conversation is set to on the computer, where known. */
    val ownModel: String = "", val ownEffort: String = "",
    /** A sub-conversation (an agent's sub-agent): id of the conversation that started it, and its role name. */
    val parent: String = "", val sub: String = "",
    /** Newest item the computer has for this conversation, and how many: tells the phone when its copy is behind. */
    val hi: Long = 0, val count: Int = 0,
    /** When the computer last corrected messages of this conversation it had already sent (0 = never). */
    val rt: Long = 0,
) {
    val key get() = "$agent:$id"
    val isSub get() = parent.isNotEmpty()
    val parentKey get() = "$agent:$parent"
    /** The part of the name the user can change; the agent prefix is added by the UI and is fixed. */
    val name get() = alias.ifBlank { title }
    /** Where it sorts in the list: the time of its newest real message; with none read yet, the agent app's own time. */
    val activity get() = if (lastTs > 0) lastTs else updatedAt
    val running get() = status == "running"

    fun toJson(): JSONObject = JSONObject().apply {
        put("a", agent); put("id", id); put("title", title); put("alias", alias); put("owner", owner); put("st", status)
        put("u", updatedAt); put("w", if (writable) 1 else 0); put("cwd", cwd); put("pin", pin); put("m", model); put("e", effort); put("dm", ownModel); put("de", ownEffort)
        put("p", parent); put("sub", sub); put("hi", hi); put("n", count); put("rt", rt)
        if (lastTs > 0) put("l", JSONObject().put("r", lastRole).put("x", lastText).put("ts", lastTs))
        if (lastAgentTs > 0) put("la", JSONObject().put("x", lastAgentText).put("ts", lastAgentTs))
    }

    companion object {
        fun from(o: JSONObject): ThreadInfo {
            val l = o.optJSONObject("l"); val la = o.optJSONObject("la")
            return ThreadInfo(
                o.optString("a"), o.optString("id"), o.optString("title"), o.optString("alias"), o.optString("owner"), o.optString("st"),
                o.optLong("u"), o.optInt("w") == 1, o.optString("cwd"),
                l?.optString("r") ?: "", l?.optString("x") ?: "", l?.optLong("ts") ?: 0L,
                la?.optString("x") ?: "", la?.optLong("ts") ?: 0L, o.optLong("pin"),
                o.optString("m"), o.optString("e"), o.optString("dm"), o.optString("de"),
                o.optString("p"), o.optString("sub"), o.optLong("hi"), o.optInt("n"), o.optLong("rt"),
            )
        }
    }
}

data class Msg(
    val id: Long, val role: String, val text: String, val ts: Long, val origin: String = "", val final: Boolean = false,
    /** Full length when the text was cut for transport (0 = complete). */
    val fullLen: Int = 0,
    /** Sent from this phone, not yet confirmed by the computer. */
    val pending: Boolean = false, val failed: String? = null,
    /** Shown under a message of ours that was accepted but is still waiting to be delivered. */
    val note: String? = null,
) {
    companion object {
        fun from(o: JSONObject) = Msg(o.optLong("id"), o.optString("r"), o.optString("x"), o.optLong("ts"), o.optString("o"), o.optInt("f") == 1, o.optInt("xl"))
    }
}

/** A file picked on the phone to go with a message. */
data class Attachment(val uri: String, val name: String, val size: Long)

/** A file named in a message: "📎 <path or name> (<size>)" on a line of its own. */
data class FileRef(val path: String, val size: String) {
    /** File name as the sender had it (the computer stores uploads as "<6 hex>-<name>"). */
    val name get() = path.substringAfterLast('/').replace(Regex("^[0-9a-f]{6}-"), "")
}

private val FILE_LINE = Regex("^📎 (.+) \\(([0-9][^()]*)\\)$")
/** Split a message into its text and the files sent with it (the line that introduces the files is dropped). */
fun splitAttachments(text: String): Pair<String, List<FileRef>> {
    if (!text.contains("📎")) return text to emptyList()
    val files = ArrayList<FileRef>(); val body = ArrayList<String>()
    for (line in text.lines()) {
        val m = FILE_LINE.find(line.trim())
        when {
            m != null -> files.add(FileRef(m.groupValues[1], m.groupValues[2]))
            line.trim().startsWith("📎 用户从手机发来") -> {}
            else -> body.add(line)
        }
    }
    return if (files.isEmpty()) text to emptyList() else body.joinToString("\n").trim() to files
}

/** One-line preview of a message for the conversation list: files are named as "[文件]", not by their path. */
fun previewText(text: String): String { val i = text.indexOf("📎 用户从手机发来"); return if (i < 0) text else (text.substring(0, i).trim() + " [文件]").trim() }

fun fmtSize(n: Long): String = when {
    n >= 10L shl 20 -> "${n shr 20} MB"
    n >= 1L shl 20 -> String.format(java.util.Locale.US, "%.1f MB", n / 1048576.0)
    n >= 1024 -> "${(n + 512) / 1024} KB"
    else -> "$n B"
}

/** A conversation is shown in the order things happened; the id only breaks ties (history is often learned later). */
val MsgOrder: Comparator<Msg> = compareBy<Msg>({ it.ts }, { it.id })

/** One line of the computer's report on how complete its copy of an agent's conversations is. */
data class SyncLine(val agent: String, val threads: Int, val subs: Int, val withItems: Int, val items: Int, val pending: Int, val notes: List<String>)

/** An agent on the computer is waiting for the human (permission prompt, question…). */
data class Attn(val id: String, val agent: String, val thread: String, val kind: String, val text: String, val ts: Long) {
    val key get() = "$agent:$thread"
    companion object { fun from(o: JSONObject) = Attn(o.optString("id"), o.optString("a"), o.optString("th"), o.optString("kind"), o.optString("x"), o.optLong("ts")) }
}

/** What can be picked when talking to an agent: its models (some with their own effort levels) and thinking efforts. */
data class ModelOpt(val id: String, val label: String, val efforts: List<String>)
data class AgentOpts(val models: List<ModelOpt>, val efforts: List<String>, /** can only be chosen when a conversation is started */ val newOnly: Boolean = false) {
    fun effortsFor(model: String): List<String> = models.firstOrNull { it.id == model }?.efforts?.takeIf { it.isNotEmpty() } ?: efforts
    fun modelLabel(id: String): String = models.firstOrNull { it.id == id }?.label ?: id
    companion object {
        fun from(o: JSONObject): AgentOpts {
            fun strs(a: org.json.JSONArray?) = if (a == null) emptyList() else (0 until a.length()).map { a.getString(it) }
            val ms = o.optJSONArray("models")
            return AgentOpts(
                if (ms == null) emptyList() else (0 until ms.length()).map { ms.getJSONObject(it) }.map { ModelOpt(it.optString("id"), it.optString("label"), strs(it.optJSONArray("efforts"))) },
                strs(o.optJSONArray("efforts")), o.optBoolean("newOnly"),
            )
        }
    }
}

fun effortLabel(e: String) = when (e) {
    "none", "off" -> "关闭"; "auto" -> "自动"; "minimal" -> "极低"; "low" -> "低"; "medium" -> "中"; "high" -> "高"; "xhigh" -> "很高"; "max" -> "最高"; "ultra" -> "极限"
    else -> e
}

/** Names of agents this app does not know by itself, as the computers call them (any command-line agent can be connected there). */
val agentNames = java.util.concurrent.ConcurrentHashMap<String, String>()

fun agentLabel(id: String) = when (id) {
    "claude" -> "Claude"; "codex" -> "Codex"; "antigravity" -> "Antigravity"; "deepseek" -> "DeepSeek"; "muse" -> "Muse"; "zcode" -> "ZCode"; "hub" -> "AgentHub"
    else -> agentNames[id] ?: id.replaceFirstChar { it.uppercase() }
}

// ---------------------------------------------------------------------------------------------------------------------
// Local message cache (so conversations open instantly and stay readable offline). The computer stays the source of truth.
// ---------------------------------------------------------------------------------------------------------------------
class MsgDb(ctx: Context, name: String) : SQLiteOpenHelper(ctx, name, null, 2) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("create table m (k text not null, id integer not null, role text, text text, ts integer, origin text, final integer, xl integer, primary key (k, id))")
    }
    override fun onUpgrade(db: SQLiteDatabase, o: Int, n: Int) { db.execSQL("drop table if exists m"); onCreate(db) }

    fun put(k: String, msgs: List<Msg>) {
        if (msgs.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (m in msgs) {
                if (m.id <= 0) continue
                db.insertWithOnConflict("m", null, ContentValues().apply {
                    put("k", k); put("id", m.id); put("role", m.role); put("text", m.text); put("ts", m.ts)
                    put("origin", m.origin); put("final", if (m.final) 1 else 0); put("xl", m.fullLen)
                }, SQLiteDatabase.CONFLICT_REPLACE)
            }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    /** Background preload: add what is not there yet, never replace a full message by its shortened copy. */
    fun putIfAbsent(k: String, msgs: List<Msg>) {
        if (msgs.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (m in msgs) {
                if (m.id <= 0) continue
                db.insertWithOnConflict("m", null, ContentValues().apply {
                    put("k", k); put("id", m.id); put("role", m.role); put("text", m.text); put("ts", m.ts)
                    put("origin", m.origin); put("final", if (m.final) 1 else 0); put("xl", m.fullLen)
                }, SQLiteDatabase.CONFLICT_IGNORE)
            }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    /** Newest cached item of every conversation. */
    fun maxIds(): Map<String, Long> {
        val out = HashMap<String, Long>()
        readableDatabase.rawQuery("select k, max(id) from m group by k", null).use { c -> while (c.moveToNext()) out[c.getString(0)] = c.getLong(1) }
        return out
    }

    /** The page before a message, from the copy on this phone (used while the computer cannot be reached). */
    fun older(k: String, before: Msg, n: Int): List<Msg> = read("select id, role, text, ts, origin, final, xl from m where k = ? and (ts < ? or (ts = ? and id < ?)) order by ts desc, id desc limit ?", arrayOf(k, before.ts.toString(), before.ts.toString(), before.id.toString(), n.toString())).reversed()

    private fun read(sql: String, args: Array<String>): List<Msg> {
        val out = ArrayList<Msg>()
        readableDatabase.rawQuery(sql, args).use { c -> while (c.moveToNext()) out.add(Msg(c.getLong(0), c.getString(1) ?: "", c.getString(2) ?: "", c.getLong(3), c.getString(4) ?: "", c.getInt(5) == 1, c.getInt(6))) }
        return out
    }

    /** Messages containing `q` in the copy on this phone: (conversation key, message), newest first. */
    fun search(q: String, n: Int): List<Pair<String, Msg>> {
        val out = ArrayList<Pair<String, Msg>>()
        val like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        readableDatabase.rawQuery("select k, id, role, text, ts, origin, final, xl from m where role in ('user', 'agent') and text like ? escape '\\' order by ts desc limit ?", arrayOf(like, n.toString())).use { c ->
            while (c.moveToNext()) out.add(c.getString(0) to Msg(c.getLong(1), c.getString(2) ?: "", c.getString(3) ?: "", c.getLong(4), c.getString(5) ?: "", c.getInt(6) == 1, c.getInt(7)))
        }
        return out
    }

    fun count(k: String): Long = readableDatabase.rawQuery("select count(*) from m where k = ?", arrayOf(k)).use { c -> if (c.moveToFirst()) c.getLong(0) else 0 }
    fun count(): Long = readableDatabase.rawQuery("select count(*) from m", null).use { c -> if (c.moveToFirst()) c.getLong(0) else 0 }
    /** Is there anything shortened in this conversation that the full text is still missing of? */
    fun shortened(k: String): List<Msg> = read("select id, role, text, ts, origin, final, xl from m where k = ? and xl > 0 order by ts desc limit 500", arrayOf(k))

    fun clearKey(k: String) { writableDatabase.execSQL("delete from m where k = ?", arrayOf(k)) }

    fun latest(k: String, n: Int): List<Msg> {
        val out = ArrayList<Msg>()
        readableDatabase.rawQuery("select id, role, text, ts, origin, final, xl from m where k = ? order by ts desc, id desc limit ?", arrayOf(k, n.toString())).use { c ->
            while (c.moveToNext()) out.add(Msg(c.getLong(0), c.getString(1) ?: "", c.getString(2) ?: "", c.getLong(3), c.getString(4) ?: "", c.getInt(5) == 1, c.getInt(6)))
        }
        out.reverse()
        return out
    }

    fun clear() { writableDatabase.execSQL("delete from m") }
}
