// Port of app/src/main/kotlin/dev/arc/ep133/controller/ArcController.kt
// (+ the non-UI parts of app/src/main/kotlin/dev/arc/ep133/MainActivity.kt and ArcApp.kt,
//  reference/src/app.js)
//
// All app state (one UiState in a signal store) and every action, with the
// platform injected through Deps. createController(deps) builds it;
// controller.start() runs what ArcController's init block runs (library
// observing, startup maintenance, MIDI watching) plus the web's launch queue.
//
// Actions that are a Job on Android return a Promise here, resolved when the
// work is done (tests await them; the UI may ignore them).
//
// Web deltas, besides those in connection.ts, tasks.ts and mirror.ts:
// - Room Flows become Library.subscribe: every change reloads the list, the
//   names (for search) and the free space.
// - Search runs on every query, names or backups change; a generation token
//   keeps only the latest (collectLatest).
// - The library folder is opt-in (File System Access): reconcile at startup
//   only when its permission is already granted, else UiState.folderStatus is
//   'prompt' and [reconnectFolder] asks from a tap. After a folder is adopted
//   by [restoreFromFolder], the library is reconciled into it (Android's
//   Documents/arc already held every backup). [exportLibrary] is the
//   fallback for browsers that can't pick a folder.
// - Copy and folder messages use WebText (no Documents/arc on the web).
// - MainActivity's non-UI parts are here: VIEW intents (launchQueue),
//   save/share of paks, WAVs, projects and the log, keep-screen-on, the
//   mirror's lifecycle (live tab, device ready, tab visible) and the tab
//   side effects ([tabChanged]).
// - Playback needs a tap to wake the audio output: the play actions call
//   player.resumeInGesture() before their first await, so call them straight
//   from click handlers.
// - Live (main's Live KEYS delta): the mirror runs whenever Live is in front
//   and the tab visible, connected or not (offline it shows the last read);
//   Live's output (LiveAudioDeps) is open on the same terms; away from them
//   it is suspended, and let go after LIVE_AUDIO_KEEP_MS or when the page
//   goes (pagehide). Pads and keys play through live.ts. The first-run guide's flag is AppSettings.guideSeen
//   ([coach] keeps the old seen/markSeen shape for the UI).
// - Live's EDIT (an addition): [assignPad] writes a pad's sound at
//   once and offers UNDO on the toast ([toastWith] / [runToastAction]; the
//   closure stays here, the state only holds the word); [uploadForPad] goes
//   through the Device tab's upload sheet (draft + draftPad), then assigns.
//   Offline it changes the pad in arc only ([assignOffline], Reset with
//   [resetOfflinePads]); once the EP-133 is read again it asks whether to
//   write those changes ([offerOfflinePads], [writeOfflinePads] /
//   [discardOfflinePads]). [playLiveSound] previews the offline lists.
// - [liveLate]: Live's output delay, for the top bar's Bluetooth key, from the
//   output's latency (LiveAudioDeps.late); Android names Bluetooth from the route (liveWireless).
// - The debug screen's latency test: [liveLatency] / [resetLatency] (live.ts),
//   [liveEngine] (the row in use) and [liveLatencyHint] / [setLiveLatencyHint],
//   the web's stand-in for Android's audio engine choice (LatencyText). Play
//   actions take the press's event timeStamp ([at]) for the latency note.
// - Try arc (the first-run tour): its progress and flag are settings
//   ([setTourSteps], [finishTour], [restartTour]), copied into library.json
//   only once there is a library to keep them with (Tour.syncsIndex), so a
//   fresh install that never backs up writes no library.json. ?demo has
//   [Deps.demoPress] for the Pad step.

import { computed, effect, signal, type ReadonlySignal, type Signal } from '@preact/signals'
import { Keys, MAX_OCTAVE, MIN_OCTAVE, type NoteNames, type Scale } from '../core/features/keys'
import { arpNote } from '../core/features/arp'
import type { CardProblem } from '../core/features/beatCard'
import { ClaudeText } from '../core/text/claudeText'

// An arp voice's key split at ':': "arp", group, offset, and semitones or "n" (a pad hit).
function arpVoiceKey(p: readonly string[]): boolean {
  return p.length === 4 && p[0] === 'arp' && (p[3] === 'n' || Number.isInteger(Number(p[3])))
}
import { choiceOf as pianoChoiceOf, type KeysView } from '../core/features/piano'
import { padKey, type PhysicalPad } from '../core/features/padNotes'
import type { PadTarget } from '../core/features/liveMirror'
import type { Session } from '../core/protocol/session'
import { OfflinePads, SoundSource, type OfflinePad } from '../core/features/offlinePads'
import { backupDevice, restorePak } from '../core/backup/backup'
import { describePak, openPak, type PakDescription, type PakSound } from '../core/backup/pak'
import { project as exportProject, projectFileName, soundFileName, soundWav } from '../core/backup/pakExport'
import { compare as compareWithDevice } from '../core/features/backupDiff'
import { Tour } from '../core/features/tour'
import { contents as deviceContents, projectLayout, soundDetails, type DeviceContents } from '../core/features/deviceBrowser'
import { FactoryKit, FactorySounds, type FactoryKitId } from '../core/features/factorySounds'
import { search as searchLibrary, type NameEntry } from '../core/features/librarySearch'
import type { PadOrder } from '../core/features/padPush'
import { compare as comparePaks } from '../core/features/pakCompare'
import { frames, seconds, type TrimRange } from '../core/features/sampleTrim'
import { nameFor, nextFree, upload, uploadToPad, UploadItem } from '../core/features/sampleUpload'
import { FxControl } from '../core/formats/fx/fxBus'
import type { VoiceShape } from '../core/formats/voiceMixer'
import { PadSettings } from '../core/features/padSettings'
import { OfflinePadSettings } from '../core/features/offlinePadSettings'
import { OGG_MIME, oggOpusFile, preSkipOf, voicePcm } from '../core/formats/oggOpus'
import { decodeWav } from '../core/formats/wav'
import { REC_IDLE, type RecState } from '../core/features/takeRecorder'
import type { RecordedTake } from '../platform/audio/liveAudio'
import type { TakeInfo } from '../platform/storage/takeStore'
import type { TakeTrim } from '../core/features/takeTrim'
import { assignPad as writePadSound, type SoundEntry } from '../core/protocol/device'
import { CancelledError } from '../core/protocol/errors'
import { download } from '../core/protocol/fs'
import type { TrafficLog } from '../core/protocol/trafficLog'
import { FeatureText } from '../core/text/featureText'
import type { WebLatencyHint } from '../core/text/latencyText'
import { MirrorText } from '../core/text/mirrorText'
import { DATE_TIME_PATTERN, DAY_PATTERN, MONTH_DAY_PATTERN, date as formatDate } from '../core/text/format'
import { BackupDevice, fileNameFor, importTitle, toPrune, type BackupRecord, type RestoreSelection } from '../core/text/libraryRules'
import { SettingsText, type SkinChoice, type ThemeChoice } from '../core/text/settingsText'
import { ShareText } from '../core/text/shareText'
import { Strings } from '../core/text/strings'
import { WebText } from '../core/text/webText'
import { ktTrim } from '../core/util/kotlinText'
import { APP_BUILD } from '../version'
import { describeFile, PAK_ACCEPT, WAV_ACCEPT, type ReadableFile } from '../platform/files/pick'
import { BeatCards, SoundStatus, cardSound, type BeatCard, type CardFx, type CardPad, type CardSynth, type SoundPick } from '../core/features/beatCard'
import { PadSoundCache } from '../core/features/padSoundCache'
import { SynthVoice } from '../core/features/synthVoice'
import { toWavBytes } from '../core/features/sampleEdit'
import { logFileName } from '../platform/files/save'
import type { FileData } from '../platform/files/save'
import { FileListTarget, type ExternalTarget } from '../platform/storage/external'
import { describeForRestore } from '../platform/storage/library'
import { LIVE_PAD_SETTINGS_KEY, OfflinePadsPrefs, PatternPrefs, indexSettings, memoryStorage, type AppSettings } from '../platform/storage/settings'
import { keepScreenOn } from '../platform/wakelock/wakeLock'
import { Connection, connectionPhase, type ConnectionPhase } from './connection'
import type { Deps, LiveEngineInfo } from './deps'
import { LiveSounds, noteVoice, padVoice, pressTime, type LiveLatency } from './live'
import { FxKeeper, duckSource, sameFx } from './fx'
import { voiceShape } from './padShape'
import { stepWord } from './stepPlan'
import { PadEditDesk, sameSettings } from './padEdit'
import { PatternDesk, type BeatUndo, type PadBack, type ShapeBack, type ShapingPut, type SoundsPut } from './pattern'
import { SampleDesk } from './sample'
import { physicalPadOf, recordingsLetGo } from './samplePlan'
import {
  beatFxUi,
  cardPicks,
  deviceKitOf,
  foreignTo,
  offlineRestore,
  padShapingUi,
  pickedSounds,
  silentUi,
  soundChoicesOf,
  soundSetOf,
  soundsUi,
  type BeatBlocks,
  type BeatShare,
  type DeviceKit,
  type PackSound,
  type PlannedSound,
  type ShareParts,
} from './beatPlan'
import type { ClaudePrompt, SharePick } from '../core/features/claudePrompt'
import { practiceSpec, type PracticeSpec } from '../core/features/practice'
import { practiceGroup } from './practicePlan'
import { patternBpm } from './patternPlan'
import { MirrorController } from './mirror'
import { PreviewCache, type DecodedSound } from './previewCache'
import { createStore, type Store } from './store'
import { errorText, isCancelled, Tasks, type OnProgress } from './tasks'
import { initialState, type MirrorUi, type OfflineSounds, type Tab, type UiState, type UploadDraftItem } from './types'

/** PRACTICE from Claude's page starts at this percent of the tempo. */
const PRACTICE_START_SPEED = 75

/** MainActivity COPY_LIMIT: the clipboard gets the latest part of a long log. */
export const COPY_LIMIT = 200_000

/** How long Live's output stays suspended (ready) after Live was left or hidden, before it is let go. */
export const LIVE_AUDIO_KEEP_MS = 60_000

/** The previews' cache keys for arc's pad copies ("pad:<slot>:<size>:<name>"); backups are "backup:<id>:<slot>". */
const PAD_PREVIEW = 'pad:'

/** How many synth sounds the beat card sheet's play key keeps made, for a quick replay. */
const SYNTH_PREVIEWS = 8

/** SynthVoice's renderer, a chunk of its own (synthRender.ts): loaded when a synth sound is first made or played. */
const synthRender = (): Promise<SynthRenderer> => import('../core/features/synthRender').then((m) => m.SynthRender)
type SynthRenderer = typeof import('../core/features/synthRender').SynthRender

/** The sound KEYS plays and its sample's name (ArcController.keysSound). */
type KeysSound = { readonly pad: PhysicalPad | null; readonly padName: string | null }

const PAK_SAVE_MIME = 'application/octet-stream'
const PAK_SHARE_MIME = 'application/zip'
const WAV_MIME = 'audio/wav'
const TEXT_MIME = 'text/plain'
const LIBRARY_ZIP = 'arc-library.zip'

/** The first-run guide's "already shown" flag, as the UI reads it (useCoachFirstRun). */
export interface GuidePrefs {
  readonly seen: boolean
  markSeen(): void
}

const coerceIn = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

const sameSound = (a: SoundEntry | undefined, b: SoundEntry | undefined): boolean =>
  a !== undefined && b !== undefined && a.slot === b.slot && a.name === b.name && a.size === b.size

/** Kotlin String.toInt() for an export key's number. */
function toInt(s: string): number {
  if (!/^[+-]?\d+$/.test(s)) throw new Error(`For input string: "${s}"`)
  const n = Number(s)
  if (!Number.isSafeInteger(n) || n > 2147483647 || n < -2147483648) throw new Error(`For input string: "${s}"`)
  return n
}

/** Whether [a] and [b] hold the same notes in the same order (ui/live/memo.ts sameNotes). */
function sameNotes(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false
  const it = b.values()
  for (const n of a) if (it.next().value !== n) return false
  return true
}

/**
 * Whether [a] and [b] differ in nothing but the mirror and KEYS's pad (ArcController.stateShell).
 * Every UiState field is required, so [b]'s keys are all of them.
 */
function sameShell(a: UiState, b: UiState): boolean {
  for (const k in b) {
    if (k === 'mirror' || k === 'keysPad') continue
    if (a[k as keyof UiState] !== b[k as keyof UiState]) return false
  }
  return true
}

/** Whether [a] and [b] differ in nothing but the Claude page's prompt and saved prompts (web addition, as [sameShell]). */
function sameButPrompts(a: AppSettings, b: AppSettings): boolean {
  for (const k in b) {
    if (k === 'claudePrompt' || k === 'claudePrompts') continue
    if (a[k as keyof AppSettings] !== b[k as keyof AppSettings]) return false
  }
  return true
}

/** promptPlan.ts as fetched (the prompt builder's chunk). */
type PromptPlan = typeof import('./promptPlan')

export function createController(deps: Deps): ArcController {
  return new ArcController(deps)
}

export class ArcController {
  readonly store: Store<UiState>
  /** The app state, for components. */
  readonly state: ReadonlySignal<UiState>
  /**
   * The state for the app's shell (web addition): the same object while only
   * the mirror or KEYS's pad changes, so a publish or a pad played re-renders
   * none of it. Its mirror and keysPad may be old: read those from [state].
   */
  readonly stateShell: ReadonlySignal<UiState>
  /** The device's tempo alone, from the mirror (web addition): null without a clock. */
  readonly deviceBpm: ReadonlySignal<number | null>
  /**
   * What Live shows: the mirror, or offline its last read, or a note to connect
   * (web addition: one note, so its identity holds and a pad played re-renders none of Live).
   */
  readonly liveMirror: ReadonlySignal<MirrorUi | null>
  /**
   * The sound KEYS plays and its name (web addition): the same object while
   * both are, so a publish re-renders nothing that names it.
   */
  readonly keysSound: ReadonlySignal<KeysSound>
  /**
   * How many sounds Arc knows for a share's sound list (soundSetOf's size: the
   * EP-133's, the last read's or the factory pack's; 0 for none), which
   * "With my sound list" counts. Web addition: a computed, the same number
   * while a publish leaves the list as it is.
   */
  readonly shareSoundCount: ReadonlySignal<number>
  /** Bumped when the pad order is set (web addition): liveMirror's note to connect follows it. */
  private readonly orderSet = signal(0)
  /** The settings page's choices (ArcController.settings). */
  readonly settings: ReadonlySignal<AppSettings>
  /** The key of the sound playing (player.playing). */
  readonly playing: ReadonlySignal<string | null>
  /** Where the connection is (plan §3), derived from the state. */
  readonly phase: ReadonlySignal<ConnectionPhase>
  readonly trafficLog: TrafficLog
  /**
   * The guide overlay's first-run flag, for the UI: seen once AppSettings.guideSeen
   * is set (or the flag from before it, MainActivity's coach_seen); markSeen sets guideSeen.
   */
  readonly coach: GuidePrefs
  /** The Live voices sounding on the phone (pad "live:g:o" and key "keys:i" ids), for the rings (ArcController.liveKeys). */
  readonly liveVoices: ReadonlySignal<ReadonlySet<string>>
  /** The TAKE key's state (ArcController.rec). */
  readonly rec: ReadonlySignal<RecState>
  /** PATTERN: Live's own patterns, recorded and played on its output (state/pattern.ts). */
  readonly pattern: PatternDesk
  /** FX: every project's settings, the one Live shows, the punch-ins held. */
  readonly fx: FxKeeper
  /** EDIT: the pads' sound settings as arc knows them, and the pad sheet's. */
  readonly padEdit: PadEditDesk
  /** SAMPLE: recording into a pad (Live's mix). */
  readonly sample: SampleDesk
  // Presses in ERASE on the scrolling page that may still turn into a scroll: when each went down, by pad key.
  private readonly eraseUnsure = new Map<number, number>()
  // The pads and KEYS notes whose press went to the STEP panel or CORRECT (pad key, or 1000 + MIDI note),
  // so their release goes there too; and their unsure presses on the scrolling page, with when they went down.
  private readonly pressTaken = new Map<number, 'step' | 'correct'>()
  private readonly pressUnsure = new Map<number, { readonly kind: 'step' | 'correct'; readonly at: number }>()
  /** The pads sounding on the phone, as padKey numbers (MainActivity's playingPads). */
  readonly playingPads: ReadonlySignal<ReadonlySet<number>>
  /** The KEYS notes sounding on the phone (grid and piano), first pressed first (MainActivity's playingNotes). */
  readonly playingNotes: ReadonlySignal<ReadonlySet<number>>
  /** The pads the arp sounds now, as padKey numbers (LiveVoices.arpPads): lit full. */
  readonly arpPads: ReadonlySignal<ReadonlySet<number>>
  /** The KEYS notes the arp sounds now on the KEYS sound (LiveVoices.arpNotes): lit full. */
  readonly arpNotes: ReadonlySignal<ReadonlySet<number>>
  /**
   * Live's output delay in ms while it is long enough to be heard against the
   * finger, else null: Live's top bar shows its Bluetooth key then.
   * From LiveAudioDeps.late, or, without it, the slow output it reports.
   */
  readonly liveLate: ReadonlySignal<number | null>
  /** The Bluetooth delay in ms while it is made up for, else null: the Bluetooth key's words (LiveAudio.madeUpFor). */
  readonly delayMadeUpFor: ReadonlySignal<number | null>
  /** The output's latency (ms) while it is taken for Bluetooth, else null: Settings' note on what is made up. */
  readonly liveBluetooth: ReadonlySignal<number | null>
  private readonly slowMs = signal<number | null>(null)
  /** The debug screen's latency test: each engine's press-to-sound times this session. */
  readonly liveLatency: ReadonlySignal<LiveLatency>
  /** The row of the output Live plays through now (once heard), for "In use". */
  readonly liveEngine: ReadonlySignal<LiveEngineInfo | null>
  /** The debug screen's latencyHint choice; null where the output has none. */
  readonly liveLatencyHint: ReadonlySignal<WebLatencyHint> | null
  /** Live's VOLUME (0..1; web: the drawn EP-133's knob). */
  readonly liveVolume: ReadonlySignal<number>
  /** TEMPO's click level (0..1; web: the drawn EP-133's metronome level, TEMPO's Y), 1 unless turned. */
  readonly clickLevel: ReadonlySignal<number>

  private readonly settingsSignal: Signal<AppSettings>
  private readonly tasks: Tasks
  private readonly conn: Connection
  private readonly mirror: MirrorController
  private readonly live: LiveSounds
  private toastIds = 0
  /** What the toast's key does (Live's UNDO), for the toast that shows it. */
  private toastRun: { id: number; run: () => void } | null = null
  /**
   * Bumped by every play request and every stop. A request that took a while
   * (a download, a decode) plays only if nothing stopped or replaced it meanwhile.
   */
  private playToken = 0
  /** The previews' decoded sounds (backups, pad copies, takes), so playing one again starts at once. */
  private readonly previews = new PreviewCache()
  /**
   * The take sound read last, kept outside [previews] as well: a long take is
   * over its byte cap (about three minutes of stereo), and TRIM reads it on
   * opening and on each PLAY (Kotlin's SoundMemory keeps the one just put in).
   */
  private lastTake: { readonly key: string; readonly sound: DecodedSound } | null = null
  /** Write putting the offline pad changes on: they are cleared only at its end, so a read meanwhile doesn't ask again. */
  private offlineWrite: Promise<void> | null = null
  private searchGen = 0
  private libraryGen = 0
  private names: readonly NameEntry[] = []
  private liveTab = false
  private visible: boolean
  /** What syncMirror last decided: null (closed or paused), else the mirror runs for a ready device or not. */
  private mirrorWanted: 'ready' | 'offline' | null = null
  private audioWanted = false
  /** Lets Live's suspended output go after a while away ([LIVE_AUDIO_KEEP_MS]). */
  private audioClose: unknown = null
  private keepOn = false
  private started = false
  private disposed = false
  private readonly cleanups: (() => void)[] = []

