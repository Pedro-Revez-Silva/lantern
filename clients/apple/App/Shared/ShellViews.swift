import LanternCore
import SwiftUI
import UIKit

extension RootDestination {
    var tabIdentifier: String {
        switch self {
        case .home: return "tab-home"
        case .library: return "tab-library"
        case .channels: return "tab-tv"
        case .saved: return "tab-saved"
        }
    }
}

struct ShellView<Content: View>: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicType
    let destination: RootDestination?
    @ViewBuilder var content: () -> Content
    @State private var showProfile = false
    @FocusState private var tvTabFocus: RootDestination?

    var body: some View {
        GeometryReader { geometry in
            let metrics = LanternMetrics.resolve(width: geometry.size.width, height: geometry.size.height,
                                                 idiom: LanternMetrics.currentIdiom, dynamicType: dynamicType)
            Group {
                #if os(iOS)
                if metrics.isTV {
                    tvShell(metrics)
                } else if metrics.isRegular {
                    regularShell(metrics)
                } else {
                    compactShell(metrics)
                }
                #else
                tvShell(metrics)
                #endif
            }
            .background(LanternTheme.canvas.ignoresSafeArea())
        }
        .lanternProfileSheet(isPresented: $showProfile, onClose: { showProfile = false })
        .onChange(of: model.generation) { _, _ in showProfile = false }
        .onChange(of: model.visitID) { _, _ in showProfile = false }
    }

    private func compactShell(_ metrics: LanternMetrics) -> some View {
        VStack(spacing: 0) {
            compactTopBar(metrics)
            contentWithBanner()
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            bottomTabBar(metrics)
        }
    }

    @ViewBuilder
    private func regularShell(_ metrics: LanternMetrics) -> some View {
        #if os(iOS)
        NavigationSplitView {
            VStack(alignment: .leading, spacing: 0) {
                LanternWordmark(height: 28)
                    .padding(.horizontal, 20)
                    .padding(.top, 20)
                    .padding(.bottom, 24)
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(RootDestination.allCases) { tab in
                            Button {
                                model.selectTab(tab)
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: tab.systemImage)
                                        .font(.system(size: 18, weight: .semibold))
                                        .frame(width: 24)
                                    Text(tab.title)
                                        .font(LanternType.action)
                                    Spacer(minLength: 0)
                                    if destination == tab {
                                        Circle().fill(LanternTheme.amber).frame(width: 6, height: 6)
                                    }
                                }
                                .foregroundStyle(destination == tab ? LanternTheme.amber : LanternTheme.secondary)
                                .padding(.horizontal, 16)
                                .frame(minHeight: 48)
                                .background(destination == tab ? LanternTheme.amberTint : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(destination == tab ? .isSelected : [])
                            .accessibilityIdentifier(tab.tabIdentifier)
                        }
                    }
                    .padding(.horizontal, 12)
                }
                Spacer(minLength: 0)
                if let profile = model.profile {
                    Button {
                        showProfile = true
                    } label: {
                        HStack(spacing: 12) {
                            ProfileAvatarView(name: profile.name, avatar: profile.avatar, size: 40, locked: false, showsLock: false)
                            Text(profile.name)
                                .font(LanternType.card)
                                .foregroundStyle(LanternTheme.primary)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: 56)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Profile menu")
                    .accessibilityIdentifier("profile-menu")
                    .padding(.bottom, 16)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(LanternTheme.navigation)
            .navigationSplitViewColumnWidth(min: metrics.sidebarWidth, ideal: metrics.sidebarWidth, max: metrics.sidebarWidth + 36)
        } detail: {
            contentWithBanner()
                .background(LanternTheme.canvas)
        }
        .navigationSplitViewStyle(.balanced)
        #else
        EmptyView()
        #endif
    }

    private func tvShell(_ metrics: LanternMetrics) -> some View {
        VStack(spacing: 0) {
            HStack(alignment: .center, spacing: 32) {
                LanternWordmark(height: 44)
                    .padding(.leading, metrics.gutter)
                HStack(spacing: 32) {
                    ForEach(RootDestination.allCases) { tab in
                        Button {
                            model.selectTab(tab)
                        } label: {
                            VStack(spacing: 8) {
                                HStack(spacing: 10) {
                                    Image(systemName: tab.systemImage)
                                        .font(.system(size: 26, weight: .semibold))
                                    Text(tab.title)
                                        .font(LanternType.rail)
                                }
                                .foregroundStyle(destination == tab ? LanternTheme.amber : LanternTheme.secondary)
                                Rectangle()
                                    .fill(destination == tab ? LanternTheme.amber : Color.clear)
                                    .frame(height: 3)
                                    .frame(maxWidth: .infinity)
                            }
                            .frame(minWidth: 150, minHeight: 64)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .focused($tvTabFocus, equals: tab)
                        .accessibilityAddTraits(destination == tab ? .isSelected : [])
                        .accessibilityIdentifier(tab.tabIdentifier)
                    }
                }
                Spacer(minLength: 0)
                if let profile = model.profile {
                    Button {
                        showProfile = true
                    } label: {
                        ProfileAvatarView(name: profile.name, avatar: profile.avatar, size: 56, locked: false, showsLock: false)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Profile menu")
                    .accessibilityIdentifier("profile-menu")
                    .padding(.trailing, metrics.gutter)
                }
            }
            .frame(height: metrics.tvTabHeight)
            .background(LanternTheme.canvas)
            .modifier(ShellFocusSection())
            contentWithBanner()
        }
        .onAppear {
            if tvTabFocus == nil { tvTabFocus = destination ?? .home }
        }
    }

    private func compactTopBar(_ metrics: LanternMetrics) -> some View {
        HStack(spacing: 12) {
            LanternWordmark(height: 24)
            Spacer(minLength: 0)
            if let profile = model.profile {
                Button {
                    showProfile = true
                } label: {
                    ProfileAvatarView(name: profile.name, avatar: profile.avatar, size: metrics.isRegular ? 40 : 32,
                                      locked: false, showsLock: false)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Profile menu")
                .accessibilityIdentifier("profile-menu")
            }
        }
        .padding(.horizontal, metrics.gutter)
        .frame(height: metrics.topBarHeight)
        .background(LanternTheme.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(LanternTheme.hairline).frame(height: 1)
        }
    }

    private func bottomTabBar(_ metrics: LanternMetrics) -> some View {
        HStack(spacing: 0) {
            ForEach(RootDestination.allCases) { tab in
                let selected = destination == tab
                Button {
                    model.selectTab(tab)
                } label: {
                    VStack(spacing: 4) {
                        Image(systemName: tab.systemImage)
                            .font(.system(size: 20, weight: .semibold))
                        Text(tab.title)
                            .font(LanternType.metadata)
                    }
                    .foregroundStyle(selected ? LanternTheme.amber : LanternTheme.muted)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: metrics.bottomBarHeight)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier(tab.tabIdentifier)
            }
        }
        .background(LanternTheme.navigation.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) {
            Rectangle().fill(LanternTheme.hairline).frame(height: 1)
        }
    }

    @ViewBuilder
    private func contentWithBanner() -> some View {
        VStack(spacing: 0) {
            if let unsaved = model.unsaved, unsaved.matches(visitID: model.visitID, origin: model.origin, profileId: model.profile?.id) {
                UnsavedNotice(unsaved: unsaved)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(LanternTheme.navigation)
            }
            content()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

struct ShellFocusSection: ViewModifier {
    func body(content: Content) -> some View {
        #if os(tvOS)
        content.focusSection()
        #else
        content
        #endif
    }
}

extension View {
    @ViewBuilder
    func lanternProfileSheet(isPresented: Binding<Bool>, onClose: @escaping () -> Void) -> some View {
        #if os(iOS)
        self.sheet(isPresented: isPresented) {
            ProfileSheet(onClose: onClose)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .presentationBackground(LanternTheme.panel)
                .presentationCornerRadius(20)
        }
        #else
        self.overlay {
            if isPresented.wrappedValue {
                ZStack(alignment: .trailing) {
                    LanternTheme.scrim.ignoresSafeArea()
                        .onTapGesture { isPresented.wrappedValue = false }
                    ProfileSheet(onClose: onClose)
                        .frame(width: 460)
                        .frame(maxHeight: .infinity)
                        .background(LanternTheme.navigation)
                        .focusSection()
                }
            }
        }
        #endif
    }
}

struct HomePlaceholderView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Home")
                    .font(LanternType.page)
                    .tracking(LanternType.tracking(.page))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                if let profile = model.profile {
                    Text("Welcome, \(profile.name)")
                        .font(LanternType.body)
                        .foregroundStyle(LanternTheme.secondary)
                }
                EmptyState(systemImage: "house",
                           title: "Your home screen is getting ready",
                           message: "Continue watching, next episodes and recommendations will appear here in the next update.",
                           actionTitle: "Browse Library",
                           action: { model.selectTab(.library) })
            }
            .padding(Layout.margin)
            .frame(maxWidth: Layout.readableWidth, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct SavedPlaceholderView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Saved")
                    .font(LanternType.page)
                    .tracking(LanternType.tracking(.page))
                    .foregroundStyle(LanternTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                EmptyState(systemImage: "bookmark",
                           title: "Save something to watch later",
                           message: "Titles you save will appear here for this profile.",
                           actionTitle: "Browse Library",
                           action: { model.selectTab(.library) })
            }
            .padding(Layout.margin)
            .frame(maxWidth: Layout.readableWidth, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
