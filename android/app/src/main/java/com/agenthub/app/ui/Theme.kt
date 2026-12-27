package com.agenthub.app.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.agenthub.app.Hub
import com.agenthub.app.agentLabel
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

data class Palette(
    val dark: Boolean,
    val bg: Color, val surface: Color, val bar: Color,
    val text: Color, val sub: Color, val faint: Color, val divider: Color,
    val brand: Color, val onBrand: Color,
    val bubbleMe: Color, val onBubbleMe: Color, val bubbleAgent: Color, val onBubbleAgent: Color,
    val chip: Color, val codeBg: Color, val danger: Color, val amber: Color, val amberBg: Color, val name: Color,
)

val LightPalette = Palette(
    dark = false,
    bg = Color(0xFFEDEDED), surface = Color(0xFFFFFFFF), bar = Color(0xFFEDEDED),
    text = Color(0xFF191919), sub = Color(0xFF6E6E6E), faint = Color(0xFFA6A6A6), divider = Color(0xFFE2E2E2),
    brand = Color(0xFF0A8548), onBrand = Color(0xFFFFFFFF),
    bubbleMe = Color(0xFF95EC69), onBubbleMe = Color(0xFF10210A), bubbleAgent = Color(0xFFFFFFFF), onBubbleAgent = Color(0xFF191919),
    chip = Color(0xFFE1E1E1), codeBg = Color(0xFFF3F4F6), danger = Color(0xFFD93025), amber = Color(0xFF9A5B00), amberBg = Color(0xFFFFF1D6), name = Color(0xFF4A5F8F),
)
val DarkPalette = Palette(
    dark = true,
    bg = Color(0xFF111111), surface = Color(0xFF1C1C1E), bar = Color(0xFF161616),
    text = Color(0xFFE8E8E8), sub = Color(0xFF9C9C9C), faint = Color(0xFF666666), divider = Color(0xFF2A2A2C),
    brand = Color(0xFF34C17A), onBrand = Color(0xFF06210F),
    bubbleMe = Color(0xFF3EB575), onBubbleMe = Color(0xFF06210F), bubbleAgent = Color(0xFF2A2A2C), onBubbleAgent = Color(0xFFE8E8E8),
    chip = Color(0xFF2C2C2E), codeBg = Color(0xFF151517), danger = Color(0xFFFF6B5E), amber = Color(0xFFFFC56B), amberBg = Color(0xFF3A2C10), name = Color(0xFF8FA6DA),
)

val LocalPalette = staticCompositionLocalOf { LightPalette }

@Composable
fun AgentHubTheme(content: @Composable () -> Unit) {
    val p = if (isSystemInDarkTheme()) DarkPalette else LightPalette
    val scheme = if (p.dark) darkColorScheme(primary = p.brand, onPrimary = p.onBrand, background = p.bg, surface = p.surface, onSurface = p.text, onBackground = p.text, surfaceVariant = p.chip, onSurfaceVariant = p.sub, error = p.danger, surfaceContainerHigh = p.surface, surfaceContainer = p.surface)
    else lightColorScheme(primary = p.brand, onPrimary = p.onBrand, background = p.bg, surface = p.surface, onSurface = p.text, onBackground = p.text, surfaceVariant = p.chip, onSurfaceVariant = p.sub, error = p.danger, surfaceContainerHigh = p.surface, surfaceContainer = p.surface)
    MaterialTheme(colorScheme = scheme) {
        CompositionLocalProvider(LocalPalette provides p, LocalContentColor provides p.text) { content() }
    }
}

fun agentColor(id: String): Color = when (id) {
    "claude" -> Color(0xFFD97757)
    "codex" -> Color(0xFF2B2F36)
    "antigravity" -> Color(0xFF7C5CFC)
    "deepseek" -> Color(0xFF3B6CF6)
    "muse" -> Color(0xFFD9488B)
    "opencode" -> Color(0xFF6A4BB5)
    "gemini" -> Color(0xFF1A73E8)
    "cursor" -> Color(0xFF3F3F46)
    "qwen" -> Color(0xFF615CED)
    "copilot" -> Color(0xFF1F6F5C)
    else -> Color(0xFF6B7280)
}
fun agentGlyph(id: String): String = when (id) {
    "claude" -> "C"; "codex" -> "Cx"; "antigravity" -> "Ag"; "deepseek" -> "Ds"; "muse" -> "M"; "opencode" -> "Oc"; "gemini" -> "Gm"; "cursor" -> "Cu"; "qwen" -> "Qw"
    else -> id.take(1).uppercase()
}

