import LanternCore
import SwiftUI

struct LanternFlameShape: Shape {
    func path(in rect: CGRect) -> Path {
        let side = min(rect.width, rect.height)
        let scale = side / 24
        let originX = rect.minX + (rect.width - side) / 2
        let originY = rect.minY + (rect.height - side) / 2
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: originX + x * scale, y: originY + y * scale)
        }
        var path = Path()
        path.move(to: point(12, 3))
        path.addCurve(to: point(16, 9.5), control1: point(12.6667, 5.6667), control2: point(14, 7.8333))
        path.addCurve(to: point(19, 15), control1: point(18, 11.1667), control2: point(19, 13))
        path.addCurve(to: point(12, 22), control1: point(19, 18.866), control2: point(15.866, 22))
        path.addCurve(to: point(5, 15), control1: point(8.134, 22), control2: point(5, 18.866))
        path.addCurve(to: point(6, 12), control1: point(5, 13.9181), control2: point(5.3509, 12.8655))
        path.addCurve(to: point(8.5, 14.5), control1: point(6, 13.3807), control2: point(7.1193, 14.5))
        path.addCurve(to: point(11, 12), control1: point(9.8807, 14.5), control2: point(11, 13.3807))
        path.addCurve(to: point(9.5, 7), control1: point(11, 10), control2: point(9.5, 9))
        path.addCurve(to: point(12, 3), control1: point(9.5, 5.6667), control2: point(10.3333, 4.3333))
        path.closeSubpath()
        return path
    }
}

struct LanternFlameView: View {
    var filled = false
    var color: Color = LanternTheme.amber
    var lineWidth: CGFloat = 1.8

    var body: some View {
        Group {
            if filled {
                LanternFlameShape().fill(color)
            } else {
                LanternFlameShape().stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round, lineJoin: .round))
            }
        }
        .accessibilityHidden(true)
    }
}

struct LanternWordmark: View {
    var height: CGFloat = 24
    var color: Color = LanternTheme.primary

    var body: some View {
        let ratio = height / 24
        HStack(spacing: 8) {
            LanternFlameView(filled: false, color: LanternTheme.amber, lineWidth: 1.8 * ratio)
                .frame(width: height * 0.92, height: height * 0.92)
            HStack(spacing: 0) {
                Text("lantern").foregroundStyle(color)
                Text(".").foregroundStyle(LanternTheme.amber)
            }
            .font(LanternType.wordmarkFont(size: height))
            .tracking(-0.054 * height)
            .lineLimit(1)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Lantern")
    }
}

enum LanternAvatarTint: String, CaseIterable {
    case amber
    case sage
    case blue
    case rose
    case violet

    init(key: String?) {
        switch key?.lowercased() {
        case "sage": self = .sage
        case "blue": self = .blue
        case "rose": self = .rose
        case "violet": self = .violet
        case "amber": self = .amber
        default: self = .amber
        }
    }

    var start: Color {
        switch self {
        case .amber: return Color(hex: 0xBB884C)
        case .sage: return Color(hex: 0x779786)
        case .blue: return Color(hex: 0x7A97B9)
        case .rose: return Color(hex: 0xBB8494)
        case .violet: return Color(hex: 0xA58ABF)
        }
    }

    var end: Color {
        switch self {
        case .amber: return Color(hex: 0x83603D)
        case .sage: return Color(hex: 0x405C55)
        case .blue: return Color(hex: 0x3B587C)
        case .rose: return Color(hex: 0x784B62)
        case .violet: return Color(hex: 0x655278)
        }
    }
}

extension Color {
    init(hex: UInt32) {
        let red = Double((hex >> 16) & 0xFF) / 255
        let green = Double((hex >> 8) & 0xFF) / 255
        let blue = Double(hex & 0xFF) / 255
        self.init(.sRGB, red: red, green: green, blue: blue, opacity: 1)
    }
}

private struct ProfileAvatarFaceCanvas: View {
    let tint: LanternAvatarTint

