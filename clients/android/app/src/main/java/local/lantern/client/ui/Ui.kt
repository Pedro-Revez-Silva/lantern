package local.lantern.client.ui

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import local.lantern.client.R
import local.lantern.client.ui.theme.LanternTokens

class Ui(private val context: Context, val tv: Boolean) {
    val background = LanternTokens.BG
    val surface = LanternTokens.SURFACE3
    val outline = LanternTokens.LINE_STRONG
    val text = LanternTokens.TEXT
    val muted = LanternTokens.MUTED
    val faint = LanternTokens.FAINT
    val accent = LanternTokens.AMBER
    val danger = LanternTokens.DANGER

    private val bodySp = if (tv) 20f else 16f
    private val titleSp = if (tv) 34f else 26f
    private val smallSp = if (tv) 16f else 13f

    private val font: Typeface? = try {
        context.resources.getFont(R.font.manrope)
    } catch (_: Exception) {
        null
    }

    fun dp(value: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics).toInt()

    private fun styleText(view: TextView, size: Float, weight: Int, color: Int = text) {
        view.setTextColor(color)
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        if (font != null) {
            view.typeface = font
            view.fontVariationSettings = "'wght' $weight"
        }
    }

    fun heading(parent: ViewGroup, value: String): TextView = TextView(context).also {
        it.text = value
        styleText(it, titleSp, 700)
        it.setPadding(0, dp(8f), 0, dp(12f))
        it.isFocusable = false
        if (android.os.Build.VERSION.SDK_INT >= 28) it.isAccessibilityHeading = true
        parent.addView(it)
    }

    fun text(parent: ViewGroup, value: String, small: Boolean = false, color: Int = text): TextView = TextView(context).also {
        it.text = value
        styleText(it, if (small) smallSp else bodySp, 500, color)
        it.setPadding(0, dp(4f), 0, dp(4f))
        it.setLineSpacing(0f, 1.15f)
        parent.addView(it)
    }

    private fun buttonBackground(): StateListDrawable {
        fun shape(fill: Int, stroke: Int, width: Float) = GradientDrawable().apply {
            cornerRadius = dp(10f).toFloat()
            setColor(fill)
            setStroke(dp(width), stroke)
        }
        return StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_focused), shape(LanternTokens.AMBER_TINT, accent, 3f))
            addState(intArrayOf(android.R.attr.state_pressed), shape(LanternTokens.SURFACE4, accent, 2f))
            addState(intArrayOf(-android.R.attr.state_enabled), shape(LanternTokens.SURFACE1, LanternTokens.LINE, 2f))
            addState(intArrayOf(), shape(surface, outline, 1f))
        }
    }

    fun button(parent: ViewGroup?, label: String, onClick: () -> Unit): Button = Button(context).also { b ->
        b.text = label
        b.isAllCaps = false
        styleText(b, bodySp, 600)
        b.setTextColor(ColorStateList(arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()), intArrayOf(faint, text)))
        b.background = buttonBackground()
        b.stateListAnimator = null
        b.gravity = Gravity.CENTER_VERTICAL or Gravity.START
        b.setPadding(dp(18f), dp(if (tv) 14f else 10f), dp(18f), dp(if (tv) 14f else 10f))
        b.minHeight = dp(if (tv) 56f else 48f)
        b.isFocusable = true
        b.setOnClickListener { if (b.isEnabled) onClick() }
        parent?.addView(b, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            setMargins(0, dp(5f), 0, dp(5f))
        })
    }
}