/**
 * Square avatar with rounded corners: every agent looks like a contact. Shows the icon of the agent's own app as
 * installed on the computer (sent over by AgentHub); agents without one get a coloured tile with their initials.
 */
@Composable
fun AgentAvatar(agent: String, size: Dp = 46.dp, modifier: Modifier = Modifier, icons: Map<String, ImageBitmap>? = null) {
    val all = icons ?: Hub.icons.collectAsStateWithLifecycle().value
    val shape = RoundedCornerShape(size * 0.2f)
    val bmp = all[agent]
    when {
        agent == "hub" -> Box(modifier.size(size).clip(shape).background(Color(0xFF0F9D6E)), contentAlignment = Alignment.Center) {
            Icon(AhIcons.Chats, null, tint = Color.White, modifier = Modifier.size(size * 0.55f))
        }
        bmp != null -> Box(modifier.size(size).clip(shape).background(LocalPalette.current.chip)) {
            // desktop app icons carry a transparent margin around the artwork: enlarge so the artwork fills the tile
            Image(bmp, agentLabel(agent), contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize().graphicsLayer(scaleX = 1.22f, scaleY = 1.22f))
        }
        else -> Box(modifier.size(size).clip(shape).background(agentColor(agent)), contentAlignment = Alignment.Center) {
            Text(agentGlyph(agent), color = Color.White, fontWeight = FontWeight.Bold, fontSize = (size.value * (if (agentGlyph(agent).length > 1) 0.36f else 0.46f)).sp)
        }
    }
}

/** Markdown markers removed, for one-line previews, the feed and notifications. */
fun plainText(s: String, oneLine: Boolean = true): String {
    var t = s.replace(Regex("(?m)^\\s*```.*$"), "").replace("**", "").replace("`", "").replace(Regex("(?m)^#{1,4}\\s+"), "").replace(Regex("(?m)^\\s*[-*]\\s+"), "· ")
    t = if (oneLine) t.replace(Regex("\\s+"), " ") else t.replace(Regex("\n{3,}"), "\n\n")
    return t.trim()
}

// ---- time ----
private fun sameDay(a: Calendar, b: Calendar) = a.get(Calendar.YEAR) == b.get(Calendar.YEAR) && a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR)
private val WEEK = arrayOf("周日", "周一", "周二", "周三", "周四", "周五", "周六")

/** Chat-list style: 14:05 / 昨天 / 周三 / 11/20 */
fun shortTime(ts: Long): String {
    if (ts <= 0) return ""
    val now = Calendar.getInstance(); val c = Calendar.getInstance().apply { timeInMillis = ts }
    val y = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
    return when {
        sameDay(now, c) -> SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(ts))
        sameDay(y, c) -> "昨天"
        now.timeInMillis - ts < 6 * 86400_000L -> WEEK[c.get(Calendar.DAY_OF_WEEK) - 1]
        now.get(Calendar.YEAR) == c.get(Calendar.YEAR) -> SimpleDateFormat("M/d", Locale.getDefault()).format(Date(ts))
        else -> SimpleDateFormat("yyyy/M/d", Locale.getDefault()).format(Date(ts))
    }
}

/** Separator inside a conversation: 14:05 / 昨天 14:05 / 11月20日 14:05 */
fun fullTime(ts: Long): String {
    val now = Calendar.getInstance(); val c = Calendar.getInstance().apply { timeInMillis = ts }
    val y = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
    val hm = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(ts))
    return when {
        sameDay(now, c) -> hm
        sameDay(y, c) -> "昨天 $hm"
        now.get(Calendar.YEAR) == c.get(Calendar.YEAR) -> SimpleDateFormat("M月d日 ", Locale.getDefault()).format(Date(ts)) + hm
        else -> SimpleDateFormat("yyyy年M月d日 ", Locale.getDefault()).format(Date(ts)) + hm
    }
}

