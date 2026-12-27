// The frame of the app: pairing screen or the four tabs, the open conversation, and what floats above them
// (pop-up for something that arrived elsewhere, dialogs, the short "done" messages). Port of ui/Root.kt.
import SwiftUI
import UserNotifications

@main
struct AgentHubApp: App {
    @StateObject private var app = AppModel()
    @Environment(\.scenePhase) private var phase

    init() {
        // before the app has finished starting, so that a tap on a notification that starts the app is not missed
        UNUserNotificationCenter.current().delegate = SystemNotifier.shared
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(app)
                // A pairing link replaces which computer this phone talks to, so it is never applied without asking.
                .onOpenURL { url in if Pairing.parse(url.absoluteString) != nil { app.pendingPair = url.absoluteString } }
                .onChange(of: phase) { app.scenePhase($0) }
        }
    }
}

struct RootView: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = scheme == .dark ? Palette.night : Palette.light
        ZStack {
            p.bg.ignoresSafeArea()
            if app.hub.sessions.isEmpty { PairScreen() } else { MainScreen() }
            if let d = app.dialog { DialogHost(request: d).id(d.id).transition(.opacity).zIndex(5) }
            if let link = app.pendingPair { PairConfirmDialog(link: link).transition(.opacity).zIndex(6) }
            VStack(spacing: 0) {
                if let b = app.hub.banner { BannerCard(b: b).transition(.move(edge: .top).combined(with: .opacity)) }
                Spacer(minLength: 0)
                if let t = app.toast { ToastView(toast: t).transition(.opacity).padding(.bottom, 90) }
            }
            .zIndex(7)
        }
        .environment(\.palette, p)
        .tint(p.brand)
        .animation(.easeOut(duration: 0.2), value: app.hub.banner)
        .animation(.easeOut(duration: 0.15), value: app.dialog?.id)
        .animation(.easeOut(duration: 0.15), value: app.pendingPair)
        .animation(.easeOut(duration: 0.2), value: app.toast)
        .task(id: app.hub.banner?.at) {
            // a pop-up goes away by itself
            guard let at = app.hub.banner?.at else { return }
            try? await Task.sleep(nanoseconds: 4_500_000_000)
            if !Task.isCancelled, app.hub.banner?.at == at { app.hub.banner = nil }
        }
        .task(id: app.toast?.at) {
            guard let at = app.toast?.at else { return }
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            if !Task.isCancelled, app.toast?.at == at { app.toast = nil }
        }
        .fullScreenCover(isPresented: $app.scanning) {
            ScannerScreen(onCode: { code in app.scanning = false; app.pendingPair = code }, onPaste: { app.scanning = false; app.show(.paste) }, onClose: { app.scanning = false })
        }
        #if (targetEnvironment(macCatalyst) || targetEnvironment(simulator)) && DEBUG
        .task { await DebugTour.run(app) } // see DebugTour.swift: not part of the iPhone app
        #endif
    }
}

/** Pop-up for something that arrived in a conversation which is not on screen. */
private struct BannerCard: View {
    let b: Banner
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        HStack(spacing: 10) {
            if b.attention {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 22)).foregroundColor(p.amber).frame(width: 38, height: 38)
            } else {
                AgentAvatar(agent: splitKey(b.key).agent, size: 38, hubId: b.hub)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(b.title).font(.system(size: 14, weight: .semibold)).foregroundColor(b.attention ? p.amber : p.text).lineLimit(1)
                Text(b.text.replacingOccurrences(of: "\n", with: " ")).font(.system(size: 13)).foregroundColor(b.attention ? p.amber : p.sub).lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: 560)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(b.attention ? p.amberBg : p.surface))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.divider, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.18), radius: 10, y: 4)
        .padding(.horizontal, 10).padding(.top, 8)
        .contentShape(Rectangle())
        .onTapGesture {
            app.hub.banner = nil
            // what the workbench announces is dealt with there
            if b.key == "hub:notify" && app.hub.session(b.hub)?.workbench == true { app.switchTo(b.hub); app.tab = 1; return }
            app.tab = 0
            app.openOn(b.hub, b.key)
        }
    }
}

/** A short confirmation ("已复制") that goes away by itself. */
private struct ToastView: View {
    let toast: Toast
    var body: some View {
        Text(toast.text)
            .font(.system(size: 14)).foregroundColor(.white).multilineTextAlignment(.center)
            .padding(.horizontal, 16).padding(.vertical, 10)
            .background(Capsule().fill(Color.black.opacity(0.78)))
            .padding(.horizontal, 30)
            .allowsHitTesting(false)
    }
}

private struct MainScreen: View {
    @EnvironmentObject private var app: AppModel

    var body: some View {
        GeometryReader { geo in
            if geo.size.width >= 720 { WideLayout() } else { NarrowLayout() }
        }
        .onAppear {
            #if (targetEnvironment(macCatalyst) || targetEnvironment(simulator)) && DEBUG
            if DebugTour.active { return }
            #endif
            if app.notificationsAllowed == nil { app.askForNotifications() }
        }
    }
}

