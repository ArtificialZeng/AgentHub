// Colours, the avatar, the top bar and the time formats — the same look as the Android app (ui/Theme.kt, ui/Root.kt).
import SwiftUI
import UIKit

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255, blue: Double(hex & 0xff) / 255, opacity: alpha)
    }
}

struct Palette {
    let dark: Bool
    let bg: Color, surface: Color, bar: Color
    let text: Color, sub: Color, faint: Color, divider: Color
    let brand: Color, onBrand: Color
    let bubbleMe: Color, onBubbleMe: Color, bubbleAgent: Color, onBubbleAgent: Color
    let chip: Color, codeBg: Color, danger: Color, amber: Color, amberBg: Color, name: Color

    static let light = Palette(
        dark: false,
        bg: Color(hex: 0xEDEDED), surface: Color(hex: 0xFFFFFF), bar: Color(hex: 0xEDEDED),
        text: Color(hex: 0x191919), sub: Color(hex: 0x6E6E6E), faint: Color(hex: 0xA6A6A6), divider: Color(hex: 0xE2E2E2),
        brand: Color(hex: 0x0A8548), onBrand: Color(hex: 0xFFFFFF),
        bubbleMe: Color(hex: 0x95EC69), onBubbleMe: Color(hex: 0x10210A), bubbleAgent: Color(hex: 0xFFFFFF), onBubbleAgent: Color(hex: 0x191919),
        chip: Color(hex: 0xE1E1E1), codeBg: Color(hex: 0xF3F4F6), danger: Color(hex: 0xD93025), amber: Color(hex: 0x9A5B00), amberBg: Color(hex: 0xFFF1D6), name: Color(hex: 0x4A5F8F)
    )
    static let night = Palette(
        dark: true,
        bg: Color(hex: 0x111111), surface: Color(hex: 0x1C1C1E), bar: Color(hex: 0x161616),
        text: Color(hex: 0xE8E8E8), sub: Color(hex: 0x9C9C9C), faint: Color(hex: 0x666666), divider: Color(hex: 0x2A2A2C),
        brand: Color(hex: 0x34C17A), onBrand: Color(hex: 0x06210F),
        bubbleMe: Color(hex: 0x3EB575), onBubbleMe: Color(hex: 0x06210F), bubbleAgent: Color(hex: 0x2A2A2C), onBubbleAgent: Color(hex: 0xE8E8E8),
        chip: Color(hex: 0x2C2C2E), codeBg: Color(hex: 0x151517), danger: Color(hex: 0xFF6B5E), amber: Color(hex: 0xFFC56B), amberBg: Color(hex: 0x3A2C10), name: Color(hex: 0x8FA6DA)
    )
}

private struct PaletteKey: EnvironmentKey { static let defaultValue = Palette.light }
extension EnvironmentValues {
    var palette: Palette {
        get { self[PaletteKey.self] }
        set { self[PaletteKey.self] = newValue }
    }
}

/** Green of the app icon and of the hub's own avatar. */
let iconGreen = Color(hex: 0x0F9D6E)

func agentColor(_ id: String) -> Color {
    switch id {
    case "claude": return Color(hex: 0xD97757)
    case "codex": return Color(hex: 0x2B2F36)
    case "antigravity": return Color(hex: 0x7C5CFC)
    case "deepseek": return Color(hex: 0x3B6CF6)
    case "muse": return Color(hex: 0xD9488B)
    case "opencode": return Color(hex: 0x6A4BB5)
    case "gemini": return Color(hex: 0x1A73E8)
    case "cursor": return Color(hex: 0x3F3F46)
    case "qwen": return Color(hex: 0x615CED)
    case "copilot": return Color(hex: 0x1F6F5C)
    default: return Color(hex: 0x6B7280)
    }
}

func agentGlyph(_ id: String) -> String {
    switch id {
    case "claude": return "C"
    case "codex": return "Cx"
    case "antigravity": return "Ag"
    case "deepseek": return "Ds"
    case "muse": return "M"
    case "opencode": return "Oc"
    case "gemini": return "Gm"
    case "cursor": return "Cu"
    case "qwen": return "Qw"
    default: return id.prefix(1).uppercased()
    }
}

