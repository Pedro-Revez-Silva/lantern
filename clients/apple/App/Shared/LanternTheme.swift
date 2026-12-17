import CoreText
import Foundation
import SwiftUI
import UIKit

enum LanternTheme {
    enum ColorToken: CaseIterable {
        case canvas
        case navigation
        case panel
        case elevated
        case pressed
        case artPlaceholder
        case divider
        case outline
        case primary
        case secondary
        case muted
        case faint
        case amber
        case amberPressed
        case onAmber
        case success
        case danger

        var hex: UInt32 {
            switch self {
            case .canvas: return 0x101113
            case .navigation: return 0x17191C
            case .panel: return 0x191B1E
            case .elevated: return 0x202226
            case .pressed: return 0x292B30
            case .artPlaceholder: return 0x22252B
            case .divider: return 0x292C30
            case .outline: return 0x353941
            case .primary: return 0xEEEFF1
            case .secondary: return 0xC3C5CA
            case .muted: return 0x999CA4
            case .faint: return 0x686C73
            case .amber: return 0xEDBC75
            case .amberPressed: return 0xF6CD90
            case .onAmber: return 0x201A13
            case .success: return 0xA3C3A6
            case .danger: return 0xF2A39A
            }
        }

        var color: Color {
            let red = Double((hex >> 16) & 0xFF) / 255
            let green = Double((hex >> 8) & 0xFF) / 255
            let blue = Double(hex & 0xFF) / 255
            return Color(.sRGB, red: red, green: green, blue: blue, opacity: 1)
        }

        var uiColor: UIColor {
            let red = CGFloat((hex >> 16) & 0xFF) / 255
            let green = CGFloat((hex >> 8) & 0xFF) / 255
            let blue = CGFloat(hex & 0xFF) / 255
            return UIColor(red: red, green: green, blue: blue, alpha: 1)
        }
    }

    static var canvas: Color { ColorToken.canvas.color }
    static var navigation: Color { ColorToken.navigation.color }
    static var panel: Color { ColorToken.panel.color }
    static var elevated: Color { ColorToken.elevated.color }
    static var pressed: Color { ColorToken.pressed.color }
    static var artPlaceholder: Color { ColorToken.artPlaceholder.color }
    static var divider: Color { ColorToken.divider.color }
    static var outline: Color { ColorToken.outline.color }
    static var primary: Color { ColorToken.primary.color }
    static var secondary: Color { ColorToken.secondary.color }
    static var muted: Color { ColorToken.muted.color }
    static var faint: Color { ColorToken.faint.color }
    static var amber: Color { ColorToken.amber.color }
    static var amberPressed: Color { ColorToken.amberPressed.color }
    static var onAmber: Color { ColorToken.onAmber.color }
    static var success: Color { ColorToken.success.color }
    static var danger: Color { ColorToken.danger.color }

    static let hairline = Color.white.opacity(6.0 / 255.0)
    static let pressOverlay = Color.white.opacity(0.08)
    static let progressTrack = Color.white.opacity(0.18)
    static let amberTint = Color(.sRGB, red: 55.0 / 255.0, green: 50.0 / 255.0, blue: 42.0 / 255.0, opacity: 1)
    static let scrim = Color.black.opacity(0.60)
    static var tint: Color { amber }
}

enum LanternMotion {
    static let press: Double = 0.12
    static let focus: Double = 0.14
    static let imageFade: Double = 0.18

    static func animation(_ duration: Double, reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .easeOut(duration: duration)
    }

    static func pressAnimation(reduceMotion: Bool) -> Animation? {
        animation(press, reduceMotion: reduceMotion)
    }

    static func focusAnimation(reduceMotion: Bool) -> Animation? {
        animation(focus, reduceMotion: reduceMotion)
    }

    static func imageFadeAnimation(reduceMotion: Bool) -> Animation? {
        animation(imageFade, reduceMotion: reduceMotion)
    }

    static func focusScale(_ focused: Bool, reduceMotion: Bool) -> CGFloat {
        if reduceMotion { return 1 }
        return focused ? 1.04 : 1
    }
}

struct LanternMetrics: Equatable {
    enum FormFactor: Equatable {
        case compact
        case regular
        case tv
    }

    let formFactor: FormFactor
    let gutter: CGFloat
    let cardGap: CGFloat
    let railGap: CGFloat
    let sectionGap: CGFloat
    let topBarHeight: CGFloat
    let bottomBarHeight: CGFloat
    let sidebarWidth: CGFloat
    let tvTabHeight: CGFloat
    let gridColumns: Int
    let posterWidth: CGFloat
    let posterHeight: CGFloat
    let continueWidth: CGFloat
    let continueHeight: CGFloat
    let heroHeight: CGFloat
    let heroMinHeight: CGFloat
    let heroMaxHeight: CGFloat
    let minHit: CGFloat
    let ctaHeight: CGFloat
    let controlRadius: CGFloat
    let sheetCorner: CGFloat
    let progressHeight: CGFloat
    let avatarTile: CGFloat
    let cardRadius: CGFloat