  constructor(private readonly deps: Deps) {
    this.store = createStore<UiState>(initialState(deps.midi.supported(), deps.files.canPickFolder()))
    this.state = this.store.state
    let shell: UiState | null = null
    this.stateShell = computed(() => {
      const s = this.state.value
      if (shell === null || !sameShell(shell, s)) shell = s
      return shell
    })
    this.deviceBpm = computed(() => this.state.value.mirror?.state.bpm ?? null)
    let notConnected: MirrorUi | null = null
    this.liveMirror = computed(() => {
      const s = this.state.value
      if (s.mirror !== null || s.device !== null) return s.mirror
      // The pad order is kept in the prefs, not a signal: setPadOrder bumps orderSet.
      void this.orderSet.value
      if (notConnected?.state.padOrder !== this.padOrder()) notConnected = this.mirror.notConnected()
      return notConnected
    })
    let sound: KeysSound | null = null
    this.keysSound = computed(() => {
      const pad = this.state.value.keysPad
      const padName = pad !== null ? this.mirrorName(pad) : null
      // A pad is compared by its key (UiState.keysPad).
      const was = sound?.pad ?? null
      const samePad = was === null || pad === null ? was === pad : padKey(was) === padKey(pad)
      if (sound === null || !samePad || sound.padName !== padName) sound = { pad, padName }
      return sound
    })
    // Counted again only when the list it counts can have changed, not on each publish.
    let counted: { connected: boolean; offline: OfflineSounds | null | undefined; list: readonly SoundEntry[]; size: number } | null = null
    this.shareSoundCount = computed(() => {
      const m = this.state.value.mirror
      if (m === null) return 0
      const connected = m.offline == null
      const list = this.live.deviceSoundList()
      if (counted !== null && counted.connected === connected && counted.offline === m.offlineSounds && counted.list === list) return counted.size
      counted = { connected, offline: m.offlineSounds, list, size: soundSetOf(m, list)?.size ?? 0 }
      return counted.size
    })
    this.settingsSignal = signal<AppSettings>(deps.settings.settings)
    this.settings = this.settingsSignal
    this._claudePrompt = signal(deps.settings.settings.claudePrompt)
    this.claudePrompt = this._claudePrompt
    this._claudePrompts = signal(deps.settings.settings.claudePrompts)
    this.claudePrompts = this._claudePrompts
    this.playing = deps.player.playing
    this.phase = computed(() => connectionPhase(this.state.value))
    this.trafficLog = deps.trafficLog
    const self = this
    this.coach = {
      get seen() {
        return deps.settings.settings.guideSeen || deps.coach.seen
      },
      markSeen: () => this.setGuideSeen(),
    }
    this.liveVoices = deps.liveAudio.voices
    this.rec = deps.liveAudio.rec ?? signal<RecState>(REC_IDLE)
    this.playingPads = computed(() => {
      const out = new Set<number>()
      for (const k of this.liveVoices.value) {
        const p = k.split(':')
        // A pad's own voice; a pattern's KEYS note, and the arp's, ring the pad it plays on (LiveVoices.pads).
        const pad = (p.length === 3 && p[0] === 'live') || (p.length === 4 && p[0] === 'seq') || arpVoiceKey(p)
        if (!pad) continue
        const g = Number(p[1])
        const o = Number(p[2])
        if (Number.isInteger(g) && Number.isInteger(o)) out.add(padKey({ group: g, offset: o }))
      }
      return out
    })
    let notes: ReadonlySet<number> | null = null
    this.playingNotes = computed(() => {
      const out = new Set<number>()
      const keysPad = this.store.state.value.keysPad
      for (const k of this.liveVoices.value) {
        if (k.startsWith('note:')) {
          const n = Number(k.slice(5))
          if (Number.isInteger(n)) out.add(n)
          continue
        }
        // The note the arp sounds now on the KEYS sound lights its key (LiveVoices.arpNotes).
        const p = k.split(':')
        if (keysPad === null || !arpVoiceKey(p) || p[3] === 'n' || Number(p[1]) !== keysPad.group || Number(p[2]) !== keysPad.offset) continue
        out.add(Keys.ROOT_NOTE + Number(p[3]))
      }
      // The same set while the notes are: a pad's voice alone doesn't re-render the keys.
      if (notes === null || !sameNotes(notes, out)) notes = out
      return notes
    })
    this.arpPads = computed(() => {
      const out = new Set<number>()
      for (const k of this.liveVoices.value) {
        const p = k.split(':')
        if (!arpVoiceKey(p)) continue
        const g = Number(p[1])
        const o = Number(p[2])
        if (Number.isInteger(g) && Number.isInteger(o)) out.add(padKey({ group: g, offset: o }))
      }
      return out
    })
    this.arpNotes = computed(() => {
      const out = new Set<number>()
      const keysPad = this.store.state.value.keysPad
      if (keysPad === null) return out
      for (const k of this.liveVoices.value) {
        const p = k.split(':')
        if (!arpVoiceKey(p) || p[3] === 'n' || Number(p[1]) !== keysPad.group || Number(p[2]) !== keysPad.offset) continue
        out.add(Keys.ROOT_NOTE + Number(p[3]))
      }
      return out
    })
    const late = deps.liveAudio.late
    this.liveLate = late ?? this.slowMs
    this.delayMadeUpFor = deps.liveAudio.madeUpFor ?? signal(null)
    this.liveBluetooth = deps.liveAudio.bluetooth ?? signal(null)
    // Make up for Bluetooth delay: the setting, to Live's output.
    this.cleanups.push(effect(() => deps.liveAudio.makeUpDelay?.(this.settings.value.makeUpDelay)))
    this.liveEngine = deps.liveAudio.engine ?? signal(null)
    this.liveLatencyHint = deps.liveAudio.latencyHint ?? null
    this.liveVolume = deps.liveAudio.volume ?? signal(1)
    this.clickLevel = deps.liveAudio.clickLevel ?? signal(1)
    this.visible = deps.visibility.visible()
    const toast = (text: string, error?: boolean): void => this.toast(text, error)
    this.tasks = new Tasks({ store: this.store, deps, toast, session: () => this.conn.session })
    this.conn = new Connection({
      store: this.store,
      deps,
      tasks: this.tasks,
      toast,
      onDropped: () => this.onDropped(),
    })
    this.fx = new FxKeeper((what, index, x, y) => deps.liveAudio.control?.(what, index, x, y), deps.library, {
      setTimeout: (fn, ms) => deps.setTimeout(fn, ms),
      clearTimeout: (h) => deps.clearTimeout(h),
    })
    this.live = new LiveSounds({
      store: this.store,
      deps,
      tasks: this.tasks,
      session: () => this.conn.session,
      mirror: () => this.mirror.current,
      names: () => this.names,
      playToken: () => this.playToken,
      toast,
      toastOnce: (text, error) => this.toastOnce(text, error),
      shapeOf: (pad, keys) => this.shapeFor(pad, keys),
    })
    this.liveLatency = this.live.latency
    this.pattern = new PatternDesk({
      store: this.store,
      deps,
      prefs: deps.patternPrefs ?? new PatternPrefs(memoryStorage()),
      live: this.live,
      toast,
      stepWord: (n) => stepWord(n, n.semitones === null ? this.mirrorName(n.pad) : null, this.deps.settings.settings.keysNames),
      shapeOf: (pad, keys) => this.shapeFor({ group: Math.floor(pad / 12), offset: pad % 12 }, keys),
      noteNames: () => this.deps.settings.settings.keysNames,
      padName: (pad) => this.mirrorName(pad),
      practiceStarted: () => this.showPracticePads(),
      beatBlocks: () => this.beatBlocks(),
      claudeAnswered: () => this.stopWaitingForClaude(),
      applyBeatFx: (fx, entry) => this.applyBeatFx(fx, entry),
      restoreBeatFx: (entry) => this.restoreBeatFx(entry),
      putBeatSounds: (card, soundPads, picked, entry) => this.putBeatSounds(card, soundPads, picked, entry),
      shapeBeatPads: (entry, shapes) => this.shapeBeatPads(entry, shapes),
      putBackBeat: (entry) => this.putBackBeat(entry),
      toastWith: (text, label, run, error) => this.toastWith(text, label, run, error),
    })
    this.padEdit = new PadEditDesk({
      store: this.store,
      tasks: this.tasks,
      session: () => this.conn.session,
      connected: () => this.deviceReady,
      // TRIM's length and waveform load quietly: the sheet says nothing of a sample not known yet.
      padAudio: (pad) => this.live.padAudio(pad, true),
      prefs: deps.offlinePadSettings ?? new OfflinePadsPrefs(memoryStorage(), LIVE_PAD_SETTINGS_KEY),
      toast,
      setTimeout: (fn, ms) => deps.setTimeout(fn, ms),
      clearTimeout: (h) => deps.clearTimeout(h),
      changed: () => this.pattern.refreshPlan(),
    })
    this.store.update((s) => ({ ...s, keysPad: deps.mirrorPrefs.savedKeysPad() }))
    this.mirror = new MirrorController({
      store: this.store,
      prefs: deps.mirrorPrefs,
      tasks: this.tasks,
      session: () => this.conn.session,
      liveEvents: () => this.conn.liveEvents,
      perfNow: () => deps.perfNow(),
      setTimeout: (fn, ms) => deps.setTimeout(fn, ms),
      clearTimeout: (h) => deps.clearTimeout(h),
      requestFrame: deps.requestFrame,
      syncIndex: () => void this.syncIndex(),
      toast,
      live: this.live,
      fmtDateTime: (ms) => this.fmtDateTime(ms),
      fmtMonthDay: (ms) => this.fmtMonthDay(ms),
      deviceRead: () => {
        void this.offerOfflinePads()
        void this.sample.shownAgain()
      },
      transport: (playing) => (playing ? deps.liveAudio.transportStarted?.() : deps.liveAudio.transportStopped?.()),
      midi: (e) => this.pattern.midi(e),
      padsRead: (project, layout) => this.padEdit.padsRead(project, layout),
      padsOffline: () => void this.padEdit.padsOffline(),
      padAssigned: (t) => this.padEdit.forget(t),
    })
    this.sample = new SampleDesk({
      deps,
      live: this.live,
      settings: () => this.settingsSignal.peek(),
      changeSettings: (change) => this.changeSettings(change),
      toast,
      toastWith: (text, label, run) => this.toastWith(text, label, run),
      editTarget: (pad, quiet) => this.editTarget(pad, quiet),
      online: () => this.deviceReady && this.mirror.current !== null && this.mirror.offline === null,
      free: () => (this.deviceReady ? (this.store.get().device?.storage.free ?? null) : null),
      deviceSlots: () => this.store.get().browser.contents?.occupiedSlots ?? new Set(this.live.deviceSoundList().map((snd) => snd.slot)),
      padHasSound: (pad) => this.padSoundName(pad) !== null,
      playPad: (pad, hold, unsure, at) => void this.live.playPad(pad, hold, unsure, at),
      releasePad: (pad) => this.live.releasePad(pad),
      keepPad: (pad) => void this.live.keepPad(pad),
      cutPad: (pad) => this.live.cutPad(pad),
      makeRoom: () => {
        // The panels share the function keys' place: SAMPLE's closes STEP's and SCENE's.
        this.pattern.setStepOpen(false)
        this.pattern.setSceneOpen(false)
        this.closePadEdit()
        this.pattern.setClick(false)
        // PATTERN stops recording; PLAY goes on, for a take of what it plays.
        this.pattern.recordOff()
      },
      localChanged: (pads) => {
        const m = this.mirror.current
        if (m === null) return
        m.setLocal(pads)
        this.mirror.localChanged()
        this.pattern.refreshPlan()
      },
      forgetPadSettings: (t) => this.padEdit.forget(t),
      upload: (name, wav, t, slot, onProgress) => this.uploadRecording(name, wav, t, slot, onProgress),
      deviceSlotNamed: (name) => {
        let slot: number | null = null
        for (const e of this.live.deviceSoundList()) if (PadSoundCache.sameName(e.name, name) && (slot === null || e.slot < slot)) slot = e.slot
        return slot
      },
      writePad: async (t, slot) => {
        const w = await this.writePad(t, slot)
        if (w === null || w.error !== null) return w
        // The mirror's pad follows, and its settings are the new sound's own.
        this.mirror.assigned({ ...t, slot: t.slot ?? this.mirror.current?.slotAt(t.group, t.pad) ?? null }, slot)
        this.padEdit.forget(t)
        return w
      },
      takesChanged: () => void this.loadTakes(),
      patterns: this.pattern,
      hasNotes: () => this.pattern.ui.peek().hasNotes.some(Boolean),
    })
  }

  // ---------- lifecycle (ArcController init, ArcApp.onCreate, MainActivity) ----------

