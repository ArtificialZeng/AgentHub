// Small Markdown subset that agent replies actually use: fenced code, tables, headings, bullets, bold, inline code.
// Everything else stays text. Port of ui/Markdown.kt.
import SwiftUI

enum MdBlock {
    case para(AttributedString)
    case code(String)
    /** rows[0] is the header. */
    case table([[AttributedString]])
}

enum Markdown {
    private final class Parsed { let blocks: [MdBlock]; init(_ b: [MdBlock]) { blocks = b } }
    private static let cache: NSCache<NSString, Parsed> = {
        let c = NSCache<NSString, Parsed>()
        c.countLimit = 400
        return c
    }()

    private static let tableRule = try! NSRegularExpression(pattern: "^\\s*\\|?[\\s:|-]*-{2,}[\\s:|-]*$")
    private static let headingRule = try! NSRegularExpression(pattern: "^(#{1,4})\\s+(.*)$")
    private static let bulletRule = try! NSRegularExpression(pattern: "^(\\s*)[-*]\\s+(.*)$")
    static let baseSize: CGFloat = 16

    /** Parsed once per text (and light/dark, which decides the background of inline code). */
    static func blocks(_ text: String, dark: Bool) -> [MdBlock] {
        let key = ((dark ? "d" : "l") + text) as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let b = parse(text, codeBg: dark ? Color.white.opacity(0.2) : Color.black.opacity(0.08))
        cache.setObject(Parsed(b), forKey: key)
        return b
    }

    private static func groups(_ re: NSRegularExpression, _ s: String) -> [String]? {
        let ns = s as NSString
        guard let m = re.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return (0..<m.numberOfRanges).map { m.range(at: $0).location == NSNotFound ? "" : ns.substring(with: m.range(at: $0)) }
    }

    private static func inline(_ line: String, size: CGFloat, bold: Bool, codeBg: Color) -> AttributedString {
        var out = AttributedString()
        var plain = ""
        func flush() {
            guard !plain.isEmpty else { return }
            var a = AttributedString(plain)
            if bold { a.font = .system(size: size, weight: .bold) }
            out.append(a)
            plain = ""
        }
        let c = Array(line)
        var i = 0
        while i < c.count {
            if c[i] == "`", let end = c[(i + 1)...].firstIndex(of: "`") {
                flush()
                var a = AttributedString(String(c[(i + 1)..<end]))
                a.font = .system(size: size * 0.92, weight: bold ? .bold : .regular, design: .monospaced)
                a.backgroundColor = codeBg
                out.append(a)
                i = end + 1
                continue
            }
            if c[i] == "*", i + 1 < c.count, c[i + 1] == "*" {
                var end = i + 2
                var found = -1
                while end + 1 < c.count {
                    if c[end] == "*" && c[end + 1] == "*" { found = end; break }
                    end += 1
                }
                if found > i + 2 {
                    flush()
                    out.append(inline(String(c[(i + 2)..<found]), size: size, bold: true, codeBg: codeBg))
                    i = found + 2
                    continue
                }
            }
            plain.append(c[i])
            i += 1
        }
        flush()
        return out
    }

    private static func cells(_ line: String, codeBg: Color) -> [AttributedString] {
        var t = line.trimmed
        if t.hasPrefix("|") { t.removeFirst() }
        if t.hasSuffix("|") { t.removeLast() }
        return t.split(separator: "|", omittingEmptySubsequences: false).map { inline(String($0).trimmingCharacters(in: .whitespaces), size: 14, bold: false, codeBg: codeBg) }
    }

    private static func isFence(_ line: String) -> Bool { line.drop { $0 == " " || $0 == "\t" }.hasPrefix("```") }
    private static func startsRow(_ line: String) -> Bool { line.drop { $0 == " " || $0 == "\t" }.hasPrefix("|") }