    var isTV: Bool { formFactor == .tv }
    var isRegular: Bool { formFactor == .regular }
    var isCompact: Bool { formFactor == .compact }

    static func resolve(width: CGFloat, height: CGFloat, idiom: UIUserInterfaceIdiom, dynamicType: DynamicTypeSize) -> LanternMetrics {
        let accessibility = dynamicType.isAccessibilitySize
        if idiom == .tv {
            let columns = accessibility ? 4 : 6
            let hero = min(max(height * 0.50, 500), 560)
            return LanternMetrics(
                formFactor: .tv, gutter: 96, cardGap: 28, railGap: 48, sectionGap: 48,
                topBarHeight: 88, bottomBarHeight: 0, sidebarWidth: 0, tvTabHeight: 88,
                gridColumns: columns, posterWidth: 252, posterHeight: 378,
                continueWidth: 448, continueHeight: 252, heroHeight: hero, heroMinHeight: 500,
                heroMaxHeight: 560, minHit: 72, ctaHeight: 72, controlRadius: 16,
                sheetCorner: 0, progressHeight: 5, avatarTile: 176, cardRadius: 10
            )
        }
        let regular = idiom == .pad && width >= 700
        if regular {
            let sidebar: CGFloat = 224
            let contentWidth = max(0, width - sidebar - 48)
            let rawColumns = Int(floor((contentWidth + 16) / 158))
            let baseColumns = min(6, max(3, rawColumns))
            let columns = accessibility ? min(baseColumns, 3) : baseColumns
            let hero = min(max(height * 0.45, 400), 500)
            return LanternMetrics(
                formFactor: .regular, gutter: 24, cardGap: 16, railGap: 32, sectionGap: 32,
                topBarHeight: 52, bottomBarHeight: 0, sidebarWidth: sidebar, tvTabHeight: 0,
                gridColumns: columns, posterWidth: 132, posterHeight: 198,
                continueWidth: 304, continueHeight: 171, heroHeight: hero, heroMinHeight: 400,
                heroMaxHeight: 500, minHit: 48, ctaHeight: 52, controlRadius: 10,
                sheetCorner: 20, progressHeight: 3, avatarTile: 116, cardRadius: 10
            )
        }
        let available = max(0, width - 32)
        let tileWidth = (available - 24) / 3
        let columns = accessibility || tileWidth < 88 ? 2 : 3
        let hero = min(max(height * 0.55, 360), 520)
        return LanternMetrics(
            formFactor: .compact, gutter: 16, cardGap: 12, railGap: 28, sectionGap: 28,
            topBarHeight: 48, bottomBarHeight: 56, sidebarWidth: 0, tvTabHeight: 0,
            gridColumns: columns, posterWidth: 104, posterHeight: 156,
            continueWidth: 260, continueHeight: 146.25, heroHeight: hero, heroMinHeight: 360,
            heroMaxHeight: 520, minHit: 44, ctaHeight: 48, controlRadius: 10,
            sheetCorner: 20, progressHeight: 3, avatarTile: 96, cardRadius: 10
        )
    }

    static var currentIdiom: UIUserInterfaceIdiom {
        #if os(tvOS)
        return .tv
        #else
        return UIDevice.current.userInterfaceIdiom
        #endif
    }

    static var defaultPosterWidth: CGFloat {
        currentIdiom == .tv ? 252 : (currentIdiom == .pad ? 132 : 104)
    }

    static var defaultContinueWidth: CGFloat {
        currentIdiom == .tv ? 448 : (currentIdiom == .pad ? 304 : 260)
    }

    static var defaultProgressHeight: CGFloat {
        currentIdiom == .tv ? 5 : 3
    }

    static var defaultMinHit: CGFloat {
        currentIdiom == .tv ? 72 : (currentIdiom == .pad ? 48 : 44)
    }

    static var defaultCTAHeight: CGFloat {
        currentIdiom == .tv ? 72 : (currentIdiom == .pad ? 52 : 48)
    }

    static var defaultControlRadius: CGFloat {
        currentIdiom == .tv ? 16 : 10
    }
}

enum LanternType {
    enum Role: CaseIterable {
        case spotlight
        case page
        case rail
        case card
        case action
        case body
        case metadata
        case eyebrow
    }

    enum Face {
        case manrope
        case dmSans
    }

    enum Scale {
        case compact
        case regular
        case tv

        static var current: Scale {
            #if os(tvOS)
            return .tv
            #else
            switch UIDevice.current.userInterfaceIdiom {
            case .pad: return .regular
            default: return .compact
            }
            #endif
        }
    }

