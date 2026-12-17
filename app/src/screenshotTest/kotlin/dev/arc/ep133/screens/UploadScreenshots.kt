package dev.arc.ep133.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.android.tools.screenshot.PreviewTest
import dev.arc.ep133.controller.KitTarget
import dev.arc.ep133.controller.UploadDraftItem
import dev.arc.ep133.features.ChopKit
import dev.arc.ep133.ui.screens.UploadSheetContent
import dev.arc.ep133.ui.theme.ArcTheme
import dev.arc.ep133.ui.theme.LocalArcColors

private fun file(fileName: String, slot: Int, toPad: Boolean = true) = UploadDraftItem(
    fileName, ChopKit.nameFor(fileName), slot, ByteArray(0), null,
    sampleRate = 44100, pad = ChopKit.padOf(fileName)?.pad, toPad = toPad,
)

/** A kit picked as a zip: files named for pads, one switched off, one with no pad. */
private val Kit = listOf(file("A7_kick.wav", 601), file("A9_snare.wav", 602, toPad = false), file("room tone.wav", 603))

@Composable
private fun Sheet(target: KitTarget?, hasCard: Boolean) {
    Column(
        Modifier.fillMaxSize().background(LocalArcColors.current.shell).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        UploadSheetContent(Kit, mapOf(602 to "old snare"), busy = false, onSlot = { _, _ -> }, onUpload = {}, onCancel = {}, padsTarget = target, hasCard = hasCard)
    }
}

@PreviewTest
@Preview(name = "Upload kit", widthDp = 393, heightDp = 852, showBackground = true)
@Composable
fun UploadKitPreview() {
    ArcTheme(dark = false) { Sheet(KitTarget(3, null), hasCard = true) }
}

@PreviewTest
@Preview(name = "Upload kit dark", widthDp = 393, heightDp = 852, showBackground = true)
@Composable
fun UploadKitDarkPreview() {
    ArcTheme(dark = true) { Sheet(KitTarget(3, null), hasCard = true) }
}

@PreviewTest
@Preview(name = "Upload kit, pads not known", widthDp = 393, heightDp = 852, showBackground = true)
@Composable
fun UploadKitNoProjectPreview() {
    ArcTheme(dark = false) { Sheet(KitTarget(null, "arc hasn't read the active project yet. Wait a moment, or press a pad on the EP-133."), hasCard = false) }
}
