package local.lantern.client.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

enum class AvatarTint(val key: String, val start: Long, val end: Long) {
    Amber("amber", 0xFFBB884C, 0xFF83603D),
    Sage("sage", 0xFF779786, 0xFF405C55),
    Blue("blue", 0xFF7A97B9, 0xFF3B587C),
    Rose("rose", 0xFFBB8494, 0xFF784B62),
    Violet("violet", 0xFFA58ABF, 0xFF655278);

    companion object {
        fun of(key: String?): AvatarTint = entries.firstOrNull { it.key == key } ?: Amber
    }
}

private val FaceInk = Color(0xAAFFFFFF)
private val FaceHighlight = Color(0x08FFFFFF)
private val FaceEdge = Color(0x10FFFFFF)
private const val GRADIENT_DEGREES = 145.0
private const val LARGE_TILE_PX = 112f
private const val SMILE_CURVE = 4f / 3f

private fun DrawScope.gradient(tint: AvatarTint): Brush {
    val angle = Math.toRadians(GRADIENT_DEGREES)
    val dx = sin(angle).toFloat()
    val dy = -cos(angle).toFloat()
    val half = (abs(dx) * size.width + abs(dy) * size.height) / 2
    val centre = Offset(size.width / 2, size.height / 2)
    return Brush.linearGradient(
        colors = listOf(Color(tint.start), Color(tint.end)),
        start = Offset(centre.x - dx * half, centre.y - dy * half),
        end = Offset(centre.x + dx * half, centre.y + dy * half),
    )
}

private fun DrawScope.face() {
    val unit = size.width / LARGE_TILE_PX
    val eyeWidth = size.width * 0.43f * 0.09f
    val eyeHeight = 7f * unit
    val eyeTop = size.height * 0.36f
    val eyesLeft = size.width * 0.29f
    val eyesRight = eyesLeft + size.width * 0.43f
    val eyeRadius = CornerRadius(eyeWidth / 2, eyeWidth / 2)
    drawRoundRect(FaceInk, Offset(eyesLeft, eyeTop), Size(eyeWidth, eyeHeight), eyeRadius)
    drawRoundRect(FaceInk, Offset(eyesRight - eyeWidth, eyeTop), Size(eyeWidth, eyeHeight), eyeRadius)
    val stroke = 3f * unit
    val left = size.width * 0.37f
    val width = size.width * 0.27f
    val top = size.height * 0.50f
    val height = size.height * 0.14f
    val reach = (width - stroke) / 2
    val drop = (height - stroke) / 2
    val centre = Offset(left + width / 2, top + height / 2)
    val smile = Path().apply {
        moveTo(centre.x - reach, centre.y)
        cubicTo(
            centre.x - reach, centre.y + drop * SMILE_CURVE,
            centre.x + reach, centre.y + drop * SMILE_CURVE,
            centre.x + reach, centre.y,
        )
    }
    drawPath(smile, FaceInk, style = Stroke(stroke, cap = StrokeCap.Round))
}

@Composable
fun ProfileAvatarFace(tint: AvatarTint, size: Dp, modifier: Modifier = Modifier, cornerRadius: Dp = size * 0.17f) {
    Canvas(modifier.size(size).clip(RoundedCornerShape(cornerRadius))) {
        drawRect(gradient(tint))
        drawCircle(
            color = FaceHighlight,
            radius = this.size.width / 2,
            center = Offset(this.size.width * 0.95f, this.size.height),
        )
        face()
        val edge = 1f * density
        drawRoundRect(
            color = FaceEdge,
            topLeft = Offset(edge / 2, edge / 2),
            size = Size(this.size.width - edge, this.size.height - edge),
            cornerRadius = CornerRadius(cornerRadius.toPx() - edge / 2),
            style = Stroke(edge),
        )
    }
}
