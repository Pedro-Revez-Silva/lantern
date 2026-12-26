package local.lantern.client.ui

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.runtime.saveable.SaverScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PinInputTest {
    private val sentinel = "97310642"
    private val query = "zebra-harbour"

    private fun TextFieldState.type(text: String) = edit { append(text) }

    private fun TextFieldState.saved(): String {
        val scope = SaverScope { true }
        return with(TextFieldState.Saver) { scope.save(this@saved) }.toString()
    }

    @Test fun pinEnteredBeforeStopNeverReachesSavedStateAndRecreationIsEmpty() {
        val visit = SavedVisit()
        lateinit var pin: TextFieldState
        visit.show { pin = rememberPinFieldState(3, "child") }
        pin.type(sentinel)
        val saved = visit.save()
        assertFalse(saved.toString().contains(sentinel))
        assertTrue(saved.isEmpty())
        visit.close()

        val recreated = SavedVisit(saved)
        lateinit var restored: TextFieldState
        recreated.show { restored = rememberPinFieldState(3, "child") }
        assertEquals("", restored.text.toString())
        assertFalse(recreated.save().toString().contains(sentinel))
        recreated.close()
    }

    @Test fun pinSavedAfterSubmitHoldsNoDigitsOrUndoHistory() {
        val visit = SavedVisit()
        lateinit var pin: TextFieldState
        visit.show { pin = rememberPinFieldState(3, "child") }
        pin.type(sentinel)
        assertEquals(sentinel, pin.takePin())
        assertEquals("", pin.text.toString())
        assertFalse(visit.save().toString().contains(sentinel))
        assertFalse(pin.saved().contains(sentinel))
        visit.close()
    }

    @Test fun stopAndDisposeClearsLeaveNothingToSave() {
        val pin = TextFieldState()
        pin.type(sentinel)
        assertTrue(pin.saved().contains(sentinel))
        pin.clearPin()
        assertEquals("", pin.text.toString())
        assertFalse(pin.saved().contains(sentinel))
    }

    @Test fun aSaveableFieldWouldLeakSoTheHarnessDetectsRegistration() {
        val visit = SavedVisit()
        lateinit var leaky: TextFieldState
        visit.show { leaky = rememberTextFieldState() }
        leaky.type(sentinel)
        assertTrue(visit.save().toString().contains(sentinel))
        visit.close()
    }

    @Test fun pinStateBelongsToOnePageAndProfile() {
        val visit = SavedVisit()
        lateinit var pin: TextFieldState
        var gen = 3
        var profile = "child"
        fun render() = visit.show { pin = rememberPinFieldState(gen, profile) }
        render()
        val first = pin
        first.type(sentinel)
        profile = "parent"
        render()
        assertTrue(pin !== first)
        assertEquals("", pin.text.toString())
        val second = pin
        gen = 4
        render()
        assertTrue(pin !== second)
        visit.close()
    }

    @Test fun searchFieldsStayOutOfSavedStateAndRestartFromTheirPlace() {
        val visit = SavedVisit()
        lateinit var search: TextFieldState
        visit.show { search = rememberPageFieldState(5, "saved place") }
        assertEquals("saved place", search.text.toString())
        search.edit { replace(0, length, query) }
        val saved = visit.save()
        assertTrue(saved.isEmpty())
        visit.close()

        val recreated = SavedVisit(saved)
        lateinit var restored: TextFieldState
        recreated.show { restored = rememberPageFieldState(5, "saved place") }
        assertEquals("saved place", restored.text.toString())
        recreated.close()
    }

    @Test fun pinAcceptsOnlyDigitsUpToTheLimit() {
        assertEquals("1234", pinDigits("1a2-3 4"))
        assertEquals("12345678", pinDigits("1234567890"))
        assertEquals("", pinDigits("abc"))
        val pin = TextFieldState()
        for (digit in "123456789") pin.appendPinDigit(digit)
        assertEquals("12345678", pin.text.toString())
        pin.appendPinDigit('x')
        assertEquals("12345678", pin.text.toString())
        pin.deletePinDigit()
        assertEquals("1234567", pin.text.toString())
        pin.clearPin()
        pin.deletePinDigit()
        assertEquals("", pin.text.toString())
    }
}