/** The four tabs. All stay alive, so each comes back exactly where it was left (scroll position, selected chip). */
private struct TabContent: View {
    @EnvironmentObject private var app: AppModel
    var body: some View {
        ZStack {
            ChatListScreen().opacity(app.tab == 0 ? 1 : 0).allowsHitTesting(app.tab == 0).accessibilityHidden(app.tab != 0)
            WorkScreen().opacity(app.tab == 1 ? 1 : 0).allowsHitTesting(app.tab == 1).accessibilityHidden(app.tab != 1)
            MomentsScreen().opacity(app.tab == 2 ? 1 : 0).allowsHitTesting(app.tab == 2).accessibilityHidden(app.tab != 2)
            MeScreen().opacity(app.tab == 3 ? 1 : 0).allowsHitTesting(app.tab == 3).accessibilityHidden(app.tab != 3)
        }
    }
}

/** Phone: one thing at a time, like a messenger. */
private struct NarrowLayout: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                TabContent()
                BottomBar()
            }
            if app.searching {
                SearchScreen(onBack: { app.searching = false; app.searchQuery = "" }).background(p.bg.ignoresSafeArea()).transition(.opacity).zIndex(1)
            }
            if let subs = app.subsOf {
                SubListScreen(parentKey: subs, onBack: { app.subsOf = nil }).id(subs).background(p.bg.ignoresSafeArea()).transition(.move(edge: .trailing)).zIndex(2)
            }
            ForEach(Array(app.work.enumerated()), id: \.offset) { i, w in
                WorkPage(work: w, onBack: { app.pop() }).id(w).background(p.bg.ignoresSafeArea()).transition(.move(edge: .trailing)).zIndex(2.1 + Double(i) * 0.01)
            }
            if let open = app.openKey {
                ChatScreen(key: open, showBack: true, onBack: { app.close() }).id(open).background(p.bg.ignoresSafeArea()).transition(.move(edge: .trailing)).zIndex(3)
            }
        }
        .animation(.easeOut(duration: 0.22), value: app.openKey)
        .animation(.easeOut(duration: 0.22), value: app.subsOf)
        .animation(.easeOut(duration: 0.22), value: app.work)
        .animation(.easeOut(duration: 0.15), value: app.searching)
    }
}

/** iPad / wide window: conversations on the left, the open one on the right. */
private struct WideLayout: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        HStack(spacing: 0) {
            Rail()
            ZStack {
                TabContent()
                if app.searching { SearchScreen(onBack: { app.searching = false }).background(p.bg) }
                if let subs = app.subsOf { SubListScreen(parentKey: subs, onBack: { app.subsOf = nil }).id(subs).background(p.bg) }
            }
            .frame(width: 380)
            Rectangle().fill(p.divider).frame(width: 1).ignoresSafeArea()
            Group {
                if let open = app.openKey {
                    ChatScreen(key: open, showBack: !app.work.isEmpty, onBack: { app.close() }).id(open)
                } else if let w = app.work.last {
                    WorkPage(work: w, onBack: { app.pop() }).id(w)
                } else {
                    VStack(spacing: 12) {
                        Image(systemName: "bubble.left.fill").font(.system(size: 48)).foregroundColor(p.faint)
                        Text("选择左侧的一个对话").font(.system(size: 15)).foregroundColor(p.sub)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

private let tabs: [(label: String, symbol: String)] = [("对话", "bubble.left.fill"), ("工作台", "arrow.triangle.branch"), ("动态", "safari"), ("我", "person.fill")]

/** The number on a tab: unread conversations, or what waits for the human in the workbench. */
@MainActor
private func waiting(_ app: AppModel, _ tab: Int) -> Int { tab == 0 ? totalUnread(app) : tab == 1 ? workWaiting(app) : 0 }

@MainActor
private func totalUnread(_ app: AppModel) -> Int {
    guard let s = app.hub.current else { return 0 }
    return app.hub.unreadTotal(s)
}

private struct BottomBar: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        VStack(spacing: 0) {
            Hairline()
            HStack(spacing: 0) {
                ForEach(0..<tabs.count, id: \.self) { i in
                    let on = app.tab == i, n = waiting(app, i)
                    VStack(spacing: 2) {
                        Image(systemName: tabs[i].symbol).font(.system(size: 21))
                            .overlay(alignment: .topTrailing) { if n > 0 { Badge(n: n).offset(x: 14, y: -6) } }
                        Text(tabs[i].label).font(.system(size: 11, weight: on ? .semibold : .regular))
                    }
                    .foregroundColor(on ? p.brand : p.sub)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Rectangle())
                    .onTapGesture { app.tab = i }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(tabs[i].label)
                    .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
                }
            }
            .frame(height: 52)
        }
        .background(p.bar.ignoresSafeArea(edges: .bottom))
    }
}

private struct Rail: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.palette) private var p

    var body: some View {
        VStack(spacing: 0) {
            ForEach(0..<tabs.count, id: \.self) { i in
                let on = app.tab == i, n = waiting(app, i)
                VStack(spacing: 3) {
                    Image(systemName: tabs[i].symbol).font(.system(size: 23))
                        .overlay(alignment: .topTrailing) { if n > 0 { Badge(n: n).offset(x: 14, y: -6) } }
                    Text(tabs[i].label).font(.system(size: 11, weight: on ? .semibold : .regular))
                }
                .foregroundColor(on ? p.brand : p.sub)
                .frame(maxWidth: .infinity).frame(height: 64)
                .contentShape(Rectangle())
                .onTapGesture { app.tab = i }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(tabs[i].label)
            }
            Spacer(minLength: 0)
        }
        .padding(.top, 12)
        .frame(width: 72)
        .background(p.bar.ignoresSafeArea())
    }
}
