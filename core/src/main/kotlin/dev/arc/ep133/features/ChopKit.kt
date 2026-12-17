package dev.arc.ep133.features

import dev.arc.ep133.formats.Zip

/**
 * A kit of chops (an addition): WAV files whose names say which pad each goes
 * on, picked together or as one zip, with an optional ARC BEAT card that
 * plays them. "A7_kick.wav" is the kick for pad A7. Add samples reads the pad
 * from the name, uploads the files and puts each on its pad.
 */
object ChopKit {
    /** One WAV of a kit: its file name without folders, and its bytes. */
    class KitFile(val fileName: String, val bytes: ByteArray)

    /** What a zip holds: its WAVs in pad order, then the others by name, and its beat card's text if it has one. */
    class Kit(val files: List<KitFile>, val card: String?)

    /** A file name's pad and the rest of the name ("A7_kick.wav": A7 and "kick.wav"). */
    data class Named(val pad: PhysicalPad, val rest: String)

    // The group letter, the pad as printed (ENTER also as E), then a separator and a name.
    private val PREFIX = Regex("^([A-D])(ENTER|[0-9.E])[ _-]+(.+)$")

    /**
     * The pad a file name starts with, or null: a capital A to D, the pad as
     * printed on the device (1 to 9, 0, a point, E or ENTER), then a space,
     * "_" or "-" and the name. A name that is only the pad ("A7.wav") names
     * no pad: it is as likely a note.
     */
    fun padOf(fileName: String): Named? {
        val m = PREFIX.find(fileName) ?: return null
        val (group, key, rest) = m.destructured
        val label = if (key == "E") "ENTER" else key
        val offset = PadNotes.LABELS.indexOf(label)
        if (offset < 0 || rest.startsWith(".")) return null
        return Named(PhysicalPad(group[0] - 'A', offset), rest)
    }

    /** The sound name a kit's file gets on the device: its name without the pad. */
    fun nameFor(fileName: String): String = SampleUpload.nameFor(padOf(fileName)?.rest ?: fileName)

    /** Whether [bytes] start as a zip does. */
    fun isZip(bytes: ByteArray): Boolean =
        bytes.size >= 4 && bytes[0] == 'P'.code.toByte() && bytes[1] == 'K'.code.toByte() && bytes[2].toInt() == 3 && bytes[3].toInt() == 4

    /**
     * A zip's WAV files and its beat card. Folders are flattened; files a Mac
     * adds ("__MACOSX", names starting with a point) are left out. The card
     * is the first text file (.txt or .md) with an ARC BEAT line.
     */
    fun unzip(bytes: ByteArray): Kit {
        val files = ArrayList<KitFile>()
        var card: String? = null
        for ((path, data) in Zip.read(bytes)) {
            val name = path.substringAfterLast('/')
            if (name.startsWith(".") || path.startsWith("__MACOSX/") || "/__MACOSX/" in path) continue
            val lower = name.lowercase()
            when {
                lower.endsWith(".wav") -> files += KitFile(name, data)
                card == null && (lower.endsWith(".txt") || lower.endsWith(".md")) -> {
                    val text = data.decodeToString()
                    if (BeatCards.hasCard(text)) card = text
                }
            }
        }
        return Kit(sorted(files), card)
    }

    /** Files with a pad first, by group and then as the keypad reads (7 8 9, 4 5 6, 1 2 3, point 0 ENTER); the others after, by name. */
    fun sorted(files: List<KitFile>): List<KitFile> {
        val keypad = PadNotes.ROWS.flatten()
        return files.sortedWith(
            compareBy<KitFile>(
                { padOf(it.fileName) == null },
                { padOf(it.fileName)?.pad?.group ?: 0 },
                { padOf(it.fileName)?.pad?.let { p -> keypad.indexOf(p.offset) } ?: 0 },
                { it.fileName },
            ),
        )
    }

    /** The first pad two of [pads] share, or null. */
    fun duplicatePad(pads: List<PhysicalPad>): PhysicalPad? =
        pads.groupBy { it }.entries.firstOrNull { it.value.size > 1 }?.key
}