/**
 * Square avatar with rounded corners: every agent looks like a contact. Shows the icon of the agent's own app as
 * installed on the computer (sent over by AgentHub); agents without one get a coloured tile with their initials.
 */
struct AgentAvatar: View {
    let agent: String
    var size: CGFloat = 46
    /** The computer whose icons to use; nil = the one being looked at. */
    var hubId: String? = nil
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        Group {
            if agent == "hub" {
                ZStack {
                    iconGreen
                    Image(systemName: "bubble.left.fill").font(.system(size: size * 0.46)).foregroundColor(.white)
                }
            } else if let img = app.icon(agent, hubId: hubId) {
                // desktop app icons carry a transparent margin around the artwork: enlarge so the artwork fills the tile
                Image(uiImage: img).resizable().scaledToFill().frame(width: size, height: size).scaleEffect(1.22).background(p.chip)
            } else {
                ZStack {
                    agentColor(agent)
                    Text(agentGlyph(agent)).font(.system(size: size * (agentGlyph(agent).count > 1 ? 0.36 : 0.46), weight: .bold)).foregroundColor(.white)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.2, style: .continuous))
        .accessibilityLabel(agentLabel(agent))
    }
}

struct Badge: View {
    let n: Int
    @Environment(\.palette) private var p
    var body: some View {
        Text(n > 99 ? "99+" : "\(n)")
            .font(.system(size: 10, weight: .bold)).foregroundColor(.white)
            .padding(.horizontal, 5).padding(.vertical, 1)
            .frame(minWidth: 16)
            .background(Capsule().fill(p.danger))
    }
}

struct Hairline: View {
    var leading: CGFloat = 0
    @Environment(\.palette) private var p
    var body: some View { Rectangle().fill(p.divider).frame(height: 0.5).padding(.leading, leading) }
}

/** An icon in the top bar. */
struct BarButton: View {
    let symbol: String
    let label: String
    let action: () -> Void
    @Environment(\.palette) private var p
    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 19, weight: .medium)).foregroundColor(p.text).frame(width: 42, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(label)
    }
}

/**
 * Top bar used by every screen: title, optional subtitle, back arrow, actions. `agent` puts that agent's avatar before
 * the title (so the title needs no agent name). `titleMenu` turns the title into a menu (the computer switcher).
 */
struct TopBar<Actions: View, TitleMenu: View>: View {
    let title: String
    var subtitle: String? = nil
    var onBack: (() -> Void)? = nil
    var agent: String? = nil
    var onTitleTap: (() -> Void)? = nil
    var hasMenu = false
    @ViewBuilder var titleMenu: () -> TitleMenu
    @ViewBuilder var actions: () -> Actions
    @Environment(\.palette) private var p

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                if let onBack {
                    BarButton(symbol: "chevron.left", label: "返回", action: onBack)
                } else {
                    Spacer().frame(width: 12)
                }
                if let agent {
                    AgentAvatar(agent: agent, size: 34)
                    Spacer().frame(width: 10)
                }
                if hasMenu {
                    Menu { titleMenu() } label: { titleBlock(caret: true) }
                } else if let onTitleTap {
                    titleBlock(caret: false).contentShape(Rectangle()).onTapGesture(perform: onTitleTap)
                } else {
                    titleBlock(caret: false)
                }
                Spacer(minLength: 4)
                actions()
            }
            .padding(.horizontal, 4)
            .frame(height: 56)
            Hairline()
        }
        .background(p.bar.ignoresSafeArea(edges: .top))
    }

    private func titleBlock(caret: Bool) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 3) {
                Text(title).font(.system(size: 17, weight: .semibold)).foregroundColor(p.text).lineLimit(1)
                if caret { Image(systemName: "chevron.down").font(.system(size: 11, weight: .semibold)).foregroundColor(p.sub) }
            }
            if let subtitle, !subtitle.isBlank {
                Text(subtitle).font(.system(size: 12)).foregroundColor(p.sub).lineLimit(1)
            }
        }
        .padding(.vertical, 4)
    }
}