  /**
   * What ArcController's init block runs: observe the library, sweep,
   * reconcile the folder (if its permission holds), index older backups,
   * and watch MIDI (connecting at once when permitted and autoConnect is
   * on). Also takes files from the launch queue. Resolves when all of that
   * has run once.
   */
  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    const { deps } = this
    const lib = deps.library
    lib.settings = indexSettings(deps.settings, deps.mirrorPrefs)
    lib.onExternalError = (msg) => this.toast(WebText.copyFailed(msg), true)
    lib.live = () => this.live.lastReadJson()
    const audio = deps.liveAudio
    this.cleanups.push(audio.onStarted((id, ms, route, engine) => this.live.onStarted(id, ms, route, engine)))
    // Each output set up gets its row in the latency test, before its first press.
    if (audio.engine) {
      this.cleanups.push(
        audio.engine.subscribe((e) => {
          if (e) this.live.latencyOpened(e)
        }),
      )
    }
    if (audio.onSlowOutput) {
      this.cleanups.push(
        audio.onSlowOutput((ms) => {
          this.slowMs.value = Math.round(ms)
          this.live.slowOutput()
        }),
      )
    }
    if (audio.onLog) this.cleanups.push(audio.onLog((line) => this.trafficLog.note(line)))
    // PATTERN: the kept patterns, the project Live shows (its own patterns) and the device's tempo.
    // FX: the kept settings, the project's own, and the tempo its delays and punch-ins follow.
    void this.pattern.load()
    void this.fx.load()
    let project: number | null = null
    let bpm: number | null = null
    let fxBpm: number | null = null
    let sku: string | null = null
    const fxTempo = (): void => {
      const t = patternBpm(this.store.get().mirror?.state.bpm, this.pattern.metronome.peek().bpm)
      if (t === fxBpm) return
      fxBpm = t
      deps.liveAudio.control?.(FxControl.TEMPO, 0, t, 0)
    }
    this.cleanups.push(
      this.store.subscribe((st) => {
        const p = st.mirror?.state.activeProject ?? null
        if (p !== null && p !== project) {
          project = p
          void this.pattern.switchProject(p)
          this.fx.desk.switchTo(p)
        }
        // The EP-133's tempo to 0.1 BPM, as the pattern plays it: its clock's jitter below that sends nothing.
        const d = st.mirror?.state.bpm ?? null
        const b = d !== null && d > 0 ? patternBpm(d, 0) : null
        if (b !== bpm) {
          bpm = b
          this.pattern.tempoChanged()
          fxTempo()
        }
        // A device connected: its kit, when its pack is saved, is Live's factory kit from now on.
        const k = st.device?.info.sku ?? null
        if (k !== sku) {
          sku = k
          if (k !== null) this.deviceKit(k)
        }
      }),
    )
    this.cleanups.push(this.pattern.metronome.subscribe(fxTempo))
    // The sidechain's source is in the pattern's voices' shapes.
    let duck: string | null = null
    this.cleanups.push(
      this.fx.desk.fx.subscribe((fx) => {
        const d = fx.sidechain.on ? `${fx.sidechain.group}:${fx.sidechain.pad}` : ''
        if (duck !== null && d !== duck) this.pattern.refreshPlan()
        duck = d
      }),
    )
    this.cleanups.push(() => this.pattern.dispose())
    this.cleanups.push(() => this.fx.dispose())
    if (audio.onTake) this.cleanups.push(audio.onTake((take, limit) => void this.takeDone(take, limit)))
    void this.loadTakes()
    // SAMPLE: recordings left from before this start that no pad change names go to Takes.
    this.cleanups.push(() => this.sample.dispose())
    void this.sample.moveStrays(deps.now())
    this.cleanups.push(lib.subscribe(() => void this.reloadLibrary()))
    this.cleanups.push(
      deps.settings.subscribe((s) => {
        this._claudePrompt.value = s.claudePrompt
        this._claudePrompts.value = s.claudePrompts
        // The Claude page's prompt alone changed: [settings] stays, so the shell doesn't re-render.
        if (!sameButPrompts(this.settingsSignal.peek(), s)) this.settingsSignal.value = s
        this.syncKeepOn()
      }),
    )
    if (deps.onStorageChange) this.cleanups.push(deps.onStorageChange(() => deps.settings.reload()))
    // The guide's flag from before it joined the settings (and so library.json).
    if (!deps.settings.settings.guideSeen && deps.coach.seen) this.setGuideSeen()
    this.cleanups.push(deps.visibility.subscribe((v) => this.onVisibility(v)))
    // The page is going away (or into the back-forward cache): Live's output is let go now.
    if (deps.visibility.onPageHide) this.cleanups.push(deps.visibility.onPageHide(() => this.dropLiveAudio()))
    this.cleanups.push(
      this.store.subscribe(() => {
        this.syncKeepOn()
        this.syncMirror()
      }),
    )
    // A .pak opened with the installed app (the VIEW intent).
    deps.launchFiles((files) => void this.importFiles(files))
    await Promise.all([this.reloadLibrary(), this.maintenance(), this.conn.boot()])
  }

  /** Stops everything (page teardown, tests). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const c of this.cleanups.splice(0)) c()
    this.mirror.stop()
    this.dropLiveAudio()
    this.conn.dispose()
    this.deps.player.stop()
    if (this.keepOn) {
      this.keepOn = false
      void this.deps.wakeLock.set(false).catch(() => undefined)
    }
  }

  private async maintenance(): Promise<void> {
    const lib = this.deps.library
    try {
      await lib.sweep()
    } catch {
      // Tried again next start.
    }
    // Whatever is missing from the library folder (a library from before it, or a
    // failed copy) goes there; only when the browser still allows the folder.
    let status: UiState['folderStatus'] = 'none'
    try {
      status = await lib.loadFolder()
      if (status === 'granted') await lib.reconcile()
    } catch {
      // The folder stays unused this session.
    }
    this.store.update((s) => ({
      ...s,
      folderPicked: lib.folderPicked,
      folderStatus: status,
      folderName: lib.target?.name ?? null,
      folderChecked: true,
    }))
    void lib.persist().catch(() => false)
    // Backups saved before search existed get their sound names indexed once.
    this.store.update((s) => ({ ...s, search: { ...s.search, indexing: true } }))
    try {
      await lib.indexMissing()
    } catch {
      // Damaged files are tried again next start.
    }
    this.store.update((s) => ({ ...s, search: { ...s.search, indexing: false } }))
  }

  /**
   * Live without a device shows the factory sounds once they are in the
   * library, and stops when they are deleted: it opens offline again, as it
   * does when the pack it shows is no longer the active kit's (FactoryKit:
   * replaced, or the EP-1320's deleted). Else the sounds it offers offline
   * follow the library ([MirrorController.refreshOffline]).
   */
  private factoryChanged(): void {
    const st = this.store.get()
    const mi = st.mirror
    if (mi === null || (this.conn.session !== null && st.device !== null)) return
    const pack = this.live.factoryPack()
    if ((pack !== null && mi.error === MirrorText.NOT_CONNECTED) || (mi.offline === MirrorText.FACTORY && pack?.id !== this.live.shownPackId)) {
      void this.mirror.openOffline()
    } else void this.mirror.refreshOffline()
  }

  /** library.backups collected: the list, the names for search, and the free space. */
  private async reloadLibrary(): Promise<void> {
    const gen = ++this.libraryGen
    const lib = this.deps.library
    try {
      const [list, names] = await Promise.all([lib.list(), lib.names()])
      let spaceLeft: number | null = null
      try {
        spaceLeft = await lib.estimate()
      } catch {
        spaceLeft = null
      }
      if (gen !== this.libraryGen || this.disposed) return
      this.names = names
      this.live.libraryChanged(list)
      const first = !this.store.get().libraryLoaded
      this.store.update((s) => ({ ...s, backups: list, libraryLoaded: true, libraryChecked: true, spaceLeft }))
      // Connected before the library was first read: the device's kit, now that its pack can be seen.
      const sku = this.store.get().device?.info.sku
      if (first && sku !== undefined) this.deviceKit(sku)
      void this.runSearch()
      void this.refreshKitNames()
      this.factoryChanged()
    } catch (e) {
      // The first run decides without the library (no backups, nothing to restore).
      if (gen === this.libraryGen && !this.disposed) this.store.update((s) => (s.libraryChecked ? s : { ...s, libraryChecked: true }))
      this.toast(Strings.libraryFailed(errorText(e)), true)
    }
  }

  /** combine(names, backups, query).collectLatest: only the latest search lands. */
  private async runSearch(): Promise<void> {
    const gen = ++this.searchGen
    await Promise.resolve()
    if (gen !== this.searchGen) return
    const st = this.store.get()
    const results = searchLibrary(this.names, st.backups, st.search.query)
    if (gen !== this.searchGen) return
    this.store.update((s) => ({ ...s, search: { ...s.search, results } }))
  }

  // ---------- view (MainActivity Root: tabs, live, keep-screen-on, lifecycle) ----------

  /**
   * selectTab's side effects: leaving Live closes the mirror and stops its
   * sounds, leaving Device stops playback (the UI also clears its pads
   * sheet), entering Device reads it.
   */
  tabChanged(prev: Tab, next: Tab): void {
    if (prev === next) return
    if (prev === 'live') {
      this.liveTab = false
      // The beat card sheet goes with Live.
      this.pattern.dismissBeat()
      this._beatPasting.value = false
      this.closeMirror()
      this.stopPlayback()
      // closeMirror leaves [mirrorWanted] alone; settle it now, even when no state changed.
      this.syncMirror()
      this.syncLiveAudio()
    } else if (prev === 'device') {
      this.stopPlayback()
    }
    if (next === 'device') void this.refreshBrowser()
    this.syncKeepOn()
  }

  /**
   * Whether the Live tab is in front (not under the debug, settings or guide
   * screen). The mirror runs while live, a device is ready and the tab is
   * visible; the screen stays on while live with keepScreenOn.
   */
  setLive(live: boolean): void {
    if (this.liveTab === live) return
    this.liveTab = live
    this.syncMirror()
    this.syncLiveAudio()
    this.syncKeepOn()
  }

  /** MainActivity.onStop: nothing keeps playing in the background; the mirror pauses, Live's output is suspended. */
  private onVisibility(visible: boolean): void {
    this.visible = visible
    if (!visible) this.stopPlayback()
    this.syncMirror()
    this.syncLiveAudio()
  }

  /**
   * LaunchedEffect(live, ready) + repeatOnLifecycle(STARTED): openMirror /
   * pauseMirror. The mirror runs while Live is in front, connected or not
   * (offline it shows the last read), and starts again when a device is
   * (re)connected or goes away.
   */
  private syncMirror(): void {
    if (this.disposed) return
    const wanted = this.liveTab && this.visible ? (this.store.get().device !== null ? 'ready' : 'offline') : null
    if (wanted === this.mirrorWanted) return
    this.mirrorWanted = wanted
    if (wanted !== null) void this.mirror.open()
    else this.mirror.pause()
  }

  /**
   * LaunchedEffect(live) + repeatOnLifecycle(STARTED): openLiveAudio /
   * closeLiveAudio. Web: away from Live (or hidden), the output is suspended
   * rather than closed, so coming back plays at once; it is let go after
   * [LIVE_AUDIO_KEEP_MS] away, or when the page goes.
   */
  private syncLiveAudio(): void {
    if (this.disposed) return
    const wanted = this.liveTab && this.visible
    if (wanted === this.audioWanted) return
    this.audioWanted = wanted
    this.cancelAudioClose()
    if (wanted) {
      void this.live.openAudio()
      return
    }
    // SAMPLE closes (a take going on is kept), and the pattern, the arp and the click stop with the sound (Android's focus lost).
    this.sample.exit()
    this.pattern.stop()
    this.pattern.arpClear()
    this.pattern.setClick(false)
    // A punch-in lasts while it is held.
    this.fx.desk.punchAllUp()
    this.live.suspendAudio()
    this.audioClose = this.deps.setTimeout(() => {
      this.audioClose = null
      if (!this.audioWanted) this.live.closeAudio()
    }, LIVE_AUDIO_KEEP_MS)
  }

  private cancelAudioClose(): void {
    if (this.audioClose === null) return
    this.deps.clearTimeout(this.audioClose)
    this.audioClose = null
  }

  /** Live's output let go at once (the page goes away, or the controller is disposed). */
  private dropLiveAudio(): void {
    this.cancelAudioClose()
    this.sample.exit()
    // The arp's notes go with the output; it stays on.
    this.pattern.arpClear()
    this.live.closeAudio()
    // Coming back (from the back-forward cache) opens it again.
    this.audioWanted = false
  }

  /** keepOn = task != null || (live && keepScreenOn). */
  private syncKeepOn(): void {
    if (this.disposed) return
    const on = keepScreenOn(this.store.get().task !== null, this.liveTab, this.settingsSignal.peek().keepScreenOn)
    if (on === this.keepOn) return
    this.keepOn = on
    void this.deps.wakeLock.set(on).catch(() => undefined)
  }

  // ---------- toast ----------

  toast(text: string, error = false): void {
    this.toastRun = null
    this.store.update((s) => ({ ...s, toast: { id: ++this.toastIds, text, error } }))
  }

  /** A toast, unless the same text is already showing (a slide over the keys presses many times). */
  toastOnce(text: string, error = false): void {
    if (this.store.get().toast?.text === text) return
    this.toast(text, error)
  }

  /** A toast with a key ([label], e.g. UNDO) that runs [run] once, if pressed before it goes. */
  private toastWith(text: string, label: string, run: () => void, error = false): void {
    const id = ++this.toastIds
    this.toastRun = { id, run }
    this.store.update((s) => ({ ...s, toast: { id, text, error, action: label } }))
  }

  /** The toast's key was pressed: runs what it offered and dismisses it. */
  runToastAction(id: number): void {
    const t = this.toastRun
    this.dismissToast(id)
    if (t === null || t.id !== id) return
    this.toastRun = null
    t.run()
  }

  dismissToast(id: number): void {
    if (this.toastRun?.id === id) this.toastRun = null
    this.store.update((s) => (s.toast?.id === id ? { ...s, toast: null } : s))
  }

  // ---------- device ----------

  /** Device description for the debug log export. */
  get midiDescription(): string {
    return this.conn.midiDescription
  }

  get isConnected(): boolean {
    return this.conn.session !== null
  }

  /** The Connect / Disconnect key. */
  connect(): Promise<void> {
    return this.conn.connect()
  }

  /** Try arc's Connect key: connects, never disconnects (a second tap while it connects does nothing). */
  async connectIfNeeded(): Promise<void> {
    if (this.conn.session !== null || this.store.get().busy) return
    await this.conn.connect()
  }

  refreshDevice(): Promise<void> {
    return this.conn.refreshDevice()
  }

  /** ?demo: whether the simulated EP-133 stands in for the device. */
  get demo(): boolean {
    return this.deps.demo === true
  }

  /** ?demo: the simulated EP-133 plays a pad (Try arc's Pad step); nothing elsewhere. */
  demoPress(): void {
    this.deps.demoPress?.()
  }

  /** dropSession's controller part (the session is already closed). */
  private onDropped(): void {
    this.mirror.stop()
    // Asked whether to write the offline pad changes: they stay for the next connection.
    if (this.store.get().offlinePrompt !== null) this.store.update((st) => ({ ...st, offlinePrompt: null }))
    // Live shows the last read instead.
    if (this.store.get().mirror !== null) void this.mirror.openOffline()
    this.playToken++ // a device sound still downloading must not start after the device is gone
    if (this.deps.player.playing.peek()?.startsWith('device:') === true) this.deps.player.stop()
  }

  // ---------- long-running tasks ----------

  /** Runs a transfer (busy, progress sheet, cancel); null when busy or after an error (toasted). */
  runTask<T>(title: string, fn: (onProgress: OnProgress, signal: AbortSignal) => Promise<T>): Promise<T | null> {
    return this.tasks.runTask(title, fn)
  }

  /** Cancel stops between items, like the web version. */
  cancelTask(): void {
    this.tasks.cancelTask()
  }

  private fmtDate(ms: number): string {
    return formatDate(ms, DATE_TIME_PATTERN)
  }

  fmtDay(ms: number): string {
    return formatDate(ms, DAY_PATTERN)
  }

  fmtDateTime(ms: number): string {
    return this.fmtDate(ms)
  }

  /** The day alone, "Oct 5" (in the browser's order). */
  fmtMonthDay(ms: number): string {
    return formatDate(ms, MONTH_DAY_PATTERN)
  }

  async backup(): Promise<void> {
    const s = this.conn.session
    if (!s) return
    const saved = await this.tasks.runTask(Strings.BACKING_UP, async (onProgress, signal) => {
      const r = await backupDevice(s, { onProgress, signal, now: () => this.deps.now() })
      const d = describePak(await openPak(r.bytes))
      const dev = r.summary.device
      return this.deps.library.save(
        this.record(`Backup ${this.fmtDate(r.summary.createdAt)}`, r.summary.createdAt, 'device', null, BackupDevice(dev.product, dev.sku, dev.serial, dev.osVersion), d),
        r.bytes,
        d.soundNames,
      )
    })
    if (saved !== null) {
      this.store.update((st) => ({ ...st, freshId: saved.record.id }))
      this.toastSaved(Strings.saved(saved.record.soundCount, saved.record.projectCount) + (await this.pruneOld(saved.record.id)), saved.copyError)
    }
    await this.refreshAll(true) // refreshDevice().catch(() => {})
  }

  async restore(b: BackupRecord, sel: RestoreSelection): Promise<void> {
    const s = this.conn.session
    if (!s) return
    const done = await this.tasks.runTask(Strings.RESTORING, async (onProgress, signal) => {
      const bytes = await this.deps.library.bytes(b.id)
      const pak = await openPak(bytes)
      return restorePak(s, pak, { slots: sel.slots, projects: sel.projects, onProgress, signal })
    })
    if (done !== null) this.toast(Strings.restored(done.sounds, done.projects))
    await this.refreshAll(true)
  }

  // ---------- device browser, sample upload, compare (additions) ----------

  refreshBrowser(): Promise<void> {
    return this.refreshAll(false)
  }

  /**
   * Reads storage, sounds and projects once and updates both the device
   * panel and the browser, inside the busy guard.
   */
  private async refreshAll(quiet: boolean): Promise<void> {
    const c = await this.tasks.exclusive<DeviceContents>('contents', quiet, async (s) => {
      const c = await deviceContents(s)
      const info = s.info
      if (this.conn.session === s && info) {
        this.store.update((st) => ({ ...st, device: { info, storage: c.storage, sounds: c.sounds.length, projects: c.projects.length } }))
      }
      return c
    })
    if (c === null) return
    this.store.update((st) => {
      // Keep a slot's details only if the slot still holds the same sound;
      // project contents may have changed with any restore, so read them again.
      const before = new Map((st.browser.contents?.sounds ?? []).map((snd) => [snd.slot, snd]))
      const now = new Map(c.sounds.map((snd) => [snd.slot, snd]))
      const details = new Map([...st.browser.details].filter(([slot]) => sameSound(now.get(slot), before.get(slot))))
      return { ...st, browser: { ...st.browser, contents: c, details, projectSounds: new Map(), projectPads: new Map() } }
    })
    // Live's names and copies follow the fresh list (an upload, then onto a pad, needs the new sound's name).
    if (this.conn.session !== null) this.mirror.setSounds(this.conn.session, c.sounds)
  }

  async loadSoundDetails(slot: number): Promise<void> {
    const d = await this.tasks.exclusive(`slot:${slot}`, false, (s) => soundDetails(s, slot))
    if (d === null) return
    this.store.update((st) => ({ ...st, browser: { ...st.browser, details: new Map(st.browser.details).set(slot, d) } }))
  }

  async loadProjectSounds(project: number): Promise<void> {
    const layout = await this.tasks.exclusive(`project:${project}`, false, (s) => projectLayout(s, project))
    if (layout === null) return
    this.store.update((st) => ({
      ...st,
      browser: {
        ...st.browser,
        projectSounds: new Map(st.browser.projectSounds).set(project, layout.slots),
        projectPads: new Map(st.browser.projectPads).set(project, layout.pads),
      },
    }))
  }

  /** The sample picker (MainActivity samplesLauncher); call from a tap. */
  async pickSamples(): Promise<void> {
    const files = await this.deps.files.pick({ accept: WAV_ACCEPT, multiple: true })
    await this.pickForUpload(files)
  }

  /** Reads picked files and proposes a free slot for each. */
  async pickForUpload(files: readonly ReadableFile[]): Promise<void> {
    if (files.length === 0) return
    const occupied = this.store.get().browser.contents?.occupiedSlots ?? new Set<number>()
    const taken = new Set<number>()
    const items: UploadDraftItem[] = []
    for (const file of files) {
      const fileName = describeFile(file).name
      try {
        const bytes = await this.deps.files.read(file)
        const w = decodeWav(bytes) // fail early on files that are not usable WAVs
        const slot = nextFree(occupied, taken)
        if (slot !== null) taken.add(slot)
        items.push({ fileName, name: nameFor(fileName), slot, wav: bytes, error: null, trim: null, sampleRate: w.sampleRate })
      } catch (e) {
        items.push({ fileName, name: nameFor(fileName), slot: null, wav: null, error: errorText(e), trim: null, sampleRate: 0 })
      }
    }
    this.store.update((st) => ({ ...st, browser: { ...st.browser, draft: items } }))
  }

  setDraftSlot(index: number, slot: number | null): void {
    this.store.update((st) => {
      const d = st.browser.draft
      if (!d) return st
      return { ...st, browser: { ...st.browser, draft: d.map((item, i) => (i === index ? { ...item, slot } : item)) } }
    })
  }

  setDraftTrim(index: number, trim: TrimRange | null): void {
    this.store.update((st) => {
      const d = st.browser.draft
      if (!d) return st
      return { ...st, browser: { ...st.browser, draft: d.map((item, i) => (i === index ? { ...item, trim } : item)) } }
    })
  }

  dropDraft(): void {
    this.store.update((st) => ({ ...st, browser: { ...st.browser, draft: null, draftPad: null } }))
  }

  async uploadDraft(): Promise<void> {
    const s = this.conn.session
    if (!s) return
    const draft = this.store.get().browser.draft
    if (!draft) return
    const items = draft.flatMap((it) => (it.wav !== null && it.slot !== null ? [UploadItem(it.slot, it.name, it.wav, it.trim)] : []))
    if (items.length === 0) return
    const pad = this.store.get().browser.draftPad ?? null
    this.dropDraft()
    const done = await this.tasks.runTask(Strings.UPLOADING, (onProgress, signal) => upload(s, items, { onProgress, signal }))
    if (done !== null && pad === null) this.toast(Strings.uploaded(done.sounds))
    await this.refreshAll(true)
    // Live's EDIT: the new sound onto its pad (the device's list is fresh, so the toast names it).
    if (done !== null && pad !== null) {
      const t = this.editTarget(pad)
      if (t === null) return
      const slot = items[0]!.slot
      const r = await this.writePad(t, slot)
      if (r === null) return
      if (r.error !== null) this.toast(MirrorText.assignFailed(r.error), true)
      else this.padAssigned(pad, t, slot)
    }
  }

  /** Compares the backup with the device for this selection; the result shows in the restore sheet. */
  async compare(b: BackupRecord, sel: RestoreSelection): Promise<void> {
    const s = this.conn.session
    if (!s) return
    const result = await this.tasks.runTask(Strings.COMPARING, async (onProgress, signal) => {
      const bytes = await this.deps.library.bytes(b.id)
      const pak = await openPak(bytes)
      return compareWithDevice(s, pak, { slots: sel.slots, projects: sel.projects, onProgress, signal })
    })
    if (result !== null) this.store.update((st) => ({ ...st, diff: { backupId: b.id, selection: sel, result } }))
  }

  clearDiff(): void {
    this.store.update((st) => ({ ...st, diff: null }))
  }

  // ---------- playback ----------

  /**
   * Plays a sound of the device: Live's sample in memory, else arc's current
   * copy, else downloaded from the device (played first, then kept for Live).
   * Call from a tap.
   */
  async playDeviceSound(slot: number): Promise<void> {
    this.deps.player.resumeInGesture()
    const token = ++this.playToken
    const listed = this.store.get().browser.contents?.sounds.find((snd) => snd.slot === slot) ?? this.live.deviceSound(slot)
    // Already held here: no device needed.
    const held = listed === undefined ? null : await this.heldSound(slot, listed)
    if (token !== this.playToken) return
    if (held !== null) {
      await this.startSound(`device:${slot}`, held.pcm, held.channels, held.sampleRate)
      return
    }
    // Played straight from the list: read the channels and rate first when they aren't known yet.
    let d = this.store.get().browser.details.get(slot) ?? null
    if (d === null) {
      d = await this.tasks.exclusive(`play:${slot}`, false, (s) => soundDetails(s, slot))
      if (d !== null) {
        const got = d
        this.store.update((st) => ({ ...st, browser: { ...st.browser, details: new Map(st.browser.details).set(slot, got) } }))
      }
    }
    if (d === null) return
    if (token !== this.playToken) return
    // Not cancelled on stop: an interrupted download would leave the session out of step.
    const pcm = await this.tasks.exclusive(`play:${slot}`, false, (s) => download(s, slot))
    if (pcm === null) return
    // It plays first; then it is kept, so Live (and the next Play) has it without the device.
    const playing = token === this.playToken ? this.startSound(`device:${slot}`, pcm, Math.trunc(d.channels), Math.trunc(d.sampleRate)) : null
    const kept = this.store.get().browser.contents?.sounds.find((snd) => snd.slot === slot) ?? this.live.deviceSound(slot)
    if (kept !== undefined) void this.live.keepPadSound(slot, kept.name, kept.size, pcm, d.channels, d.sampleRate)
    await playing
  }

  /** A device sound held here, newest first: Live's sample in memory, else arc's copy while it is current. */
  private async heldSound(slot: number, e: SoundEntry): Promise<DecodedSound | null> {
    const mem = this.live.memorySound(slot, e.name)
    if (mem !== null) return mem
    const key = `${PAD_PREVIEW}${slot}:${e.size}:${e.name}`
    const hit = this.previews.get(key)
    if (hit !== null) return hit
    const wav = await this.live.currentCopy(slot, e.name, e.size)
    if (wav === null) return null
    let d: DecodedSound
    try {
      const w = decodeWav(wav)
      d = { pcm: w.pcm, channels: w.channels, sampleRate: Math.trunc(w.sampleRate) }
    } catch {
      // A copy that doesn't read: the device has the sound.
      return null
    }
    this.previews.put(key, d)
    return d
  }

  /**
   * Plays and says so when nothing will be heard. Where the sound went is
   * noted in the debug log.
   */
  private async startSound(key: string, pcm: Uint8Array, channels: number, sampleRate: number): Promise<void> {
    const r = await this.deps.player.play(key, pcm, channels, sampleRate)
    if (r.kind === 'failed') {
      this.trafficLog.note(`play ${key} failed: ${r.reason}`)
      this.toast(FeatureText.cantPlay(r.reason), true)
    } else {
      const secs = pcm.length / (2 * channels) / sampleRate
      this.trafficLog.note(FeatureText.playNote(key, sampleRate, channels, secs, r.route))
      if (this.deps.player.volumeOff()) this.toast(FeatureText.VOLUME_OFF)
    }
  }

  stopPlayback(): void {
    this.playToken++
    this.pattern.arpClear()
    this.live.stopAll()
    this.deps.player.stop()
  }

  // The last synth sounds the sheet's play key made, by their canonical text (SynthVoice.canonical), the oldest first.
  private readonly synthPreviews = new Map<string, Int16Array>()

  /**
   * The beat card sheet's play key on a synth row: [s] made in the browser
   * (SynthRender.render) and played, before IMPORT makes it. The last few
   * made are kept, so a second press plays at once. Call from a tap.
   */
  async playSynth(s: CardSynth): Promise<void> {
    this.deps.player.resumeInGesture()
    const token = ++this.playToken
    const text = SynthVoice.canonical(s)
    const r = await synthRender()
    const pcm = this.synthPreviews.get(text) ?? r.render(s)
    // Most recently played last, as Kotlin's access-ordered map keeps them.
    this.synthPreviews.delete(text)
    this.synthPreviews.set(text, pcm)
    for (const k of this.synthPreviews.keys()) {
      if (this.synthPreviews.size <= SYNTH_PREVIEWS) break
      this.synthPreviews.delete(k)
    }
    if (token === this.playToken) await this.startSound(`synth:${SynthVoice.tag(s)}`, r.pcmBytes(pcm), 1, SynthVoice.RATE)
  }

  /** Plays PCM that is already in memory (the trim preview). Call from a tap. */
  playNow(key: string, pcm: Uint8Array, channels: number, sampleRate: number): Promise<void> {
    this.deps.player.resumeInGesture()
    this.playToken++
    return this.startSound(key, pcm, channels, sampleRate)
  }

  // ---------- backup contents (additions) ----------

  async openContents(b: BackupRecord): Promise<void> {
    const cur = this.store.get().contents
    if (cur?.backupId === b.id && cur.pak !== null) return
    this.store.update((st) => ({ ...st, contents: { backupId: b.id, pak: null, error: null, durations: new Map() } }))
    let next: UiState['contents']
    try {
      const bytes = await this.deps.library.bytes(b.id)
      const pak = await openPak(bytes)
      const durations = new Map<number, number>()
      for (const [slot, snd] of pak.sounds) {
        let w
        try {
          w = decodeWav(snd.wav)
        } catch {
          continue
        }
        durations.set(slot, seconds(frames(w.pcm, w.channels), w.sampleRate))
      }
      next = { backupId: b.id, pak, error: null, durations }
    } catch (e) {
      next = { backupId: b.id, pak: null, error: errorText(e), durations: new Map() }
    }
    this.store.update((st) => (st.contents?.backupId !== b.id ? st : { ...st, contents: next }))
  }

  closeContents(): void {
    this.stopPlayback()
    this.store.update((st) => ({ ...st, contents: null }))
  }

  /** Plays a sound from an opened backup; no device needed. Call from a tap. */
  async playBackupSound(slot: number): Promise<void> {
    this.deps.player.resumeInGesture()
    const token = ++this.playToken
    const c = this.store.get().contents
    if (!c) return
    const snd = c.pak?.sounds.get(slot)
    if (!snd) return
    const key = `backup:${c.backupId}:${slot}`
    try {
      // Decoded once: playing it again starts at once.
      let d = this.previews.get(key)
      if (d === null) {
        const w = decodeWav(snd.wav)
        d = { pcm: w.pcm, channels: w.channels, sampleRate: w.sampleRate }
        this.previews.put(key, d)
      }
      await Promise.resolve()
      if (token !== this.playToken || this.store.get().contents?.backupId !== c.backupId) return
      await this.startSound(key, d.pcm, d.channels, d.sampleRate)
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }

  /** Compares two saved backups, the older one as the starting point (an addition). */
  async compareBackups(a: BackupRecord, b: BackupRecord): Promise<void> {
    const [old, next] = b.createdAt < a.createdAt ? [b, a] : [a, b]
    const current = this.store.get().pakCompare
    if (current && current.oldId === old.id && current.newId === next.id && (current.result !== null || current.error === null)) return
    const empty = { oldId: old.id, newId: next.id, result: null, oldNames: new Map<number, string>(), newNames: new Map<number, string>(), error: null }
    this.store.update((st) => ({ ...st, pakCompare: empty }))
    let ui: NonNullable<UiState['pakCompare']>
    try {
      const oldBytes = await this.deps.library.bytes(old.id)
      const newBytes = await this.deps.library.bytes(next.id)
      const o = await openPak(oldBytes)
      const n = await openPak(newBytes)
      const names = (snds: ReadonlyMap<number, PakSound>): Map<number, string> => new Map([...snds].map(([k, v]) => [k, v.name]))
      ui = { ...empty, result: comparePaks(o, n), oldNames: names(o.sounds), newNames: names(n.sounds) }
    } catch (e) {
      ui = { ...empty, error: errorText(e) }
    }
    this.store.update((st) => {
      const c = st.pakCompare
      return !c || c.oldId !== old.id || c.newId !== next.id ? st : { ...st, pakCompare: ui }
    })
  }

  closeCompare(): void {
    this.store.update((st) => ({ ...st, pakCompare: null }))
  }

  /** The bytes to export: "wav:N" (a sound's WAV) or "project:N" (a project as a .pak). */
  async exportBytes(backupId: string, what: string): Promise<Uint8Array> {
    // The open contents screen already holds the parsed backup.
    const c = this.store.get().contents
    const pak = c?.backupId === backupId && c.pak ? c.pak : await openPak(await this.deps.library.bytes(backupId))
    if (what.startsWith('wav:')) return soundWav(pak, toInt(what.slice(4)))
    if (what.startsWith('project:')) return exportProject(pak, toInt(what.slice(8)), this.deps.now())
    throw new Error(what)
  }

  // ---------- live mirror (an addition) ----------

  // These three leave [mirrorWanted] (what syncMirror last decided) alone:
  // changing it here made the next state change undo the call (openMirror
  // outside Live was paused at once, pauseMirror/closeMirror in Live reopened).

  /** Starts the mirror for the current connection (or shows "not connected"). */
  openMirror(): Promise<void> {
    return this.mirror.open()
  }

  /** Stops listening (background); the screen keeps its last state. */
  pauseMirror(): void {
    this.mirror.pause()
  }

  closeMirror(): void {
    this.mirror.close()
    // Write needs the mirror's read: the next one asks again.
    this.store.update((st) => (st.offlinePrompt === null ? st : { ...st, offlinePrompt: null }))
  }

  /** The sample on a pad in the mirror, once it is known. */
  mirrorName(pad: { readonly group: number; readonly offset: number }): string | null {
    return this.mirror.mirrorName(pad)
  }

  setPadOrder(order: PadOrder): void {
    this.mirror.setPadOrder(order)
    this.orderSet.value++
  }

  /** The pad order Live uses (for the settings page). */
  padOrder(): PadOrder {
    return this.mirror.padOrder()
  }

  /** Forgets which pad is which in Live (names are learned again as pads are pressed). */
  forgetLearned(): void {
    this.mirror.forgetLearned()
  }

  /** Opens Live's sound output (Live came on screen); driven by [setLive] / [tabChanged]. */
  openLiveAudio(): Promise<void> {
    return this.live.openAudio()
  }

  /** Closes it (Live left the screen); driven by [setLive] / [tabChanged]. */
  closeLiveAudio(): void {
    this.pattern.arpClear()
    this.live.closeAudio()
  }

  /**
   * Plays a Live pad's sample on the phone (arc's copy, else the newest
   * backup holding it, else, connected, the device) alongside whatever else
   * sounds, until [releasePad]; [hold] false (a screen reader's Play) plays
   * it to the end. The pad also becomes the KEYS sound. Call from the press.
   * [unsure]: a press on the scrolling page, settled by [keepPad] or [cutPad].
   * [at]: the press's event timeStamp, for the latency note.
   */
  playPad(pad: PhysicalPad, hold = true, unsure = false, at?: number): Promise<void> {
    const pressedAt = pressTime(at, this.deps.perfNow())
    const k = padKey(pad)
    // SAMPLE takes the press: held, it records into the pad (a screen reader's click latches a take).
    if (this.sample.open) {
      if (hold) this.sample.padDown(pad, pressedAt, unsure)
      else this.sample.latchTake(pad, pressedAt)
      return Promise.resolve()
    }
    // The order a press goes: STEP, ERASE, CORRECT, then play.
    if (this.pattern.stepping) {
      // Placed and sounded once it is a press, not a scroll ([keepPad]).
      if (hold && unsure) {
        this.pressUnsure.set(k, { kind: 'step', at: pressedAt })
        return Promise.resolve()
      }
      const done = this.stepPadDown(pad, hold, at)
      // A screen reader's click: a tap.
      if (hold) this.pressTaken.set(k, 'step')
      else this.pattern.stepUp(padVoice(pad))
      return done
    }
    if (!this.pattern.erasing && this.pattern.correcting) {
      if (!hold) {
        this.pattern.correctPadDown(pad, pressedAt)
        this.pattern.correctPadUp(pad, pressedAt)
      } else if (unsure) {
        this.pressUnsure.set(k, { kind: 'correct', at: pressedAt })
      } else {
        this.pressTaken.set(k, 'correct')
        this.pattern.correctPadDown(pad, pressedAt)
      }
      return Promise.resolve()
    }
    // The PAD flow of SCENE's CLIP row waiting for a pad: the tap is its, neither played nor recorded
    // (one a scroll may yet take, once kept: [keepPad]).
    if (!this.pattern.erasing && this.pattern.scenePadTap(pad, padVoice(pad), hold && unsure)) return Promise.resolve()
    // ERASE takes the press: nothing sounds, the pad's notes go (a screen reader's click is a tap).
    if (this.pattern.erasing) {
      if (!hold) {
        this.pattern.erasePadDown(pad, pressedAt)
        this.pattern.erasePadUp(pad, pressedAt)
      } else if (unsure) {
        this.eraseUnsure.set(padKey(pad), pressedAt)
      } else {
        this.pattern.erasePadDown(pad, pressedAt)
      }
      return Promise.resolve()
    }
    // The arp on (RPT): the press holds the pad for note repeat, not played or recorded itself.
    // One a scroll may yet take becomes the KEYS sound, and starts RECORD armed, once kept ([keepPad]).
    if (this.pattern.arpTakes(hold)) {
      if (!unsure) this.live.selectKeysPad(pad)
      this.pattern.arpPress(padVoice(pad), arpNote(pad, null), false, pressedAt, hold, unsure)
      return Promise.resolve()
    }
    const done = this.live.playPad(pad, hold, unsure, at)
    // PRACTICE scores the press (not one a scroll may yet take: Kotlin's unsure press returns before).
    if (!(hold && unsure)) this.pattern.practicePress(pad, pressedAt)
    this.pattern.press(pad, null, padVoice(pad), pressedAt, hold)
    return done
  }

  /**
   * [pad]'s sound heard whole, whatever the pads do now (SAMPLE's Play, a
   * screen reader's custom action on Android): not recorded into, not erased,
   * not put on the pattern.
   */
  hearPad(pad: PhysicalPad): Promise<void> {
    return this.live.playPad(pad, false)
  }

  /**
   * How [pad] plays on the phone: its sound settings as known, made a voice
   * shape; unknown, as a pad always has. KEYS ([keys]) plays each note on its
   * own, so LEGATO's one voice across notes becomes a held note there. Either
   * way it is on its group's FX bus, and ducks the sidechain's groups when it
   * is the source (KEYS' notes too, when their pad is).
   */
  private shapeFor(pad: { readonly group: number; readonly offset: number }, keys = false): Partial<VoiceShape> {
    const duck = duckSource(this.fx.desk.fx.peek(), pad)
    const s = this.padSettingsOf(pad)
    if (s === null) return duck ? { bus: pad.group, duckSource: true } : { bus: pad.group }
    return voiceShape(s, pad.group, keys, duck)
  }

  /** [pad]'s sound settings as arc knows them (Live's project), null when unknown. */
  private padSettingsOf(pad: { readonly group: number; readonly offset: number }): PadSettings | null {
    return this.padEdit.settingsOf(this.mirror.current?.target(pad) ?? null)
  }

  /**
   * The FX sheet's cap: [pad] plays as Live plays it, through the effects,
   * until [releaseTry]; a try, so never a pattern's note, nor ERASE's.
   */
  tryPad(pad: PhysicalPad, at?: number): Promise<void> {
    return this.live.playPad(pad, true, false, at)
  }

  /** The finger left the FX sheet's cap. */
  releaseTry(pad: PhysicalPad): void {
    this.live.releasePad(pad)
  }

  /**
   * A press in the open STEP panel on [pad]: placed on the cursor's step
   * with the panel's RECORD held, picked with NUDGE waiting, and sounding
   * unless it was picked; never recorded into the pattern.
   */
  private stepPadDown(pad: PhysicalPad, hold: boolean, at?: number): Promise<void> {
    const plays = this.pattern.stepDown(padVoice(pad), { pad, semitones: null })
    return plays ? this.live.playPad(pad, hold, false, at) : Promise.resolve()
  }

  /** A long press on [pad] in the STEP panel: picked for − / + (every pitch on it); false when it has no note on the step. */
  stepPadPick(pad: PhysicalPad): boolean {
    return this.pattern.stepPick({ pad, semitones: null })
  }

  /** KEYS in the STEP panel: a long press on MIDI [note] of the KEYS sound picks that note, as [stepPadPick]. */
  stepNotePick(note: number): boolean {
    const pad = this.store.get().keysPad
    return pad !== null && this.pattern.stepPick({ pad, semitones: note - Keys.ROOT_NOTE })
  }

  /** The unsure press on the pad was a press after all: it becomes the KEYS sound (and one not in memory loads). */
  keepPad(pad: PhysicalPad): Promise<void> {
    if (this.sample.open) {
      this.sample.padKept(pad)
      return Promise.resolve()
    }
    // One the PAD flow was waiting for: its tap.
    if (this.pattern.sceneTapKept(pad, padVoice(pad))) return Promise.resolve()
    // One the arp holds: neither played nor recorded itself.
    if (this.pattern.arpKeep(padVoice(pad))) {
      this.live.selectKeysPad(pad)
      return Promise.resolve()
    }
    const k = padKey(pad)
    const u = this.pressUnsure.get(k)
    if (u !== undefined) {
      this.pressUnsure.delete(k)
      this.pressTaken.set(k, u.kind)
      if (u.kind === 'correct') {
        this.pattern.correctPadDown(pad, u.at)
        return Promise.resolve()
      }
      return this.stepPadDown(pad, true, u.at)
    }
    const erasedAt = this.eraseUnsure.get(padKey(pad))
    if (erasedAt !== undefined) {
      this.eraseUnsure.delete(padKey(pad))
      this.pattern.erasePadDown(pad, erasedAt)
      return Promise.resolve()
    }
    return this.live.keepPad(pad)
  }

  /** The finger left the pad: its sound fades out. [at]: the lift's event timeStamp, for the note's gate. */
  releasePad(pad: PhysicalPad, at?: number): void {
    if (this.sample.open) return this.sample.padUp(pad, pressTime(at, this.deps.perfNow()))
    // Unsure for the PAD flow and lifted inside the scroll window: its tap.
    if (this.pattern.sceneTapKept(pad, padVoice(pad))) return
    // One the arp holds, unsure and lifted inside the scroll window, was a tap; its note goes with the finger (unless latched).
    if (this.pattern.arpKeep(padVoice(pad))) this.live.selectKeysPad(pad)
    this.pattern.arpRelease(padVoice(pad))
    const releasedAt = pressTime(at, this.deps.perfNow())
    const k = padKey(pad)
    // Unsure in STEP or CORRECT and lifted inside the scroll window: a tap.
    const u = this.pressUnsure.get(k)
    if (u !== undefined) {
      this.pressUnsure.delete(k)
      if (u.kind === 'correct') {
        this.pattern.correctPadDown(pad, u.at)
        this.pattern.correctPadUp(pad, releasedAt)
      } else {
        void this.stepPadDown(pad, false, u.at)
        this.pattern.stepUp(padVoice(pad))
      }
      return
    }
    const taken = this.pressTaken.get(k)
    if (taken !== undefined) {
      this.pressTaken.delete(k)
      if (taken === 'correct') {
        this.pattern.correctPadUp(pad, releasedAt)
      } else {
        this.live.releasePad(pad)
        this.pattern.stepUp(padVoice(pad))
      }
      return
    }
    // Unsure in ERASE and lifted inside the scroll window: a tap.
    const erasedAt = this.eraseUnsure.get(padKey(pad))
    if (erasedAt !== undefined) {
      this.eraseUnsure.delete(padKey(pad))
      this.pattern.erasePadDown(pad, erasedAt)
    }
    this.pattern.erasePadUp(pad, releasedAt)
    this.live.releasePad(pad)
    this.pattern.release(padVoice(pad), releasedAt)
  }

  /** The press on the pad turned into a scroll (the all-groups page): its sound ends at once. */
  cutPad(pad: PhysicalPad): void {
    if (this.sample.open) return this.sample.padCut(pad)
    if (this.pattern.sceneTapCut(padVoice(pad))) return
    // Nor does it repeat.
    this.pattern.arpCut(padVoice(pad))
    const k = padKey(pad)
    if (this.pressUnsure.delete(k)) return
    const taken = this.pressTaken.get(k)
    if (taken !== undefined) {
      this.pressTaken.delete(k)
      if (taken === 'correct') this.pattern.correctPadUp(pad, this.deps.perfNow())
      else {
        this.live.cutPad(pad)
        this.pattern.stepUp(padVoice(pad))
      }
      return
    }
    this.eraseUnsure.delete(padKey(pad))
    this.pattern.eraseCut(pad)
    this.live.cutPad(pad)
    this.pattern.cut(padVoice(pad))
  }

  /**
   * PROJECT's tap: connected, the EP-133 switches to the next project and
   * Live follows it; offline, Live shows the next of its views (the last
   * read's project and the factory pack's), in arc only.
   */
  stepProject(): void {
    this.mirror.stepProject()
  }

  /** PROJECT held, project [n] (1..9) picked on the pads or the sheet: as [stepProject] would go there. */
  selectProject(n: number): void {
    this.mirror.selectProject(n)
  }

  /** The sound KEYS plays: the pad last tapped, or last played on the device in the pads view. */
  selectKeysPad(pad: PhysicalPad): void {
    this.live.selectKeysPad(pad)
  }

  /** Plays MIDI [note] on the KEYS sound (a grid key or a piano key) until [releaseNote]; [hold] false plays to the end. Call from the press ([at]: its timeStamp). */
  playNote(note: number, hold = true, at?: number): Promise<void> {
    const pressedAt = pressTime(at, this.deps.perfNow())
    const pad = this.store.get().keysPad
    // In the STEP panel a key places, picks or sounds its note there.
    if (this.pattern.stepping) {
      if (pad === null) {
        this.toastOnce(MirrorText.PICK_SOUND)
        return Promise.resolve()
      }
      const plays = this.pattern.stepDown(noteVoice(note), { pad, semitones: note - Keys.ROOT_NOTE })
      const done = plays ? this.live.playNote(note, hold, at) : Promise.resolve()
      // A screen reader's click: a tap.
      if (hold) this.pressTaken.set(1000 + note, 'step')
      else this.pattern.stepUp(noteVoice(note))
      return done
    }
    // CORRECT while playing: a key corrects its note on the KEYS sound, silently.
    if (!this.pattern.erasing && this.pattern.correcting) {
      if (pad !== null) {
        this.pattern.correctPadDown(pad, pressedAt, note - Keys.ROOT_NOTE)
        if (!hold) this.pattern.correctPadUp(pad, pressedAt, note - Keys.ROOT_NOTE)
        else this.pressTaken.set(1000 + note, 'correct')
      }
      return Promise.resolve()
    }
    // ERASE takes the note: its notes on the KEYS sound go.
    if (this.pattern.erasing) {
      if (pad !== null) {
        this.pattern.erasePadDown(pad, pressedAt, note - Keys.ROOT_NOTE)
        if (!hold) this.pattern.erasePadUp(pad, pressedAt, note - Keys.ROOT_NOTE)
      }
      return Promise.resolve()
    }
    // The arp on: the note joins the arp's, neither played nor recorded itself.
    if (this.pattern.arpTakes(hold)) {
      if (pad === null) this.toastOnce(MirrorText.PICK_SOUND)
      else this.pattern.arpPress(noteVoice(note), arpNote(pad, note - Keys.ROOT_NOTE), true, pressedAt, hold)
      return Promise.resolve()
    }
    const done = this.live.playNote(note, hold, at)
    if (pad !== null) this.pattern.press(pad, note - Keys.ROOT_NOTE, noteVoice(note), pressedAt, hold)
    return done
  }

  /** The debug screen's latencyHint choice: Live's output reopens at the new hint. */
  setLiveLatencyHint(choice: WebLatencyHint): void {
    this.deps.liveAudio.setLatencyHint?.(choice)
  }

  /** Live's VOLUME (0..1): the speakers' share of the mix, kept in this browser. */
  setLiveVolume(v: number): void {
    this.deps.liveAudio.setOutputVolume?.(v)
  }

  /**
   * TEMPO's click level (0..1, heard at its square; 0 silent): kept in this
   * browser. Whether the click is on stays [pattern]'s setClick: the caller
   * turns it on or off where the level leaves or reaches 0, if it wants to.
   */
  setClickLevel(v: number): void {
    this.deps.liveAudio.setClickLevel?.(v)
  }

  /** KEYS [note] held at [pressure] (the pointer's own, while the arp is on): its velocity, on a device that tells pressure. */
  notePressure(note: number, pressure: number): void {
    this.pattern.arpPressure(noteVoice(note), pressure)
  }

  /** [pad] held at [pressure] (the pointer's own, while note repeat is on): its velocity, on a device that tells pressure. */
  padPressure(pad: PhysicalPad, pressure: number): void {
    this.pattern.arpPressure(padVoice(pad), pressure)
  }

  /** The latency test's Reset: every engine's times go (the engines tried keep their rows). */
  resetLatency(): void {
    this.live.resetLatency()
  }

  /** The last finger left the note: it fades out. */
  releaseNote(note: number, at?: number): void {
    // A note the arp holds goes with the finger (unless latched).
    this.pattern.arpRelease(noteVoice(note))
    const pad = this.store.get().keysPad
    const taken = this.pressTaken.get(1000 + note)
    if (taken !== undefined) {
      this.pressTaken.delete(1000 + note)
      if (taken === 'correct') {
        if (pad !== null) this.pattern.correctPadUp(pad, pressTime(at, this.deps.perfNow()), note - Keys.ROOT_NOTE)
      } else {
        this.pattern.stepUp(noteVoice(note))
      }
      // A key held from before still lets go of its note.
      this.live.releaseNote(note)
      return
    }
    if (pad !== null) this.pattern.erasePadUp(pad, pressTime(at, this.deps.perfNow()), note - Keys.ROOT_NOTE)
    this.live.releaseNote(note)
    this.pattern.release(noteVoice(note), pressTime(at, this.deps.perfNow()))
  }

  // ---------- Live's EDIT: another sound on a pad (an addition, see device.assignPad) ----------

  /**
   * The device's sounds as Live knows them, by slot: the Device tab's list
   * when it has been read, else the one Live's own read made. For the pad
   * sheet and the Sounds tab.
   */
  liveSounds(): readonly SoundEntry[] {
    // Offline: the list the pads shown come from (the last read's, or the factory pack's).
    const off = this.offlineSounds()
    if (off !== null) return (off.base === SoundSource.FACTORY ? off.factory : off.device) ?? []
    return this.store.get().browser.contents?.sounds ?? this.live.deviceSoundList()
  }

  /** The sounds Live offers without the device, while it shows the last read (MirrorUi.offlineSounds). */
  private offlineSounds(): OfflineSounds | null {
    if (this.mirror.offline === null) return null
    return this.store.get().mirror?.offlineSounds ?? null
  }

  /**
   * The name of the sound on [pad] now, as its pad record says (the mirror's
   * own name for it waits for a learned link); null when unknown or empty.
   * Offline, its change in arc first.
   */
  padSoundName(pad: PhysicalPad): string | null {
    const t = this.editTarget(pad, true)
    const slot = t?.slot ?? null
    if (slot === null) return null
    const local = this.mirror.offline?.localOf(pad) ?? null
    if (local !== null) return local.name
    return this.soundName(slot)
  }

  /** The list [pad]'s sound comes from offline: its change's, else the pads' own; null when connected. */
  padSource(pad: PhysicalPad): SoundSource | null {
    const off = this.offlineSounds()
    if (off === null) return null
    return this.mirror.offline?.localOf(pad)?.source ?? off.base
  }

  /**
   * Offline, the slot the last read has on [pad], under any change in arc:
   * the pad sheet keeps it pickable, to take the change back. Null when connected.
   */
  padReadSlot(pad: PhysicalPad): number | null {
    const m = this.mirror.offline
    const t = m !== null ? this.editTarget(pad, true) : null
    return m === null || t === null ? null : m.slotAt(t.group, t.pad)
  }

  /** A device sound's name for a toast: its name, else its slot number. */
  private soundName(slot: number): string {
    return this.liveSounds().find((snd) => snd.slot === slot)?.name ?? FeatureText.slot(slot)
  }

  /** Whether the EP-133 is connected and read (the pads can be written). */
  private get deviceReady(): boolean {
    return this.conn.session !== null && this.store.get().device !== null
  }

  /**
   * Where [pad]'s sound is set now (its project, pad file and slot), or
   * null, saying why, when it can't be changed: not connected (and no last
   * read shown, where a change stays in arc), or the active project not read yet.
   */
  editTarget(pad: PhysicalPad, quiet = false): PadTarget | null {
    if (!this.deviceReady && this.mirror.offline === null) {
      if (!quiet) this.toast(MirrorText.EDIT_OFFLINE)
      return null
    }
    const m = this.mirror.current
    const t = m?.target(pad) ?? null
    if (t === null && !quiet) {
      // A known project but no pad number: the device numbers its pads otherwise than arc guessed.
      const unknownPad = m != null && m.snapshot(this.deps.perfNow()).activeProject !== null && m.padNumber(pad) === null
      this.toast(unknownPad ? MirrorText.EDIT_PRESS_FIRST : MirrorText.EDIT_NO_PROJECT)
    }
    return t
  }

  /**
   * EDIT's sheet opened on [pad]: its sound settings show as arc knows them
   * and, connected, are read from the EP-133 (PadEditDesk.open); none for a
   * pad that can't be changed or has no sound.
   */
  openPadEdit(pad: PhysicalPad): void {
    const t = this.editTarget(pad, true)
    if (t === null) this.padEdit.close()
    else this.padEdit.open(pad, t)
  }

  /** EDIT's sheet closed: a turn not yet written still goes on the device. */
  closePadEdit(): void {
    this.padEdit.close()
  }

  /** A knob turned on the open pad sheet: the pad plays so at once, and the EP-133 gets it once the turning rests. */
  adjustPad(settings: PadSettings): void {
    this.padEdit.adjust(settings)
  }

  /** Writes [slot] onto [t]'s pad; the error text, null when done (or nothing was written: busy). */
  private async writePad(t: PadTarget, slot: number): Promise<{ error: string | null } | null> {
    return this.tasks.exclusive('assign', true, async (s) => {
      try {
        await writePadSound(s, t.project, t.group, t.pad, slot)
        return { error: null }
      } catch (e) {
        return { error: errorText(e) }
      }
    })
  }

  /**
   * Puts device sound [slot] on Live's [pad] in the active project, at
   * once: the mirror's names follow, and the toast offers UNDO (when the
   * sound it had is known). Offline, [slot] of [source]'s list goes on the
   * pad in arc only ([assignOffline]). Resolves true when the pad took it.
   */
  async assignPad(pad: PhysicalPad, slot: number, source: SoundSource = SoundSource.DEVICE): Promise<boolean> {
    const t = this.editTarget(pad)
    if (t === null) return false
    if (!this.deviceReady) return this.assignOffline(pad, t, slot, source)
    // The factory list is only offered offline: its slot isn't the device's sound.
    if (source !== SoundSource.DEVICE) return false
    if (t.slot === slot) return true
    const r = await this.writePad(t, slot)
    if (r === null) return false
    if (r.error !== null) {
      this.toast(MirrorText.assignFailed(r.error), true)
      return false
    }
    this.padAssigned(pad, t, slot)
    return true
  }

  /** An offline change's kit: a factory sound's (the factory list's, MirrorUi.kit), when it isn't the EP-133's (OfflinePad.kit). */
  private padKit(source: SoundSource): { kit?: FactoryKitId } {
    const kit = FactoryKit.ofId(this.store.get().mirror?.kit) ?? this.live.factoryKit()
    return source === SoundSource.FACTORY && kit !== FactoryKit.EP133 ? { kit: kit.id } : {}
  }

  /** [pad] took [slot] (its target was [t]): names follow, and a toast with UNDO when the old sound is known. */
  private padAssigned(pad: PhysicalPad, t: PadTarget, slot: number): void {
    this.mirror.assigned(t, slot)
    const text = MirrorText.assigned(pad, this.soundName(slot))
    const old = t.slot
    // An empty or unrecorded pad has no sound to put back.
    if (old === null) {
      this.toast(text)
      return
    }
    this.toastWith(text, MirrorText.UNDO, () => void this.undoAssign(pad, { ...t, slot }, old))
  }

  /**
   * Offline: [slot] of [source]'s list on [pad] (its target [t]) in arc
   * only, until the EP-133 connects. A device sound arc can't play is
   * refused, but the read's own sound back on the pad (playable or not)
   * drops the change. No UNDO: the sheet puts any sound back.
   */
  private async assignOffline(pad: PhysicalPad, t: PadTarget, slot: number, source: SoundSource): Promise<boolean> {
    const m = this.mirror.offline
    const off = this.offlineSounds()
    const readSlot = m?.slotAt(t.group, t.pad) ?? null
    const snd = off === null ? null : offlinePick(off, slot, source, readSlot)
    if (m === null || snd === null) {
      this.toast(MirrorText.NEEDS_DEVICE)
      return false
    }
    const pads = await this.live.loadOfflinePads()
    if (this.mirror.offline !== m) return false
    const next = offlineAssign(pads, t, slot, snd.name, source, readSlot, this.padKit(source))
    this.live.setOfflinePads(next)
    m.setLocal(next)
    // The new sound comes with its own settings, as on the device.
    this.padEdit.forget(t)
    this.mirror.localChanged()
    this.toast(MirrorText.assignedOffline(pad, snd.name))
    return true
  }

  /** Reset pads: the offline changes go (recordings to Takes), and the pads show what the last read had. */
  async resetOfflinePads(): Promise<void> {
    this.pattern.forgetOfflineUndos()
    const moved = await this.dropOfflinePads()
    this.padEdit.saveOffline(OfflinePadSettings.EMPTY)
    void this.padEdit.padsOffline()
    const m = this.mirror.offline
    if (m !== null) {
      m.setLocal(await this.live.loadOfflinePads())
      this.mirror.localChanged()
      this.pattern.refreshPlan()
    }
    this.toast(MirrorText.PADS_RESET + samplesMoved(moved))
  }

  /** Drops the offline pad changes but the recordings uploading now, the other recordings moved to Takes; how many were. */
  private async dropOfflinePads(): Promise<number> {
    const uploading = this.sample.uploadingNow()
    const list = (await this.live.loadOfflinePads()).list
    const going = (p: OfflinePad): boolean => p.file != null && uploading.has(p.file)
    this.live.setOfflinePads({ list: list.filter(going) })
    return this.sample.recordingsToTakes(list.filter((p) => !going(p)))
  }

  /**
   * SAMPLE's upload of a recording kept: [wav] into a free slot ([slot] when
   * the review picked one), then onto [t]'s pad, while Live plays on, its
   * progress to [onProgress]. The pad's copy is kept, then the mirror's
   * names and the pad follow. The slot, or null once a toast said why not.
   */
  private async uploadRecording(name: string, wav: Uint8Array, t: PadTarget, slot: number | null, onProgress: (fraction: number) => void): Promise<number | null> {
    const s = this.conn.session
    if (s === null) {
      this.toast(MirrorText.EDIT_OFFLINE)
      return null
    }
    let error: string | null = null
    let into: number | null = null
    // After whatever holds the device, waiting again when something took it first.
    while (into === null && error === null && this.conn.session === s) {
      await this.store.waitFor((st) => !st.busy)
      const occupied = this.store.get().browser.contents?.occupiedSlots ?? new Set(this.live.deviceSoundList().map((snd) => snd.slot))
      into = await this.tasks.exclusive('upload', true, async (ss) => {
        try {
          return await uploadToPad(ss, name, wav, occupied, t, null, { onProgress: (p) => onProgress(p.fraction) }, slot)
        } catch (e) {
          error = errorText(e)
          return null
        }
      })
    }
    if (error !== null) this.toast(MirrorText.uploadFailed(error), true)
    if (into === null) {
      if (this.conn.session !== s) this.toast(MirrorText.EDIT_OFFLINE)
      return null
    }
    await this.padUploaded(into, wav, t)
    return into
  }

  /**
   * [wav] (named after [name]) into the first free slot, then onto [t]'s
   * pad, as a task with the progress sheet (ArcController.uploadBytesToPad
   * with task on). The mirror's names and the pad follow ([padUploaded]).
   * The slot, or null once a toast said why not (the task's own error, or
   * the connection gone).
   */
  private async uploadBytesToPad(s: Session, name: string, wav: Uint8Array, t: PadTarget): Promise<number | null> {
    const into = await this.tasks.runTask(Strings.UPLOADING, (onProgress, signal) => {
      const occupied = this.store.get().browser.contents?.occupiedSlots ?? new Set(this.live.deviceSoundList().map((snd) => snd.slot))
      return uploadToPad(s, name, wav, occupied, t, null, { onProgress, signal })
    })
    if (into === null) {
      // runTask showed its own error; a connection gone while waiting needs saying.
      if (this.conn.session !== s) this.toast(MirrorText.EDIT_OFFLINE)
      return null
    }
    await this.padUploaded(into, wav, t)
    return into
  }

  /** After [wav] went into [into] and onto [t]'s pad: the device's names read again, the pad's copy kept, and the mirror's pad follows. */
  private async padUploaded(into: number, wav: Uint8Array, t: PadTarget): Promise<void> {
    // The new sound's name and size, and the space left (SAMPLE's "Disk low").
    await this.refreshAll(true)
    const e = this.store.get().browser.contents?.sounds.find((snd) => snd.slot === into)
    // Kept before the pad's copy is looked for, so the copy never reads it back.
    if (e !== undefined) {
      try {
        const w = decodeWav(wav)
        await this.live.keepPadSound(into, e.name, e.size, w.pcm, w.channels, w.sampleRate)
      } catch {
        // Its copy is read from the device instead.
      }
    }
    const m = this.mirror.current
    this.mirror.assigned({ ...t, slot: t.slot ?? m?.slotAt(t.group, t.pad) ?? null }, into)
  }

  /** The EP-133 was read: with offline pad changes kept, it asks whether to write them (UiState.offlinePrompt). */
  async offerOfflinePads(): Promise<void> {
    // Still writing them (Live left and came back meanwhile): not asked again.
    if (this.offlineWrite !== null) return
    // Recordings uploading now aren't asked about: they are on their way already.
    const uploading = this.sample.uploadingNow()
    const pads = (await this.live.loadOfflinePads()).list.filter((p) => p.file == null || !uploading.has(p.file))
    // The recordings counted apart from the other changes (ArcController's samples / changes).
    const samples = pads.filter((p) => p.source === SoundSource.RECORDED).length
    const changes = pads.length - samples + (await this.padEdit.offlineCount())
    if (changes + samples === 0 || !this.deviceReady) return
    this.store.update((st) => ({ ...st, offlinePrompt: { changes, samples } }))
  }

  /**
   * Write: the offline changes that still fit go on the EP-133 one by one
   * (OfflinePads.fits: made on its active project, the same sound still in
   * that slot); the rest are skipped. Then they are cleared, and the toast
   * counts both. The connection going meanwhile keeps the ones not written
   * yet, for the next read to ask about. A Write while one runs is the
   * same one.
   */
  writeOfflinePads(): Promise<void> {
    this.store.update((st) => ({ ...st, offlinePrompt: null }))
    if (this.offlineWrite !== null) return this.offlineWrite
    const w = this.writeOfflinePadsNow().finally(() => {
      if (this.offlineWrite === w) this.offlineWrite = null
    })
    this.offlineWrite = w
    return w
  }

  private async writeOfflinePadsNow(): Promise<void> {
    const s = this.conn.session
    // The mirror's read is what the changes are checked against: wait for it.
    await this.store.waitFor((st) => st.mirror?.loading !== true)
    const m = this.mirror.current
    if (s === null || this.conn.session !== s || m === null || this.mirror.offline !== null || !this.deviceReady) {
      this.toast(MirrorText.EDIT_OFFLINE)
      return
    }
    // Recordings uploading now are left to their upload (SampleDesk).
    const uploading = this.sample.uploadingNow()
    const pads = (await this.live.loadOfflinePads()).list.filter((p) => p.file == null || !uploading.has(p.file))
    // Whatever goes on the device or is dropped now is not an import's to bring back.
    this.pattern.forgetOfflineUndos()
    let written = 0
    let skipped = 0
    // Recordings that couldn't go on: to Takes, never dropped.
    const unplaced: OfflinePad[] = []
    // What the connection going keeps: the changes not written yet (and what came since).
    const keepUnwritten = async (i: number): Promise<void> => {
      const done = pads.slice(0, i)
      this.live.setOfflinePads({ list: (await this.live.loadOfflinePads()).list.filter((x) => !done.some((d) => sameChange(d, x))) })
      await this.sample.recordingsToTakes(unplaced)
    }
    for (const [i, p] of pads.entries()) {
      // Replaced meanwhile by a take kept on its pad (which goes up on its own, the old one into Takes).
      if (!(await this.live.loadOfflinePads()).list.some((x) => sameChange(x, p))) continue
      const names = new Map(this.liveSounds().map((snd) => [snd.slot, snd.name]))
      if (!OfflinePads.fits(p, m.snapshot(this.deps.perfNow()).activeProject, names)) {
        skipped++
        if (p.source === SoundSource.RECORDED) unplaced.push(p)
        continue
      }
      // A recording: never on the device yet, whatever the pad has now it goes on it.
      if (p.source === SoundSource.RECORDED) {
        const into = this.conn.session === s ? await this.sample.uploadRecorded(p, physicalPadOf(m, p.group, p.pad)) : null
        if (into !== null) written++
        else if (this.conn.session !== s) return keepUnwritten(i)
        else {
          skipped++
          unplaced.push(p)
        }
        continue
      }
      const now = m.slotAt(p.group, p.pad)
      if (now === p.slot) {
        written++
        continue
      }
      // One write at a time, each after whatever holds the device.
      await this.store.waitFor((st) => !st.busy)
      const t: PadTarget = { project: p.project, group: p.group, pad: p.pad, slot: now }
      const r = this.conn.session === s ? await this.writePad(t, p.slot) : null
      if (r !== null && r.error === null) {
        this.mirror.assigned(t, p.slot)
        written++
      } else if (this.conn.session !== s) {
        // The connection went: this change and the rest are kept.
        return keepUnwritten(i)
      } else {
        if (r !== null && r.error !== null) this.toast(MirrorText.assignFailed(r.error), true)
        skipped++
      }
    }
    // Changes made meanwhile (a recording kept) stay for their own upload or the next question.
    this.live.setOfflinePads({ list: (await this.live.loadOfflinePads()).list.filter((x) => !pads.some((d) => sameChange(d, x))) })
    await this.sample.recordingsToTakes(unplaced)
    // Then the settings turned offline, on the pads of the project they were turned in that still
    // hold the sound they were turned for: only what was turned changes, the rest is the device's now.
    const turned = await this.padEdit.writeOffline(s, m.snapshot(this.deps.perfNow()).activeProject, (g, p) => m.slotAt(g, p))
    if (turned.lost) return
    this.toast(MirrorText.offlineWritten(written + turned.written, skipped + turned.skipped))
  }

  /** Discard: the offline changes go; the EP-133 keeps what it has. */
  async discardOfflinePads(): Promise<void> {
    this.store.update((st) => ({ ...st, offlinePrompt: null }))
    this.pattern.forgetOfflineUndos()
    const moved = await this.dropOfflinePads()
    this.padEdit.saveOffline(OfflinePadSettings.EMPTY)
    this.toast(MirrorText.OFFLINE_DISCARDED + samplesMoved(moved))
  }

  /**
   * Previews [slot] of [source]'s list: connected, a device sound as
   * [playDeviceSound] plays it; offline, from arc's copies, a backup or the
   * factory pack (cached with the previews), else a toast says there's no
   * copy. Call from a tap.
   */
  async playLiveSound(slot: number, source: SoundSource): Promise<void> {
    if (this.deviceReady && source === SoundSource.DEVICE) return this.playDeviceSound(slot)
    this.deps.player.resumeInGesture()
    const token = ++this.playToken
    const off = this.offlineSounds()
    const name = (source === SoundSource.FACTORY ? off?.factory : off?.device)?.find((e) => e.slot === slot)?.name
    if (name === undefined) return
    // A factory sound's preview is its pack's: the other kit's in that slot is another sound.
    const key = `${PAD_PREVIEW}${source}:${slot}:${name}` + (source === SoundSource.FACTORY ? `:${this.live.factoryPack()?.id ?? ''}` : '')
    let d = this.previews.get(key)
    if (d === null) {
      try {
        d = await this.live.offlineSound(slot, name, source === SoundSource.FACTORY)
      } catch {
        d = null
      }
      if (d !== null) this.previews.put(key, d)
    }
    if (token !== this.playToken) return
    if (d === null) {
      this.toast(WebText.LIVE_NO_COPY)
      return
    }
    await this.startSound(`${source}:${slot}`, d.pcm, d.channels, d.sampleRate)
  }

  /** UNDO: [old] back onto the pad [now] describes. */
  private async undoAssign(pad: PhysicalPad, now: PadTarget, old: number): Promise<void> {
    const r = await this.writePad(now, old)
    if (r === null) return
    if (r.error !== null) {
      this.toast(MirrorText.undoFailed(r.error), true)
      return
    }
    this.mirror.assigned(now, old)
    this.toast(MirrorText.restored(pad, this.soundName(old)))
  }

  /**
   * EDIT's "Upload a new sample…" (or a WAV dropped on a pad): the file goes
   * into the upload sheet as for the Device tab (a free slot, Trim), and
   * once uploaded onto [pad]. Only the first file is used.
   */
  async uploadForPad(pad: PhysicalPad, files: readonly ReadableFile[]): Promise<void> {
    if (files.length === 0) return
    // Offline a pad changes in arc only: an upload needs the EP-133.
    if (!this.deviceReady) {
      this.toast(MirrorText.EDIT_OFFLINE)
      return
    }
    if (this.editTarget(pad) === null) return
    // The free slots come from the device's list: read it first if the Device tab hasn't.
    if (this.store.get().browser.contents === null) await this.refreshAll(true)
    if (this.store.get().browser.contents === null) return
    await this.pickForUpload(files.slice(0, 1))
    this.store.update((st) => (st.browser.draft ? { ...st, browser: { ...st.browser, draftPad: pad } } : st))
  }

  /**
   * WAVs dropped on Live's Sounds tab: the upload sheet, as for the Device
   * tab's Add (the free slots come from the device's list, read first if needed).
   */
  async dropSamples(files: readonly ReadableFile[]): Promise<void> {
    if (files.length === 0) return
    if (this.conn.session === null || this.store.get().device === null) {
      this.toast(MirrorText.EDIT_OFFLINE)
      return
    }
    if (this.store.get().browser.contents === null) await this.refreshAll(true)
    if (this.store.get().browser.contents === null) return
    await this.pickForUpload(files)
  }

  /** The picker for [uploadForPad]; call from a tap. */
  async pickForPad(pad: PhysicalPad): Promise<void> {
    if (!this.deviceReady) {
      this.toast(MirrorText.EDIT_OFFLINE)
      return
    }
    if (this.editTarget(pad) === null) return
    const files = await this.deps.files.pick({ accept: WAV_ACCEPT, multiple: false })
    await this.uploadForPad(pad, files)
  }

  /** Space taken by Live's copies of the device's sounds, in bytes (for Settings). */
  padSoundsSize(): Promise<number> {
    return this.live.padSoundsSize()
  }

  /** Clears Live's copies of the device's sounds (Settings). */
  async clearPadSounds(): Promise<void> {
    this.previews.clear(PAD_PREVIEW)
    await this.live.clearPadSounds()
    // Offline, the device sounds only those copies had are dimmed now.
    await this.mirror.refreshOffline()
  }

  // ---------- library folder ----------

  /**
   * Brings the library back from a folder (a library folder from another
   * browser, or the Android app's Documents/arc). Settings kept there return
   * too. A writable folder becomes the library folder, and the library is
   * copied into it.
   */
  async restoreFromFolder(target: ExternalTarget): Promise<void> {
    const lib = this.deps.library
    try {
      const { count, settings, live } = await lib.restoreFrom(target, (bytes) => describeForRestore(bytes, () => this.deps.now()))
      // Pads learned since the reinstall stay (the folder's fill in the rest), as does a pad order chosen since.
      this.deps.mirrorPrefs.fromIndex(settings)
      this.deps.settings.fromIndex(settings)
      await this.live.restoreLastRead(live)
      // library.json was rewritten before these were applied: write them into it now.
      await this.syncIndex()
      // Its own failure must not hide that the restore worked.
      if (!target.readOnly && lib.target === target) await this.reconcile()
      this.store.update((s) => ({ ...s, folderPicked: lib.folderPicked, folderStatus: lib.target ? 'granted' : s.folderStatus, folderName: lib.target?.name ?? null }))
      this.toast(count === 0 ? FeatureText.NOTHING_TO_RESTORE : FeatureText.restored(count))
    } catch (e) {
      const msg = errorText(e)
      this.toast(msg === FeatureText.PICK_ARC_FOLDER ? WebText.PICK_ARC_FOLDER : msg, true)
    }
  }

  /**
   * The folder picker (MainActivity folderLauncher); call from a tap. Picks
   * a writable folder where the browser can, else a read-only one through
   * <input webkitdirectory>, then restores from it.
   */
  async pickFolder(): Promise<void> {
    const { files } = this.deps
    let target: ExternalTarget | null
    try {
      if (files.canPickFolder()) {
        target = await files.pickFolder()
      } else {
        const picked = await files.pick({ directory: true, multiple: true })
        target = picked.length === 0 ? null : new FileListTarget(picked)
      }
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    if (target) await this.restoreFromFolder(target)
  }

  /** From the "Reconnect library folder" tap: asks again for the remembered folder, then catches it up. */
  async reconnectFolder(): Promise<void> {
    const lib = this.deps.library
    let status: UiState['folderStatus']
    try {
      status = await lib.reconnectFolder()
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    this.store.update((s) => ({ ...s, folderStatus: status, folderPicked: lib.folderPicked, folderName: lib.target?.name ?? null }))
    if (status === 'granted') await this.reconcile()
  }

  /** runCatching { library.reconcile() }: a failed catch-up is tried again next start. */
  private async reconcile(): Promise<void> {
    try {
      await this.deps.library.reconcile()
    } catch {
      // Copy errors are reported through onExternalError; a database error waits for the next start.
    }
  }

  /** "Export library": every .pak plus library.json as one zip (browsers without a folder picker). */
  async exportLibrary(): Promise<void> {
    try {
      const zip = await this.deps.library.exportZip()
      await this.deps.files.save(LIBRARY_ZIP, zip, 'application/zip')
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }

  setSearch(query: string): void {
    // The field shows what was typed at once; results follow.
    this.store.update((s) => ({ ...s, search: { ...s.search, query } }))
    void this.runSearch()
  }

  // ---------- library ----------

  private record(title: string, createdAt: number, source: string, fileName: string | null, device: BackupDevice, d: PakDescription): BackupRecord {
    return {
      id: '',
      title,
      notes: '',
      createdAt,
      source,
      fileName,
      device,
      soundCount: d.soundCount,
      projectCount: d.projectCount,
      projects: d.projects,
      slots: d.slots,
      projectSlots: d.projectSlots,
      size: 0,
    }
  }

  /** The import picker (MainActivity importLauncher); call from a tap. */
  async pickImport(): Promise<void> {
    const files = await this.deps.files.pick({ accept: PAK_ACCEPT })
    await this.importFiles(files)
  }

  /** Imports files one after the other (picker, drop, launch queue). */
  async importFiles(files: readonly ReadableFile[]): Promise<void> {
    for (const f of files) await this.importFile(f)
  }

  /** importUri: a picked, dropped or launched file. */
  importFile(file: ReadableFile): Promise<void> {
    const { name, lastModified } = describeFile(file)
    return this.import(name, lastModified, () => this.deps.files.read(file))
  }

  /** Import a .pak (from the picker, or opened with the app). */
  async import(name: string, lastModified: number | null, read: () => Promise<Uint8Array>): Promise<void> {
    try {
      const bytes = await read()
      const pak = await openPak(bytes)
      const d = describePak(pak)
      // An EP-1320 or EP-40 factory pack (someone's shared one, or one saved from the tool) is kept as that kit's straight away.
      const imported = FactorySounds.importKit(pak)
      if (imported !== null) {
        const kit = await this.saveKit(
          imported,
          bytes,
          d,
          d.generatedAt ?? (lastModified !== null && lastModified !== 0 ? lastModified : this.deps.now()),
          BackupDevice(d.device.product, d.device.sku, '', d.device.osVersion),
        )
        this.store.update((st) => ({ ...st, freshId: kit.record.id }))
        this.toastSaved(kitSaved(imported, kit.record.soundCount), kit.copyError)
        // As with Use as factory sounds: else, with no EP-133 pack beside it, nothing would offer it.
        this.setFactoryKit(imported)
        return
      }
      const saved = await this.deps.library.save(
        this.record(
          importTitle(name),
          // generatedAt || file.lastModified || Date.now()
          d.generatedAt ?? (lastModified !== null && lastModified !== 0 ? lastModified : this.deps.now()),
          'import',
          name,
          BackupDevice(d.device.product, d.device.sku, '', d.device.osVersion),
          d,
        ),
        bytes,
        d.soundNames,
      )
      this.store.update((st) => ({ ...st, freshId: saved.record.id }))
      this.toastSaved(Strings.imported(saved.record.soundCount, saved.record.projectCount) + (await this.pruneOld(saved.record.id)), saved.copyError)
    } catch (e) {
      this.toast(Strings.importFailed(name, errorText(e)), true)
    }
  }

  /** Whether the factory sounds can be downloaded here (FactorySounds). */
  get canGetFactory(): boolean {
    return this.deps.factory !== undefined
  }

  /**
   * Downloads [kit]'s factory sounds (the EP-133's or the EP-40's) from
   * teenage engineering's EP Sample Tool and keeps them in the library
   * (FactorySounds), as a task: the progress sheet shows how much has come,
   * and Cancel stops it. The EP-40's are Live's kit from then on.
   */
  async getFactorySounds(kit: FactoryKit = FactoryKit.EP133): Promise<void> {
    const net = this.deps.factory
    // A downloadable kit only: the EP-1320's has none (useAsFactory).
    const dl = FactorySounds.download(kit)
    if (net === undefined || dl === null || FactorySounds.inLibrary(this.store.get().backups, kit) !== null) return
    // Tapped while something else runs (a read as the page starts, a transfer): it goes next, not never.
    if (this.store.get().busy) await this.store.waitFor((st) => !st.busy)
    if (FactorySounds.inLibrary(this.store.get().backups, kit) !== null) return
    const saved = await this.tasks.runTask(FeatureText.GETTING_FACTORY, async (onProgress, signal) => {
      try {
        const path = await FactorySounds.locate((p) => net.text(p, signal), kit)
        const bytes = await net.bytes(path, signal, (done, total) => {
          const all = Math.max(total ?? dl.knownSize, done)
          onProgress({ fraction: done / all, label: FeatureText.factoryProgress(done, all) })
        })
        const pak = await openPak(bytes)
        if (!FactorySounds.isFactory(pak, kit)) throw new Error(kit === FactoryKit.EP40 ? FeatureText.NOT_FACTORY_40 : FeatureText.NOT_FACTORY)
        const d = describePak(pak)
        return await this.deps.library.save(
          this.record(
            kitTitle(kit),
            d.generatedAt ?? this.deps.now(),
            kit.source,
            dl.fileName,
            BackupDevice(d.device.product, d.device.sku, '', d.device.osVersion),
            d,
          ),
          bytes,
          d.soundNames,
        )
      } catch (e) {
        if (signal.aborted || isCancelled(e)) throw new CancelledError()
        throw new Error(FeatureText.factoryFailed(errorText(e)))
      }
    }, { device: false })
    if (saved === null) return
    this.store.update((st) => ({ ...st, freshId: saved.record.id }))
    this.toastSaved(kitSaved(kit, saved.record.soundCount), saved.copyError)
    // The EP-133's leave the kit as it is; the EP-40's were asked for to be played.
    if (kit === FactoryKit.EP40) this.setFactoryKit(kit)
  }

  /** The factory kit Live plays offline (FactoryKit): the one chosen while its pack is saved, else the EP-133's. */
  get factoryKit(): FactoryKit {
    return this.live.factoryKit()
  }

  /**
   * Live offline plays [kit]'s factory sounds from now on (kept in the
   * settings), and opens again on its first project.
   */
  setFactoryKit(kit: FactoryKit): void {
    if (kit.id === this.deps.settings.settings.factoryKit) return
    this.changeSettings((s) => ({ ...s, factoryKit: kit.id }))
    this.mirror.kitChanged()
  }

  /**
   * Connected to a device whose kit's pack is saved (its sku, FactoryKit.ofSku)
   * and isn't the one chosen: that kit is chosen, so Live offline opens on
   * the kit of the device used last.
   */
  private deviceKit(sku: string): void {
    const kit = FactoryKit.ofSku(sku)
    if (kit === null || kit.id === this.deps.settings.settings.factoryKit || FactorySounds.inLibrary(this.store.get().backups, kit) === null) return
    this.setFactoryKit(kit)
  }

  /**
   * Copies [b], a backup of an EP-1320 Medieval, into the library as the
   * EP-1320's factory sounds (FactoryKit.EP1320), as a task: teenage
   * engineering offers no download for it. The backup stays as it is; an
   * older copy is replaced, and Live plays the EP-1320's kit from now on.
   */
  async useAsFactory(b: BackupRecord): Promise<void> {
    // A factory pack already (either kit's): nothing to copy.
    if (FactorySounds.isFactorySource(b.source)) return
    // Tapped while something else runs: it goes next, not never.
    if (this.store.get().busy) await this.store.waitFor((st) => !st.busy)
    const saved = await this.tasks.runTask(
      FeatureText.SAVING_FACTORY,
      async () => {
        const bytes = await this.deps.library.bytes(b.id)
        const pak = await openPak(bytes)
        if (!FactorySounds.fitsKit(pak, FactoryKit.EP1320)) throw new Error(FeatureText.NOT_MEDIEVAL)
        const d = describePak(pak)
        return this.saveKit(FactoryKit.EP1320, bytes, d, this.deps.now(), BackupDevice(d.device.product, d.device.sku, '', d.device.osVersion))
      },
      { device: false },
    )
    if (saved === null) return
    this.store.update((st) => ({ ...st, freshId: saved.record.id }))
    this.toastSaved(FeatureText.factory1320Saved(saved.record.soundCount), saved.copyError)
    this.setFactoryKit(FactoryKit.EP1320)
  }

  /**
   * Saves [bytes] as [kit]'s factory pack (the EP-1320's: a copy of a backup,
   * or an imported pack; the EP-40's: an imported pack), then deletes any
   * older one of that kit.
   */
  private async saveKit(
    kit: FactoryKit,
    bytes: Uint8Array,
    d: PakDescription,
    createdAt: number,
    device: BackupDevice,
  ): Promise<{ record: BackupRecord; copyError: string | null }> {
    const older = this.store.get().backups.filter((r) => r.source === kit.source)
    const saved = await this.deps.library.save(
      this.record(kitTitle(kit), createdAt, kit.source, kitFileName(kit), device, d),
      bytes,
      d.soundNames,
    )
    for (const r of older) {
      try {
        await this.deps.library.delete(r.id)
      } catch {
        // Kept: the newest of a kit is the one Live plays.
      }
    }
    return saved
  }

  /** Saves edits made in the detail sheet (saveDetailEdits). */
  async saveEdits(b: BackupRecord, titleField: string, notes: string): Promise<void> {
    const trimmed = ktTrim(titleField)
    const title = trimmed.length !== 0 ? trimmed : b.title
    if (title === b.title && notes === b.notes) return
    try {
      await this.deps.library.update(b.id, title, notes)
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }

  /** Returns whether it worked; on failure the detail sheet stays open. */
  async delete(b: BackupRecord): Promise<boolean> {
    try {
      const copyError = await this.deps.library.delete(b.id)
      this.toastSaved(Strings.BACKUP_DELETED, copyError)
      return true
    } catch (e) {
      this.toast(errorText(e), true)
      return false
    }
  }

  /**
   * Deletes the oldest backups beyond the Keep setting (never [keepId], the
   * one just saved). Returns " Removed N old backups." for the toast, or "".
   */
  private async pruneOld(keepId: string | null = null): Promise<string> {
    const keep = this.deps.settings.settings.keepLast
    if (keep === null) return ''
    let removed: number
    try {
      removed = await this.deps.library.prune(keep, keepId)
    } catch {
      // The library could not be listed: nothing pruned now (the next save
      // tries again); the save's own toast still shows.
      return ''
    }
    return removed > 0 ? ' ' + SettingsText.pruned(removed) : ''
  }

  setTheme(t: ThemeChoice): void {
    this.changeSettings((s) => ({ ...s, theme: t }))
  }

  setSkin(s: SkinChoice): void {
    this.changeSettings((cur) => ({ ...cur, skin: s }))
  }

  setAutoConnect(on: boolean): void {
    this.changeSettings((s) => ({ ...s, autoConnect: on }))
  }

  setKeepScreenOn(on: boolean): void {
    this.changeSettings((s) => ({ ...s, keepScreenOn: on }))
  }

  setLiveOneGroup(on: boolean): void {
    this.changeSettings((s) => ({ ...s, liveOneGroup: on }))
  }

  setLiveFollow(on: boolean): void {
    this.changeSettings((s) => ({ ...s, liveFollow: on }))
  }

  /** Live plays the keys (one sound as notes) instead of the pads. */
  /**
   * The mic key in Live's top bar: SAMPLE opens (from KEYS too: Live goes to
   * the pads for it), or closes while it is open. Call from the tap: the
   * output wakes in it.
   */
  toggleSample(): void {
    if (this.sample.open) return this.sample.exit()
    this.deps.liveAudio.resumeInGesture()
    if (this.settingsSignal.peek().liveKeys) this.setLiveKeys(false)
    this.sample.enter()
  }

  /** The review sheet's play key: the part kept, as KEEP would put it on the pad. Call from the tap. */
  playReview(): void {
    const r = this.sample.reviewSound()
    if (r === null) return
    void this.playNow(REVIEW_KEY, new Uint8Array(r.pcm.buffer, r.pcm.byteOffset, r.pcm.byteLength), r.channels, r.rate)
  }

  /** The review's sound stops (its key again, or the sheet closing). */
  stopReview(): void {
    if (this.deps.player.playing.peek() === REVIEW_KEY) this.deps.player.stop()
  }

  setLiveKeys(on: boolean): void {
    this.changeSettings((s) => ({ ...s, liveKeys: on }))
  }

  /** KEYS' key, 0 (DO / C) to 11. */
  setKeysRoot(root: number): void {
    this.changeSettings((s) => ({ ...s, keysRoot: coerceIn(Math.trunc(root), 0, 11) }))
  }

  setKeysScale(scale: Scale): void {
    this.changeSettings((s) => ({ ...s, keysScale: scale }))
  }

  /** KEYS' octave, MIN_OCTAVE (0) to MAX_OCTAVE (8). */
  setKeysOctave(octave: number): void {
    this.changeSettings((s) => ({ ...s, keysOctave: coerceIn(Math.trunc(octave), MIN_OCTAVE, MAX_OCTAVE) }))
  }

  /** How KEYS names its notes (Settings → Live → Note names). */
  setKeysNames(names: NoteNames): void {
    this.changeSettings((s) => ({ ...s, keysNames: names }))
    // The arp's line names its notes so.
    this.pattern.refreshArp()
  }

  setKeysShowNames(on: boolean): void {
    this.changeSettings((s) => ({ ...s, keysShowNames: on }))
  }

  /** KEYS on the pads or the piano, remembered for a wide window ([wide]) and for a tall one. */
  setKeysView(wide: boolean, view: KeysView): void {
    this.changeSettings((s) => (wide ? { ...s, keysViewWide: view } : { ...s, keysViewTall: view }))
  }

  /** Live's piano size (Settings → Live → Piano keys): white keys, null for Auto (as many as fit). */
  setPianoWhites(whites: number | null): void {
    this.changeSettings((s) => ({ ...s, pianoWhites: pianoChoiceOf(whites) }))
  }

  /** A light tick when a pad or key goes down (Settings → Live → Haptics). */
  /** Make up for Bluetooth delay (Settings → Live). */
  setMakeUpDelay(on: boolean): void {
    this.changeSettings((s) => ({ ...s, makeUpDelay: on }))
  }

  setHaptics(on: boolean): void {
    this.changeSettings((s) => ({ ...s, haptics: on }))
  }

  /** The guide overlay was shown (it opens by itself only once, also across reinstalls). */
  setGuideSeen(): void {
    this.changeSettings((s) => ({ ...s, guideSeen: true }))
  }

  /** Try arc's progress (Tour.encode), as it ticks. */
  setTourSteps(steps: string): void {
    const before = this.deps.settings.settings
    this.changeTour(() => this.deps.settings.update((s) => ({ ...s, tourSteps: steps })) !== before)
  }

  /** Done, Not now or ×: the tour never starts by itself again, and neither does the guide overlay. */
  finishTour(): void {
    const before = this.deps.settings.settings
    this.changeTour(() => this.deps.settings.update((s) => ({ ...s, tourDone: true, guideSeen: true })) !== before)
  }

  /** Try arc again: the steps start over; tourDone stays as it is (never written back to false). */
  restartTour(): void {
    this.changeTour(() => this.deps.settings.clear('tourSteps'))
  }

  /** The tour's settings reach library.json only once there is a library (Tour.syncsIndex). */
  private changeTour(change: () => boolean): void {
    if (!change()) return
    const st = this.store.get()
    if (Tour.syncsIndex(st.folderPicked, st.backups.length)) void this.syncIndex()
  }

  /** How many backups [setKeepLast] would delete now, for the confirmation. */
  pruneCount(keep: number | null): number {
    return toPrune(this.store.get().backups, keep).length
  }

  /** Sets how many backups to keep and deletes the older ones now (after the page confirmed). */
  async setKeepLast(keep: number | null): Promise<void> {
    this.changeSettings((s) => ({ ...s, keepLast: keep }))
    const note = await this.pruneOld()
    if (note.length !== 0) this.toast(ktTrim(note))
  }

  private changeSettings(change: (s: AppSettings) => AppSettings): void {
    const before = this.deps.settings.settings
    // Only a change is written (and copied to library.json).
    if (this.deps.settings.update(change) === before) return
    void this.syncIndex()
  }

  private async syncIndex(): Promise<void> {
    try {
      await this.deps.library.syncIndex()
    } catch {
      // Reported through onExternalError.
    }
  }

  /** One toast for the result, so a failed copy to the library folder is not hidden behind it. */
  private toastSaved(text: string, copyError: string | null): void {
    if (copyError === null) this.toast(text)
    else this.toast(text + ' ' + WebText.copyFailed(copyError), true)
  }

  pakBytes(b: BackupRecord): Promise<Uint8Array> {
    return this.deps.library.bytes(b.id)
  }

  pakBlob(b: BackupRecord): Promise<Blob> {
    return this.deps.library.blob(b.id)
  }

  // ---------- takes: Live recorded (an addition) ----------

  /** Whether TAKE can work here: an output that records, and somewhere to keep takes. */
  get canRecord(): boolean {
    return this.deps.takes !== undefined && this.deps.liveAudio.arm !== undefined
  }

  /** Whether a take's Share is offered (only where the browser can share a file). */
  get canShareTakes(): boolean {
    return this.deps.share.canShareFiles?.() === true
  }

  /** Whether a take's Voice is offered: it is shared, and needs an Opus encoder. */
  get canShareVoice(): boolean {
    return this.canShareTakes && this.deps.voice !== undefined
  }

  private async loadTakes(): Promise<void> {
    const store = this.deps.takes
    if (!store) return
    let takes: TakeInfo[] = []
    try {
      takes = await store.list()
    } catch {
      // As Kotlin's getOrDefault(emptyList()).
    }
    this.store.update((st) => ({ ...st, takes }))
  }

  /** TAKE (REC before RECORD was the pattern's): arms a take (the next sound starts it), or stops the one going. Call from a tap. */
  toggleRec(): void {
    const audio = this.deps.liveAudio
    if (this.rec.peek().kind !== 'idle') {
      audio.stopRecording?.()
      return
    }
    if (!this.canRecord || audio.arm?.() !== true) this.toast(MirrorText.NO_OUTPUT, true)
  }

  /** TAKE (REC's new name, in Live tools): as [toggleRec]. */
  toggleTake(): void {
    this.toggleRec()
  }

  /** A take ended: saved, nothing played, or not kept. */
  private async takeDone(take: RecordedTake | null, limit: boolean): Promise<void> {
    const store = this.deps.takes
    if (!take || !store) return
    try {
      const t = await store.add(take, this.deps.now())
      this.trafficLog.note(`take ${t.name}: ${take.seconds.toFixed(1)} s`)
      await this.loadTakes()
      this.toast(limit ? MirrorText.takeAtLimit(take.seconds) : MirrorText.takeSaved(take.seconds))
    } catch (e) {
      this.toast(MirrorText.takeFailed(errorText(e)), true)
    }
  }

  /** The player's key for a take, to show Stop on its row. */
  takeKey(t: TakeInfo): string {
    return 'take:' + t.name
  }

  /** The player's key for a take's part played while trimming. */
  takeTrimKey(t: TakeInfo): string {
    return 'take-trim:' + t.name
  }

  private async takeBytes(t: TakeInfo): Promise<Uint8Array> {
    const wav = await this.deps.takes?.read(t.name)
    if (!wav) throw new Error(`${t.name}: not found`)
    return new Uint8Array(await wav.arrayBuffer())
  }

  /** A take's whole sound, decoded (kept for playing again); null with a toast when it can't be read. */
  async takeSound(t: TakeInfo): Promise<DecodedSound | null> {
    const key = this.takeKey(t)
    if (this.lastTake?.key === key) return this.lastTake.sound
    const hit = this.previews.get(key)
    if (hit !== null) return hit
    try {
      const w = decodeWav(await this.takeBytes(t))
      const d: DecodedSound = { pcm: w.pcm, channels: w.channels, sampleRate: Math.trunc(w.sampleRate) }
      this.previews.put(key, d)
      this.lastTake = { key, sound: d }
      return d
    } catch (e) {
      this.toast(errorText(e), true)
      return null
    }
  }

  /** Plays frames [from] to [to] of [sound] under [key] (a list's single sound: it stops the one before). */
  private async playPart(key: string, sound: DecodedSound, from: number, to: number, token: number): Promise<void> {
    const block = 2 * sound.channels
    const n = sound.pcm.length
    const clamp = (v: number): number => Math.min(Math.max(v, 0), n)
    const pcm = from === 0 && to * block >= n ? sound.pcm : sound.pcm.subarray(clamp(from * block), clamp(to * block))
    if (token !== this.playToken) return
    await this.startSound(key, pcm, sound.channels, sound.sampleRate)
  }

  /** Plays a take here, its trimmed part if it has one (a list's single sound: it stops the one before). Call from a tap. */
  async playTake(t: TakeInfo): Promise<void> {
    this.deps.player.resumeInGesture()
    const token = ++this.playToken
    const sound = await this.takeSound(t)
    if (sound === null || token !== this.playToken) return
    await this.playPart(this.takeKey(t), sound, t.trim?.start ?? 0, t.trim?.end ?? t.frames, token)
  }

  /** TRIM's PLAY: frames [from] to [to] of the take, under [takeTrimKey]. Call from a tap. */
  async playTakeTrim(t: TakeInfo, from: number, to: number): Promise<void> {
    this.deps.player.resumeInGesture()
    const token = ++this.playToken
    const sound = await this.takeSound(t)
    if (sound === null || token !== this.playToken) return
    await this.playPart(this.takeTrimKey(t), sound, from, to, token)
  }

  /** TRIM's DONE: keeps [trim] with the take (null: the whole take again). */
  async setTakeTrim(t: TakeInfo, trim: TakeTrim | null): Promise<void> {
    try {
      await this.deps.takes?.setTrim(t.name, trim)
    } catch (e) {
      this.toast(errorText(e), true)
    }
    await this.loadTakes()
  }

  /** DUP: a copy of the take, its trim with it, made the newest (so it is lit). */
  async duplicateTake(t: TakeInfo): Promise<void> {
    const store = this.deps.takes
    if (!store) return
    const list = this.store.get().takes
    const of = list.length - list.findIndex((x) => x.name === t.name)
    try {
      await store.duplicate(t.name, this.deps.now())
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    await this.loadTakes()
    this.toast(MirrorText.takeDuplicated(this.store.get().takes.length, of))
  }

  /** The WAV SHARE, SAVE and EP send: the take's trimmed part, else all of it. */
  async takeWav(t: TakeInfo): Promise<Uint8Array> {
    const wav = await this.deps.takes?.readKept(t)
    if (!wav) throw new Error(`${t.name}: not found`)
    return wav
  }

  async deleteTake(t: TakeInfo): Promise<void> {
    const playing = this.deps.player.playing.peek()
    if (playing === this.takeKey(t) || playing === this.takeTrimKey(t)) this.stopPlayback()
    this.previews.clear(this.takeKey(t))
    if (this.lastTake?.key === this.takeKey(t)) this.lastTake = null
    try {
      await this.deps.takes?.delete(t.name)
    } catch (e) {
      this.toast(errorText(e), true)
    }
    await this.loadTakes()
  }

  /** Saves a take's WAV, its trimmed part if it has one. Call from a tap. */
  saveTake(t: TakeInfo): Promise<void> {
    return this.saveFile(t.name, () => this.takeWav(t), WAV_MIME)
  }

  /** Shares a take's WAV, its trimmed part if it has one. Call from a tap. */
  async shareTake(t: TakeInfo): Promise<void> {
    try {
      const r = await this.deps.share.share(t.name, () => this.takeWav(t), WAV_MIME, t.name)
      if (r === 'saved') this.toast(WebText.savedInstead(t.name))
    } catch {
      this.toast(MirrorText.SHARE_TAKE_FAILED, true)
    }
  }

  /** A take as a voice message (Ogg Opus, mono), its trimmed part if it has one: the bytes VOICE shares. Rejects when it can't be made. */
  async takeVoice(t: TakeInfo): Promise<Uint8Array> {
    const voice = this.deps.voice
    if (!voice) throw new Error(MirrorText.NO_VOICE_ENCODER)
    const w = decodeWav(await this.takeWav(t))
    const pcm = voicePcm(w.pcm, w.channels, w.sampleRate)
    let made: { packets: Uint8Array[]; config: Uint8Array | null }
    try {
      made = await voice.encodeOpus(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1))
    } catch {
      throw new Error(MirrorText.VOICE_FAILED)
    }
    return oggOpusFile(made.packets, 1, preSkipOf(made.config), w.sampleRate, pcm.length >> 1)
  }

  /** VOICE: shares a take as Ogg Opus, which Telegram sends as a voice message; no text, which it would add as a caption. Call from a tap. */
  async shareTakeVoice(t: TakeInfo): Promise<void> {
    const name = MirrorText.voiceFileName(t.name)
    try {
      const r = await this.deps.share.share(name, () => this.takeVoice(t), OGG_MIME, name, '')
      if (r === 'saved') this.toast(WebText.savedInstead(name))
    } catch (e) {
      const m = errorText(e)
      this.toast(m === MirrorText.NO_VOICE_ENCODER || m === MirrorText.VOICE_FAILED ? m : MirrorText.SHARE_TAKE_FAILED, true)
    }
  }

  /**
   * Proposes a take for upload to a free slot: the Device tab's upload sheet,
   * the take's trim set as its trim. The UI switches to Device, which reads the device as it
   * opens; the free slot is picked once that read is in (10 s at most).
   */
  async takeToDevice(t: TakeInfo): Promise<void> {
    let bytes: Uint8Array
    try {
      bytes = await this.takeBytes(t)
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    let contents = this.store.get().browser.contents
    if (contents === null) {
      contents = await Promise.race([
        this.store.waitFor((st) => st.browser.contents !== null).then((st) => st.browser.contents),
        new Promise<null>((r) => this.deps.setTimeout(() => r(null), 10_000)),
      ])
    }
    const w = decodeWav(bytes)
    const slot = nextFree(contents?.occupiedSlots ?? new Set<number>(), new Set<number>())
    const item: UploadDraftItem = { fileName: t.name, name: nameFor(t.name), slot, wav: bytes, error: null, trim: t.trim?.range() ?? null, sampleRate: w.sampleRate }
    this.store.update((st) => ({ ...st, browser: { ...st.browser, draft: [item] } }))
  }

  // ---------- save and share (MainActivity) ----------

  /**
   * Saves a file; a failure is toasted. Call from a tap (the save picker needs it).
   * The bytes are read before the picker opens: Android deletes the document it
   * created when they can't be read (savePak checks the file first), and the web
   * can't remove the empty file a save picker already made.
   */
  private async saveFile(name: string, data: FileData, mime: string): Promise<void> {
    try {
      const ready = typeof data === 'function' ? await data() : data
      await this.deps.files.save(name, ready, mime)
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }

  /** Shares [read]'s bytes as a file named [name]; falls back to saving (and says so). */
  private async shareBytes(name: string, mime: string, title: string, read: FileData, text?: string): Promise<void> {
    try {
      const r = await this.deps.share.share(name, read, mime, title, text)
      if (r === 'saved') this.toast(WebText.savedInstead(name))
    } catch (e) {
      this.toast(errorText(e) || Strings.SHARE_FAILED, true)
    }
  }

  savePak(b: BackupRecord): Promise<void> {
    return this.saveFile(fileNameFor(b.title), () => this.deps.library.blob(b.id), PAK_SAVE_MIME)
  }

  sharePak(b: BackupRecord): Promise<void> {
    return this.shareBytes(fileNameFor(b.title), PAK_SHARE_MIME, b.title, () => this.deps.library.blob(b.id))
  }

  saveWav(b: BackupRecord, snd: PakSound): Promise<void> {
    return this.saveFile(soundFileName(snd), () => this.exportBytes(b.id, `wav:${snd.slot}`), WAV_MIME)
  }

  shareWav(b: BackupRecord, snd: PakSound): Promise<void> {
    const name = soundFileName(snd)
    return this.shareBytes(name, WAV_MIME, name, () => this.exportBytes(b.id, `wav:${snd.slot}`))
  }

  saveProject(b: BackupRecord, n: number): Promise<void> {
    return this.saveFile(projectFileName(fileNameFor(b.title), n), () => this.exportBytes(b.id, `project:${n}`), PAK_SAVE_MIME)
  }

  shareProject(b: BackupRecord, n: number): Promise<void> {
    const name = projectFileName(fileNameFor(b.title), n)
    return this.shareBytes(name, PAK_SHARE_MIME, name, () => this.exportBytes(b.id, `project:${n}`))
  }

  /** The SysEx log with its header (MainActivity.logText). */
  logText(): string {
    return this.trafficLog.export(WebText.logHeader(APP_BUILD, this.deps.userAgent, this.conn.midiDescription, this.deps.now()))
  }

  logFileName(): string {
    return logFileName(this.deps.now())
  }

  saveLog(): Promise<void> {
    return this.saveFile(this.logFileName(), new TextEncoder().encode(this.logText()), TEXT_MIME)
  }

  shareLog(): Promise<void> {
    const text = this.logText()
    return this.shareBytes(this.logFileName(), TEXT_MIME, Strings.DEBUG_TITLE, new TextEncoder().encode(text), Strings.DEBUG_TITLE)
  }

  // ---------- BEAT CARDS: Live tools' CLAUDE section (MainActivity's clipboardText, copyProblems) ----------

  private readonly _beatPasting = signal(false)
  /** PASTE BEAT found the clipboard closed to the page: a box waits for a paste (web delta). */
  readonly beatPasting: ReadonlySignal<boolean> = this._beatPasting

  /**
   * What SHARE sends: [group]'s playing pattern, or (null) the scene playing,
   * as an ARC BEAT card at the tempo Live plays at and the TIMING swing, with
   * the pads' names and a sound line for each pad it uses (the slot and name
   * Live shows on it); null when there are no notes in it. The project's FX
   * and the settings of the pads it uses are written as the card's effect and
   * `pad` lines, the used pads with no sound as a comment, and the kit the
   * EP-133's sounds are before the card ([shareKit], ClaudeText.kitLine). With
   * "With my sound list" on, the sounds Arc knows follow the card (soundSetOf).
   * The patterns are the project's as they stand, a pattern still recording
   * included.
   */
  beatShare(group: number | null, prompt?: string, kit?: FactoryKit): BeatShare | null {
    return this.pattern.beatShare(group, this.shareParts(prompt, kit))
  }

  /**
   * What SHARE CHAIN sends: the project's chain as a card of scenes
   * (beatShareChain: the scenes in the order they first play, the `chain` line
   * with the passes), with the pads' names, a sound line for each pad, the
   * project's FX and the pads' settings, the pads with no sound in a comment
   * and, with "With my sound list" on, the sounds Arc knows, as [beatShare]
   * has them. Null when the chain has no steps.
   */
  beatShareChain(prompt?: string, kit?: FactoryKit): BeatShare | null {
    return this.pattern.beatShareChain(this.shareParts(prompt, kit))
  }

  // What a share carries besides the notes, as Live knows the pads now.
  private shareParts(prompt: string | undefined, kit: FactoryKit | undefined): ShareParts {
    const dk = this.shareDeviceKit()
    const m = this.mirror.current
    const set = soundSetOf(this.store.get().mirror, this.live.deviceSoundList(), dk.names)
    return {
      // The pad's sound as the list names it, the factory pack's name standing in for an unnamed "200.pcm".
      sounds: (pad) => {
        const slot = m?.slotOf(pad) ?? null
        return slot === null ? null : cardSound(slot, set?.names.get(slot) ?? m?.nameOf(pad) ?? null)
      },
      list: this.settings.value.shareSounds ? set : null,
      // The project's FX and each pad's settings go in the card too (the pad lines only where they differ from the defaults).
      fx: this.fx.desk.fx.peek(),
      pads: (pad) => this.padSettingsOf(pad),
      // The pads the notes use that have no sound are named in a comment, once the pads are read (the share's "# no sound on:").
      held: (pad) => m?.soundSlot(pad) ?? null,
      padsKnown: m?.padsKnown() === true,
      kit: kit ?? dk.kit,
      ...(prompt === undefined ? {} : { prompt }),
    }
  }

  // ---------- The Claude page's prompt (ArcController's promptShare and setClaudePrompt..., MainActivity's sharePrompt) ----------

  private promptChunk: Promise<PromptPlan> | null = null

  /**
   * The prompt builder's genres and words (promptPlan.ts with claudePrompt.ts
   * and promptText.ts): a chunk of their own, fetched once (web delta). A
   * failed fetch is tried again next time.
   */
  private prompts(): Promise<PromptPlan> {
    this.promptChunk ??= import('./promptPlan').catch((e: unknown) => {
      this.promptChunk = null
      throw e
    })
    return this.promptChunk
  }

  /**
   * What the Claude page's SHARE sends for [prompt]: with a card, the [pick]'s
   * ([beatShare] of [group]'s pattern or the scene, [beatShareChain]) after
   * the prompt's words (PromptText.prompt), else the words alone (promptShare,
   * named PromptText.NEW_BEAT or TRACK_IDEA) with the sounds Arc knows when
   * "With my sound list" is on (a lesson goes without). The prompt's kit, else
   * the one the EP-133's sounds are ([shareKit]), follows the words. Null when
   * the card has nothing in it.
   */
  async promptShare(prompt: ClaudePrompt, pick: SharePick, group: number): Promise<BeatShare | null> {
    const P = await this.prompts()
    const kit = prompt.kit ?? this.shareKit()
    const set = soundSetOf(this.store.get().mirror, this.live.deviceSoundList(), this.shareDeviceKit().names)
    const learn = prompt.task === P.PromptTask.LEARN
    const list = this.settings.peek().shareSounds && !learn ? set : null
    const words = P.PromptText.prompt(prompt, pick, list !== null)
    if (P.ClaudePrompt.withCard(prompt)) {
      switch (pick) {
        case P.SharePick.SCENE:
          return this.beatShare(null, words, kit)
        case P.SharePick.PATTERN:
          return this.beatShare(group, words, kit)
        case P.SharePick.CHAIN:
          return this.beatShareChain(words, kit)
      }
    }
    const what = prompt.task === P.PromptTask.TRACK ? P.PromptText.TRACK_IDEA : P.PromptText.NEW_BEAT
    return P.promptShare(learn ? P.PromptText.task(prompt.task) : what, words, learn ? null : kit, list)
  }

  /**
   * The Claude page's SHARE: [prompt] with the card [pick] names when it goes
   * with one ([group]'s pattern, the scene playing or the chain), else alone,
   * through the share sheet (or copied where there is none); COPY ([copy])
   * puts the same text on the clipboard, to paste into a chat already open.
   * Once it went, the glass waits for the reply ("Scene S02", "A · 01",
   * "Chain", "New beat"); not for a lesson. Nothing when the card has nothing
   * in it (MainActivity's sharePrompt).
   */
  async sharePrompt(prompt: ClaudePrompt, pick: SharePick, group: number, copy = false): Promise<void> {
    let share: BeatShare | null
    let P: PromptPlan
    try {
      P = await this.prompts()
      share = await this.promptShare(prompt, pick, group)
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    if (share === null) return
    const learn = prompt.task === P.PromptTask.LEARN
    const sent = copy ? await this.copyText(share.text, P.PromptText.COPIED) : await this.sendText(share.subject, share.text)
    if (!sent || learn) return
    const scene = this.pattern.scene.peek()
    this.waitForClaude(
      !P.ClaudePrompt.withCard(prompt)
        ? prompt.task === P.PromptTask.TRACK
          ? P.PromptText.TRACK_IDEA
          : P.PromptText.NEW_BEAT
        : pick === P.SharePick.SCENE
          ? ClaudeText.sharedScene(scene.label)
          : pick === P.SharePick.PATTERN
            ? ClaudeText.sharedPattern(group, scene.groups[group]?.number ?? 1)
            : ClaudeText.CHAIN_CARD_NAME,
    )
  }

  /** The Claude page's SHARE, and COPY ([copy]): the prompt as kept ([claudePrompt]), as [sharePrompt] sends it. */
  async shareClaudePrompt(pick: SharePick, group: number, copy = false): Promise<void> {
    let prompt: ClaudePrompt
    try {
      prompt = (await this.prompts()).ClaudePrompt.decode(this._claudePrompt.peek())
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    await this.sharePrompt(prompt, pick, group, copy)
  }

  // ---------- PRACTICE: play along with a pattern, Live's pads lit ahead of each hit (an addition) ----------

  /** PRACTICE on [spec] (PatternDesk.practise): once it starts, Live shows that group's pads ([showPracticePads]). */
  practise(spec: PracticeSpec): void {
    this.pattern.practise(spec)
  }

  /** A practice started (each lesson step too): Live shows one group's pads (one group, PADS), as Kotlin's startPractice sets them. */
  private showPracticePads(): void {
    const s = this.settingsSignal.peek()
    if (!s.liveOneGroup || s.liveKeys) this.changeSettings((x) => ({ ...x, liveOneGroup: true, liveKeys: false }))
  }

  /**
   * IMPORT AND PRACTISE: practice on what the last import placed, in the scene it selected: a card with a lesson runs
   * its steps from the first, else the first of its groups with pad hits at 75% (PatternDesk.practiseImport).
   */
  practiseImport(): void {
    this.pattern.practiseImport(PRACTICE_START_SPEED)
  }

  /** Practice from Claude's page: [pick]'s group ([group] for a pattern; for the scene or the chain, the scene's first group with pad hits). */
  practisePick(pick: SharePick, group: number): void {
    const g = pick === 'PATTERN' ? group : practiceGroup(this.pattern.patternsNow, group)
    this.practise(practiceSpec(g, { speed: PRACTICE_START_SPEED }))
  }

  /** PRACTICE's COPY: how it went on the clipboard, for Claude (MainActivity's copyText of practiceReport). */
  async copyPracticeReport(): Promise<void> {
    const report = this.pattern.practiceReport()
    if (report === null) return
    let copied: string
    try {
      copied = (await this.prompts()).PromptText.COPIED
    } catch (e) {
      this.toast(errorText(e), true)
      return
    }
    await this.copyText(report, copied)
  }

  /** COPY: [text] on the clipboard, [said]; whether it went (MainActivity's copyText). */
  private async copyText(text: string, said: string): Promise<boolean> {
    try {
      const cb = this.deps.clipboard
      if (!cb) throw new Error(ClaudeText.NO_APP)
      await cb.writeText(text)
      this.toast(said)
      return true
    } catch (e) {
      this.toast(errorText(e), true)
      return false
    }
  }

  private readonly _claudePrompt: Signal<string>
  private readonly _claudePrompts: Signal<string>

  /**
   * The Claude page's prompt as kept (AppSettings.claudePrompt:
   * ClaudePrompt.encode; empty as it starts) and its saved prompts
   * (claudePrompts: SavedPrompt.encodeAll), decoded by the page. Web delta:
   * signals of their own, so a word tapped re-renders the page, not the shell
   * ([settings] keeps its object while only these change, so its two fields
   * may be old: read them here).
   */
  readonly claudePrompt: ReadonlySignal<string>
  readonly claudePrompts: ReadonlySignal<string>

  /** The Claude page's prompt as built, and kept as it changes. */
  async setClaudePrompt(p: ClaudePrompt): Promise<void> {
    const P = await this.prompts()
    this.changeSettings((s) => ({ ...s, claudePrompt: P.ClaudePrompt.encode(p) }))
  }

  /** SAVE under SAVED: the prompt kept with a name of its own (PromptText.withSaved), and said. */
  async saveClaudePrompt(p: ClaudePrompt): Promise<void> {
    const P = await this.prompts()
    const list = P.SavedPrompt.decodeAll(this.deps.settings.settings.claudePrompts)
    const next = P.PromptText.withSaved(list, p)
    if (next.length === list.length) return
    this.changeSettings((s) => ({ ...s, claudePrompts: P.SavedPrompt.encodeAll(next) }))
    this.toast(P.PromptText.saved(next.at(-1)!.name))
  }

  /** A saved prompt held: deleted, and said. */
  async deleteClaudePrompt(index: number): Promise<void> {
    const P = await this.prompts()
    const list = P.SavedPrompt.decodeAll(this.deps.settings.settings.claudePrompts)
    const gone = list[index]
    if (gone === undefined) return
    this.changeSettings((s) => ({ ...s, claudePrompts: P.SavedPrompt.encodeAll(list.filter((x) => x !== gone)) }))
    this.toast(P.PromptText.deleted(gone.name))
  }

  private readonly _claudeWaiting = signal<string | null>(null)

  /**
   * What a share sent to Claude ("Scene S02", "A · 01", "Chain") while its
   * reply is awaited, else null: the Claude page's glass asks for the card. In
   * memory only. A card coming in (pattern's receiveBeat), its import and
   * [stopWaitingForClaude] end it.
   */
  readonly claudeWaiting: ReadonlySignal<string | null> = this._claudeWaiting

  /** A share went to Claude: the glass waits for [what] to be answered. */
  waitForClaude(what: string): void {
    this._claudeWaiting.value = what
  }

  /** The glass's STOP: stop waiting. */
  stopWaitingForClaude(): void {
    this._claudeWaiting.value = null
  }

  /** "With my sound list" on or off (kept like the other Live preferences). */
  setShareSounds(on: boolean): void {
    this.changeSettings((s) => ({ ...s, shareSounds: on }))
  }

  /** The beat card sheet's REPLACE: a card's scenes take the place of the project's, or follow them; kept for the next card. */
  setReplaceScenes(on: boolean): void {
    this.changeSettings((s) => ({ ...s, replaceScenes: on }))
  }

  /**
   * The kit the EP-133's own sounds are, and the names its unnamed ones
   * ("200.pcm") go by: Live playing a pack offline, that pack's; else the kit
   * whose pack its slots match (deviceKitOf: connected, or as last read), or
   * the connected device's own, else the EP-133's with no names. What a share
   * tells Claude, not the kit Live plays offline. The Kotlin deviceKit()
   * (here deviceKit(sku) chooses Live's kit on connecting).
   */
  private shareDeviceKit(): DeviceKit {
    const st = this.store.get()
    const sku = this.conn.session?.info?.sku ?? null
    return deviceKitOf(st.mirror, this.live.deviceSoundList(), st.backups, this.kitNames, sku, this.live.factoryKit())
  }

  /**
   * Each saved factory pack's sound names by slot, by its kit: what tells a
   * card's sound from another kit's, and where IMPORT can upload one from
   * (UiState.kitNames). Web delta: kept here, not in UiState, as no view
   * reads it.
   */
  private kitNames: ReadonlyMap<FactoryKit, ReadonlyMap<number, string>> = new Map()
  /** Each pack's sound names, read once per library entry ([kitNames]). */
  private readonly packNames = new Map<string, ReadonlyMap<number, string>>()
  private kitNamesGen = 0

  /** ArcController.refreshFactoryNames' [kitNames]: each saved pack's names, as the library is now. A pack that can't be read is left out. */
  private async refreshKitNames(): Promise<void> {
    const gen = ++this.kitNamesGen
    const backups = this.store.get().backups
    const kits = new Map<FactoryKit, ReadonlyMap<number, string>>()
    for (const kit of FactorySounds.savedKits(backups)) {
      const b = FactorySounds.inLibrary(backups, kit)
      if (b === null) continue
      let names = this.packNames.get(b.id)
      if (names === undefined) {
        try {
          names = await this.live.packNames(b)
        } catch {
          continue
        }
        this.packNames.set(b.id, names)
      }
      kits.set(kit, names)
    }
    // Only the latest read lands.
    if (gen === this.kitNamesGen) this.kitNames = kits
  }

  /** The kit a share names (shareDeviceKit). */
  shareKit(): FactoryKit {
    return this.shareDeviceKit().kit
  }

  /**
   * The beat card sheet's blocks as the pads are now
   * (ArcController.showBeat): the card's sound lines matched to the sounds
   * Arc knows (soundsUi, the pads' slots and names as Live shows them), its
   * FX against the project's (beatFxUi), its pad lines against the pads'
   * settings (padShapingUi), and the pads it plays that have no sound, once
   * the pads are read (silentUi): PICK SOUND chooses among the sounds the
   * SOUNDS block uses.
   */
  private beatBlocks(): BeatBlocks {
    const st = this.store.get()
    const m = this.mirror.current
    const dk = this.shareDeviceKit()
    const sounds = this.live.deviceSoundList()
    const set = soundSetOf(st.mirror, sounds, dk.names)
    const offline = st.device === null
    const project = m?.snapshot(this.deps.perfNow()).activeProject ?? null
    const packs = this.kitNames
    return {
      sounds: (card) => soundsUi(card, set, (pad) => m?.slotOf(pad) ?? null, (pad) => this.mirrorName(pad), offline, project, packs, dk.kit),
      fx: (card) => beatFxUi(card, this.fx.desk.fx.peek()),
      shaping: (card) =>
        padShapingUi(
          card,
          (pad) => this.padSettingsOf(pad),
          (pad) => (m?.target(pad)?.slot ?? null) !== null,
          (pad) => this.mirrorName(pad),
          offline,
        ),
      silent: (card) => silentUi(card, (pad) => m?.soundSlot(pad) ?? null, m?.padsKnown() === true, soundChoicesOf(st.mirror, sounds, dk.names), offline, project),
      kit: this.live.factoryKit(),
    }
  }

  /**
   * IMPORT's sounds (ArcController.importBeat after the patterns): the ticked
   * pads ([soundPads], pad keys) planned again as the sounds are now, as the
   * sheet plans them (cardPicks): the saved packs' sounds to upload
   * (connected only), the synth lines to make, and the slots to put on with
   * the sounds [picked] for silent pads ([putPlanned]), with the pads they go
   * on; null when none of them changes a pad now.
   */
  private putBeatSounds(
    card: BeatCard,
    soundPads: ReadonlySet<number>,
    picked: ReadonlyMap<number, number>,
    entry: BeatUndo,
  ): { readonly pads: ReadonlySet<number>; readonly put: Promise<SoundsPut> } | null {
    const dk = this.shareDeviceKit()
    const m = this.mirror.current
    const packs = this.kitNames
    const names = soundSetOf(this.store.get().mirror, this.live.deviceSoundList(), dk.names)?.names ?? new Map<number, string>()
    const plan = cardPicks(card, names, foreignTo(packs, dk.kit), (pad) => m?.slotOf(pad) ?? null, packs, this.conn.session !== null).filter((p) =>
      soundPads.has(padKey(p.pick.pad)),
    )
    const picks = this.importPicks(plan, soundPads, picked)
    const uploads = plan.flatMap((p): (readonly [PhysicalPad, PackSound])[] => (p.fromPack !== null && p.uploadable ? [[p.pick.pad, p.fromPack]] : []))
    const makes = plan.flatMap((p): (readonly [PhysicalPad, CardSynth])[] => (p.pick.synth !== undefined && p.pick.status === SoundStatus.MISSING ? [[p.pick.pad, p.pick.synth]] : []))
    if (picks.length === 0 && uploads.length === 0 && makes.length === 0) return null
    const pads = new Set([...uploads.map(([pad]) => padKey(pad)), ...makes.map(([pad]) => padKey(pad)), ...picks.map((p) => padKey(p.pad))])
    return { pads, put: this.putPlanned(entry, picks, uploads, makes) }
  }

  /**
   * ArcController.putTail's sounds: the packs' sounds first ([uploads],
   * uploaded into free slots), then the synth sounds [makes] made and
   * uploaded while connected ([makeSynths]), then the slots the EP-133 has
   * ([picks]) and, offline, the makes ([putSounds]), each unless one before
   * failed. [entry] keeps the pads of all for UNDO.
   */
  private async putPlanned(
    entry: BeatUndo,
    picks: readonly SoundPick[],
    uploads: readonly (readonly [PhysicalPad, PackSound])[],
    makes: readonly (readonly [PhysicalPad, CardSynth])[] = [],
  ): Promise<SoundsPut> {
    const none: SoundsPut = { done: [], skipped: 0, moved: 0, failure: null }
    const connected = this.deviceReady
    const up = uploads.length === 0 ? none : await this.uploadFromPacks(entry, uploads)
    let made = none
    let put = none
    try {
      if (makes.length > 0 && up.failure === null && connected) made = await this.makeSynths(entry, makes)
      // Offline, the synth sounds are made into Arc's own store with the other offline changes.
      const offlineMakes = connected ? [] : makes
      if ((picks.length > 0 || offlineMakes.length > 0) && up.failure === null && made.failure === null) put = await this.putSounds(entry, picks, offlineMakes)
    } finally {
      // putSounds kept only its own pads (web addition: also when it throws).
      const first = [...up.done, ...made.done]
      if (first.length > 0) entry.pads = [...first, ...entry.pads.filter((b) => !first.includes(b))]
    }
    return {
      done: [...up.done, ...made.done, ...put.done],
      skipped: up.skipped + made.skipped + put.skipped,
      moved: up.moved + made.moved + put.moved,
      failure: up.failure ?? made.failure ?? put.failure,
    }
  }

  /**
   * The card's synth lines [makes] made while connected (SynthRender.render),
   * each uploaded into a free slot under its device name
   * (SynthVoice.deviceName) and put on its pad, all under one progress sheet;
   * a synth made for two pads in the same import is uploaded once. A pad with
   * no target is skipped and counted. Then the device's names are read again,
   * Arc keeps each made sound as the pad's copy, and the mirror's pads
   * follow. The pads done are kept for UNDO, as [putSounds] keeps its; a
   * failure (no free slot, no room, a cancel) is said by the task's own
   * error, and stops it. Web delta: a recording on a pad written over stays
   * where it is, as [putSounds] leaves it.
   */
  private async makeSynths(entry: BeatUndo, makes: readonly (readonly [PhysicalPad, CardSynth])[]): Promise<SoundsPut> {
    const s = this.conn.session
    if (s === null) return { done: [], skipped: makes.length, moved: 0, failure: null }
    let skipped = 0
    const list: [PhysicalPad, CardSynth, PadTarget][] = []
    for (const [pad, synth] of makes) {
      const t = this.editTarget(pad, true)
      if (t === null) skipped++
      else list.push([pad, synth, t])
    }
    if (list.length === 0) return { done: [], skipped, moved: 0, failure: null }
    const r = await synthRender()
    const done: PadBack[] = []
    // Device name to slot, for the sounds uploaded by this import.
    const byName = new Map<string, number>()
    // Each pad made: its target, its slot and the sound when it was uploaded for it (null: another pad's upload).
    const made: { readonly target: PadTarget; readonly slot: number; readonly pcm: Int16Array | null }[] = []
    const ok = await this.tasks.runTask(ClaudeText.MAKING_SOUNDS, async (onProgress, signal) => {
      const occupied = new Set(this.store.get().browser.contents?.occupiedSlots ?? this.live.deviceSoundList().map((snd) => snd.slot))
      for (const [i, [pad, synth, t]] of list.entries()) {
        if (entry.undone) break
        const name = SynthVoice.deviceName(synth)
        let pcm: Int16Array | null = null
        let slot = byName.get(name)
        if (slot !== undefined) {
          await writePadSound(s, t.project, t.group, t.pad, slot)
        } else {
          const sound = r.render(synth)
          pcm = sound
          const wav = toWavBytes(sound, 1, SynthVoice.RATE)
          const label = ClaudeText.make(SynthVoice.shownName(synth))
          slot = await uploadToPad(s, name, wav, occupied, t, null, { onProgress: (p) => onProgress({ fraction: (i + p.fraction) / list.length, label }), signal })
          byName.set(name, slot)
          occupied.add(slot)
        }
        made.push({ target: t, slot, pcm })
        const back: PadBack = { pad, target: t }
        done.push(back)
        entry.pads = [...entry.pads, back]
      }
      return true
    })
    // The new sounds' names and sizes, for the pads and their copies, and the space left.
    if (made.length > 0) await this.refreshAll(true)
    const sounds = this.store.get().browser.contents?.sounds ?? []
    for (const x of made) {
      const e = x.pcm === null ? undefined : sounds.find((snd) => snd.slot === x.slot)
      if (e !== undefined && x.pcm !== null) await this.live.keepPadSound(x.slot, e.name, e.size, r.pcmBytes(x.pcm), 1, SynthVoice.RATE)
    }
    const m = this.mirror.current
    for (const x of made) this.mirror.assigned({ ...x.target, slot: x.target.slot ?? m?.slotAt(x.target.group, x.target.pad) ?? null }, x.slot)
    return { done, skipped, moved: 0, failure: ok === null ? ClaudeText.UPLOAD_STOPPED : null }
  }

  /**
   * [uploads] put on: each pack's sound read from its library entry and
   * uploaded into a free slot of the EP-133, then onto its pad
   * ([uploadBytesToPad]); the pads done kept for UNDO, as [putSounds] keeps
   * its. A pad with no target, or a sound its pack no longer has, is skipped
   * and counted. Stops at the first failure. Web delta: a recording on the
   * pad stays where it is, as [putSounds] leaves it.
   */
  private async uploadFromPacks(entry: BeatUndo, uploads: readonly (readonly [PhysicalPad, PackSound])[]): Promise<SoundsPut> {
    const s = this.conn.session
    if (s === null) return { done: [], skipped: uploads.length, moved: 0, failure: null }
    const done: PadBack[] = []
    let skipped = 0
    for (const [pad, ps] of uploads) {
      if (entry.undone) break
      const t = this.editTarget(pad, true)
      const b = FactorySounds.inLibrary(this.store.get().backups, ps.kit)
      let wav: Uint8Array | null = null
      if (b !== null) {
        try {
          wav = await this.live.packWav(b, ps.slot)
        } catch {
          wav = null
        }
      }
      if (t === null || wav === null) {
        skipped++
        continue
      }
      if ((await this.uploadBytesToPad(s, ps.name, wav, t)) === null) return { done, skipped, moved: 0, failure: ClaudeText.UPLOAD_STOPPED }
      const back: PadBack = { pad, target: t }
      done.push(back)
      entry.pads = [...entry.pads, back]
    }
    return { done, skipped, moved: 0, failure: null }
  }

  /**
   * IMPORT's FX (ArcController.importBeat): the card's [fx] replace the
   * project's, the kinds it has a line for (BeatCards.applyFx), at once and
   * through the FX desk, so the mixer plays them and they are kept. [entry]
   * keeps them before and after, for UNDO, when they changed.
   */
  private applyBeatFx(fx: CardFx, entry: BeatUndo): void {
    const desk = this.fx.desk
    const project = desk.project
    const old = desk.of(project)
    const next = BeatCards.applyFx(old, fx)
    if (sameFx(next, old)) return
    desk.replace(project, next)
    entry.fxProject = project
    entry.fxBefore = old
    entry.fxAfter = next
  }

  /**
   * UNDO of an import that applied FX ([BeatUndo.fxBefore]): the project's
   * old FX are put back, but only while they are still as the import left
   * them. FX turned since stay as they are (the card's FX can't be told from
   * the edits then). True when they were put back.
   */
  private restoreBeatFx(e: BeatUndo): boolean {
    const before = e.fxBefore
    const after = e.fxAfter
    if (before === null || after === null) return false
    if (!sameFx(this.fx.desk.of(e.fxProject), after)) return false
    this.fx.desk.replace(e.fxProject, before)
    return true
  }

  /**
   * The card's `pad` lines ([shapes]) put on their pads, in order, as EDIT's
   * knobs would (BeatCards.applyPad on the settings the pad has now):
   * connected, the EP-133 is asked for the pad's own settings first (they may
   * have been turned on the device), and the whole record is written
   * (PadEditDesk.writeQuiet); offline they become offline pad settings in one
   * go, as EDIT keeps them. A pad whose settings are not known (nothing read,
   * no answer) or that has no sound is skipped and counted; a pad that has
   * the settings already is left alone. The pad plays with them on the phone
   * from its next note. A failed write stops it ([ShapingPut.failure]); the
   * pads done stay.
   */
  private async shapeBeatPads(entry: BeatUndo, shapes: readonly (readonly [PhysicalPad, CardPad])[]): Promise<ShapingPut> {
    const offline = !this.deviceReady
    const m = this.mirror.offline
    const done: ShapeBack[] = []
    let skipped = 0
    let failure: string | null = null
    const storeBefore = offline ? await this.padEdit.loadOffline() : OfflinePadSettings.EMPTY
    let store = storeBefore
    for (const [pad, line] of shapes) {
      if (entry.undone) break
      const t = this.editTarget(pad, true)
      const slot = t?.slot ?? null
      if (t === null || slot === null) {
        skipped++
        continue
      }
      const frames = this.live.cachedFrames(pad)
      if (offline) {
        const at = OfflinePadSettings.at(store, t.project, t.group, t.pad)
        const kept = at !== null && at.slot === slot ? at : null
        const base = kept?.settings ?? this.padEdit.settingsOf(t) ?? PadSettings.DEFAULT
        const after = BeatCards.applyPad(base, line)
        if (sameSettings(after, base)) continue
        store = OfflinePadSettings.put(store, { project: t.project, group: t.group, pad: t.pad, slot, settings: after, base: kept?.base ?? base, frames })
        done.push({ pad, target: t, before: base, after })
        continue
      }
      // No answer and nothing known: a write would put guesses over the pad.
      const base = await this.padEdit.readFresh(t)
      if (base === null) {
        skipped++
        continue
      }
      const after = BeatCards.applyPad(base, line)
      if (sameSettings(after, base)) continue
      const error = await this.padEdit.writeQuiet(t, after, frames)
      if (error !== null) {
        failure = error
        break
      }
      done.push({ pad, target: t, before: base, after })
      entry.shaped = [...done]
    }
    if (offline && done.length > 0) {
      // Offline nothing is awaited above: kept in one go, unless the connection came meanwhile.
      if (this.mirror.offline !== m || entry.undone) return { done: [], skipped: skipped + done.length, failure: null }
      this.padEdit.saveOffline(store)
      for (const b of done) this.padEdit.setKnown(b.target, b.after)
      entry.shaped = [...done]
      entry.shapedOffline = true
      entry.shapeSettingsBefore = storeBefore
    }
    if (done.length > 0) this.pattern.refreshPlan()
    return { done, skipped, failure }
  }

  /**
   * The ticked pads of [plan] (the card matched to the sounds as they are
   * now, cardPicks) that still change their pad to a slot the EP-133 has, and
   * after them the sounds [picked] for silent pads (ticked too), each a change
   * unless its pad has the sound now. A picked pad is one the card has no line for.
   */
  private importPicks(plan: readonly PlannedSound[], ticked: ReadonlySet<number>, picked: ReadonlyMap<number, number>): SoundPick[] {
    if (ticked.size === 0) return []
    const lines = plan
      .map((p) => p.pick)
      .filter((p) => ticked.has(padKey(p.pad)) && p.slot !== null && (p.status === SoundStatus.CHANGE || p.status === SoundStatus.FOUND_BY_NAME))
    // Were a picked pad to have a line of the card's, the card's line is the one that goes on.
    const own = new Set(plan.map((p) => padKey(p.pick.pad)))
    const set = soundSetOf(this.store.get().mirror, this.live.deviceSoundList(), this.shareDeviceKit().names)
    if (set === null) return lines
    const m = this.mirror.current
    const mine = new Map([...picked].filter(([k]) => ticked.has(k) && !own.has(k)))
    return [...lines, ...pickedSounds(mine, set.names, (pad) => m?.slotOf(pad) ?? null)]
  }

  /**
   * Each of [picks] put on its pad, one after the other, with no toast of its
   * own. Connected, each pad is looked up as EDIT does ([editTarget]) and
   * written ([writePad]); offline they become offline pad changes in one go
   * ([putSoundsOffline]). A pad with no target (its number not known yet, a
   * project not read) or, offline, a sound Arc can't play is skipped and
   * counted. A write that fails stops it: [SoundsPut.failure] says why, the
   * pads done stay. [entry] keeps what UNDO needs. Offline the synth lines
   * [makes] are made into Arc's store with them; connected since IMPORT
   * began, they are not made now, and are counted as skipped. Web delta: a
   * recording on a pad written over while connected stays where it is, as
   * EDIT's pick leaves it.
   */
  private async putSounds(entry: BeatUndo, picks: readonly SoundPick[], makes: readonly (readonly [PhysicalPad, CardSynth])[] = []): Promise<SoundsPut> {
    if (!this.deviceReady) return this.putSoundsOffline(entry, picks, makes)
    let skipped = makes.length
    let failure: string | null = null
    const done: PadBack[] = []
    for (const p of picks) {
      const slot = p.slot
      if (slot === null) continue
      const t = this.editTarget(p.pad, true)
      if (t === null) {
        skipped++
        continue
      }
      const w = await this.writePad(t, slot)
      if (w === null || w.error !== null) {
        failure = w?.error ?? MirrorText.EDIT_OFFLINE
        break
      }
      this.mirror.assigned(t, slot)
      done.push({ pad: p.pad, target: t })
      entry.pads = [...done]
      // UNDO came during the writes: no more pads.
      if (entry.undone) break
    }
    entry.pads = [...done]
    return { done, skipped, moved: 0, failure }
  }

  /**
   * Offline, [picks] become offline pad changes in arc only (offlineAssign,
   * as assignOffline makes one): only a sound arc can play is taken
   * (offlinePick), each pad's own settings go with its old sound, and a
   * recording on a pad goes to Takes. The synth lines [makes] are made into
   * Arc's samples store (SampleStore.writeSynth) and put on their pads as
   * recorded changes (SoundSource.RECORDED), played from Arc and uploaded at
   * the next connection. The changes and settings as they were are kept in
   * [entry] for UNDO.
   */
  private async putSoundsOffline(entry: BeatUndo, picks: readonly SoundPick[], makes: readonly (readonly [PhysicalPad, CardSynth])[] = []): Promise<SoundsPut> {
    const m = this.mirror.offline
    const sounds = this.offlineSounds()
    // The picks need the offline list of sounds; the makes need only the offline mirror.
    if (m === null) return { done: [], skipped: picks.length + makes.length, moved: 0, failure: null }
    const before = await this.live.loadOfflinePads()
    const settingsBefore = await this.padEdit.loadOffline()
    let pads = before
    let settings = settingsBefore
    let skipped = 0
    const done: PadBack[] = []
    for (const p of picks) {
      const slot = p.slot
      if (slot === null) continue
      if (sounds === null) {
        skipped++
        continue
      }
      const t = this.editTarget(p.pad, true)
      const readSlot = t === null ? null : m.slotAt(t.group, t.pad)
      const snd = t === null ? null : offlinePick(sounds, slot, sounds.base, readSlot)
      if (t === null || snd === null) {
        skipped++
        continue
      }
      pads = offlineAssign(pads, t, slot, snd.name, sounds.base, readSlot, this.padKit(sounds.base))
      // The new sound comes with its own settings, as on the device.
      settings = OfflinePadSettings.drop(settings, t.project, t.group, t.pad)
      done.push({ pad: p.pad, target: t })
    }
    // The synth sounds: one row for each pad, named for the sound and the pad, played from memory at once.
    const made: [string, Int16Array][] = []
    const store = this.deps.samples
    const r = makes.length > 0 && store !== undefined ? await synthRender() : null
    for (const [pad, synth] of makes) {
      const t = this.editTarget(pad, true)
      if (t === null || store === undefined || r === null) {
        skipped++
        continue
      }
      const pcm = r.render(synth)
      const file = SynthVoice.fileName(synth, t.project, t.group, t.pad)
      try {
        await store.writeSynth(file, toWavBytes(pcm, 1, SynthVoice.RATE), this.deps.now())
      } catch (e) {
        this.trafficLog.note(`synth ${file} not saved: ${errorText(e)}`)
        skipped++
        continue
      }
      pads = OfflinePads.put(pads, { project: t.project, group: t.group, pad: t.pad, slot: 0, name: SynthVoice.deviceName(synth), source: SoundSource.RECORDED, file })
      settings = OfflinePadSettings.drop(settings, t.project, t.group, t.pad)
      made.push([file, pcm])
      done.push({ pad, target: t })
    }
    if (done.length === 0 || this.mirror.offline !== m || entry.undone) return { done: [], skipped: skipped + done.length, moved: 0, failure: null }
    for (const [file, pcm] of made) this.live.keepRecorded(file, pcm, 1, SynthVoice.RATE)
    this.live.setOfflinePads(pads)
    const moved = await this.sample.recordingsToTakes(recordingsLetGo(before, pads, this.sample.uploadingNow()))
    this.padEdit.saveOffline(settings)
    for (const d of done) this.padEdit.forget(d.target)
    m.setLocal(pads)
    this.mirror.localChanged()
    this.pattern.refreshPlan()
    entry.pads = done
    entry.offline = true
    entry.padsBefore = before
    entry.settingsBefore = settingsBefore
    return { done, skipped, moved, failure: null }
  }

  /**
   * UNDO of an import that put sounds on pads or shaped them (BeatUndo); the
   * FX are back already (restoreBeatFx). Connected, each shaped pad gets its
   * old settings written back (PadEditDesk.writeQuiet), unless it was turned
   * since or its sound was changed by the import too (the new sound reset
   * the settings, and the old ones are gone: the pad gets the sound back, and
   * with it what the device gives that sound), then each pad gets the slot it
   * had written back ([writePad]; one that was empty can't be emptied again);
   * a failure says why and stops. Offline, the pads' offline changes and
   * settings are put back as they were (offlineRestore), while arc is still
   * offline: once the EP-133 connected, the changes were asked about, and
   * written or dropped, so there is nothing of the import's left.
   */
  private async putBackBeat(e: BeatUndo): Promise<void> {
    const fx = e.fxRestored
    // The shaped pads whose sound the import kept, and that nobody has turned since: the ones whose settings come back.
    const targetKey = (t: PadTarget): string => OfflinePadSettings.padKey(t.project, t.group, t.pad)
    const soundKeys = new Set(e.pads.map((b) => targetKey(b.target)))
    const shaped = e.shaped.filter((b) => {
      const now = this.padEdit.settingsOf(b.target)
      return !soundKeys.has(targetKey(b.target)) && now !== null && sameSettings(now, b.after)
    })
    if (e.offline || e.shapedOffline) {
      const m = this.mirror.offline
      if (m === null || this.deviceReady) {
        if (fx) this.toast(ClaudeText.importUndone(0, 0, 0, true))
        return
      }
      const targets = e.pads.map((b) => b.target)
      let pads = await this.live.loadOfflinePads()
      let settings = await this.padEdit.loadOffline()
      if (e.offline) {
        pads = offlineRestore(pads, e.padsBefore, targets)
        for (const t of targets) {
          const was = OfflinePadSettings.at(e.settingsBefore, t.project, t.group, t.pad)
          settings = was !== null ? OfflinePadSettings.put(settings, was) : OfflinePadSettings.drop(settings, t.project, t.group, t.pad)
        }
      }
      if (e.shapedOffline) {
        for (const b of shaped) {
          const t = b.target
          const was = OfflinePadSettings.at(e.shapeSettingsBefore, t.project, t.group, t.pad)
          settings = was !== null ? OfflinePadSettings.put(settings, was) : OfflinePadSettings.drop(settings, t.project, t.group, t.pad)
        }
      }
      if (this.mirror.offline !== m) return
      if (e.offline) {
        this.live.setOfflinePads(pads)
        // The synth sounds the import made that no pad change names now: gone, from memory too.
        const store = this.deps.samples
        const referenced = new Set(pads.list.map((p) => p.file).filter((f): f is string => f != null))
        try {
          for (const name of (await store?.synthStrays(referenced, Number.MAX_SAFE_INTEGER)) ?? []) {
            await store?.delete(name)
            this.live.forgetRecorded(name)
          }
        } catch {
          // Swept at the next start.
        }
      }
      this.padEdit.saveOffline(settings)
      if (e.offline) await this.padEdit.padsOffline()
      // What Arc knew of each pad before the import.
      for (const b of shaped) this.padEdit.setKnown(b.target, b.before)
      if (e.offline) {
        m.setLocal(pads)
        this.mirror.localChanged()
      }
      this.pattern.refreshPlan()
      // Sounds written while connected can't be put back offline: only an offline import's sounds are restored here.
      this.toast(ClaudeText.importUndone(e.offline ? targets.length : 0, 0, shaped.length, fx))
      return
    }
    let restored = 0
    for (const b of shaped) {
      const error = await this.padEdit.writeQuiet(b.target, b.before, this.live.cachedFrames(b.pad))
      if (error !== null) {
        this.toast(MirrorText.padSettingsFailed(error), true)
        return
      }
      restored++
    }
    if (restored > 0) this.pattern.refreshPlan()
    let back = 0
    let empty = 0
    for (const b of e.pads) {
      const old = b.target.slot
      if (old === null) {
        empty++
        continue
      }
      const w = await this.writePad(b.target, old)
      if (w === null || w.error !== null) {
        this.toast(MirrorText.undoFailed(w?.error ?? MirrorText.EDIT_OFFLINE), true)
        return
      }
      this.mirror.assigned(b.target, old)
      back++
    }
    this.toast(ClaudeText.importUndone(back, empty, restored, fx))
  }

  /** Whether it went: shared (the share sheet not called off), or copied where there is no share sheet. */
  private async sendText(subject: string, text: string): Promise<boolean> {
    try {
      const r = (await this.deps.share.shareText?.(subject, text)) ?? 'unsupported'
      if (r !== 'unsupported') return r === 'shared'
      const cb = this.deps.clipboard
      if (!cb) throw new Error(ClaudeText.NO_APP)
      await cb.writeText(text)
      this.toast(WebText.CARD_COPIED)
      return true
    } catch (e) {
      this.toast(errorText(e), true)
      return false
    }
  }

  /**
   * PASTE BEAT: the clipboard's text, read as a beat card (its sheet opens, or
   * a toast says there is no card). Where the page can't read the clipboard
   * (the browser has no readText, or says no), a box waits for a paste
   * instead ([beatPasting]).
   */
  async pasteBeat(): Promise<void> {
    const read = this.deps.clipboard?.readText
    if (read) {
      try {
        const text = await read.call(this.deps.clipboard)
        this._beatPasting.value = false
        await this.pattern.receiveBeat(text)
        return
      } catch {
        // Denied: the paste box below.
      }
    }
    this._beatPasting.value = true
  }

  /** A text pasted on Live, or into PASTE BEAT's box: a beat card's sheet opens, else the toast says there is none. */
  async receiveBeat(text: string | null): Promise<void> {
    this._beatPasting.value = false
    await this.pattern.receiveBeat(text)
  }

  /** Open a card file (the link under PASTE BEAT): a .txt or .md with Claude's card in it, from the file picker. */
  async openBeatFile(): Promise<void> {
    const files = await this.deps.files.pick({ accept: '.txt,.md,.markdown,text/plain,text/markdown' })
    const file = files[0]
    if (file) await this.receiveBeatFile(file)
  }

  /** A card file picked or dropped on the page: its text, as receiveBeat takes it; one longer than a card has none. */
  async receiveBeatFile(file: { readonly size: number; text(): Promise<string> }): Promise<void> {
    const text = file.size <= BeatCards.MAX_CARD_FILE ? await file.text().catch(() => null) : null
    await this.receiveBeat(text)
  }

  /** PASTE BEAT's box closed without a paste. */
  cancelBeatPaste(): void {
    this._beatPasting.value = false
  }

  /** COPY PROBLEMS: what the sheet lists, for Claude to read when pasted back into the chat. */
  async copyProblems(problems: readonly CardProblem[]): Promise<void> {
    try {
      const cb = this.deps.clipboard
      if (!cb) throw new Error(ClaudeText.NO_APP)
      await cb.writeText(ClaudeText.problemsReport(problems))
      this.toast(ClaudeText.PROBLEMS_COPIED)
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }

  /** Copies the latest part of the log (MainActivity.copyLog's COPY_LIMIT). */
  async copyLog(): Promise<void> {
    const full = this.logText()
    const text = full.length <= COPY_LIMIT ? full : Strings.DEBUG_COPY_TRUNCATED + '\n' + full.slice(-COPY_LIMIT)
    try {
      const cb = this.deps.clipboard
      if (!cb) throw new Error(Strings.SAVE_FAILED)
      await cb.writeText(text)
      this.toast(Strings.DEBUG_COPIED)
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }

  /** Copies a "Copy for Claude" text (ShareText) and says so (MainActivity.copyForClaude). */
  async copyForClaude(text: string): Promise<void> {
    try {
      const cb = this.deps.clipboard
      if (!cb) throw new Error(Strings.SAVE_FAILED)
      await cb.writeText(text)
      this.toast(ShareText.COPIED)
    } catch (e) {
      this.toast(errorText(e), true)
    }
  }
}

/** The key the review sheet's take plays under (SoundPlayer.playing). */
export const REVIEW_KEY = 'sample:review'

/**
 * [slot]'s row in [source]'s list of [off] when it is listed and arc can play
 * it; null: it needs the EP-133. The pad's own sound in the read ([readSlot])
 * is always taken, unplayable or not: picking it drops the pad's change.
 */
function offlinePick(off: OfflineSounds, slot: number, source: SoundSource, readSlot: number | null): SoundEntry | null {
  const list = source === SoundSource.FACTORY ? off.factory : off.device
  const e = list?.find((it) => it.slot === slot)
  return e !== undefined && (source === SoundSource.FACTORY || !off.unavailable.has(slot) || slot === readSlot) ? e : null
}

/**
 * [pads] after [slot] ([name], from [source]) was picked offline for [t]'s
 * pad: picking the device's own sound, the one the read has there
 * ([readSlot]), drops the pad's change; anything else is put on it, a factory
 * sound with its [kit] (padKit).
 */
function offlineAssign(pads: OfflinePads, t: PadTarget, slot: number, name: string, source: SoundSource, readSlot: number | null, kit: { kit?: FactoryKitId }): OfflinePads {
  if (source === SoundSource.DEVICE && slot === readSlot) return OfflinePads.drop(pads, t.project, t.group, t.pad)
  return OfflinePads.put(pads, { project: t.project, group: t.group, pad: t.pad, slot, name, source, ...kit })
}

/** " 2 samples kept in Takes." after a toast, when [n] recordings went there. */
function samplesMoved(n: number): string {
  return n > 0 ? ' ' + MirrorText.samplesToTakes(n) : ''
}

/** Whether two offline changes are the same one (OfflinePad's equality). */
function sameChange(a: OfflinePad, b: OfflinePad): boolean {
  return (
    a.project === b.project &&
    a.group === b.group &&
    a.pad === b.pad &&
    a.slot === b.slot &&
    a.name === b.name &&
    a.source === b.source &&
    (a.file ?? null) === (b.file ?? null)
  )
}

/** [kit]'s factory pack's title in the library. */
function kitTitle(kit: FactoryKit): string {
  return kit === FactoryKit.EP1320 ? FeatureText.FACTORY_TITLE_1320 : kit === FactoryKit.EP40 ? FeatureText.FACTORY_TITLE_40 : FeatureText.FACTORY_TITLE
}

/** [kit]'s factory pack's file name in the library. */
function kitFileName(kit: FactoryKit): string {
  return FactorySounds.download(kit)?.fileName ?? FactorySounds.FILE_NAME_1320
}

/** The toast once [kit]'s factory pack is saved, with its [sounds]. */
function kitSaved(kit: FactoryKit, sounds: number): string {
  return kit === FactoryKit.EP1320
    ? FeatureText.factory1320Saved(sounds)
    : kit === FactoryKit.EP40
      ? FeatureText.factory40Saved(sounds)
      : FeatureText.factorySaved(sounds)
}