    struct Specification {
        let face: Face
        let weight: CGFloat
        let size: CGFloat
        let lineHeight: CGFloat
        let trackingEm: CGFloat
        let textStyle: UIFont.TextStyle
    }

    private static var spotlightTextStyle: UIFont.TextStyle {
        #if os(iOS)
        return .largeTitle
        #else
        return .title1
        #endif
    }

    static func specification(_ role: Role, scale: Scale = .current) -> Specification {
        switch role {
        case .spotlight:
            switch scale {
            case .compact: return Specification(face: .manrope, weight: 750, size: 34, lineHeight: 38, trackingEm: -0.03, textStyle: spotlightTextStyle)
            case .regular: return Specification(face: .manrope, weight: 750, size: 44, lineHeight: 50, trackingEm: -0.03, textStyle: spotlightTextStyle)
            case .tv: return Specification(face: .manrope, weight: 750, size: 64, lineHeight: 72, trackingEm: -0.03, textStyle: spotlightTextStyle)
            }
        case .page:
            switch scale {
            case .compact: return Specification(face: .manrope, weight: 700, size: 26, lineHeight: 32, trackingEm: -0.025, textStyle: .title1)
            case .regular: return Specification(face: .manrope, weight: 700, size: 32, lineHeight: 38, trackingEm: -0.025, textStyle: .title1)
            case .tv: return Specification(face: .manrope, weight: 700, size: 52, lineHeight: 60, trackingEm: -0.025, textStyle: .title1)
            }
        case .rail:
            switch scale {
            case .compact: return Specification(face: .manrope, weight: 650, size: 18, lineHeight: 24, trackingEm: -0.02, textStyle: .title2)
            case .regular: return Specification(face: .manrope, weight: 650, size: 21, lineHeight: 27, trackingEm: -0.02, textStyle: .title2)
            case .tv: return Specification(face: .manrope, weight: 650, size: 36, lineHeight: 44, trackingEm: -0.02, textStyle: .title2)
            }
        case .card:
            switch scale {
            case .compact: return Specification(face: .dmSans, weight: 650, size: 14, lineHeight: 20, trackingEm: -0.01, textStyle: .subheadline)
            case .regular: return Specification(face: .dmSans, weight: 650, size: 16, lineHeight: 22, trackingEm: -0.01, textStyle: .subheadline)
            case .tv: return Specification(face: .dmSans, weight: 650, size: 28, lineHeight: 36, trackingEm: -0.01, textStyle: .headline)
            }
        case .action:
            switch scale {
            case .compact: return Specification(face: .dmSans, weight: 650, size: 15, lineHeight: 20, trackingEm: 0, textStyle: .headline)
            case .regular: return Specification(face: .dmSans, weight: 650, size: 16, lineHeight: 22, trackingEm: 0, textStyle: .headline)
            case .tv: return Specification(face: .dmSans, weight: 650, size: 30, lineHeight: 38, trackingEm: 0, textStyle: .headline)
            }
        case .body:
            switch scale {
            case .compact: return Specification(face: .dmSans, weight: 400, size: 15, lineHeight: 22, trackingEm: 0, textStyle: .body)
            case .regular: return Specification(face: .dmSans, weight: 400, size: 17, lineHeight: 25, trackingEm: 0, textStyle: .body)
            case .tv: return Specification(face: .dmSans, weight: 400, size: 30, lineHeight: 42, trackingEm: 0, textStyle: .body)
            }
        case .metadata:
            switch scale {
            case .compact: return Specification(face: .dmSans, weight: 500, size: 12.5, lineHeight: 18, trackingEm: 0, textStyle: .footnote)
            case .regular: return Specification(face: .dmSans, weight: 500, size: 14, lineHeight: 20, trackingEm: 0, textStyle: .footnote)
            case .tv: return Specification(face: .dmSans, weight: 500, size: 24, lineHeight: 32, trackingEm: 0, textStyle: .subheadline)
            }
        case .eyebrow:
            switch scale {
            case .compact: return Specification(face: .dmSans, weight: 650, size: 11, lineHeight: 16, trackingEm: 0.18, textStyle: .caption1)
            case .regular: return Specification(face: .dmSans, weight: 650, size: 11, lineHeight: 16, trackingEm: 0.18, textStyle: .caption1)
            case .tv: return Specification(face: .dmSans, weight: 650, size: 14, lineHeight: 18, trackingEm: 0.18, textStyle: .caption1)
            }
        }
    }

    private static let manropePostScript = "Manrope-ExtraLight"
    private static let dmSansPostScript = "DMSans-9ptRegular"
    private static let weightAxis: UInt32 = 0x77676874

