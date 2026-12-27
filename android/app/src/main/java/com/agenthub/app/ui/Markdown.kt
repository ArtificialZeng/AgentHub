package com.agenthub.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp

/** Small Markdown subset that agent replies actually use: fenced code, headings, bold, inline code. Everything else stays text. */
private sealed class Block {
    data class Para(val text: AnnotatedString) : Block()
    data class Code(val code: String) : Block()
    /** rows[0] is the header. */
    data class Table(val rows: List<List<AnnotatedString>>) : Block()
}

private val TABLE_RULE = Regex("^\\s*\\|?[\\s:|-]*-{2,}[\\s:|-]*$")
private fun cells(line: String, codeBg: Color): List<AnnotatedString> =
    line.trim().removePrefix("|").removeSuffix("|").split('|').map { inline(it.trim(), codeBg) }

private fun inline(line: String, codeBg: Color): AnnotatedString = buildAnnotatedString {
    var i = 0
    while (i < line.length) {
        val c = line[i]
        if (c == '`') {
            val end = line.indexOf('`', i + 1)
            if (end > i) { withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg, fontSize = 0.92.em)) { append(line.substring(i + 1, end)) }; i = end + 1; continue }
        }
        if (c == '*' && i + 1 < line.length && line[i + 1] == '*') {
            val end = line.indexOf("**", i + 2)
            if (end > i + 2) { withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(inline(line.substring(i + 2, end), codeBg)) }; i = end + 2; continue }
        }
        append(c); i++
    }
}

private fun parse(src: String, codeBg: Color): List<Block> {
    val out = ArrayList<Block>()
    val para = ArrayList<AnnotatedString>()
    fun flush() {
        while (para.isNotEmpty() && para.last().isBlank()) para.removeAt(para.size - 1) // no empty line before a code block
        while (para.isNotEmpty() && para.first().isBlank()) para.removeAt(0)
        if (para.isEmpty()) return
        out.add(Block.Para(buildAnnotatedString { para.forEachIndexed { i, l -> if (i > 0) append('\n'); append(l) } }))
        para.clear()
    }
    val lines = src.trimEnd().split('\n')
    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        if (line.trimStart().startsWith("```")) {
            flush()
            val code = StringBuilder(); i++
            while (i < lines.size && !lines[i].trimStart().startsWith("```")) { if (code.isNotEmpty()) code.append('\n'); code.append(lines[i]); i++ }
            i++ // closing fence (or end of text)
            out.add(Block.Code(code.toString()))
            continue
        }
        if (line.trimStart().startsWith("|") && i + 1 < lines.size && TABLE_RULE.matches(lines[i + 1]) && lines[i + 1].contains('|')) {
            flush()
            val rows = ArrayList<List<AnnotatedString>>()
            rows.add(cells(line, codeBg)); i += 2
            while (i < lines.size && lines[i].trimStart().startsWith("|")) { rows.add(cells(lines[i], codeBg)); i++ }
            out.add(Block.Table(rows))
            continue
        }
        val h = Regex("^(#{1,4})\\s+(.*)$").find(line)
        if (h != null) {
            val size = when (h.groupValues[1].length) { 1 -> 1.25.em; 2 -> 1.15.em; else -> 1.05.em }
            para.add(buildAnnotatedString { withStyle(SpanStyle(fontWeight = FontWeight.Bold, fontSize = size)) { append(inline(h.groupValues[2], codeBg)) } })
        } else {
            val bullet = Regex("^(\\s*)[-*]\\s+(.*)$").find(line)
            para.add(if (bullet != null) buildAnnotatedString { append(bullet.groupValues[1]); append("•  "); append(inline(bullet.groupValues[2], codeBg)) } else inline(line, codeBg))
        }
        i++
    }
    flush()
    return out
}

@Composable
fun MarkdownText(text: String, color: Color, modifier: Modifier = Modifier, maxLines: Int = Int.MAX_VALUE) {
    val p = LocalPalette.current
    val inlineBg = if (p.dark) Color(0x33FFFFFF) else Color(0x14000000)
    val blocks = remember(text, p.dark) { parse(text, inlineBg) }
    Column(modifier) {
        blocks.forEachIndexed { i, b ->
            when (b) {
                is Block.Para -> Text(b.text, color = color, fontSize = 16.sp, lineHeight = 23.sp, maxLines = maxLines, modifier = Modifier.padding(top = if (i > 0) 6.dp else 0.dp))
                is Block.Table -> {
                    val cols = b.rows.maxOf { it.size }
                    val wide = cols > 4 // many columns: fixed-width cells that scroll sideways instead of squeezing
                    Column(
                        Modifier.padding(top = if (i > 0) 6.dp else 0.dp).clip(RoundedCornerShape(6.dp)).border(0.5.dp, p.divider, RoundedCornerShape(6.dp))
                            .then(if (wide) Modifier.horizontalScroll(rememberScrollState()) else Modifier.fillMaxWidth()),
                    ) {
                        b.rows.forEachIndexed { r, row ->
                            Row((if (wide) Modifier else Modifier.fillMaxWidth()).background(if (r == 0) p.codeBg else Color.Transparent)) {
                                for (c in 0 until cols) Text(
                                    row.getOrNull(c) ?: AnnotatedString(""), color = if (r == 0) p.text else color, fontSize = 14.sp, lineHeight = 20.sp,
                                    fontWeight = if (r == 0) FontWeight.SemiBold else FontWeight.Normal,
                                    modifier = (if (wide) Modifier.width(132.dp) else Modifier.weight(1f)).padding(horizontal = 8.dp, vertical = 6.dp),
                                )
                            }
                            if (r < b.rows.size - 1) Box((if (wide) Modifier.width((132 * cols).dp) else Modifier.fillMaxWidth()).height(0.5.dp).background(p.divider))
                        }
                    }
                }
                is Block.Code -> Text(
                    b.code, color = p.text, fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 18.sp, softWrap = false,
                    modifier = Modifier.padding(top = if (i > 0) 6.dp else 0.dp).fillMaxWidth().clip(RoundedCornerShape(6.dp)).background(p.codeBg)
                        .horizontalScroll(rememberScrollState()).padding(horizontal = 10.dp, vertical = 8.dp),
                )
            }
        }
    }
}
