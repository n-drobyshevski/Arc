package dev.arc.ep133.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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

/** A kit picked as a zip: fifteen chops named for pads, one switched off, one trimmed, one onto a used slot, and a file with no pad. */
private val Kit = listOf(
    "A7_kick.wav", "A8_snare_dropC.wav", "A9_snare_dropA.wav", "A4_hat_closed.wav", "A5_hat_open.wav",
    "B7_bass_E1_keys.wav", "B8_bass_riff_2bar_155.wav", "B9_bass_dropC_2bar_155.wav",
    "C7_hook_2bar_155.wav", "C8_hook_1bar_155.wav", "C9_vocal_2bar_155.wav", "C4_vocal_4bar_155.wav",
    "D7_dropC_4bar_155.wav", "D8_dropA_4bar_155.wav", "D9_dropB_4bar_155.wav",
).mapIndexed { i, name ->
    when (i) {
        4 -> file(name, 601 + i, toPad = false)
        5 -> file(name, 601 + i).copy(trim = 0..13229)
        else -> file(name, 601 + i)
    }
} + file("room tone.wav", 616)

@Composable
private fun Sheet(target: KitTarget?, hasCard: Boolean) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).background(LocalArcColors.current.shell).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        UploadSheetContent(Kit, mapOf(603 to "old snare"), busy = false, onSlot = { _, _ -> }, onUpload = {}, onCancel = {}, padsTarget = target, hasCard = hasCard)
    }
}

@PreviewTest
@Preview(name = "Upload kit", widthDp = 393, heightDp = 1500, showBackground = true)
@Composable
fun UploadKitPreview() {
    ArcTheme(dark = false) { Sheet(KitTarget(3, null), hasCard = true) }
}

@PreviewTest
@Preview(name = "Upload kit dark", widthDp = 393, heightDp = 1500, showBackground = true)
@Composable
fun UploadKitDarkPreview() {
    ArcTheme(dark = true) { Sheet(KitTarget(3, null), hasCard = true) }
}

@PreviewTest
@Preview(name = "Upload kit, pads not known", widthDp = 393, heightDp = 1500, showBackground = true)
@Composable
fun UploadKitNoProjectPreview() {
    ArcTheme(dark = false) { Sheet(KitTarget(null, "arc hasn't read the active project yet. Wait a moment, or press a pad on the EP-133."), hasCard = false) }
}