    private static func registeredDescriptor(file: String, postScript: String) -> UIFontDescriptor? {
        if let font = UIFont(name: postScript, size: 12) {
            return font.fontDescriptor
        }
        let ns = file as NSString
        guard let url = Bundle.main.url(forResource: ns.deletingPathExtension, withExtension: ns.pathExtension) else {
            return nil
        }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        if let font = UIFont(name: postScript, size: 12) {
            return font.fontDescriptor
        }
        guard let descriptors = CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor],
              let first = descriptors.first else {
            return nil
        }
        return unsafeBitCast(first, to: UIFontDescriptor.self)
    }

    private static func variableFont(family: Face, weight: CGFloat, size: CGFloat, textStyle: UIFont.TextStyle, scale: Scale) -> UIFont? {
        let file = family == .manrope ? "manrope.ttf" : "dm_sans.ttf"
        let postScript = family == .manrope ? manropePostScript : dmSansPostScript
        guard let base = registeredDescriptor(file: file, postScript: postScript) else { return nil }
        let variation: [NSNumber: NSNumber] = [
            NSNumber(value: weightAxis): NSNumber(value: Double(weight)),
        ]
        let attribute = UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String)
        let descriptor = base.addingAttributes([attribute: variation])
        let font = UIFont(descriptor: descriptor, size: size)
        guard let raw = CTFontCopyVariation(font as CTFont) else { return nil }
        let applied = raw as NSDictionary
        guard let axis = applied[NSNumber(value: weightAxis)] as? NSNumber,
              abs(axis.doubleValue - Double(weight)) < 1 else {
            return nil
        }
        guard scale != .tv else { return font }
        return UIFontMetrics(forTextStyle: textStyle).scaledFont(for: font)
    }

    private static func fallbackWeight(_ weight: CGFloat) -> Font.Weight {
        switch weight {
        case 750...: return .bold
        case 700...: return .bold
        case 600...: return .semibold
        case 500...: return .medium
        default: return .regular
        }
    }

    static func font(_ role: Role, scale: Scale = .current) -> Font {
        let spec = specification(role, scale: scale)
        let fallbackSize: CGFloat
        if scale == .tv {
            fallbackSize = spec.size
        } else {
            fallbackSize = UIFontMetrics(forTextStyle: spec.textStyle).scaledValue(for: spec.size)
        }
        let fallback = Font.system(size: fallbackSize, weight: fallbackWeight(spec.weight), design: spec.face == .manrope ? .rounded : .default)
        if let variable = variableFont(family: spec.face, weight: spec.weight, size: spec.size, textStyle: spec.textStyle, scale: scale) {
            return Font(variable)
        }
        return fallback
    }

    static func lineHeight(_ role: Role, scale: Scale = .current) -> CGFloat {
        specification(role, scale: scale).lineHeight
    }

    static func tracking(_ role: Role, scale: Scale = .current) -> CGFloat {
        let spec = specification(role, scale: scale)
        return spec.size * spec.trackingEm
    }

    static func extraTracking(_ em: CGFloat, size: CGFloat) -> CGFloat {
        size * em
    }

    static var spotlight: Font { font(.spotlight) }
    static var page: Font { font(.page) }
    static var rail: Font { font(.rail) }
    static var card: Font { font(.card) }
    static var action: Font { font(.action) }
    static var body: Font { font(.body) }
    static var metadata: Font { font(.metadata) }
    static var eyebrow: Font { font(.eyebrow) }

    static func wordmarkFont(size: CGFloat) -> Font {
        let fallback = Font.system(size: size, weight: .bold, design: .rounded)
        if let variable = variableFont(family: .manrope, weight: 750, size: size, textStyle: .title2, scale: .tv) {
            return Font(variable)
        }
        return fallback
    }

    static func manropeFont(size: CGFloat, weight: CGFloat, textStyle: UIFont.TextStyle = .title3, scale: Scale = .current) -> Font {
        if let variable = variableFont(family: .manrope, weight: weight, size: size, textStyle: textStyle, scale: scale) {
            return Font(variable)
        }
        return Font.system(size: size, weight: fallbackWeight(weight), design: .rounded)
    }

    static func dmSansFont(size: CGFloat, weight: CGFloat, textStyle: UIFont.TextStyle = .body, scale: Scale = .current) -> Font {
        if let variable = variableFont(family: .dmSans, weight: weight, size: size, textStyle: textStyle, scale: scale) {
            return Font(variable)
        }
        return Font.system(size: size, weight: fallbackWeight(weight))
    }

    static func monospacedCode(_ size: CGFloat) -> Font {
        .system(size: size, weight: .bold, design: .monospaced)
    }

    static func monospacedDigits(_ size: CGFloat, weight: Font.Weight = .medium) -> Font {
        .system(size: size, weight: weight).monospacedDigit()
    }
}