    var body: some View {
        Canvas { context, size in
            let width = size.width
            let height = size.height
            let rect = CGRect(origin: .zero, size: size)
            let radius = width * 0.17
            let shape = Path(roundedRect: rect, cornerRadius: radius)
            context.clip(to: shape)
            let angle = 145.0 * Double.pi / 180
            let dx = CGFloat(sin(angle))
            let dy = CGFloat(-cos(angle))
            let half = (abs(dx) * width + abs(dy) * height) / 2
            let center = CGPoint(x: width / 2, y: height / 2)
            let start = CGPoint(x: center.x - dx * half, y: center.y - dy * half)
            let end = CGPoint(x: center.x + dx * half, y: center.y + dy * half)
            context.fill(shape, with: .linearGradient(Gradient(colors: [tint.start, tint.end]), startPoint: start, endPoint: end))
            let highlightRadius = width / 2
            let highlightRect = CGRect(x: width * 0.95 - highlightRadius, y: height - highlightRadius,
                                       width: highlightRadius * 2, height: highlightRadius * 2)
            context.fill(Path(ellipseIn: highlightRect), with: .color(Color.white.opacity(8.0 / 255.0)))
            let unit = width / 112
            let ink = Color.white.opacity(170.0 / 255.0)
            let eyeWidth = width * 0.43 * 0.09
            let eyeHeight = 7 * unit
            let eyeTop = height * 0.36
            let eyesLeft = width * 0.29
            let eyesRight = eyesLeft + width * 0.43
            let eyeRadius = eyeWidth / 2
            let firstEye = CGRect(x: eyesLeft, y: eyeTop, width: eyeWidth, height: eyeHeight)
            let secondEye = CGRect(x: eyesRight - eyeWidth, y: eyeTop, width: eyeWidth, height: eyeHeight)
            context.fill(Path(roundedRect: firstEye, cornerRadius: eyeRadius), with: .color(ink))
            context.fill(Path(roundedRect: secondEye, cornerRadius: eyeRadius), with: .color(ink))
            let stroke = 3 * unit
            let left = width * 0.37
            let smileWidth = width * 0.27
            let top = height * 0.50
            let smileHeight = height * 0.14
            let reach = (smileWidth - stroke) / 2
            let drop = (smileHeight - stroke) / 2
            let smileCenter = CGPoint(x: left + smileWidth / 2, y: top + smileHeight / 2)
            var smile = Path()
            smile.move(to: CGPoint(x: smileCenter.x - reach, y: smileCenter.y))
            smile.addCurve(to: CGPoint(x: smileCenter.x + reach, y: smileCenter.y),
                           control1: CGPoint(x: smileCenter.x - reach, y: smileCenter.y + drop * 4 / 3),
                           control2: CGPoint(x: smileCenter.x + reach, y: smileCenter.y + drop * 4 / 3))
            context.stroke(smile, with: .color(ink), style: StrokeStyle(lineWidth: stroke, lineCap: .round))
            let edgeRect = rect.insetBy(dx: 0.5, dy: 0.5)
            let edgePath = Path(roundedRect: edgeRect, cornerRadius: radius - 0.5)
            context.stroke(edgePath, with: .color(Color.white.opacity(16.0 / 255.0)), lineWidth: 1)
        }
    }
}

struct ProfileAvatarView: View {
    let name: String
    let avatar: String
    let size: CGFloat
    let locked: Bool
    let accountName: String?
    let showsLock: Bool

    init(name: String, avatar: String, size: CGFloat, locked: Bool = false, accountName: String? = nil, showsLock: Bool = true) {
        self.name = name
        self.avatar = avatar
        self.size = size
        self.locked = locked
        self.accountName = accountName
        self.showsLock = showsLock
    }

    init(profile: Profile, size: CGFloat, showsLock: Bool = true) {
        self.init(name: profile.name, avatar: profile.avatar, size: size, locked: profile.locked,
                  accountName: profile.accountName.isEmpty ? nil : profile.accountName, showsLock: showsLock)
    }

