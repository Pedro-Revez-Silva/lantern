package local.lantern.client.ui

import androidx.compose.runtime.AbstractApplier
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Composition
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateRegistry
import kotlinx.coroutines.Dispatchers

internal class SavedVisit(restored: Map<String, List<Any?>>? = null) {
    private class Nodes : AbstractApplier<Unit>(Unit) {
        override fun insertTopDown(index: Int, instance: Unit) = Unit
        override fun insertBottomUp(index: Int, instance: Unit) = Unit
        override fun remove(index: Int, count: Int) = Unit
        override fun move(from: Int, to: Int, count: Int) = Unit
        override fun onClear() = Unit
    }

    private val registry = SaveableStateRegistry(restored) { true }
    private val recomposer = Recomposer(Dispatchers.Unconfined)
    private val composition = Composition(Nodes(), recomposer)

    fun show(content: @Composable () -> Unit) {
        composition.setContent {
            CompositionLocalProvider(LocalSaveableStateRegistry provides registry, content = content)
        }
    }

    fun save(): Map<String, List<Any?>> = registry.performSave()

    fun close() {
        composition.dispose()
        recomposer.cancel()
    }
}
