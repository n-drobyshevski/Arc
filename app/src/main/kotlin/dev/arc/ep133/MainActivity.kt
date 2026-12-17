package dev.arc.ep133

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import dev.arc.ep133.backup.PakExport
import dev.arc.ep133.backup.PakSound
import dev.arc.ep133.controller.ArcController
import dev.arc.ep133.features.FirstRun
import dev.arc.ep133.features.Tour
import dev.arc.ep133.features.TourSession
import dev.arc.ep133.features.TourSnapshot
import dev.arc.ep133.features.TourStep
import dev.arc.ep133.files.Files
import dev.arc.ep133.text.BackupRecord
import dev.arc.ep133.text.FeatureText
import dev.arc.ep133.text.LibraryRules
import dev.arc.ep133.text.ShareText
import dev.arc.ep133.text.Strings
import dev.arc.ep133.ui.components.ArcSheet
import dev.arc.ep133.ui.screens.KeysSheetContent
import dev.arc.ep133.ui.components.ArcFrame
import dev.arc.ep133.ui.components.TourActions
import dev.arc.ep133.ui.components.TourHost
import dev.arc.ep133.ui.components.TourSessionSaver
import dev.arc.ep133.ui.components.TourUi
import dev.arc.ep133.ui.components.ArcToast
import dev.arc.ep133.ui.components.Tab
import dev.arc.ep133.ui.components.ArcShell
import dev.arc.ep133.ui.screens.ContentsScreen
import dev.arc.ep133.ui.screens.CompareScreen
import dev.arc.ep133.ui.screens.ComparePickerContent
import dev.arc.ep133.ui.screens.DebugScreen
import dev.arc.ep133.ui.screens.GuideScreen
import dev.arc.ep133.ui.screens.MirrorScreen
import dev.arc.ep133.ui.screens.PadsSheetContent
import dev.arc.ep133.ui.screens.PadSheetContent
import dev.arc.ep133.ui.screens.ProjectSheetContent
import dev.arc.ep133.ui.screens.SampleReviewSheetContent
import dev.arc.ep133.ui.screens.TempoSheetContent
import dev.arc.ep133.ui.screens.BeatImportSheetContent
import dev.arc.ep133.ui.screens.PatternSheetContent
import dev.arc.ep133.ui.screens.FxSheetContent
import dev.arc.ep133.ui.screens.SearchScreen
import dev.arc.ep133.ui.screens.SettingsScreen
import dev.arc.ep133.ui.screens.DeviceScreen
import dev.arc.ep133.ui.screens.TRIM_PLAY_KEY
import dev.arc.ep133.ui.screens.TrimSheetContent
import dev.arc.ep133.ui.screens.UploadSheetContent
import dev.arc.ep133.ui.screens.DeleteDialog
import dev.arc.ep133.ui.screens.DetailSheetContent
import dev.arc.ep133.ui.screens.MainScreen
import dev.arc.ep133.ui.screens.ProgressSheetContent
import dev.arc.ep133.ui.screens.RestoreSheetContent
import dev.arc.ep133.ui.theme.ArcTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class MainActivity : ComponentActivity() {
    private val controller: ArcController get() = (application as ArcApp).controller

    /**
     * What the open save picker is for: "pak:<id>", "wav:<id>:<slot>",
     * "project:<id>:<n>" or "log". Kept in the saved
     * state, because the result can reach a recreated activity; the bytes are
     * read again then.
     */
    private var pendingSave: String? = null

    // Sample upload: pick one or more audio files (only WAV can be read; others are flagged), or a zip of them (a kit).
    private val samplesLauncher = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        controller.pickForUpload(uris)
    }

    // EDIT's "Upload a new sample…": one file, for the pad whose sheet asked for it.
    private var padUploadFor: Pair<dev.arc.ep133.features.PhysicalPad, dev.arc.ep133.features.PadTarget>? = null
    private val padUploadLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val (pad, target) = padUploadFor ?: return@registerForActivityResult
        padUploadFor = null
        if (uri != null) withNotifications { controller.uploadToPad(uri, pad, target) }
    }

    // PASTE held on the Claude page: a .txt or .md file with a beat card in it.
    private val cardFileLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        uri?.let { controller.receiveBeatFile(it) }
    }

    private val importLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) controller.importUri(uri)
    }

    // application/octet-stream: with application/zip some providers append ".zip" to "x.pak".
    private val savePakLauncher = registerForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        writePending(uri)
    }

    private val saveWavLauncher = registerForActivityResult(ActivityResultContracts.CreateDocument("audio/wav")) { uri ->
        writePending(uri)
    }

    private val saveLogLauncher = registerForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
        writePending(uri)
    }

    // After a reinstall: the user picks Documents/arc so the library can be read back.
    private val folderLauncher = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            runCatching {
                contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
            controller.restoreFromFolder(uri)
        }
    }

    // The transfer does not wait for the answer: it works without the notification.
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    /**
     * What SAMPLE asked the mic permission for ([withMicrophone]): [MIC_ENTER]
     * or "step:<n>". Kept in the saved state, because the answer can reach a
     * recreated activity; it is acted on then.
     */
    private var pendingMic: String? = null

    // Android's question about the mic is out ([withMicrophone]); a second one is never sent meanwhile,
    // as Android would answer it "no" at once. With whether it would have shown a rationale then, and
    // when it went (SystemClock.elapsedRealtime), for [refusedForGood].
    private var micAsking = false
    private var micRationaleBefore = false
    private var micAskedAt = 0L

    // SAMPLE's mic and USB inputs: the answer goes to what asked ([pendingMic]); refused, RSP stands in.
    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val what = pendingMic
        pendingMic = null
        val asking = micAsking
        micAsking = false
        val prefs = getPreferences(MODE_PRIVATE)
        if (granted) {
            prefs.edit { remove(PREF_MIC_REFUSED) }
        } else if (refusedForGood(asking)) {
            prefs.edit { putBoolean(PREF_MIC_REFUSED, true) }
            noMicToast()
        }
        micAnswered(what, granted)
    }

    // Whether Live is in front, so its touches go unbuffered ([unbufferedTouch]); main thread only.
    private var liveTouch = false

    /**
     * While Live is in front ([on]), touches reach the pads and keys as they
     * come rather than batched to the next frame, so a press or a slide onto a
     * key sounds up to a frame sooner. Elsewhere the app keeps Android's
     * batching. Android 11 and later take it for all pointer input (the
     * touchscreen, a mouse or stylus) on [view]; Android 10 only gesture by
     * gesture, asked at each first touch ([dispatchTouchEvent]).
     */
    private fun unbufferedTouch(view: View, on: Boolean) {
        liveTouch = on
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) view.requestUnbufferedDispatch(if (on) InputDevice.SOURCE_CLASS_POINTER else InputDevice.SOURCE_CLASS_NONE)
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (liveTouch && Build.VERSION.SDK_INT < Build.VERSION_CODES.R && ev.actionMasked == MotionEvent.ACTION_DOWN) {
            window.decorView.requestUnbufferedDispatch(ev)
        }
        return super.dispatchTouchEvent(ev)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        pendingSave = savedInstanceState?.getString(KEY_PENDING_SAVE)
        pendingMic = savedInstanceState?.getString(KEY_PENDING_MIC)
        if (savedInstanceState == null) handleIntent(intent)
        setContent {
            val settings by controller.settings.collectAsStateWithLifecycle()
            val dark = when (settings.theme) {
                dev.arc.ep133.text.ThemeChoice.SYSTEM -> androidx.compose.foundation.isSystemInDarkTheme()
                dev.arc.ep133.text.ThemeChoice.LIGHT -> false
                dev.arc.ep133.text.ThemeChoice.DARK -> true
            }
            ArcTheme(dark = dark, skin = settings.skin) { Root() }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        controller.backOnScreen()
    }

    override fun onStop() {
        super.onStop()
        // With background play a beat playing goes on (a rotation is not leaving the app); else nothing keeps playing.
        if (!isChangingConfigurations) controller.leaveScreen()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(KEY_PENDING_SAVE, pendingSave)
        outState.putString(KEY_PENDING_MIC, pendingMic)
    }

    /**
     * A .pak opened from Files (or another app) lands here, and so does text shared to arc (Claude's reply, a beat
     * card: its sheet opens over Live; a song from a music app, with the share's subject: a REMAKE of it opens on the
     * Claude page; else the toast says there is no card in it), and a .txt or .md card file shared to arc or opened with it.
     */
    private fun handleIntent(intent: Intent?) {
        val view = intent?.action == Intent.ACTION_VIEW
        val send = intent?.action == Intent.ACTION_SEND && intent.type?.startsWith("text/") == true
        if (intent == null || !view && !send) return
        // Reopening the task from Recents replays the original intent: don't import twice.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
            if (view) {
                // A .pak, or a card file (by its type here, by its name in importUri).
                intent.data?.let { if (intent.type?.startsWith("text/") == true) controller.receiveBeatFile(it) else controller.importUri(it) }
            } else {
                // Text, or a .txt or .md file shared as such.
                val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
                val file = androidx.core.content.IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, android.net.Uri::class.java)
                if (text == null && file != null) controller.receiveBeatFile(file) else controller.receiveBeat(text, subject)
            }
        }
        setIntent(Intent(this, MainActivity::class.java))
    }

    /** PASTE BEAT: the clipboard's text (null when it holds none, or can't be read). */
    private fun clipboardText(): String? = try {
        getSystemService(ClipboardManager::class.java).primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
    } catch (e: RuntimeException) {
        null
    }

    /**
     * The Claude page's SHARE through the system chooser, as plain text: [prompt] with the card [pick] names when it goes
     * with one ([group]'s pattern, the scene [sceneLabel] or the chain), else alone. Then the display waits for the reply
     * ("Scene S02", "A \u00B7 01", "Chain", "New beat", a remake's song); not for a lesson.
     */
    private fun sharePrompt(prompt: dev.arc.ep133.features.ClaudePrompt, pick: dev.arc.ep133.features.SharePick, group: Int, sceneLabel: String, number: Int, copy: Boolean = false) {
        val share = controller.promptShare(prompt, pick, group) ?: return
        val learn = prompt.task == dev.arc.ep133.features.PromptTask.LEARN
        val title = when {
            learn -> dev.arc.ep133.text.ClaudeText.LEARN_TITLE
            prompt.withCard && pick == dev.arc.ep133.features.SharePick.CHAIN -> dev.arc.ep133.text.ClaudeText.SHARE_CHAIN_TITLE
            else -> dev.arc.ep133.text.ClaudeText.SHARE_TITLE
        }
        // COPY: the same text on the clipboard, to paste into a chat already open.
        val sent = if (copy) copyText(share.subject, share.text) else sendText(share.subject, share.text, title)
        if (!sent || learn) return
        controller.waitForClaude(
            when {
                !prompt.withCard -> dev.arc.ep133.text.PromptText.what(prompt)
                pick == dev.arc.ep133.features.SharePick.SCENE -> dev.arc.ep133.text.ClaudeText.sharedScene(sceneLabel)
                pick == dev.arc.ep133.features.SharePick.PATTERN -> dev.arc.ep133.text.ClaudeText.sharedPattern(group, number)
                else -> dev.arc.ep133.text.ClaudeText.CHAIN_CARD_NAME
            },
        )
    }

    /** COPY: [text] on the clipboard, said; whether it went. */
    private fun copyText(subject: String, text: String): Boolean = try {
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(subject, text))
        controller.toast(dev.arc.ep133.text.PromptText.COPIED)
        true
    } catch (e: RuntimeException) {
        controller.toast(e.message ?: e.toString(), error = true)
        false
    }

    /** Whether the system chooser opened. */
    private fun sendText(subject: String, text: String, title: String): Boolean = try {
        Files.shareText(this, subject, text, title)
        true
    } catch (e: java.io.IOException) {
        controller.toast(dev.arc.ep133.text.ClaudeText.NO_APP, error = true)
        false
    }

    /** Get the arc-beats skill: its zip, opened as a link. */
    private fun openSkill() {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(dev.arc.ep133.text.ClaudeText.SKILL_URL)))
        } catch (e: android.content.ActivityNotFoundException) {
            controller.toast(dev.arc.ep133.text.ClaudeText.NO_APP, error = true)
        }
    }

    /** COPY PROBLEMS: what the sheet lists, for Claude to read when pasted back into the chat. */
    private fun copyProblems(problems: List<dev.arc.ep133.features.CardProblem>) {
        try {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(dev.arc.ep133.text.ClaudeText.COPY_PROBLEMS, dev.arc.ep133.text.ClaudeText.problemsReport(problems)))
            controller.toast(dev.arc.ep133.text.ClaudeText.PROBLEMS_COPIED)
        } catch (e: RuntimeException) {
            controller.toast(e.message ?: e.toString(), error = true)
        }
    }

    private fun writePending(uri: Uri?) {
        val what = pendingSave
        pendingSave = null
        if (uri == null) return
        lifecycleScope.launch {
            try {
                // A take is copied straight from its file (it can be long), or its trimmed part written.
                if (what != null && what.startsWith("take:")) {
                    val t = controller.takes.value.firstOrNull { it.name == what.removePrefix("take:") }
                        ?: throw java.io.IOException(Strings.FILE_MISSING)
                    if (t.trim == null) {
                        withContext(Dispatchers.IO) { Files.copyTo(this@MainActivity, uri, controller.takeFile(t)) }
                    } else {
                        val wav = controller.takeWav(t)
                        withContext(Dispatchers.IO) { Files.writeTo(this@MainActivity, uri, wav) }
                    }
                    return@launch
                }
                val bytes = when {
                    what == "log" -> logText().toByteArray()
                    what != null && what.startsWith("pak:") -> {
                        val b = controller.state.value.backups.firstOrNull { it.id == what.removePrefix("pak:") }
                            ?: throw java.io.IOException(Strings.FILE_MISSING)
                        controller.pakBytes(b)
                    }
                    // "wav:<id>:<slot>" / "project:<id>:<n>": ids are UUIDs, so the last ':' splits.
                    what != null && (what.startsWith("wav:") || what.startsWith("project:")) -> {
                        val kind = what.substringBefore(':')
                        val rest = what.substringAfter(':')
                        controller.exportBytes(rest.substringBeforeLast(':'), kind + ":" + rest.substringAfterLast(':'))
                    }
                    else -> throw java.io.IOException(Strings.SAVE_FAILED)
                }
                withContext(Dispatchers.IO) { Files.writeTo(this@MainActivity, uri, bytes) }
            } catch (e: Exception) {
                // Don't leave an empty file behind.
                runCatching { android.provider.DocumentsContract.deleteDocument(contentResolver, uri) }
                controller.toast(e.message ?: e.toString(), error = true)
            }
        }
    }

    /**
     * Asks for the notification permission once, on the first backup or
     * restore (Android 13+), and starts the transfer straight away.
     */
    private fun withNotifications(block: () -> Unit) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !getPreferences(MODE_PRIVATE).getBoolean("asked_notifications", false)
        ) {
            getPreferences(MODE_PRIVATE).edit { putBoolean("asked_notifications", true) }
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        block()
    }

    private fun micGranted(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    /**
     * SAMPLE's mic, for [what] ([MIC_ENTER], or "step:<n>" for −/+): with the
     * permission it goes ahead at once. Refused for good (as an answer found
     * it, [refusedForGood], and Android still shows no rationale), a toast
     * says so with a key to the app's settings, and [what] goes ahead without
     * it (RSP stands in). Else Android asks, and [what] goes ahead with the
     * answer, even in a recreated activity ([pendingMic]); while it asks, a
     * second ask (a quick double tap on −/+) does nothing.
     */
    private fun withMicrophone(what: String) {
        if (micGranted()) return micAnswered(what, true)
        val rationale = shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
        if (getPreferences(MODE_PRIVATE).getBoolean(PREF_MIC_REFUSED, false) && !rationale) {
            noMicToast()
            return micAnswered(what, false)
        }
        if (micAsking) return
        micAsking = true
        micRationaleBefore = rationale
        micAskedAt = android.os.SystemClock.elapsedRealtime()
        pendingMic = what
        micPermission.launch(Manifest.permission.RECORD_AUDIO)
    }

    /**
     * Whether a "no" from Android means it won't ask again: no rationale now,
     * and either there was one before the question (the "no" that ends the
     * asking) or the answer came back too soon for anyone to have seen a
     * question ([MIC_AUTO_REFUSAL_MS]). The question dismissed, or the first
     * "no", leaves it to ask again, as does an "Only this time" that has run
     * out. [asked]: this activity sent the question (else, recreated
     * meanwhile, only the rationale is known).
     */
    private fun refusedForGood(asked: Boolean): Boolean {
        if (shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) return false
        if (!asked) return false
        return micRationaleBefore || android.os.SystemClock.elapsedRealtime() - micAskedAt < MIC_AUTO_REFUSAL_MS
    }

    /** The mic refused for good: a toast says so, with a key to the app's settings. */
    private fun noMicToast() {
        // The application's context, so the toast's key doesn't keep this activity.
        val app = applicationContext
        controller.toast(dev.arc.ep133.text.MirrorText.NO_MIC, error = true, action = dev.arc.ep133.text.MirrorText.MIC_SETTINGS) {
            runCatching {
                app.startActivity(
                    Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", app.packageName, null))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }
    }

    /**
     * SAMPLE's [what] goes ahead, the mic [granted] or not. A −/+ refused
     * leaves the input where it was rather than stepping on past the mic and
     * USB to another RSP input nobody picked.
     */
    private fun micAnswered(what: String?, granted: Boolean) {
        when {
            what == MIC_ENTER -> controller.enterSample(granted)
            what != null && what.startsWith(MIC_STEP) && granted -> what.removePrefix(MIC_STEP).toIntOrNull()?.let { controller.stepSampleInput(it, true) }
        }
    }

    /**
     * The SAMPLE panel opened (a swipe, or the mic key in the top bar): the
     * mode opens, asking for the mic first when the input last chosen needs
     * it (MIC or USB); RSP doesn't, and opens with whatever Android last said.
     */
    private fun enterSample() {
        val input = controller.sample.value.input
        if (input.source == dev.arc.ep133.features.SampleSource.RSP) controller.enterSample(micGranted()) else withMicrophone(MIC_ENTER)
    }

    /**
     * SAMPLE's − or + ([step]): with the mic allowed, the input that many
     * places on among all offered. Without it, a step that lands on the mic
     * or USB (as they would be offered, [now] showing whether USB is plugged
     * in) asks for the mic first ([withMicrophone]); one that lands on RSP
     * goes ahead as it is.
     */
    private fun stepSampleSource(step: Int, now: dev.arc.ep133.controller.SampleUiState) {
        if (micGranted()) return controller.stepSampleInput(step, true)
        val offered = dev.arc.ep133.features.SampleInput.ORDER.filter {
            when (it.source) {
                dev.arc.ep133.features.SampleSource.MIC -> !it.stereo
                dev.arc.ep133.features.SampleSource.RSP -> true
                dev.arc.ep133.features.SampleSource.USB -> now.usb
            }
        }
        val next = dev.arc.ep133.features.SampleInput.cycle(offered, now.input, step)
        if (next.source == dev.arc.ep133.features.SampleSource.RSP) controller.stepSampleInput(step, false) else withMicrophone(MIC_STEP + step)
    }

    private fun savePak(b: BackupRecord) {
        if (!controller.pakFile(b).isFile) {
            controller.toast(Strings.FILE_MISSING, error = true)
            return
        }
        pendingSave = "pak:${b.id}"
        savePakLauncher.launch(LibraryRules.fileNameFor(b.title))
    }

    private fun sharePak(b: BackupRecord) =
        shareBytes(LibraryRules.fileNameFor(b.title), "application/zip", b.title) { controller.pakBytes(b) }

    /** Shares [read]'s bytes as a file named [name] through the system share sheet ([text] with it, unless null). */
    private fun shareBytes(name: String, mime: String, title: String, text: String? = Strings.SHARE_TITLE_PREFIX + title, read: suspend () -> ByteArray) {
        lifecycleScope.launch {
            try {
                val bytes = read()
                val uri = withContext(Dispatchers.IO) { Files.shareableUri(this@MainActivity, name, bytes) }
                Files.share(this@MainActivity, uri, mime, title, text)
            } catch (e: java.io.IOException) {
                controller.toast(if (e.message == "no app to share with") Strings.SHARE_FAILED else e.message ?: Strings.SHARE_FAILED, error = true)
            } catch (e: SecurityException) {
                controller.toast(Strings.SHARE_FAILED, error = true)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                // A damaged backup (PakError and the like) while exporting a piece of it.
                controller.toast(e.message ?: e.toString(), error = true)
            }
        }
    }

    /**
     * SHARE: the take's WAV (its trimmed part, if it has one), except to
     * Telegram's apps when there are any here: they get its voice message
     * (made first), which they send as one. A voice message that can't be
     * made leaves them the WAV too.
     */
    private fun shareTake(t: dev.arc.ep133.data.TakeInfo) {
        lifecycleScope.launch {
            try {
                val uri = if (t.trim == null) {
                    androidx.core.content.FileProvider.getUriForFile(this@MainActivity, Files.AUTHORITY, controller.takeFile(t))
                } else {
                    val wav = controller.takeWav(t)
                    withContext(Dispatchers.IO) { Files.shareableUri(this@MainActivity, t.name, wav) }
                }
                val telegram = dev.arc.ep133.files.Telegram.installed(this@MainActivity)
                val voice = if (telegram.isEmpty()) {
                    null
                } else {
                    try {
                        val bytes = controller.takeVoice(t)
                        val name = dev.arc.ep133.text.MirrorText.voiceFileName(t.name)
                        withContext(Dispatchers.IO) { Files.shareableUri(this@MainActivity, name, bytes, keep = true) }
                    } catch (e: java.io.IOException) {
                        null
                    }
                }
                Files.share(
                    this@MainActivity, uri, "audio/wav", t.name, t.name,
                    replacing = voice?.let { dev.arc.ep133.files.Telegram.replacing(this@MainActivity, telegram, it) },
                )
            } catch (e: java.io.IOException) {
                controller.toast(dev.arc.ep133.text.MirrorText.SHARE_TAKE_FAILED, error = true)
            } catch (e: IllegalArgumentException) {
                controller.toast(dev.arc.ep133.text.MirrorText.SHARE_TAKE_FAILED, error = true)
            } catch (e: SecurityException) {
                controller.toast(dev.arc.ep133.text.MirrorText.SHARE_TAKE_FAILED, error = true)
            }
        }
    }

    private fun saveTake(t: dev.arc.ep133.data.TakeInfo) {
        pendingSave = "take:${t.name}"
        saveWavLauncher.launch(t.name)
    }

    private fun shareWav(b: BackupRecord, snd: PakSound) {
        val name = PakExport.soundFileName(snd)
        shareBytes(name, "audio/wav", name) { controller.exportBytes(b.id, "wav:${snd.slot}") }
    }

    private fun saveWav(b: BackupRecord, snd: PakSound) {
        pendingSave = "wav:${b.id}:${snd.slot}"
        saveWavLauncher.launch(PakExport.soundFileName(snd))
    }

    private fun shareProject(b: BackupRecord, n: Int) {
        val name = PakExport.projectFileName(LibraryRules.fileNameFor(b.title), n)
        shareBytes(name, "application/zip", name) { controller.exportBytes(b.id, "project:$n") }
    }

    private fun saveProject(b: BackupRecord, n: Int) {
        pendingSave = "project:${b.id}:$n"
        savePakLauncher.launch(PakExport.projectFileName(LibraryRules.fileNameFor(b.title), n))
    }

    private fun logText(): String = controller.trafficLog.export(
        listOf(
            "arc ${BuildConfigCompat.versionName(this)} on Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}), ${Build.MANUFACTURER} ${Build.MODEL}",
            "MIDI: ${controller.midiDescription.ifEmpty { "not connected" }}",
            "Exported ${DateTimeFormatter.ISO_INSTANT.format(Instant.now())}",
        ),
    )

    private fun logFileName(): String =
        "arc-sysex-" + DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneId.systemDefault()).format(Instant.now()) + ".txt"

    private fun shareLog() {
        lifecycleScope.launch {
            try {
                val text = logText()
                val uri = withContext(Dispatchers.IO) { Files.shareableUri(this@MainActivity, logFileName(), text.toByteArray()) }
                Files.share(this@MainActivity, uri, "text/plain", Strings.DEBUG_TITLE, Strings.DEBUG_TITLE)
            } catch (e: Exception) {
                controller.toast(e.message ?: e.toString(), error = true)
            }
        }
    }

    private fun saveLog() {
        pendingSave = "log"
        saveLogLauncher.launch(logFileName())
    }

    /** The clipboard goes through a 1 MB binder transaction: copy only the latest part of the log. */
    private fun copyLog() {
        val full = logText()
        val text = if (full.length <= COPY_LIMIT) full else Strings.DEBUG_COPY_TRUNCATED + "\n" + full.takeLast(COPY_LIMIT)
        try {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(Strings.DEBUG_TITLE, text))
            controller.toast(Strings.DEBUG_COPIED)
        } catch (e: RuntimeException) {
            controller.toast(e.message ?: e.toString(), error = true)
        }
    }

    /** Copies a "Copy for Claude" text ([ShareText]); it stays well under the clipboard's limit. */
    private fun copyForClaude(text: String) {
        try {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(ShareText.COPY, text))
            controller.toast(ShareText.COPIED)
        } catch (e: RuntimeException) {
            controller.toast(e.message ?: e.toString(), error = true)
        }
    }

    @Composable
    private fun Root() {
        // The delay Live makes up for while its sound goes to Bluetooth, for the Bluetooth key's words: the flow, which
        // only the key reads (it is told every second).
        // The kit picked (its pack saved), for the names of the hundreds of slots in the sound lists and the Device tab.
        val state = controller.state.collectAsStateWithLifecycle()
        val settings = controller.settings.collectAsStateWithLifecycle()
        val kit by remember { androidx.compose.runtime.derivedStateOf { dev.arc.ep133.controller.activeKitOf(settings.value.factoryKit, state.value.backups) } }
        CompositionLocalProvider(
            dev.arc.ep133.ui.components.LocalDelayMadeUp provides controller.delayMadeUpFor,
            dev.arc.ep133.ui.screens.LocalFactoryKit provides kit,
        ) { RootContent() }
    }

    @Composable
    private fun RootContent() {
        val state by controller.state.collectAsStateWithLifecycle()
        var debug by rememberSaveable { mutableStateOf(false) }
        // The debug screen's latency test folded out, kept while Live is played in between.
        var latencyOpen by rememberSaveable { mutableStateOf(false) }
        var settingsOpen by rememberSaveable { mutableStateOf(false) }
        var fontLicence by rememberSaveable { mutableStateOf(false) }
        // The guide overlay: from the ? key, and once by itself on the first start (when the tour doesn't).
        var coach by rememberSaveable { mutableStateOf(false) }
        // "Try arc": the run on screen, null while it isn't (its progress is kept in the settings).
        var tourSession by rememberSaveable(stateSaver = TourSessionSaver) { mutableStateOf<TourSession?>(null) }
        // While the tour shows, Live shows one group (until Live is left; never saved).
        var forceOneGroup by rememberSaveable { mutableStateOf(false) }
        // Its card is in the lower half: messages show at the top while it does.
        var tourCardLow by remember { mutableStateOf(false) }
        // What opens by itself is decided once, when the library has been read.
        var firstRunChecked by rememberSaveable { mutableStateOf(false) }
        // The section under the top bar; the other screens stack over it without the bars.
        // Live is the home section: the app opens on it.
        var tab by rememberSaveable { mutableStateOf(Tab.LIVE) }
        var search by rememberSaveable { mutableStateOf(false) }
        // Comparing two backups: the backup whose "compare" picker is open, then "<idA>|<idB>".
        var comparePickFor by rememberSaveable { mutableStateOf<String?>(null) }
        var compareIds by rememberSaveable { mutableStateOf<String?>(null) }
        // The pad sheet: "backup:<id>:<project>" or "device:<project>".
        var padsFor by rememberSaveable { mutableStateOf<String?>(null) }
        var contentsId by rememberSaveable { mutableStateOf<String?>(null) }
        // The upload draft row being trimmed; the trim view replaces the upload sheet's content.
        var trimIndex by rememberSaveable { mutableStateOf<Int?>(null) }
        var detailId by rememberSaveable { mutableStateOf<String?>(null) }
        var restoreId by rememberSaveable { mutableStateOf<String?>(null) }
        var confirmDelete by rememberSaveable { mutableStateOf(false) }
        var titleField by rememberSaveable { mutableStateOf("") }
        var notesField by rememberSaveable { mutableStateOf("") }
        // The EP-133 shortcut guide, slid in from the left-edge tab.
        var guideOpen by rememberSaveable { mutableStateOf(false) }
        // Live's EDIT (the tab under GUIDE), and the pad whose sheet is open with where its sound is set.
        var liveEdit by rememberSaveable { mutableStateOf(false) }
        var padSheet by remember { mutableStateOf<Pair<dev.arc.ep133.features.PhysicalPad, dev.arc.ep133.features.PadTarget>?>(null) }
        // The pad sheet's settings: asked for as it opens, let go of as it closes.
        val padEdit by controller.padEdit.collectAsStateWithLifecycle()
        LaunchedEffect(padSheet) {
            val open = padSheet
            if (open != null) controller.openPadEdit(open.first, open.second) else controller.closePadEdit()
        }
        // TEMPO held: the tempo sheet; PROJECT held: the project sheet; RECORD held: the pattern sheet; FX tapped: the FX sheet.
        var tempoSheet by rememberSaveable { mutableStateOf(false) }
        var projectSheet by rememberSaveable { mutableStateOf(false) }
        var patternSheet by rememberSaveable { mutableStateOf(false) }
        var fxSheet by rememberSaveable { mutableStateOf(false) }
        // KEYS' scale, key or octave word tapped: the KEYS sheet, at that word's section.
        var keysSheet by rememberSaveable { mutableStateOf<dev.arc.ep133.ui.screens.KeysSheetPart?>(null) }
        // FX held: the pads play the punch-ins until it lets go, which lets go of every one held.
        var punchMode by remember { mutableStateOf(false) }
        fun punchOff() {
            if (punchMode) controller.punchAllUp()
            punchMode = false
        }
        // Live tools (the strip's panel) and the section list: the tour steps aside while one is open.
        var toolsOpen by rememberSaveable { mutableStateOf(false) }
        var menuOpen by remember { mutableStateOf(false) }
        // The mirror listens only while its tab is in front (not under the debug, settings or guide screen).
        val live = tab == Tab.LIVE && !debug && !settingsOpen && !guideOpen
        val appSettings by controller.settings.collectAsStateWithLifecycle()
        // CLAUDE's prompt and saved prompts, read from the settings once each time they change.
        val claudePrompt = remember(appSettings.claudePrompt) { dev.arc.ep133.features.ClaudePrompt.decode(appSettings.claudePrompt) }
        val savedPrompts = remember(appSettings.claudePrompts) { dev.arc.ep133.features.SavedPrompt.decodeAll(appSettings.claudePrompts) }

        fun selectTab(t: Tab) {
            if (t == tab) return
            // Leaving a tab does what its Done key used to.
            when (tab) {
                Tab.LIVE -> {
                    // SAMPLE goes with Live (closing its sound, below, would end it too).
                    controller.exitSample()
                    controller.closeMirror()
                    controller.stopPlayback()
                    forceOneGroup = false
                    toolsOpen = false
                    liveEdit = false
                    padSheet = null
                    tempoSheet = false
                    projectSheet = false
                    patternSheet = false
                    fxSheet = false
                    controller.dismissBeat()
                    punchOff()
                    controller.setPatternErase(false)
                }
                Tab.DEVICE -> {
                    padsFor = null
                    controller.stopPlayback()
                }
                else -> {}
            }
            tab = t
            if (t == Tab.DEVICE) controller.refreshBrowser()
        }

        /** Opens the tour on Live, from the progress kept so far. */
        fun openTour() {
            val st = controller.settings.value
            selectTab(Tab.LIVE)
            forceOneGroup = true
            coach = false
            tourSession = Tour.open(Tour.decode(st.tourSteps), st.guideSeen, st.tourDone, controller.state.value.backups.size)
        }

        LaunchedEffect(state.libraryChecked) {
            if (!state.libraryChecked || firstRunChecked) return@LaunchedEffect
            firstRunChecked = true
            // Kept with the settings (and so in Documents/arc); "coach_seen" is where it was before.
            if (getPreferences(MODE_PRIVATE).getBoolean("coach_seen", false) && !controller.settings.value.guideSeen) controller.setGuideSeen()
            val st = controller.settings.value
            when (Tour.firstRun(st.guideSeen, st.tourDone, st.tourSteps, controller.state.value.backups.size, demo = false)) {
                FirstRun.TOUR -> openTour()
                FirstRun.COACH -> coach = true
                FirstRun.NONE -> {}
            }
        }

        // Keep the screen on while the progress sheet or the live mirror is open.
        val view = LocalView.current
        val keepOn = state.task != null || (live && appSettings.keepScreenOn)
        DisposableEffect(keepOn) {
            view.keepScreenOn = keepOn
            onDispose { view.keepScreenOn = false }
        }
        DisposableEffect(live) {
            unbufferedTouch(view, live)
            onDispose { unbufferedTouch(view, false) }
        }
        // The mirror (re)starts when it opens and whenever a device is (re)connected or
        // goes away; without one it shows the last read.
        val ready = state.device != null
        // EDIT writes to the device, or offline changes pads in arc only: it ends when the device
        // comes or goes, so no pad sheet stays open on the other side (not on a recreation).
        var editReady by rememberSaveable { mutableStateOf(ready) }
        LaunchedEffect(ready) {
            if (ready != editReady) {
                editReady = ready
                liveEdit = false
                padSheet = null
            }
        }
        // Only while the app is in front: in the background nothing listens or redraws.
        val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
        LaunchedEffect(live, ready) {
            if (live) {
                lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
                    controller.openMirror()
                    try {
                        kotlinx.coroutines.awaitCancellation()
                    } finally {
                        // A recreation (dark mode, language) keeps the mirror; the new activity takes it over.
                        if (!isChangingConfigurations) {
                            controller.pauseMirror(background = !lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED))
                        }
                    }
                }
            }
        }

        // Live's sound output stays open while Live is in front, so a press doesn't wait for one.
        LaunchedEffect(live) {
            if (live) {
                lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
                    controller.openLiveAudio()
                    try {
                        kotlinx.coroutines.awaitCancellation()
                    } finally {
                        // Nor does it cut the notes still sounding. Stopped (below STARTED), arc left the screen
                        // rather than Live: a take it stops says so when it arrives.
                        if (!isChangingConfigurations) {
                            controller.closeLiveAudio(background = !lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED))
                        }
                    }
                }
            }
        }

        val detail = state.backups.firstOrNull { it.id == detailId }
        val restore = state.backups.firstOrNull { it.id == restoreId }
        // Keep showing the last record while a sheet animates out.
        val shownDetail = remember { mutableStateOf<BackupRecord?>(null) }.apply { if (detail != null) value = detail }.value
        val shownRestore = remember { mutableStateOf<BackupRecord?>(null) }.apply { if (restore != null) value = restore }.value

        fun closeDetail(save: Boolean) {
            val b = detail
            if (save && b != null) controller.saveEdits(b, titleField, notesField)
            detailId = null
        }

        val contentsBackup = state.backups.firstOrNull { it.id == contentsId }
        // After a recreation (or process death) the opened backup has to be read again.
        LaunchedEffect(contentsBackup?.id) { contentsBackup?.let { controller.openContents(it) } }
        val playing by controller.player.playing.collectAsStateWithLifecycle()
        val rec by controller.rec.collectAsStateWithLifecycle()
        // Live's sound goes to Bluetooth: the top bar's Bluetooth key says it plays late (and the settings row).
        val liveWireless by controller.liveWireless.collectAsStateWithLifecycle()
        val takes by controller.takes.collectAsStateWithLifecycle()
        // TAKE in Live tools, and its badge on Live's display line while it records, on the page or in the top bar.
        val liveTake = dev.arc.ep133.ui.screens.TakeUi(rec, controller::toggleTake)
        // RECORD and PLAY on Live's display line: the pads played into a pattern that plays on the phone. A hold on
        // RECORD opens the pattern sheet; where the pattern is is read as the line draws, not collected.
        val pattern by controller.pattern.collectAsStateWithLifecycle()
        // SCENES: the pattern each group plays and the scene, for the S01 chip, the panel it opens, the group keys' numbers
        // and (SCENE CHANGE) the pattern sheet.
        val scene by controller.scene.collectAsStateWithLifecycle()
        // A beat card waiting on its sheet: pasted in Live tools, or shared to arc (which opens over Live).
        val beatImport by controller.beatImport.collectAsStateWithLifecycle()
        // A card shared to Claude, its reply awaited: Live tools' display asks for it.
        val claudeWaiting by controller.claudeWaiting.collectAsStateWithLifecycle()
        // Shared to arc from another app, or pasted: Live comes to the front, whatever was on.
        fun showLive() {
            debug = false
            settingsOpen = false
            guideOpen = false
            search = false
            comparePickFor = null
            compareIds = null
            contentsId = null
            padsFor = null
            detailId = null
            restoreId = null
            if (tab != Tab.LIVE) selectTab(Tab.LIVE)
        }
        LaunchedEffect(beatImport != null) {
            if (beatImport == null) return@LaunchedEffect
            // A card: its sheet opens over Live.
            showLive()
        }
        // A song shared to arc: Live tools open on the Claude page, on its REMAKE (MirrorScreen turns the page; the page
        // says when it has opened).
        val claudePage by controller.claudePage.collectAsStateWithLifecycle()
        val lookingUp by controller.lookingUp.collectAsStateWithLifecycle()
        LaunchedEffect(claudePage) {
            if (claudePage == null) return@LaunchedEffect
            showLive()
            toolsOpen = true
        }
        val liveTransport = remember(pattern, scene.switchTime) {
            dev.arc.ep133.ui.screens.TransportUi(
                phase = pattern.phase,
                recording = pattern.recording,
                countIn = pattern.countIn,
                timing = pattern.timing,
                switchTime = scene.switchTime,
                countInOn = pattern.countInOn,
                autoLength = pattern.autoLength,
                bars = pattern.bars,
                hasNotes = pattern.hasNotes,
                focusGroup = pattern.focusGroup,
                erase = pattern.erase,
                canUndo = pattern.canUndo,
                missing = pattern.missing,
                notePads = pattern.notePads,
                position = controller::patternPosition,
                onRecordDown = controller::patternRecordDown,
                onRecordUp = controller::patternRecordUp,
                onPlay = { recordHeld -> controller.patternPlay(recordHeld) },
                onSheet = { patternSheet = true },
                onErase = { on ->
                    // A pad tapped erases instead of opening its sheet: EDIT goes.
                    if (on) liveEdit = false
                    controller.setPatternErase(on)
                },
                onUndo = controller::undoPattern,
                onTiming = controller::setPatternTiming,
                onSwitchTime = controller::setSceneSwitch,
                onCountIn = controller::setPatternCountIn,
                onAutoLength = controller::setPatternAutoLength,
                onLength = controller::setPatternLength,
                onDouble = controller::doublePattern,
                onClear = controller::clearPattern,
                onErasePadDown = { pad, at -> controller.erasePadDown(pad, at) },
                onErasePadUp = { pad, at -> controller.erasePadUp(pad, at) },
                onEraseNoteDown = controller::eraseNoteDown,
                onEraseNoteUp = controller::eraseNoteUp,
            )
        }

        // Something sounds on the phone (the HEAR step's tick): collected only while the tour is open,
        // so Live's voices otherwise stay out of this screen's recompositions.
        var tourHeard by remember { mutableStateOf(false) }
        LaunchedEffect(tourSession != null) {
            if (tourSession == null) {
                tourHeard = false
                return@LaunchedEffect
            }
            controller.liveKeys.collect { tourHeard = it.isNotEmpty() }
        }

        // The tour reads the app as it is now; each change may tick its step.
        val mirrorState = state.mirror?.state
        val lastHit = mirrorState?.lastHit
        val tourSnap = TourSnapshot(
            backups = state.backups.size,
            canRestore = state.libraryLoaded && !state.folderPicked && state.backups.isEmpty(),
            midi = state.midiSupported,
            connected = state.connected && state.device != null,
            busy = state.busy,
            hitAt = lastHit?.pad?.let { mirrorState?.pads?.get(it)?.onAt },
            hitNamed = lastHit?.name != null,
            heard = tourHeard,
            toolsOpen = toolsOpen,
            guideOpen = guideOpen,
            onBackups = tab == Tab.BACKUPS,
        )
        LaunchedEffect(tourSession, tourSnap, appSettings.tourSteps, appSettings.guideSeen, appSettings.tourDone) {
            val s = tourSession ?: return@LaunchedEffect
            val st = controller.settings.value
            // Finished since it opened (a restore brought back a finished tour): it closes quietly.
            if (Tour.closes(s, st.guideSeen, st.tourDone)) {
                tourSession = null
                return@LaunchedEffect
            }
            // The same clock as the pads' lights (PadLight.onAt).
            val (p, next) = Tour.advance(Tour.decode(st.tourSteps), s, tourSnap, System.nanoTime())
            val text = Tour.encode(p)
            if (text != st.tourSteps) controller.setTourSteps(text)
            if (next != s) tourSession = next
        }
        val tourProgress = Tour.decode(appSettings.tourSteps)
        val tourUi = tourSession?.let { s ->
            val step = Tour.current(tourProgress, s, tourSnap)
            TourUi(
                step = step,
                resumed = s.resumed,
                resumeAt = Tour.resumeAt(tourProgress),
                midi = state.midiSupported,
                plugged = state.plugged,
                connected = tourSnap.connected,
                busy = state.busy,
                needsConnect = Tour.needsDevice(step) && state.device == null,
                canBackup = state.device != null && !state.busy,
                canPlay = lastHit?.pad != null && tourSnap.hitNamed,
                laterNote = Tour.laterNote(tourProgress, state.midiSupported),
                steps = Tour.stepsFor(s, state.midiSupported),
                offline = s.offline,
                deviceHere = s.offline && tourSnap.connected,
            )
        }
        // In what an offline step pointed at (Live tools, the guide, the section list): the tour
        // steps aside, and its next card shows once that closes.
        val tourAway = menuOpen || guideOpen || toolsOpen
        // Back up's step took the user to Backups: its Done goes back to Live, where Done's tags are.
        var tourOnBackups by rememberSaveable { mutableStateOf(false) }
        // Each step on the section it is about, as it comes up (not while the tour has stepped aside):
        // Back up's key is on Backups, the pads on Live, one group at a time. The offline run's Done
        // stays where the user is.
        LaunchedEffect(tourUi?.step, tourAway) {
            if (tourAway) return@LaunchedEffect
            val ui = tourUi
            when (ui?.step) {
                null -> tourOnBackups = false
                TourStep.BACKUP -> if (tab != Tab.BACKUPS) {
                    selectTab(Tab.BACKUPS)
                    tourOnBackups = true
                }
                TourStep.PAD, TourStep.HEAR -> if (tab != Tab.LIVE) {
                    selectTab(Tab.LIVE)
                    forceOneGroup = true
                }
                TourStep.DONE -> {
                    if (tourOnBackups && !ui.offline && tab == Tab.BACKUPS) {
                        selectTab(Tab.LIVE)
                        forceOneGroup = true
                    }
                    tourOnBackups = false
                }
                else -> {}
            }
        }
        fun closeTour() {
            tourSession = null
        }
        val tourActions = TourActions(
            onStart = { tourSession = tourSession?.let(Tour::welcome) },
            onOffline = { tourSession = tourSession?.let(Tour::goOffline) },
            onNotNow = {
                controller.finishTour()
                closeTour()
            },
            onSkip = {
                val s = tourSession
                val step = tourUi?.step
                if (s != null && step != null) {
                    val p = Tour.decode(controller.settings.value.tourSteps)
                    // A Connect ticked during this run is passed with Next, not skipped.
                    if (step == TourStep.CONNECT && TourStep.CONNECT in p.done) {
                        tourSession = Tour.ackConnect(s)
                    } else {
                        controller.setTourSteps(Tour.encode(Tour.skip(p, step)))
                    }
                }
            },
            onNext = { tourSession = tourSession?.let(Tour::ackConnect) },
            onConnect = controller::connectIfNeeded,
            onRestore = { folderLauncher.launch(dev.arc.ep133.data.ExternalLibrary.INITIAL_FOLDER) },
            onBackup = { withNotifications { controller.backup() } },
            onPlay = { lastHit?.pad?.let { controller.playPad(it, hold = false) } },
            onDone = {
                controller.finishTour()
                closeTour()
            },
            onOpen = {
                when (tourUi?.step) {
                    TourStep.TOOLS -> {
                        selectTab(Tab.LIVE)
                        toolsOpen = true
                    }
                    TourStep.GUIDE -> guideOpen = true
                    TourStep.SECTIONS -> selectTab(Tab.BACKUPS)
                    else -> {}
                }
            },
            onTryPads = {
                tourSession = tourSession?.let(Tour::goDevice)
                // The pads are on Live, one group at a time as when the tour opened.
                selectTab(Tab.LIVE)
                forceOneGroup = true
            },
        )
        val compareA = compareIds?.substringBefore('|')?.let { id -> state.backups.firstOrNull { it.id == id } }
        val compareB = compareIds?.substringAfter('|')?.let { id -> state.backups.firstOrNull { it.id == id } }
        // Also runs again after a recreation, when the result is gone.
        LaunchedEffect(compareA?.id, compareB?.id) {
            if (compareA != null && compareB != null) controller.compareBackups(compareA, compareB)
        }

        val onTabs = !debug && !settingsOpen && (compareA == null || compareB == null) && contentsBackup == null && !search
        // Live's view of the device and of KEYS, for its screen and (on a phone on its side) the top bar.
        val mirror = state.mirror ?: if (!ready) {
            dev.arc.ep133.controller.MirrorUi(loading = false, error = dev.arc.ep133.text.MirrorText.NOT_CONNECTED)
        } else {
            null
        }
        val keys = dev.arc.ep133.ui.screens.KeysUi(
            // The tour points at the pads: KEYS waits until it is over.
            on = appSettings.liveKeys && tourSession == null,
            root = appSettings.keysRoot,
            scale = appSettings.keysScale,
            octave = appSettings.keysOctave,
            names = appSettings.keysNames,
            showNames = appSettings.keysShowNames,
            pianoWhites = appSettings.pianoWhites,
            viewWide = appSettings.keysViewWide,
            viewTall = appSettings.keysViewTall,
            pad = state.keysPad,
            padName = state.keysPad?.let(controller::mirrorName),
        )
        // Live's function keys: PROJECT steps through the projects, KEYS is the mode, TEMPO the phone's click.
        val metronome by controller.metronome.collectAsStateWithLifecycle()
        val sample by controller.sample.collectAsStateWithLifecycle()
        val lastTake by controller.sampleLastTake.collectAsStateWithLifecycle()
        // SAMPLE's take before KEEP: dismissed, it is discarded (the toast offers UNDO).
        val review by controller.sampleReview.collectAsStateWithLifecycle()
        // FX: the project's effect, sends, output compressor and sidechain, for the FX key and sheet.
        val fx by controller.fx.collectAsStateWithLifecycle()
        // The punch-ins held while FX is, in the order pressed: lit on the pads and named on the display line.
        val punches by controller.punches.collectAsStateWithLifecycle()
        // ARP / RPT and LATCH on the pads' plate: the notes held arpeggiate (KEYS) or repeat (PADS) at TIMING's interval.
        val arp by controller.arp.collectAsStateWithLifecycle()
        val liveArp = remember(arp) {
            dev.arc.ep133.ui.screens.LiveArp(
                ui = arp,
                onOn = controller::setArpOn,
                onLatch = controller::setArpLatch,
                onNotePressure = controller::notePressure,
                onPadPressure = controller::padPressure,
            )
        }
        // STEP: the STEP chip on the stopped display line unrolls the panel over the function keys, where − / + step
        // through the pattern, RECORD held puts pads on the step, VEL and LEN set it, NUDGE and CORRECT; CORRECT stays lit
        // on the line while the pattern plays, a pad held correcting its notes as they pass.
        val step by controller.step.collectAsStateWithLifecycle()
        val liveStep = remember(step, appSettings.keysNames) {
            dev.arc.ep133.ui.screens.LiveStep(
                ui = step,
                pickedWord = step.picked?.let { dev.arc.ep133.controller.stepWord(it, controller.mirrorName(it.pad), appSettings.keysNames) },
                onOpen = { group ->
                    // The pads place, pick and sound in the panel: EDIT goes.
                    liveEdit = false
                    controller.setStepOpen(true, group)
                },
                onClose = { controller.setStepOpen(false) },
                onGroup = controller::setStepGroup,
                onRecordDown = controller::stepRecordDown,
                onRecordUp = controller::stepRecordUp,
                onPlay = controller::stepPlay,
                onPadDown = { pad, at, pressure -> controller.stepPadDown(pad, at, pressure) },
                onPadUp = { pad, at -> controller.stepPadUp(pad, at) },
                onNoteDown = { note, at, pressure -> controller.stepNoteDown(note, at, pressure) },
                onNoteUp = { note, at -> controller.stepNoteUp(note, at) },
                onPadPick = controller::stepPadPick,
                onNotePick = controller::stepNotePick,
                onMinus = controller::stepMinus,
                onPlus = controller::stepPlus,
                onJump = controller::stepJump,
                onPage = controller::stepPage,
                onVelocity = controller::setStepVelocity,
                onGate = controller::setStepGate,
                onKnobEnd = controller::stepKnobEnd,
                onNudge = controller::setStepNudge,
                onCorrect = controller::setStepCorrect,
                onCorrectPadDown = { pad, at -> controller.correctPadDown(pad, at) },
                onCorrectPadUp = { pad, at -> controller.correctPadUp(pad, at) },
                onCorrectNoteDown = controller::correctNoteDown,
                onCorrectNoteUp = controller::correctNoteUp,
            )
        }
        // SCENES: the S01 chip beside STEP's (the scene's readout while the pattern plays) unrolls the panel over the function
        // keys, where the groups' patterns and the scenes are picked (a pick waits for its bar or pattern end while it plays),
        // COMMIT, CLR / DEL held, CHANGE, and COPY and PASTE of a pattern, a bar or a pad's notes. The panel stays open while it plays.
        // PRACTICE: its panel on Live while one is on (from Claude's page, or the beat card sheet's IMPORT AND PRACTISE).
        val practiceState by controller.practice.collectAsStateWithLifecycle()
        val livePractice = practiceState?.let { pu ->
            remember(pu, pattern.phase) {
                dev.arc.ep133.ui.screens.LivePractice(
                    ui = pu,
                    frame = controller::practiceFrame,
                    running = pattern.phase == dev.arc.ep133.features.TransportPhase.PLAYING || pattern.phase == dev.arc.ep133.features.TransportPhase.COUNT_IN,
                    onPlay = controller::practicePlay,
                    onStop = controller::practiceStop,
                    onClose = controller::endPractice,
                    onChange = controller::changePractice,
                    onStep = controller::lessonStep,
                    onCopy = { controller.practiceReport()?.let { copyText(dev.arc.ep133.text.PracticeText.REPORT_SUBJECT, it) } },
                )
            }
        }
        val liveScene = remember(scene, pattern.phase) {
            dev.arc.ep133.ui.screens.LiveScene(
                ui = scene,
                running = pattern.phase == dev.arc.ep133.features.TransportPhase.PLAYING || pattern.phase == dev.arc.ep133.features.TransportPhase.COUNT_IN,
                onOpen = { group ->
                    // The pads stay the player's, so EDIT goes: a tap on one gives it another sound, not a pattern.
                    liveEdit = false
                    controller.setSceneOpen(true, group)
                },
                onClose = { controller.setSceneOpen(false) },
                onGroup = controller::setSceneGroup,
                onPlay = { controller.patternPlay(false) },
                onScene = controller::sceneStep,
                onPatternStep = controller::scenePatternStep,
                onPatternPick = controller::scenePatternPick,
                onNextFree = controller::scenePatternNextFree,
                onGrid = controller::sceneGrid,
                onCommit = controller::sceneCommit,
                onErase = controller::sceneEraseHold,
                onSwitch = controller::setSceneSwitch,
                onClipMode = controller::setClipMode,
                onBar = controller::setClipBar,
                onCopy = controller::clipCopy,
                onPaste = controller::clipPaste,
                onChainOn = controller::chainOn,
                onChainAdd = controller::chainAdd,
                onChainMore = controller::chainCyclePasses,
                onChainFewer = controller::chainFewerPasses,
                onChainRemove = controller::chainRemove,
                chainProgress = controller::chainProgress,
            )
        }
        val functions = dev.arc.ep133.ui.screens.FunctionKeysUi(
            // SOUND held: the sheet of the pad played last (its tap is EDIT, below).
            onPadSound = {
                val pad = state.keysPad
                if (pad == null) controller.toast(dev.arc.ep133.text.MirrorText.PLAY_A_PAD) else controller.editTarget(pad)?.let { padSheet = pad to it }
            },
            project = dev.arc.ep133.ui.screens.projectKeyOf(mirror, state.busy),
            onProject = controller::stepProject,
            onPickProject = { projectSheet = true },
            onSelectProject = controller::selectProject,
            clickOn = metronome.on,
            bpm = metronome.bpm,
            beats = controller.beats,
            onClick = controller::setClick,
            onTempo = { tempoSheet = true },
            fx = fx.type,
            onFx = { fxSheet = true },
            onFxHold = { down -> if (down) punchMode = true else punchOff() },
            fxHeld = punchMode,
        )
        // The SAMPLE panel in the function keys' place: a swipe on Live's pads opens it and SAMPLE mode (asking for
        // the mic first where the input needs it), a swipe back or Back leaves it; the pads record while
        // it is open. The mic key in the top bar works the mode, and the panel follows.
        val sampleUi = dev.arc.ep133.ui.screens.SampleUi(
            state = sample,
            level = controller::sampleLevel,
            clip = controller::sampleClip,
            lastTake = lastTake,
            // A sheet over Live keeps Back: the SAMPLE panel's would otherwise take it first.
            sheetOpen = review != null || padSheet != null || tempoSheet || projectSheet || patternSheet || fxSheet || beatImport != null || fontLicence || padsFor != null ||
                detail != null || restore != null || comparePickFor != null || state.task != null,
            onOpen = {
                if (!sample.on) {
                    // The pads record in the mode: EDIT and the sheets over them go.
                    liveEdit = false
                    padSheet = null
                    tempoSheet = false
                    patternSheet = false
                    fxSheet = false
                    enterSample()
                }
            },
            onClose = { controller.exitSample() },
            onStop = controller::stopSample,
            onSource = { step -> stepSampleSource(step, sample) },
            onStereo = { stereo -> controller.setSampleInput(sample.input.copy(stereo = stereo)) },
            onGain = controller::setSampleGain,
            onThreshold = controller::setSampleThreshold,
            onBars = controller::setSampleBars,
            // PTN, after 16 BARS while the project has notes: a take the pattern's length.
            hasPattern = pattern.anyNotes,
            pattern = sample.pattern,
            onPattern = controller::setSamplePattern,
            onLatch = controller::setSampleLatch,
            onPadDown = { pad, at, unsure -> controller.samplePadDown(pad, at, unsure) },
            onPadUp = controller::samplePadUp,
            onPadKept = controller::samplePadKept,
            onPadCut = controller::samplePadCut,
            onLatchPad = { pad -> controller.latchSample(pad) },
        )
        // The piano's notes while it shows, so the bar's display line can name a device note past its ends.
        var pianoRange by remember { mutableStateOf<IntRange?>(null) }
        // How far Live's SAMPLE panel has cross-faded its header in, while Live shows: the bar's line follows it.
        var sampleHeader by remember { mutableStateOf<(() -> Float)?>(null) }
        val liveBar = tab == Tab.LIVE && dev.arc.ep133.ui.screens.liveInBar(dev.arc.ep133.ui.components.LocalArcWindow.current)
        // Live's mic key in the top bar, while Live has a mirror or offline pads: lit while SAMPLE's panel is open. A
        // tap opens it as a swipe does (from KEYS, Live goes to PADS for it in the same tap), or closes it, with a tick.
        val feel = androidx.compose.ui.platform.LocalHapticFeedback.current
        val sampleKey = if (tab == Tab.LIVE && mirror != null) {
            val panelOpen = sample.on && !appSettings.liveKeys
            dev.arc.ep133.ui.components.SampleKey(panelOpen) {
                if (appSettings.haptics) feel.performHapticFeedback(androidx.compose.ui.hapticfeedback.HapticFeedbackType.SegmentTick)
                if (panelOpen) {
                    controller.exitSample()
                } else {
                    if (appSettings.liveKeys) controller.setLiveKeys(false)
                    sampleUi.onOpen()
                }
            }
        } else {
            null
        }
        // Live's Bluetooth key in the top bar, while the sound goes to Bluetooth: a tap toasts the sentence it reads.
        val lateKey = remember(controller) { dev.arc.ep133.ui.components.LateKey { controller.toast(it) } }.takeIf { tab == Tab.LIVE && liveWireless }
        Box(Modifier.fillMaxSize()) {
            if (debug) {
                val latency by controller.latency.collectAsStateWithLifecycle()
                DebugScreen(
                    controller.trafficLog, ::shareLog, ::saveLog, ::copyLog,
                    latency = dev.arc.ep133.ui.screens.LatencyUi(
                        state = latency,
                        engine = appSettings.liveEngine,
                        onEngine = controller::setLiveEngine,
                        onReset = controller::resetLatency,
                        open = latencyOpen,
                        onOpen = { latencyOpen = it },
                    ),
                ) { debug = false }
            } else if (settingsOpen) {
                val uri = androidx.compose.ui.platform.LocalUriHandler.current
                SettingsScreen(
                    settings = appSettings,
                    state = state,
                    padOrder = controller.padOrder(),
                    version = BuildConfigCompat.versionName(this@MainActivity),
                    onTheme = controller::setTheme,
                    onSkin = controller::setSkin,
                    onAutoConnect = controller::setAutoConnect,
                    onKeepScreenOn = controller::setKeepScreenOn,
                    pruneCount = controller::pruneCount,
                    onKeepLast = { controller.setKeepLast(it) },
                    onPadOrder = controller::setPadOrder,
                    onForgetNames = controller::forgetLearned,
                    padSoundsSize = controller::padSoundsSize,
                    onClearPadSounds = { controller.clearPadSounds() },
                    onGetFactory = { kit -> controller.getFactorySounds(kit) },
                    onFactoryKit = controller::setFactoryKit,
                    onNoteNames = controller::setKeysNames,
                    onShowNames = controller::setKeysShowNames,
                    onPianoWhites = controller::setPianoWhites,
                    onHaptics = controller::setHaptics,
                    onBackgroundPlay = controller::setBackgroundPlay,
                    onMakeUpDelay = controller::setMakeUpDelay,
                    wireless = liveWireless,
                    latency = controller.outputLatencyMs,
                    onReviewSamples = controller::setReviewSamples,
                    onTryAgain = {
                        controller.restartTour()
                        settingsOpen = false
                        openTour()
                    },
                    onShowGuide = {
                        settingsOpen = false
                        coach = true
                    },
                    onRestoreFolder = { folderLauncher.launch(dev.arc.ep133.data.ExternalLibrary.INITIAL_FOLDER) },
                    // No browser installed: nothing to open.
                    onSource = { runCatching { uri.openUri(dev.arc.ep133.text.SettingsText.SOURCE_URL) } },
                    onFontLicence = { fontLicence = true },
                    onDebug = { debug = true },
                    onBack = { settingsOpen = false },
                )
                val licenceText = remember { runCatching { assets.open("OFL-Manrope.txt").bufferedReader().use { it.readText() } }.getOrDefault("") }
                ArcSheet(visible = fontLicence, onDismiss = { fontLicence = false }) {
                    androidx.compose.material3.Text(
                        licenceText,
                        style = dev.arc.ep133.ui.theme.ArcType.tiny,
                        color = dev.arc.ep133.ui.theme.LocalArcColors.current.graphite,
                    )
                    dev.arc.ep133.ui.components.ArcKey(Strings.DONE, { fontLicence = false }, Modifier.fillMaxWidth(), style = dev.arc.ep133.ui.components.KeyStyle.Quiet)
                }
            } else if (compareA != null && compareB != null) {
                val (old, new) = if (compareB.createdAt < compareA.createdAt) compareB to compareA else compareA to compareB
                CompareScreen(
                    old = old,
                    new = new,
                    compare = state.pakCompare?.takeIf { it.oldId == old.id && it.newId == new.id },
                    fmtDay = controller::fmtDay,
                    onBack = {
                        compareIds = null
                        controller.closeCompare()
                    },
                    onCopy = { fromTo, done ->
                        done.result?.let {
                            copyForClaude(ShareText.compare(Arc.APP_VERSION, fromTo, it, done.oldNames, done.newNames, controller.padOrder()))
                        }
                    },
                )
            } else if (contentsBackup != null) {
                ContentsScreen(
                    b = contentsBackup,
                    contents = state.contents?.takeIf { it.backupId == contentsBackup.id },
                    playing = playing,
                    onPlay = { controller.playBackupSound(it) },
                    onStop = controller::stopPlayback,
                    onShareWav = { shareWav(contentsBackup, it) },
                    onSaveWav = { saveWav(contentsBackup, it) },
                    onShareProject = { shareProject(contentsBackup, it) },
                    onSaveProject = { saveProject(contentsBackup, it) },
                    onBack = {
                        contentsId = null
                        padsFor = null
                        controller.closeContents()
                    },
                    onPads = { n -> padsFor = "backup:${contentsBackup.id}:$n" },
                    onCopy = {
                        state.contents?.takeIf { it.backupId == contentsBackup.id }?.pak?.let { pak ->
                            val names = pak.sounds.values.associate { it.slot to it.name }
                            copyForClaude(ShareText.sounds(Arc.APP_VERSION, names, ShareText.fromBackup(contentsBackup.title)))
                        }
                    },
                )
                val pak = state.contents?.takeIf { it.backupId == contentsBackup.id }?.pak
                val padsProject = padsFor?.takeIf { it.startsWith("backup:${contentsBackup.id}:") }?.substringAfterLast(':')?.toIntOrNull()
                val tar = padsProject?.let { pak?.projects?.get(it) }
                val groups = remember(tar) { tar?.let { dev.arc.ep133.features.ProjectPads.read(it) } }
                val lastPads = remember { mutableStateOf<Pair<Int, List<dev.arc.ep133.features.PadGroup>>?>(null) }
                    .apply { if (padsProject != null && groups != null) value = padsProject to groups }.value
                val playingPrefix = "backup:${contentsBackup.id}:"
                ArcSheet(visible = groups != null, onDismiss = { padsFor = null }) {
                    lastPads?.let { (n, g) ->
                        PadsSheetContent(
                            title = FeatureText.padsTitle(n),
                            groups = g,
                            nameOf = { slot -> pak?.sounds?.get(slot)?.name },
                            playingSlot = playing?.takeIf { it.startsWith(playingPrefix) }?.removePrefix(playingPrefix)?.toIntOrNull(),
                            onPad = { slot ->
                                if (playing == playingPrefix + slot) controller.stopPlayback() else controller.playBackupSound(slot)
                            },
                            onDone = { padsFor = null },
                            onCopy = {
                                val names = pak?.sounds?.values?.associate { it.slot to it.name } ?: emptyMap()
                                copyForClaude(
                                    ShareText.kit(Arc.APP_VERSION, n, g, names, controller.padOrder(), ShareText.fromBackup(contentsBackup.title)),
                                )
                            },
                        )
                    }
                }
            } else if (search) {
                SearchScreen(
                    search = state.search,
                    fmtDay = controller::fmtDay,
                    onQuery = controller::setSearch,
                    onOpen = { b -> contentsId = b.id },
                    onBack = { search = false },
                )
            } else TourHost(
                tour = tourUi,
                actions = tourActions,
                // Back pauses the tour (it comes back as Welcome back); on the first card it means Not now.
                onBack = { if (tourUi?.step == TourStep.WELCOME) tourActions.onNotNow() else closeTour() },
                coach = coach,
                onCardLow = { tourCardLow = it },
                away = tourAway,
                onCoachDismiss = {
                    coach = false
                    // Seen once it has been closed (also kept in Documents/arc). Opened while the
                    // tour stepped aside, the tour's end says so: seen now, it would close the tour.
                    if (!controller.settings.value.guideSeen && tourSession == null) controller.setGuideSeen()
                },
            ) {
                ArcShell(
                    tab = tab,
                    onTab = { selectTab(it) },
                    connected = state.connected,
                    canConnect = state.midiSupported && !state.busy,
                    onConnect = { controller.connect() },
                    // Connected, connect() lets go of the session: held for a second, the connection key's tap only toasts that.
                    onDisconnect = { controller.connect() },
                    onHint = { controller.toast(it) },
                    haptics = appSettings.haptics,
                    onDebug = { debug = true },
                    onSettings = { settingsOpen = true },
                    onHelp = { coach = true },
                    guideOpen = guideOpen,
                    onGuide = { guideOpen = it },
                    guide = { GuideScreen(onBack = { guideOpen = false }) },
                    // On a phone on its side, Live's display line rides in the top bar.
                    middle = if (liveBar) ({ dev.arc.ep133.ui.screens.LivePill(mirror, keys, transport = liveTransport, take = liveTake, pianoRange = pianoRange, editing = liveEdit, voices = controller.liveKeys, sample = sampleUi, punch = punches, arp = arp.line, header = sampleHeader, step = liveStep, scene = liveScene, sceneOpens = (appSettings.liveOneGroup || forceOneGroup) && !keys.on) }) else null,
                    sample = sampleKey,
                    late = lateKey,
                    onMenuOpen = { menuOpen = it },
                ) {
                    // Back from another section returns to Live, the home section, first.
                    BackHandler(enabled = tab != Tab.LIVE) { selectTab(Tab.LIVE) }
                    when (tab) {
                        Tab.LIVE -> MirrorScreen(
                            mirror = mirror,
                            nameOf = controller::mirrorName,
                            onGetFactory = if (dev.arc.ep133.features.FactorySounds.inLibrary(state.backups) == null) ({ controller.getFactorySounds() }) else null,
                            // Two or more kits saved: the factory line switches among them.
                            factoryKit = dev.arc.ep133.controller.activeKitOf(appSettings.factoryKit, state.backups)
                                .takeIf { dev.arc.ep133.controller.kitsSaved(state.backups) },
                            factoryKits = dev.arc.ep133.controller.savedKits(state.backups),
                            onFactoryKit = controller::setFactoryKit,
                            offlinePads = state.offlinePads,
                            onResetPads = { controller.resetOfflinePads() },
                            onPad = { pad, hold, unsure, pressedAt -> controller.playPad(pad, hold, unsure, pressedAt) },
                            onPadKept = { pad -> controller.keepPad(pad) },
                            onPadUp = controller::releasePad,
                            onPadCut = controller::cutPad,
                            keys = keys,
                            keysActions = remember(controller) {
                                dev.arc.ep133.ui.screens.KeysActions(
                                    // The keys play notes, not pads to record into: SAMPLE closes for them.
                                    onMode = { on ->
                                        if (on) controller.exitSample()
                                        controller.setLiveKeys(on)
                                    },
                                    onRoot = controller::setKeysRoot,
                                    onScale = controller::setKeysScale,
                                    onOctave = controller::setKeysOctave,
                                    onNote = { note, hold, pressedAt -> controller.playNote(note, hold, pressedAt) },
                                    onNoteUp = controller::releaseNote,
                                    onSelect = controller::selectKeysPad,
                                    onView = controller::setKeysView,
                                    onSheet = { keysSheet = it },
                                )
                            },
                            // Everything sounding, for the rings (several pads or notes for a chord):
                            // collected inside Live, so a voice starting doesn't recompose the whole app.
                            voices = controller.liveKeys,
                            haptics = appSettings.haptics,
                            oneGroup = appSettings.liveOneGroup || forceOneGroup,
                            onOneGroup = controller::setLiveOneGroup,
                            toolsOpen = toolsOpen,
                            onToolsOpen = { toolsOpen = it },
                            openClaude = claudePage,
                            follow = appSettings.liveFollow,
                            onFollow = controller::setLiveFollow,
                            onPianoRange = { pianoRange = it },
                            transport = liveTransport,
                            take = liveTake,
                            takes = dev.arc.ep133.ui.screens.TakesUi(
                                list = takes,
                                playing = playing,
                                keyOf = controller::takeKey,
                                fmtWhen = controller::fmtDateTime,
                                connected = state.device != null,
                                onPlay = { controller.playTake(it) },
                                onStop = controller::stopPlayback,
                                onShare = ::shareTake,
                                onDuplicate = { controller.duplicateTake(it) },
                                trimKeyOf = controller::takeTrimKey,
                                onTrimPlay = { t, from, to -> controller.playTakeTrim(t, from, to) },
                                onSetTrim = { t, trim -> controller.setTakeTrim(t, trim) },
                                loadSound = controller::takeSound,
                                onSave = ::saveTake,
                                onToDevice = {
                                    controller.takeToDevice(it)
                                    selectTab(Tab.DEVICE)
                                },
                                onDelete = { controller.deleteTake(it) },
                            ),
                            edit = dev.arc.ep133.ui.screens.EditUi(
                                on = liveEdit,
                                onEdit = { on ->
                                    // With the device there to write to, or offline a last read (or the factory sounds) to change in arc.
                                    if (on && !ready && mirror?.offline == null) {
                                        controller.toast(dev.arc.ep133.text.MirrorText.EDIT_OFFLINE)
                                    } else {
                                        // A tap on a pad gives it another sound: SAMPLE, STEP, SCENE, ERASE and CORRECT close for it.
                                        if (on) {
                                            controller.exitSample()
                                            controller.setStepOpen(false)
                                            controller.setSceneOpen(false)
                                            controller.setPatternErase(false)
                                            if (step.correct) controller.setStepCorrect(false)
                                        }
                                        liveEdit = on
                                    }
                                },
                                onPad = { pad -> controller.editTarget(pad)?.let { padSheet = pad to it } },
                            ),
                            functions = functions,
                            // FX held: the one-group pads play the punch-ins, straight to the effects (no voice, nothing recorded).
                            punch = dev.arc.ep133.ui.screens.PunchUi(
                                held = punches,
                                onDown = controller::punchDown,
                                onMove = controller::punchMove,
                                onUp = controller::punchUp,
                            ),
                            sample = sampleUi,
                            onSampleHeader = { sampleHeader = it },
                            arp = liveArp,
                            step = liveStep,
                            scene = liveScene,
                            practice = livePractice,
                            onSettings = { settingsOpen = true },
                            // CLAUDE in Live tools: the scene and the patterns of its groups, which the share keys name.
                            claude = dev.arc.ep133.ui.screens.ClaudeUi(
                                scene = scene.label,
                                numbers = scene.groups.map { it.number },
                                hasNotes = scene.groups.map { it.number in it.filled },
                                sounds = dev.arc.ep133.controller.soundSetOf(mirror, state.factoryNames)?.size ?: 0,
                                withSounds = appSettings.shareSounds,
                                onWithSounds = controller::setShareSounds,
                                chainSteps = scene.chain.chain.steps.size,
                                chainScenes = dev.arc.ep133.controller.chainSceneCount(scene.chain.chain.steps),
                                lights = scene.groups.map { it.lights },
                                prompt = claudePrompt,
                                kit = controller.shareKit(),
                                liveTempo = appSettings.liveTempo,
                                saved = savedPrompts,
                                onPrompt = controller::setClaudePrompt,
                                onShare = { pick, g -> sharePrompt(claudePrompt, pick, g, scene.label, scene.groups.getOrNull(g)?.number ?: 1) },
                                onCopy = { pick, g -> sharePrompt(claudePrompt, pick, g, scene.label, scene.groups.getOrNull(g)?.number ?: 1, copy = true) },
                                onPractice = controller::practisePick,
                                onSavePrompt = controller::saveClaudePrompt,
                                onDeletePrompt = controller::deleteClaudePrompt,
                                onPaste = { controller.receiveBeat(clipboardText()) },
                                clipboard = ::clipboardText,
                                onLookUp = controller::lookUpSong,
                                lookingUp = lookingUp,
                                open = claudePage,
                                onOpened = controller::claudePageShown,
                                onOpenFile = { cardFileLauncher.launch(arrayOf("text/plain", "text/markdown", "text/x-markdown", "application/octet-stream")) },
                                waiting = claudeWaiting,
                                onDismissWaiting = controller::stopWaitingForClaude,
                                onGetSkill = ::openSkill,
                            ),
                        )
                        Tab.DEVICE -> DeviceScreen(
                            state = state,
                            onRefresh = { controller.refreshBrowser() },
                            onSoundDetails = { controller.loadSoundDetails(it) },
                            onProjectSounds = { controller.loadProjectSounds(it) },
                            onAddSamples = { samplesLauncher.launch(arrayOf("audio/*", "application/zip", "application/octet-stream")) },
                            onPads = { n -> padsFor = "device:$n" },
                            playing = playing,
                            onPlay = { controller.playDeviceSound(it) },
                            onStop = controller::stopPlayback,
                        )
                        Tab.BACKUPS -> MainScreen(
                            state = state,
                            fmtDay = controller::fmtDay,
                            onBackup = { withNotifications { controller.backup() } },
                            onImport = { importLauncher.launch(arrayOf("*/*")) },
                            onOpen = { b ->
                                titleField = b.title
                                notesField = b.notes
                                detailId = b.id
                            },
                            onSearch = { search = true },
                            onRestoreFolder = { folderLauncher.launch(dev.arc.ep133.data.ExternalLibrary.INITIAL_FOLDER) },
                        )
                    }
                }
            }
            // The tab screens' sheets, over the frame (same condition as the branch above).
            if (onTabs) {
                if (tab == Tab.LIVE) {
                    val lastPadSheet = remember { mutableStateOf(padSheet) }.apply { if (padSheet != null) value = padSheet }.value
                    fun closePadSheet() {
                        padSheet = null
                        if (playing?.startsWith("device:") == true || playing?.startsWith("factory:") == true) controller.stopPlayback()
                    }
                    ArcSheet(visible = padSheet != null, onDismiss = { closePadSheet() }) {
                        lastPadSheet?.let { (pad, target) ->
                            // Offline: the last read's and the factory pack's lists, the pad changing in arc only.
                            val offline = mirror?.offlineSounds?.takeIf { !ready }
                            PadSheetContent(
                                pad = pad,
                                target = target,
                                sounds = if (offline != null) offline.device.orEmpty() else mirror?.sounds.orEmpty(),
                                playing = playing,
                                busy = state.busy && offline == null,
                                onPlay = { slot, source -> controller.playLiveSound(slot, source) },
                                onStop = controller::stopPlayback,
                                onPick = { slot, source ->
                                    closePadSheet()
                                    controller.assignPad(pad, target, slot, source)
                                },
                                onUpload = if (offline != null) null else ({
                                    closePadSheet()
                                    padUploadFor = pad to target
                                    padUploadLauncher.launch(arrayOf("audio/*", "application/octet-stream"))
                                }),
                                factory = offline?.factory,
                                unavailable = offline?.unavailable.orEmpty(),
                                padSource = offline?.let { controller.mirrorLocal(pad)?.source ?: it.base } ?: dev.arc.ep133.features.SoundSource.DEVICE,
                                offline = offline != null,
                                readSlot = offline?.let { controller.mirrorReadSlot(target) },
                                localName = offline?.let { controller.mirrorLocal(pad)?.name },
                                edit = padEdit?.takeIf { it.target == target },
                                onEdit = controller::adjustPad,
                                // The cap plays the pad as Live does, with its settings (a try, never a pattern's note).
                                onPadDown = { controller.playPad(pad, record = false) },
                                onPadUp = { controller.releasePad(pad) },
                                haptics = appSettings.haptics,
                            )
                        }
                    }
                    ArcSheet(visible = projectSheet, onDismiss = { projectSheet = false }) {
                        ProjectSheetContent(
                            choices = dev.arc.ep133.ui.screens.projectChoicesOf(mirror, state.busy),
                            onPick = controller::selectProject,
                            onDone = { projectSheet = false },
                        )
                    }
                    ArcSheet(visible = tempoSheet, onDismiss = { tempoSheet = false }) {
                        TempoSheetContent(
                            bpm = metronome.bpm,
                            deviceBpm = mirror?.state?.bpm,
                            on = metronome.on,
                            onOn = controller::setClick,
                            onBpm = controller::setTempo,
                            onTap = { controller.tapTempo(it) },
                            onDone = { tempoSheet = false },
                            // TIMING: the interval the arp steps at and recording snaps to, and the arp's settings.
                            timing = dev.arc.ep133.ui.screens.TimingUi(
                                timing = arp.timing,
                                arp = arp.settings,
                                onInterval = controller::setTimingInterval,
                                onSwing = controller::setTimingSwing,
                                onQuantize = controller::setTimingQuantize,
                                onOrder = controller::setArpOrder,
                                onOctaves = controller::setArpOctaves,
                                onGate = controller::setArpGate,
                                onLatch = controller::setArpLatch,
                                haptics = appSettings.haptics,
                            ),
                        )
                    }
                    // KEYS' sheet: a pick applies at once and it stays open; it goes with KEYS.
                    LaunchedEffect(keys.on) { if (!keys.on) keysSheet = null }
                    ArcSheet(
                        visible = keysSheet != null,
                        onDismiss = { keysSheet = null },
                        swipe = true,
                        // On a phone on its side, wide enough for two columns of scales.
                        widest = 720.dp,
                        title = dev.arc.ep133.text.MirrorText.KEYS_SHEET,
                    ) {
                        KeysSheetContent(
                            keys = keys,
                            actions = dev.arc.ep133.ui.screens.KeysActions(
                                onRoot = controller::setKeysRoot,
                                onScale = controller::setKeysScale,
                                onOctave = controller::setKeysOctave,
                            ),
                            onDone = { keysSheet = null },
                            part = keysSheet ?: dev.arc.ep133.ui.screens.KeysSheetPart.SCALE,
                            haptics = appSettings.haptics,
                        )
                    }
                    ArcSheet(visible = patternSheet, onDismiss = { patternSheet = false }) {
                        PatternSheetContent(liveTransport, onDone = { patternSheet = false })
                    }
                    // A beat card, read and planned into the project's patterns: IMPORT is one UNDO step. It keeps showing while it closes.
                    val lastBeat = remember { mutableStateOf(beatImport) }.apply { if (beatImport != null) value = beatImport }.value
                    // A preview started by PICK SOUND stops with the sheet, as the pad sheet's does.
                    fun closeBeatSheet() {
                        if (playing?.startsWith("device:") == true || playing?.startsWith("factory:") == true) controller.stopPlayback()
                        controller.dismissBeat()
                    }
                    ArcSheet(visible = beatImport != null, onDismiss = { closeBeatSheet() }) {
                        lastBeat?.let { b ->
                            BeatImportSheetContent(
                                ui = b,
                                onCancel = { closeBeatSheet() },
                                onImport = { tempo, soundPads, fx, shapePads, picked, setChain ->
                                    if (playing?.startsWith("device:") == true || playing?.startsWith("factory:") == true) controller.stopPlayback()
                                    controller.importBeat(tempo, soundPads, fx, shapePads, picked, setChain, appSettings.replaceScenes && b.replace != null)
                                },
                                replaceScenes = appSettings.replaceScenes,
                                onReplaceScenes = controller::setReplaceScenes,
                                onCopyProblems = ::copyProblems,
                                onPractise = controller::practiseImport,
                                // A synth row's play key: the sound made on the phone, before IMPORT makes it.
                                onPlaySynth = controller::playSynth,
                                // PICK SOUND lists the sounds the card's sound lines choose from, played as the pad sheet plays them.
                                player = dev.arc.ep133.ui.screens.PickPlayerUi(
                                    playing = playing,
                                    busy = state.busy && ready,
                                    onPlay = { slot, source -> controller.playLiveSound(slot, source) },
                                    onStop = controller::stopPlayback,
                                ),
                            )
                        }
                    }
                    ArcSheet(visible = fxSheet, onDismiss = { fxSheet = false }) {
                        FxSheetContent(
                            dev.arc.ep133.ui.screens.FxUi(
                                settings = fx,
                                // The tempo Live plays at: the EP-133's while it sends its clock, else the phone's.
                                bpm = dev.arc.ep133.controller.patternBpm(mirror?.state?.bpm, appSettings.liveTempo).toFloat(),
                                selected = state.keysPad,
                                nameOf = controller::mirrorName,
                                // An effect put on with no send anywhere: the group of the pad played last sends to it.
                                onType = { controller.setFxType(it, state.keysPad?.group) },
                                onXY = controller::setFxXY,
                                onSend = controller::setFxSend,
                                onComp = { on, x, y -> controller.setComp(on, x, y) },
                                onSidechainOn = controller::setSidechainOn,
                                onSidechainSource = controller::setSidechainSource,
                                onSidechainDest = controller::toggleSidechainDest,
                                onSidechainXY = controller::setSidechainXY,
                                haptics = appSettings.haptics,
                                // The cap plays the pad as Live does, through the effects (a try, never a pattern's note).
                                onPadDown = { controller.playPad(it, record = false) },
                                onPadUp = controller::releasePad,
                            ),
                            onDone = { fxSheet = false },
                        )
                    }
                    // SAMPLE's review sheet (its take collected above).
                    val lastReview = remember { mutableStateOf(review) }.apply { if (review != null) value = review }.value
                    ArcSheet(visible = review != null, onDismiss = { controller.discardSample() }) {
                        lastReview?.let { r ->
                            SampleReviewSheetContent(
                                review = r,
                                playing = playing == dev.arc.ep133.controller.REVIEW_KEY,
                                haptics = appSettings.haptics,
                                onTrim = controller::setReviewTrim,
                                onNormalize = controller::setReviewNormalize,
                                onTrimSilence = controller::setReviewTrimSilence,
                                onSlot = controller::stepReviewSlot,
                                onPlay = { controller.playReview() },
                                onStop = controller::stopReview,
                                onRetake = controller::retakeSample,
                                onKeep = controller::keepSample,
                                onDiscard = controller::discardSample,
                            )
                        }
                    }
                }
                if (tab == Tab.DEVICE) {
                    val draft = state.browser.draft
                    val lastDraft = remember { mutableStateOf(draft) }.apply { if (draft != null) value = draft }.value
                    // A new draft never opens straight into the trim view of an old one.
                    LaunchedEffect(draft == null) {
                        if (draft == null) {
                            trimIndex = null
                            if (controller.player.playing.value == TRIM_PLAY_KEY) controller.stopPlayback()
                        }
                    }
                    val devicePadsProject = padsFor?.takeIf { it.startsWith("device:") }?.removePrefix("device:")?.toIntOrNull()
                    val deviceGroups = devicePadsProject?.let { state.browser.projectPads[it] }
                    // A disconnect, refresh or process death drops the pads; forget the request then,
                    // or the sheet would pop up by itself when the project is read again. (The Pads
                    // key only shows once the pads are there, so a fresh tap never lands here.)
                    val devicePadsGone = devicePadsProject != null && deviceGroups == null
                    LaunchedEffect(devicePadsGone) { if (devicePadsGone) padsFor = null }
                    val lastDevicePads = remember { mutableStateOf<Pair<Int, List<dev.arc.ep133.features.PadGroup>>?>(null) }
                        .apply { if (devicePadsProject != null && deviceGroups != null) value = devicePadsProject to deviceGroups }.value
                    ArcSheet(visible = deviceGroups != null, onDismiss = { padsFor = null }) {
                        lastDevicePads?.let { (n, g) ->
                            val names = state.browser.contents?.sounds?.associate { it.slot to it.name } ?: emptyMap()
                            PadsSheetContent(
                                title = FeatureText.padsTitle(n),
                                groups = g,
                                nameOf = { names[it] },
                                playingSlot = null,
                                onPad = null,
                                onDone = { padsFor = null },
                                onCopy = {
                                    copyForClaude(ShareText.kit(Arc.APP_VERSION, n, g, names, controller.padOrder(), ShareText.FROM_DEVICE))
                                },
                            )
                        }
                    }
                    fun closeTrim() {
                        trimIndex = null
                        if (playing == TRIM_PLAY_KEY) controller.stopPlayback()
                    }
                    ArcSheet(
                        visible = draft != null,
                        onDismiss = {
                            if (trimIndex != null) closeTrim() else controller.dropDraft()
                        },
                    ) {
                        val trimming = trimIndex?.let { lastDraft?.getOrNull(it) }
                        if (trimming != null) {
                            TrimSheetContent(
                                item = trimming,
                                playing = playing,
                                onPlay = { pcm, ch, rate -> controller.playNow(TRIM_PLAY_KEY, pcm, ch, rate) },
                                onStop = controller::stopPlayback,
                                onDone = { range ->
                                    controller.setDraftTrim(trimIndex!!, range)
                                    closeTrim()
                                },
                                onCancel = { closeTrim() },
                            )
                        } else lastDraft?.let { d ->
                            UploadSheetContent(
                                draft = d,
                                occupied = state.browser.contents?.sounds?.associate { it.slot to it.name } ?: emptyMap(),
                                busy = state.busy,
                                onSlot = controller::setDraftSlot,
                                onUpload = { withNotifications { controller.uploadDraft() } },
                                onCancel = { controller.dropDraft() },
                                onTrim = { trimIndex = it },
                                padsTarget = controller.draftPadsTarget(d),
                                hasCard = state.browser.draftCard != null,
                                onToPad = controller::setDraftToPad,
                                onPads = controller::setDraftPads,
                            )
                        }
                    }
                }
                if (tab == Tab.BACKUPS) {
                    ArcSheet(visible = detail != null, onDismiss = { closeDetail(save = true) }) {
                        val b = shownDetail ?: return@ArcSheet
                        DetailSheetContent(
                            b = b,
                            title = titleField,
                            onTitle = { titleField = it },
                            notes = notesField,
                            onNotes = { notesField = it },
                            madeText = controller.fmtDateTime(b.createdAt),
                            canRestore = state.device != null && !state.busy,
                            connected = state.device != null,
                            onRestore = {
                                closeDetail(save = true)
                                restoreId = b.id
                            },
                            onShare = { sharePak(b) },
                            onSave = { savePak(b) },
                            onContents = {
                                closeDetail(save = true)
                                contentsId = b.id
                            },
                            onCompareBackups = if (state.backups.size >= 2) {
                                {
                                    closeDetail(save = true)
                                    comparePickFor = b.id
                                }
                            } else {
                                null
                            },
                            onUseAsFactory = if (dev.arc.ep133.features.FactorySounds.canUseAsFactory(b)) {
                                {
                                    closeDetail(save = true)
                                    controller.useAsFactory(b)
                                }
                            } else {
                                null
                            },
                            onDelete = { confirmDelete = true },
                            onDone = { closeDetail(save = true) },
                        )
                    }

                    val pickFor = state.backups.firstOrNull { it.id == comparePickFor }
                    val lastPickFor = remember { mutableStateOf<BackupRecord?>(null) }.apply { if (pickFor != null) value = pickFor }.value
                    ArcSheet(visible = pickFor != null, onDismiss = { comparePickFor = null }) {
                        lastPickFor?.let { a ->
                            ComparePickerContent(
                                others = state.backups.filter { it.id != a.id },
                                fmtDay = controller::fmtDay,
                                onPick = { other ->
                                    comparePickFor = null
                                    compareIds = a.id + "|" + other.id
                                },
                                onCancel = { comparePickFor = null },
                            )
                        }
                    }

                    fun closeRestore() {
                        restoreId = null
                        controller.clearDiff()
                    }
                    ArcSheet(visible = restore != null, onDismiss = { closeRestore() }) {
                        val b = shownRestore ?: return@ArcSheet
                        RestoreSheetContent(
                            b = b,
                            onRestore = { sel ->
                                closeRestore()
                                withNotifications { controller.restore(b, sel) }
                            },
                            onCancel = { closeRestore() },
                            diff = state.diff,
                            canCompare = state.device != null && !state.busy,
                            onCompare = { sel -> controller.compare(b, sel) },
                        )
                    }

                    if (confirmDelete && detail != null) {
                        DeleteDialog(
                            title = detail.title,
                            onConfirm = {
                                confirmDelete = false
                                lifecycleScope.launch {
                                    // Close (without saving edits) only once the delete worked.
                                    if (controller.delete(detail)) closeDetail(save = false)
                                }
                            },
                            onDismiss = { confirmDelete = false },
                        )
                    }
                }

                // Transfers can start from any tab (a restore or upload away from Backups).
                val task = state.task
                val lastTask = remember { mutableStateOf(task) }.apply { if (task != null) value = task }.value
                ArcSheet(visible = task != null, onDismiss = null, grip = false) {
                    lastTask?.let { ProgressSheetContent(it, onCancel = controller::cancelTask) }
                }
            }

            // The EP-133 connected with offline pad changes kept: write them or leave the device as it is.
            state.offlinePrompt?.let { p ->
                dev.arc.ep133.ui.screens.OfflinePadsDialog(p.changes, p.samples, onWrite = { controller.writeOfflinePads() }, onDiscard = { controller.discardOfflinePads() })
            }

            val toast = state.toast
            ArcToast(
                id = toast?.id,
                text = toast?.text.orEmpty(),
                error = toast?.error ?: false,
                onTimeout = controller::dismissToast,
                action = toast?.action,
                onAction = toast?.onAction,
                // While the tour shows, at the edge away from its card (and so clear of the control it rings).
                modifier = Modifier.align(if (tourSession != null && tourCardLow) Alignment.TopCenter else Alignment.BottomCenter),
            )
        }
    }
}

private const val KEY_PENDING_SAVE = "pending_save"
private const val KEY_PENDING_MIC = "pending_mic"

/** What SAMPLE asks the mic for ([MainActivity.withMicrophone]): to open the mode, or −/+ by the number after it. */
private const val MIC_ENTER = "enter"
private const val MIC_STEP = "step:"

/** The preference that says Android refused the mic for good, as an answer found it ([MainActivity.refusedForGood]). */
private const val PREF_MIC_REFUSED = "mic_refused"

/** A "no" to the mic sooner than this after asking came without a question shown: Android no longer asks. */
private const val MIC_AUTO_REFUSAL_MS = 300L
private const val COPY_LIMIT = 200_000

/** versionName without enabling the BuildConfig feature. */
object BuildConfigCompat {
    fun versionName(activity: ComponentActivity): String =
        runCatching { activity.packageManager.getPackageInfo(activity.packageName, 0).versionName }.getOrNull() ?: "?"
}
