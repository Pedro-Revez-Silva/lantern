package local.lantern.client.ui

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import local.lantern.client.R

/** Brand styling and remote-friendly widgets shared by every screen. */
class Ui(private val context: Context, val tv: Boolean) {
    val background = Color.parseColor("#101213")
    val surface = Color.parseColor("#242929")
    val outline = Color.parseColor("#626969")
    val text = Color.parseColor("#F6F2E9")
    val muted = Color.parseColor("#BBC6C6")
    val accent = Color.parseColor("#E7B577")
    val danger = Color.parseColor("#F2A39A")

    /** Larger type for 10-foot viewing; phones keep ordinary sizes. */
    val bodySp = if (tv) 20f else 16f
    val titleSp = if (tv) 34f else 26f
    val smallSp = if (tv) 16f else 13f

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

    fun buttonBackground(): StateListDrawable {
        fun shape(fill: Int, stroke: Int, width: Float) = GradientDrawable().apply {
            cornerRadius = dp(12f).toFloat()
            setColor(fill)
            setStroke(dp(width), stroke)
        }
        return StateListDrawable().apply {
            addState(intArrayOf(android.R.attr.state_focused), shape(Color.parseColor("#3A3328"), accent, 3f))
            addState(intArrayOf(android.R.attr.state_pressed), shape(Color.parseColor("#3A3F3F"), accent, 2f))
            addState(intArrayOf(-android.R.attr.state_enabled), shape(Color.parseColor("#1A1D1D"), Color.parseColor("#3A3F3F"), 2f))
            addState(intArrayOf(), shape(surface, outline, 2f))
        }
    }

    fun button(parent: ViewGroup?, label: String, onClick: () -> Unit): Button = Button(context).also { b ->
        b.text = label
        b.isAllCaps = false
        styleText(b, bodySp, 600)
        b.setTextColor(ColorStateList(arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()), intArrayOf(outline, text)))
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

    fun field(parent: ViewGroup, hint: String, secret: Boolean = false, numeric: Boolean = false, uri: Boolean = false): EditText =
        EditText(context).also {
            it.hint = hint
            it.setHintTextColor(muted)
            styleText(it, bodySp, 500)
            it.background = buttonBackground()
            it.setPadding(dp(16f), dp(12f), dp(16f), dp(12f))
            it.isSingleLine = true
            it.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            it.inputType = when {
                numeric && secret -> InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
                secret -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                uri -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
                else -> InputType.TYPE_CLASS_TEXT
            }
            parent.addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                setMargins(0, dp(6f), 0, dp(6f))
            })
        }

    fun checkbox(parent: ViewGroup, label: String, checked: Boolean): CheckBox = CheckBox(context).also {
        it.text = label
        it.isChecked = checked
        styleText(it, bodySp, 500)
        it.buttonTintList = ColorStateList.valueOf(accent)
        it.background = buttonBackground()
        it.setPadding(dp(12f), dp(12f), dp(16f), dp(12f))
        parent.addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            setMargins(0, dp(6f), 0, dp(6f))
        })
    }

    /** A horizontally scrolling row, so chips never wrap or clip on narrow screens. */
    fun row(parent: ViewGroup): LinearLayout {
        val scroll = android.widget.HorizontalScrollView(context).apply { isFocusable = false; isHorizontalScrollBarEnabled = false }
        val row = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        scroll.addView(row)
        parent.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        return row
    }

    /** A compact inline button (player controls, rows). */
    fun chip(parent: ViewGroup, label: String, onClick: () -> Unit): Button = button(null, label, onClick).also {
        it.gravity = Gravity.CENTER
        it.isSingleLine = true
        it.minWidth = dp(if (tv) 96f else 64f)
        parent.addView(it, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            setMargins(dp(4f), dp(4f), dp(4f), dp(4f))
        })
    }
}