extension TopBar where TitleMenu == EmptyView {
    init(title: String, subtitle: String? = nil, onBack: (() -> Void)? = nil, agent: String? = nil, onTitleTap: (() -> Void)? = nil, @ViewBuilder actions: @escaping () -> Actions) {
        self.init(title: title, subtitle: subtitle, onBack: onBack, agent: agent, onTitleTap: onTitleTap, hasMenu: false, titleMenu: { EmptyView() }, actions: actions)
    }
}

extension TopBar where TitleMenu == EmptyView, Actions == EmptyView {
    init(title: String, subtitle: String? = nil, onBack: (() -> Void)? = nil, agent: String? = nil, onTitleTap: (() -> Void)? = nil) {
        self.init(title: title, subtitle: subtitle, onBack: onBack, agent: agent, onTitleTap: onTitleTap, hasMenu: false, titleMenu: { EmptyView() }, actions: { EmptyView() })
    }
}

extension View {
    /** Turned upside down — a conversation is a list that grows from the bottom (see ChatScreen). */
    func flipped() -> some View { scaleEffect(x: 1, y: -1, anchor: .center) }

    /** A swipe from the left edge goes back, as everywhere on an iPhone. */
    func edgeSwipeBack(enabled: Bool = true, _ action: @escaping () -> Void) -> some View {
        overlay(alignment: .leading) {
            if enabled {
                Color.clear.frame(width: 16).contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 16).onEnded { v in
                        if v.translation.width > 60 && abs(v.translation.height) < 90 { action() }
                    })
            }
        }
    }
}

// ---- time ----
private func formatter(_ format: String) -> DateFormatter {
    let f = DateFormatter()
    f.locale = Locale.current
    f.dateFormat = format
    return f
}
private let fmtHM = formatter("HH:mm")
private let fmtMD = formatter("M/d")
private let fmtYMD = formatter("yyyy/M/d")
private let fmtMonthDay = formatter("M月d日 ")
private let fmtYearMonthDay = formatter("yyyy年M月d日 ")
private let weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]

/** Chat-list style: 14:05 / 昨天 / 周三 / 11/20 */
func shortTime(_ ts: Int64) -> String {
    if ts <= 0 { return "" }
    let cal = Calendar.current
    let d = Date(timeIntervalSince1970: Double(ts) / 1000), now = Date()
    if cal.isDateInToday(d) { return fmtHM.string(from: d) }
    if cal.isDateInYesterday(d) { return "昨天" }
    if now.timeIntervalSince(d) < 6 * 86400 { return weekdays[cal.component(.weekday, from: d) - 1] }
    if cal.component(.year, from: d) == cal.component(.year, from: now) { return fmtMD.string(from: d) }
    return fmtYMD.string(from: d)
}

/** Under a message and between messages: 14:05 / 昨天 14:05 / 11月20日 14:05 */
func fullTime(_ ts: Int64) -> String {
    let cal = Calendar.current
    let d = Date(timeIntervalSince1970: Double(ts) / 1000), now = Date()
    let hm = fmtHM.string(from: d)
    if cal.isDateInToday(d) { return hm }
    if cal.isDateInYesterday(d) { return "昨天 \(hm)" }
    if cal.component(.year, from: d) == cal.component(.year, from: now) { return fmtMonthDay.string(from: d) + hm }
    return fmtYearMonthDay.string(from: d) + hm
}

func ago(_ ts: Int64) -> String {
    let d = nowMs() - ts
    if d < 60_000 { return "刚刚" }
    if d < 3_600_000 { return "\(d / 60_000) 分钟前" }
    if d < 86_400_000 { return "\(d / 3_600_000) 小时前" }
    if d < 7 * 86_400_000 { return "\(d / 86_400_000) 天前" }
    return shortTime(ts)
}

func copyToClipboard(_ text: String) { UIPasteboard.general.string = text }