fun ago(ts: Long): String {
    val d = System.currentTimeMillis() - ts
    return when {
        d < 60_000 -> "刚刚"
        d < 3600_000 -> "${d / 60_000} 分钟前"
        d < 86400_000 -> "${d / 3600_000} 小时前"
        d < 7 * 86400_000L -> "${d / 86400_000} 天前"
        else -> shortTime(ts)
    }
}

// ---- the few icons that are not in the core icon set ----
object AhIcons {
    val Chats: ImageVector by lazy {
        ImageVector.Builder("Chats", 24.dp, 24.dp, 24f, 24f).apply {
            path(fill = SolidColor(Color.Black)) {
                moveTo(5f, 3f); horizontalLineTo(19f); arcToRelative(3f, 3f, 0f, false, true, 3f, 3f); verticalLineTo(15f)
                arcToRelative(3f, 3f, 0f, false, true, -3f, 3f); horizontalLineTo(12f); lineToRelative(-5f, 4f); verticalLineTo(18f); horizontalLineTo(5f)
                arcToRelative(3f, 3f, 0f, false, true, -3f, -3f); verticalLineTo(6f); arcToRelative(3f, 3f, 0f, false, true, 3f, -3f); close()
            }
        }.build()
    }
    val Moments: ImageVector by lazy {
        ImageVector.Builder("Moments", 24.dp, 24.dp, 24f, 24f).apply {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round) {
                moveTo(12f, 3f); arcToRelative(9f, 9f, 0f, true, true, 0f, 18f); arcToRelative(9f, 9f, 0f, true, true, 0f, -18f); close()
            }
            path(fill = SolidColor(Color.Black)) {
                moveTo(15.5f, 8.5f); lineTo(13.4f, 13.4f); lineTo(8.5f, 15.5f); lineTo(10.6f, 10.6f); close()
            }
        }.build()
    }
    /** Two branches growing out of one line: work going on side by side. */
    val Work: ImageVector by lazy {
        ImageVector.Builder("Work", 24.dp, 24.dp, 24f, 24f).apply {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round) {
                moveTo(6f, 8.2f); verticalLineTo(15.8f)
                moveTo(18f, 10.2f); curveTo(18f, 14.5f, 12f, 13f, 7.8f, 16.6f)
            }
            path(fill = SolidColor(Color.Black)) {
                moveTo(6f, 2.6f); arcToRelative(2.9f, 2.9f, 0f, true, true, 0f, 5.8f); arcToRelative(2.9f, 2.9f, 0f, true, true, 0f, -5.8f); close()
                moveTo(18f, 4.6f); arcToRelative(2.9f, 2.9f, 0f, true, true, 0f, 5.8f); arcToRelative(2.9f, 2.9f, 0f, true, true, 0f, -5.8f); close()
                moveTo(6f, 15.6f); arcToRelative(2.9f, 2.9f, 0f, true, true, 0f, 5.8f); arcToRelative(2.9f, 2.9f, 0f, true, true, 0f, -5.8f); close()
            }
        }.build()
    }
    val Copy: ImageVector by lazy {
        ImageVector.Builder("Copy", 24.dp, 24.dp, 24f, 24f).apply {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round) {
                moveTo(9f, 8f); horizontalLineTo(19f); verticalLineTo(20f); horizontalLineTo(9f); close()
                moveTo(5f, 16f); verticalLineTo(4f); horizontalLineTo(15f)
            }
        }.build()
    }
    val Forward: ImageVector by lazy {
        ImageVector.Builder("Forward", 24.dp, 24.dp, 24f, 24f).apply {
            path(fill = SolidColor(Color.Black)) {
                moveTo(13f, 5f); lineTo(21f, 12f); lineTo(13f, 19f); verticalLineTo(14.5f); curveTo(8f, 14.5f, 5f, 16f, 3f, 20f)
                curveTo(3.6f, 14f, 6.5f, 10f, 13f, 9.5f); close()
            }
        }.build()
    }
}