    private static func parse(_ src: String, codeBg: Color) -> [MdBlock] {
        var out: [MdBlock] = []
        var para: [(text: AttributedString, blank: Bool)] = []
        func flush() {
            while let last = para.last, last.blank { para.removeLast() } // no empty line before a code block
            while let first = para.first, first.blank { para.removeFirst() }
            guard !para.isEmpty else { return }
            var a = AttributedString()
            for (i, l) in para.enumerated() {
                if i > 0 { a.append(AttributedString("\n")) }
                a.append(l.text)
            }
            out.append(.para(a))
            para.removeAll()
        }
        var end = src.endIndex
        while end > src.startIndex, src[src.index(before: end)].isWhitespace { end = src.index(before: end) }
        let lines = src[..<end].components(separatedBy: "\n")
        var i = 0
        while i < lines.count {
            let line = lines[i]
            if isFence(line) {
                flush()
                var code: [String] = []
                i += 1
                while i < lines.count && !isFence(lines[i]) { code.append(lines[i]); i += 1 }
                i += 1 // closing fence (or end of text)
                out.append(.code(code.joined(separator: "\n")))
                continue
            }
            if startsRow(line), i + 1 < lines.count, lines[i + 1].contains("|"), groups(tableRule, lines[i + 1]) != nil {
                flush()
                var rows = [cells(line, codeBg: codeBg)]
                i += 2
                while i < lines.count && startsRow(lines[i]) { rows.append(cells(lines[i], codeBg: codeBg)); i += 1 }
                out.append(.table(rows))
                continue
            }
            if let h = groups(headingRule, line) {
                let size = baseSize * (h[1].count == 1 ? 1.25 : h[1].count == 2 ? 1.15 : 1.05)
                para.append((inline(h[2], size: size, bold: true, codeBg: codeBg), false))
            } else if let b = groups(bulletRule, line) {
                var a = AttributedString(b[1] + "•  ")
                a.append(inline(b[2], size: baseSize, bold: false, codeBg: codeBg))
                para.append((a, false))
            } else {
                para.append((inline(line, size: baseSize, bold: false, codeBg: codeBg), line.isBlank))
            }
            i += 1
        }
        flush()
        return out
    }
}

struct MarkdownText: View {
    let text: String
    let color: Color
    @Environment(\.palette) private var p

    var body: some View {
        let blocks = Markdown.blocks(text, dark: p.dark)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, b in
                switch b {
                case .para(let a):
                    Text(a).font(.system(size: Markdown.baseSize)).foregroundColor(color).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                case .code(let code):
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(code).font(.system(size: 13, design: .monospaced)).foregroundColor(p.text).lineSpacing(2)
                            .fixedSize(horizontal: true, vertical: true)
                            .padding(.horizontal, 10).padding(.vertical, 8)
                    }
                    .background(p.codeBg)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                case .table(let rows):
                    MarkdownTable(rows: rows, color: color)
                }
            }
        }
    }
}

private struct MarkdownTable: View {
    let rows: [[AttributedString]]
    let color: Color
    @Environment(\.palette) private var p

    var body: some View {
        let cols = rows.map { $0.count }.max() ?? 0
        let wide = cols > 4 // many columns: fixed-width cells that scroll sideways instead of squeezing
        let grid = VStack(spacing: 0) {
            ForEach(0..<rows.count, id: \.self) { r in
                HStack(alignment: .top, spacing: 0) {
                    ForEach(0..<cols, id: \.self) { c in
                        Text(c < rows[r].count ? rows[r][c] : AttributedString(""))
                            .font(.system(size: 14, weight: r == 0 ? .semibold : .regular)).foregroundColor(r == 0 ? p.text : color).lineSpacing(2)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 8).padding(.vertical, 6)
                            .frame(minWidth: wide ? 132 : 0, maxWidth: wide ? 132 : .infinity, alignment: .leading)
                    }
                }
                .background(r == 0 ? p.codeBg : Color.clear)
                if r < rows.count - 1 { Hairline() }
            }
        }
        Group {
            if wide { ScrollView(.horizontal, showsIndicators: false) { grid } } else { grid }
        }
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(p.divider, lineWidth: 0.5))
    }
}
