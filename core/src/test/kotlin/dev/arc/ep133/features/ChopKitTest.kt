package dev.arc.ep133.features

import dev.arc.ep133.formats.Zip
import dev.arc.ep133.formats.ZipEntryData
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChopKitTest {
    private fun pad(group: Char, label: String) = PhysicalPad(group - 'A', PadNotes.LABELS.indexOf(label))

    @Test
    fun `a file name gives its pad and the rest`() {
        assertEquals(ChopKit.Named(pad('A', "7"), "kick.wav"), ChopKit.padOf("A7_kick.wav"))
        assertEquals(ChopKit.Named(pad('B', "9"), "bass dropC 2bar.wav"), ChopKit.padOf("B9 bass dropC 2bar.wav"))
        assertEquals(ChopKit.Named(pad('D', "0"), "fx.wav"), ChopKit.padOf("D0-fx.wav"))
        assertEquals(ChopKit.Named(pad('C', "."), "sub.wav"), ChopKit.padOf("C._sub.wav"))
        assertEquals(ChopKit.Named(pad('A', "ENTER"), "crash.wav"), ChopKit.padOf("AE_crash.wav"))
        assertEquals(ChopKit.Named(pad('A', "ENTER"), "crash.wav"), ChopKit.padOf("AENTER_crash.wav"))
    }

    @Test
    fun `names that are not a pad and a name give none`() {
        for (name in listOf("kick.wav", "a7_kick.wav", "E1_bass.wav", "A7.wav", "A7kick.wav", "A10_kick.wav", "D-50 strings.wav", "A7_.wav", "")) {
            assertNull(ChopKit.padOf(name), name)
        }
    }

    @Test
    fun `the sound is named without its pad`() {
        assertEquals("kick", ChopKit.nameFor("A7_kick.wav"))
        assertEquals("kick", ChopKit.nameFor("kick.wav"))
    }

    @Test
    fun `a zip gives its wavs in pad order and its card`() {
        val card = "Here it is\nARC BEAT 1\ntempo 155\n[A] bars 1\nA7 kick | X... X... X... X... |\n"
        val zip = Zip.write(
            listOf(
                ZipEntryData("kit/zz_loose.wav", byteArrayOf(1)),
                ZipEntryData("kit/B7_bass.wav", byteArrayOf(2)),
                ZipEntryData("kit/A4_hat.WAV", byteArrayOf(3)),
                ZipEntryData("kit/A7_kick.wav", byteArrayOf(4)),
                ZipEntryData("__MACOSX/kit/._A7_kick.wav", byteArrayOf(5)),
                ZipEntryData("kit/.hidden.wav", byteArrayOf(6)),
                ZipEntryData("kit/padmap.txt", "A7 kick".encodeToByteArray()),
                ZipEntryData("kit/beat.arcbeat.txt", card.encodeToByteArray()),
                ZipEntryData("kit/cover.png", byteArrayOf(7)),
            ),
            dateMs = 0,
        )
        assertTrue(ChopKit.isZip(zip))
        val kit = ChopKit.unzip(zip)
        assertEquals(listOf("A7_kick.wav", "A4_hat.WAV", "B7_bass.wav", "zz_loose.wav"), kit.files.map { it.fileName })
        assertEquals(listOf<Byte>(4, 3, 2, 1), kit.files.map { it.bytes[0] })
        assertEquals(card, kit.card)
    }

    @Test
    fun `a zip with no card has none, and a wav is no zip`() {
        val zip = Zip.write(listOf(ZipEntryData("A7_kick.wav", byteArrayOf(1)), ZipEntryData("notes.txt", "hello".encodeToByteArray())), dateMs = 0)
        assertNull(ChopKit.unzip(zip).card)
        assertFalse(ChopKit.isZip("RIFF....WAVE".encodeToByteArray()))
        assertFalse(ChopKit.isZip(byteArrayOf()))
    }

    @Test
    fun `two files for one pad are found`() {
        assertEquals(pad('A', "7"), ChopKit.duplicatePad(listOf(pad('A', "7"), pad('A', "9"), pad('A', "7"))))
        assertNull(ChopKit.duplicatePad(listOf(pad('A', "7"), pad('B', "7"))))
    }
}