    var body: some View {
        let tint = LanternAvatarTint(key: avatar)
        ZStack(alignment: .bottomTrailing) {
            ProfileAvatarFaceCanvas(tint: tint)
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: size * 0.17, style: .continuous))
            if locked && showsLock {
                let badge = max(20, size * 0.30)
                ZStack {
                    Circle().fill(LanternTheme.elevated)
                    Circle().strokeBorder(LanternTheme.outline, lineWidth: 1)
                    Image(systemName: "lock.fill")
                        .font(.system(size: badge * 0.42, weight: .semibold))
                        .foregroundStyle(LanternTheme.amber)
                }
                .frame(width: badge, height: badge)
                .offset(x: badge * 0.32, y: badge * 0.32)
            }
        }
        .frame(width: size, height: size, alignment: .topLeading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(locked ? "\(name), locked" : name)
    }
}

struct PosterFallbackView: View {
    let titleId: String
    let title: String
    var kind: String?
    var year: Int?
    var cornerRadius: CGFloat = 10

    var body: some View {
        let palette = PosterPalette(titleId: titleId)
        GeometryReader { geometry in
            let width = geometry.size.width
            let height = geometry.size.height
            let titleSize = min(max(width * 0.11, 13), 30)
            let flameSize = min(max(width * 0.09, 9), 22)
            ZStack(alignment: .topLeading) {
                Canvas { context, size in
                    let w = size.width
                    let h = size.height
                    let rect = CGRect(origin: .zero, size: size)
                    let angle = 160.0 * Double.pi / 180
                    let dx = CGFloat(sin(angle))
                    let dy = CGFloat(-cos(angle))
                    let half = (abs(dx) * w + abs(dy) * h) / 2
                    let center = CGPoint(x: w / 2, y: h / 2)
                    let start = CGPoint(x: center.x - dx * half, y: center.y - dy * half)
                    let end = CGPoint(x: center.x + dx * half, y: center.y + dy * half)
                    let middle = Self.color(palette.middle)
                    let shadow = Self.color(palette.shadow)
                    let glow = Self.color(palette.glow)
                    context.fill(Path(rect), with: .linearGradient(Gradient(colors: [middle, shadow]), startPoint: start, endPoint: end))
                    let radius = w * 1.2
                    let squash = (h * 0.8) / radius
                    let origin = CGPoint(x: w * 0.15, y: 0)
                    var layer = context
                    layer.clip(to: Path(rect))
                    layer.scaleBy(x: 1, y: squash)
                    let glowRect = CGRect(x: origin.x - radius, y: origin.y - radius, width: radius * 2, height: radius * 2)
                    layer.fill(Path(ellipseIn: glowRect),
                               with: .radialGradient(Gradient(stops: [
                                   .init(color: glow, location: 0),
                                   .init(color: glow.opacity(0), location: 0.7),
                               ]), center: origin, startRadius: 0, endRadius: radius))
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 5) {
                        LanternFlameView(filled: true, color: LanternTheme.amber)
                            .frame(width: flameSize, height: flameSize)
                        if let eyebrow = eyebrowText {
                            Text(eyebrow)
                                .font(LanternType.eyebrow)
                                .tracking(LanternType.tracking(.eyebrow))
                                .foregroundStyle(Self.color(palette.label))
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 0)
                    Text(title)
                        .font(LanternType.manropeFont(size: titleSize, weight: 650))
                        .foregroundStyle(LanternTheme.primary)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)
                    if let year, year > 0 {
                        Text(String(year))
                            .font(LanternType.metadata)
                            .foregroundStyle(Self.color(palette.label).opacity(0.8))
                            .lineLimit(1)
                    }
                }
                .padding(max(8, min(14, width * 0.09)))
            }
            .frame(width: width, height: height)
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        }
        .accessibilityHidden(true)
    }

    private var eyebrowText: String? {
        switch kind?.lowercased() {
        case "movie": return "Film"
        case "series": return "Series"
        default: return nil
        }
    }

    private static func color(_ rgb: PosterPalette.RGB) -> Color {
        Color(.sRGB, red: Double(rgb.red) / 255, green: Double(rgb.green) / 255, blue: Double(rgb.blue) / 255, opacity: 1)
    }
}
