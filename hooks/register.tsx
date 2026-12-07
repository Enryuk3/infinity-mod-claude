import type { AudioClip, EngineInterface, Register, Timer } from 'claude-code'

import { finishMurasaki, fireAka, fireAo, fireMurasaki, isCasting, keptScene, restoreScene, scene, toggleDomain } from './scene'
import { lethal, lethalPart } from './lethal'
import { measure } from './radius'
import { wordFor } from './words'
import { BAND_MAX_PX, COMPACT_ROWS, bandFrame, bandSvg, deskSvg, satoru, YUJI_WALK_MS } from './satoru'
import type { Mood, SessionState } from './satoru'

// Everything lives in the band above the prompt: Satoru, the techniques to its right, the domain behind
const BAND_RASTER = 'satoru'
// In the terminal: rows of half blocks, two pixels each, sized to the terminal's own Gojo, his body whole and his head
// shorter, the word painted in its corner; a terminal too short for them (the band gets at most half of it) has none
const BAND_ROWS = COMPACT_ROWS
// On the desktop the band is pixels, not cells: tall enough for the whole sprite, wide enough for Murasaki's flight
const DESKTOP_COLUMNS = 192
const DESKTOP_ROWS = 30

// Warns once when the context passes this, and again only after it drops back under REARM.
const CONTEXT_ALERT = { at: 80, rearm: 70 }

const JP_VOICES = ['Reed (Japonés (Japón))', 'Eddy (Japonés (Japón))', 'Kyoko']

const READING_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'ToolSearch'])
const WRITING_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])
const ASKING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])
// One-shot moods fall back once they have played
const HAPPY_MS = 2100
// A new conversation: Satoru is glad to see you, a little longer than a finished turn
const GREET_MS = 3500

// Shown when a turn ends, so you can step away while it works, and said in Satoru's voice from its clip in sounds/;
// a line whose clip isn't there yet is shown and not said
type DoneLine = { text: string; clip: string }
const DONE_LINES: DoneLine[] = [
  { text: 'Listo.', clip: 'done-1' },
  { text: 'Ya está. Fácil.', clip: 'done-2' },
  { text: 'Era de esperarse.', clip: 'done-3' },
  { text: 'Terminé. Ni siquiera tuve que quitarme la venda.', clip: 'done-4' },
]
// With the domain open the swagger is saved for one line, the only one he needs
const DOMAIN_DONE_LINES: DoneLine[] = [{ text: 'Soy el más fuerte.', clip: 'done-domain' }]
const OOPS_MS = 1200
// The ✓ and the thumbs-up are a moment, then Gojo goes back to rest; the corner pips still say the turn is over
const DONE_MS = 4000

type $ = EngineInterface

let bandLoop: Timer | undefined
// Where the band was last drawn, which is what a blit repaints
let band = { requestId: '', columns: 0, rows: BAND_ROWS }
let isSatoruShown = true
let settle: Timer | undefined
let isContextAlerted = false
// The last turn ended with an answer: Satoru stays in its finished pose until you write again
let hasFinished = false
// What the turn did: reading and writing both end it with a quiet Purple
let hasRead = false
let hasWritten = false

// Every open conversation keeps a small file with its state beside the mods (not inside one, which would reload
// it); each session reads the others' to show how many are open and where each one is
const PRESENCE_MS = 3000
// A file not touched in this long is a conversation that closed without saying so
const STALE_MS = 12_000
// A file not touched in a day is forgotten: removed, so closed conversations don't pile up
const FORGET_MS = 24 * 60 * 60 * 1000
let presence: Timer | undefined
let sessionFile = ''
// What the desktop Satoru says once this conversation is done; clicked, he opens it, so it needs no name
let doneLine = ''
let othersKey = ''
// The desktop's SVG plays a couple of seconds ahead and loops. Each new one makes the app reload the band, which
// blinks, so it is sent again only when the look changes, or when a moving scene has played its frames out.
let desktopLoop: Timer | undefined
let pendingRedraw: Timer | undefined
let isDesktopShown = false
let lastDesktopDraw = 0
// A busy turn changes moods many times a second; at most one reload in this long
const DESKTOP_MIN_GAP_MS = 1000

function animateBand($: $) {
  if (bandLoop) return
  bandLoop = $.clock.every(60, async () => {
    if (band.columns === 0) return
    const blitted = await $.ui.blit({ requestId: band.requestId, key: BAND_RASTER, cells: bandFrame(band.columns, band.rows) })
    // Not mounted any more (hidden, or redrawn at another width): the next draw starts it again
    if (blitted.deny !== undefined) stopBand()
  })
}

/** Redraws the desktop's band soon, so a new mood or technique doesn't wait for the loop; changes close together share one reload. */
function redrawDesktop($: $) {
  redrawDesk($)
  if (!isDesktopShown || pendingRedraw) return
  const wait = Math.max(0, lastDesktopDraw + DESKTOP_MIN_GAP_MS - Date.now())
  pendingRedraw = $.clock.after(wait, () => {
    pendingRedraw = undefined
    $.ui.invalidate('ui.render')
  })
}

function stopDesktop() {
  desktopLoop?.cancel()
  desktopLoop = undefined
  pendingRedraw?.cancel()
  pendingRedraw = undefined
  isDesktopShown = false
}

function stopBand() {
  bandLoop?.cancel()
  bandLoop = undefined
  band = { requestId: '', columns: 0, rows: BAND_ROWS }
}

// A call is being put to you (a permission dialog): the band is the dialog's while it lasts
let isAsking = false

function setAsking($: $, value: boolean) {
  if (isAsking === value) return
  isAsking = value
  $.ui.invalidate('ui.render')
}

function feel($: $, mood: Mood, ms?: number) {
  settle?.cancel()
  settle = undefined
  const hasChanged = satoru.mood !== mood
  // Asking hands the band over and gets it back: the terminal's band stopped drawing, so it is drawn anew
  if (hasChanged && (mood === 'asking' || satoru.mood === 'asking')) $.ui.invalidate('ui.render')
  satoru.mood = mood
  satoru.since = Date.now()
  if (ms !== undefined) {
    settle = $.clock.after(ms, () => {
      settle = undefined
      // A one-shot settling into a finished turn shows the ✓ for its moment too
      if (!scene.isWorking && hasFinished && mood !== 'done') return feel($, 'done', DONE_MS)
      const next = scene.isWorking ? 'thinking' : 'idle'
      if (satoru.mood !== next) {
        satoru.word = wordFor(next, satoru.word)
        redrawDesktop($)
      }
      satoru.mood = next
    })
  }
  if (hasChanged) {
    satoru.word = wordFor(mood, satoru.word)
    redrawDesktop($)
  }
}

const moodOf = (tool: string): Mood =>
  READING_TOOLS.has(tool) ? 'reading' : WRITING_TOOLS.has(tool) ? 'editing' : ASKING_TOOLS.has(tool) ? 'asking' : tool === 'Bash' ? 'running' : 'thinking'

// The desktop app opens one conversation by its own id (local_…), which it hands the session in this variable
const HOST_SESSION = /^local_[A-Za-z0-9-]{1,64}$/
let hostSession: string | null | undefined
const CLAUDE_APP = 'com.anthropic.claudefordesktop'
// The app this conversation runs in: macOS hands it to every process it launches, so the CLI gets its terminal's
// (EnryuTerm, iTerm, Ghostty…) and the desktop app its own. Claude's where it isn't set
const BUNDLE_ID = /^[A-Za-z0-9.-]{1,255}$/
let hostApp: string | null | undefined
let isMac: boolean | undefined
let isWindows: boolean | undefined
let isWSL: boolean | undefined

// The desktop Satoru on Windows, built from desk/ (Rust) and shipped in the plugin: Windows has no compiler to build
// it on the spot as macOS does with swiftc. It also stands in for what Windows lacks: printenv, rm, nohup
const DESK_EXE = 'windows/satoru-desk.exe'
let deskExe: Promise<string | null> | undefined
let windowsHost: Promise<{ app: string | null; host: string | null }> | undefined

// The desktop Satoru is compiled from its Swift source the first time a session starts on macOS and kept in bin/, out
// of git. Until it is built, or without swiftc, there is none
const NOTIFY_SOURCE = 'notify/satoru-notify.swift'
const NOTIFY_BINARY = 'bin/satoru-notify'
let notifyBuild: Promise<string | null> | undefined

/** The desktop Satoru's binary, built again when its source is newer than it; null where it cannot be built. */
function satoruNotify($: $) {
  notifyBuild ??= buildNotify($).catch(() => null)

  return notifyBuild
}

async function buildNotify($: $) {
  const source = `${$.plugin.root}/${NOTIFY_SOURCE}`
  const binary = `${$.plugin.root}/${NOTIFY_BINARY}`
  const [built, written] = await Promise.all([$.fs.stat(binary).catch(() => undefined), $.fs.stat(source)])
  if (built && built.mtimeMs >= written.mtimeMs) return binary
  // Built under another name and moved in at once, so another session never launches it half written
  const partial = `${binary}.${Date.now()}`
  await $.process.run(['mkdir', '-p', `${$.plugin.root}/bin`])
  const compiled = await $.process.run(['swiftc', '-O', '-o', partial, source], { timeoutMs: 180_000 })
  if (compiled.exitCode !== 0) {
    $.ui.log(`satoru-notify no compiló: ${compiled.stderr.trim()}`, { to: 'debug' })
    return null
  }
  await $.process.run(['mv', '-f', partial, binary])

  return binary
}

/** lsappinfo and the desktop Satoru exist only on macOS; elsewhere the engine's own notification stands in. */
async function onMac($: $) {
  if (isMac !== undefined) return isMac
  const uname = await $.process.run(['uname', '-s']).catch(() => undefined)
  isMac = uname?.stdout.trim() === 'Darwin'

  return isMac
}

// The engine plays clips with afplay, on macOS alone; Linux and WSL play them with ffplay, from ffmpeg
const FFPLAY = ['ffplay', '-nodisp', '-autoexit', '-loglevel', 'error']
const FFPLAY_MISSING = 127
let isFfplayMissingTold = false

function tellFfplayMissing($: $) {
  if (isFfplayMissingTold) return
  isFfplayMissingTold = true
  $.ui.toast('∞ Sin sonido: instala ffmpeg (sudo apt install ffmpeg).')
}

/**
 * Plays a clip at `gain` (linear, 0 to 4): the engine's player on macOS, ffplay elsewhere. Rejects when it can't play,
 * the clip missing included, as `$.audio.play` does, so a caller falls back the same way on every system.
 */
async function play($: $, clip: AudioClip, gain = 1) {
  if (await onMac($)) return $.audio.play(clip, { gain })
  const ffplay = [...FFPLAY, '-af', `volume=${gain}`]
  if ('asset' in clip) {
    const path = `${$.plugin.root}/${clip.asset}`
    if (!(await $.fs.exists(path))) throw new Error(`${clip.asset} no existe`)
    const played = await $.process.run([...ffplay, path], { timeoutMs: 120_000 }).catch(() => {
      tellFfplayMissing($)
      throw new Error('ffplay no está instalado')
    })
    if (played.exitCode !== 0) throw new Error(played.stderr.trim() || `ffplay salió con ${played.exitCode}`)
    return
  }
  if (!('base64' in clip)) throw new Error('solo se reproducen archivos del mod y audio en base64')
  // ffplay reads the decoded clip from its stdin; ffplay's own argv is fixed, so nothing of the clip reaches the shell
  const played = await $.process.run(['sh', '-c', `base64 -d | ${ffplay.join(' ')} -`], { stdin: clip.base64, timeoutMs: 120_000 })
  if (played.exitCode === FFPLAY_MISSING) tellFfplayMissing($)
  if (played.exitCode !== 0) throw new Error(played.stderr.trim() || `ffplay salió con ${played.exitCode}`)
}

async function onWindows($: $) {
  isWindows ??= (await $.session.machine().catch(() => undefined))?.sysname === 'Windows_NT'

  return isWindows
}

/** WSL: a Linux kernel, but the exe (and the desktop it draws on) are the real Windows underneath it. */
async function onWSL($: $) {
  if (isWSL !== undefined) return isWSL
  const machine = await $.session.machine().catch(() => undefined)
  isWSL = machine?.sysname === 'Linux' && /microsoft/i.test(machine.release)

  return isWSL
}

/**
 * A path the exe can open. On native Windows it already can; from WSL it needs its Windows form, since the exe
 * is a real Windows process and /home/… means nothing to it.
 */
async function exePath($: $, path: string) {
  if (!(await onWSL($))) return path
  const translated = await $.process.run(['wslpath', '-w', path]).catch(() => undefined)
  const windowsPath = translated?.stdout.trim()

  return windowsPath || path
}

/** The desk's path, where Windows or WSL can run it and the plugin ships it; null elsewhere. */
function windowsDesk($: $) {
  deskExe ??= (async () => {
    if (!(await onWindows($)) && !(await onWSL($))) return null
    const exe = `${$.plugin.root}/${DESK_EXE}`

    return (await $.fs.stat(exe).catch(() => undefined)) ? exe : null
  })().catch(() => null)

  return deskExe
}

/** The window this conversation runs in and the Claude app's id for it, as the Windows desk finds them. */
function hostOnWindows($: $) {
  windowsHost ??= (async () => {
    const exe = await windowsDesk($)
    const none = { app: null, host: null }
    if (!exe) return none
    const printed = await $.process.run([exe, 'host'])
    const json = JSON.parse(printed.stdout.trim() || '{}') as { app?: unknown; host?: unknown }
    const text = (value: unknown) => (typeof value === 'string' ? value : null)

    return { app: text(json.app), host: text(json.host) }
  })().catch(() => ({ app: null, host: null }))

  return windowsHost
}

/** Removes files, never a folder: rm -f where there is one (WSL included), or the Windows desk where there is none. */
async function removeFiles($: $, paths: string[]) {
  if (!(await onWindows($))) return $.process.run(['rm', '-f', ...paths])
  const exe = await windowsDesk($)
  if (exe) return $.process.run([exe, 'rm', ...paths])
}

/** Whether something can tell that this conversation's app is in front: macOS, or Windows with its desk. */
async function tellsFront($: $) {
  return (await onMac($)) || (await windowsDesk($)) !== null
}

/**
 * On WSL, the window captured as this conversation's lives or dies by the instant it was taken: console_window and
 * ancestor_window don't cross into Windows, so host_window falls back to whatever is in front right then. A prompt
 * just submitted is the one moment that's reliably the terminal, so each turn re-takes the snapshot instead of
 * trusting whichever window happened to be in front when the session first asked, often at startup.
 */
async function reanchorHostOnWSL($: $) {
  if (!(await onWSL($))) return
  hostApp = undefined
  windowsHost = undefined
}

async function hostAppId($: $) {
  if (hostApp !== undefined) return hostApp
  // The window handle hostOnWindows reads needs no env var crossing into the exe, so WSL takes it too
  if ((await windowsDesk($)) !== null) {
    hostApp = (await hostOnWindows($)).app
    return hostApp
  }
  const printed = await $.process.run(['printenv', '__CFBundleIdentifier']).catch(() => undefined)
  const id = printed?.stdout.trim() ?? ''
  hostApp = BUNDLE_ID.test(id) ? id : CLAUDE_APP

  return hostApp
}

/** Whether the app this conversation runs in is in front: then you see it finish, and a notification only gets in the way. */
async function isHostInFront($: $) {
  const exe = await windowsDesk($)
  if (exe) {
    const app = await hostAppId($)
    return app !== null && (await $.process.run([exe, 'front', app])).exitCode === 0
  }
  const front = await $.process.run(['lsappinfo', 'front']).catch(() => undefined)
  const asn = front?.stdout.trim()
  if (!asn) return false
  const info = await $.process.run(['lsappinfo', 'info', '-only', 'bundleid', asn]).catch(() => undefined)

  return info?.stdout.includes(`"${await hostAppId($)}"`) ?? false
}

async function hostSessionId($: $) {
  if (hostSession !== undefined) return hostSession
  // Deliberately onWindows, not windowsDesk: the exe wouldn't see this process's env across the WSL/Windows
  // boundary anyway, and WSL already has a real printenv below
  if (await onWindows($)) {
    const id = (await hostOnWindows($)).host ?? ''
    hostSession = HOST_SESSION.test(id) ? id : null
    return hostSession
  }
  const printed = await $.process.run(['printenv', 'CLAUDE_CODE_HOST_SESSION_ID']).catch(() => undefined)
  const id = printed?.stdout.trim() ?? ''
  hostSession = HOST_SESSION.test(id) ? id : null

  return hostSession
}

/** A notification where no desktop Satoru says it (Linux, WSL): the engine raises it, or a toast where it cannot. */
async function notifyDone($: $, line: string) {
  if (await tellsFront($)) return
  const sent = await $.ui.notify(line, { title: '∞ Satoru' }).catch(() => undefined)
  if (!sent?.isSent) $.ui.toast(`∞ ${line}`)
}

/** Says the line aloud from its clip. */
async function sayDone($: $, line: DoneLine) {
  await play($, { asset: `sounds/${line.clip}.mp3` })
}

// Satoru speaks only after a long turn; short answers end in silence. macOS says whether Claude is in front, so there
// he speaks after a minute while you are away; Windows and WSL can't tell, so he waits for a turn long enough that
// you have most likely stepped away
const SPEAK_AFTER_MS = 60_000
const SPEAK_BLIND_AFTER_MS = 5 * 60_000
let turnStartedAt = 0

/** Yuji's subagent answered: he walks back to Gojo, and once there he is gone. */
function yujiDone($: $, id: string) {
  const yuji = satoru.crew.find(y => y.id === id)
  if (!yuji || yuji.doneAt !== null) return
  yuji.doneAt = Date.now()
  redrawDesktop($)
  const gone = Math.max(yuji.doneAt, yuji.since + YUJI_WALK_MS) + YUJI_WALK_MS - Date.now()
  $.clock.after(gone + 100, () => {
    satoru.crew = satoru.crew.filter(y => y !== yuji)
    redrawDesktop($)
  })
}

/** Says the turn is over and raises a notification, since the desktop app has none of its own for plugins. */
async function announceDone($: $) {
  // In the domain the blindfold is off, so he keeps it short and leaves the blindfold out
  const lines = scene.isDomain ? DOMAIN_DONE_LINES : DONE_LINES
  const line = lines[Math.floor(Math.random() * lines.length)]!
  const tookMs = Date.now() - turnStartedAt
  const isHeard = (await tellsFront($))
    ? tookMs >= SPEAK_AFTER_MS && !(await isHostInFront($).catch(() => false))
    : tookMs >= SPEAK_BLIND_AFTER_MS
  if (isHeard) void sayDone($, line).catch(() => {})
  // The desktop Satoru reads it from this conversation's state and says it above him
  doneLine = line.text
  void beat($).catch(() => {})
  void notifyDone($, line.text).catch(() => {})
}

const myState = (): SessionState => (scene.isWorking ? 'working' : hasFinished ? 'done' : 'idle')
const STATE_ORDER: SessionState[] = ['working', 'done', 'idle']
const isSessionState = (value: unknown): value is SessionState => STATE_ORDER.includes(value as SessionState)

const sessionsDir = ($: $) => `${$.plugin.root}/../.infinity-sessions`

/**
 * Satoru on the desktop, outside Claude: one for every conversation, reading the states beat writes, hidden while
 * Claude is in front. Started detached so it outlives the conversation that started it; a second copy finds the
 * first one's lock and leaves, and the last one standing quits once no conversation is left.
 */
async function launchDesk($: $) {
  const exe = await windowsDesk($)
  if (exe) {
    const dir = await exePath($, sessionsDir($))
    // host::launch's own detach dies within seconds across the WSL/Windows boundary: some job tied to the interop
    // call it came from closes once that call returns, and the child goes with it even with CREATE_BREAKAWAY_FROM_JOB.
    // Backgrounding "run" from the WSL side instead (as the mac binary already is below) outlives that call fine
    if (await onWSL($)) {
      await $.process.run(['sh', '-c', 'nohup "$@" >/dev/null 2>&1 &', 'sh', exe, 'run', '-watch', dir])
      return
    }
    // It starts the desk on its own and returns: the desk must not hold this call open
    await $.process.run([exe, 'launch', '-watch', dir])
    return
  }
  if (!(await onMac($))) return
  const binary = await satoruNotify($)
  if (!binary) return
  // sh hands "$@" over untouched: nothing of the paths is parsed by the shell
  await $.process.run(['sh', '-c', 'nohup "$@" >/dev/null 2>&1 &', 'sh', binary, '-watch', sessionsDir($)])
}

// The desktop Satoru shows this conversation's band from a file beside its state, written again whenever the band
// would be: as the desktop's, at most once a second, and when the blindfold goes back on
let pendingDesk: Timer | undefined
let deskLater: Timer | undefined
let lastDeskDraw = 0

function redrawDesk($: $) {
  if (pendingDesk || !sessionFile) return
  const wait = Math.max(0, lastDeskDraw + DESKTOP_MIN_GAP_MS - Date.now())
  pendingDesk = $.clock.after(wait, () => {
    pendingDesk = undefined
    lastDeskDraw = Date.now()
    const { source, redrawAt } = deskSvg()
    deskLater?.cancel()
    deskLater = redrawAt === null ? undefined : $.clock.after(Math.max(0, redrawAt - Date.now()), () => redrawDesk($))
    void $.fs.write(`${sessionsDir($)}/${deskFile()}`, source).catch(() => {})
  })
}

const deskFile = () => sessionFile.replace(/\.json$/, '.svg')

/**
 * Writes this conversation's state and reads everyone else's; the band redraws only when the others change. A
 * conversation that ends takes its file with it, and files left by ones that closed without saying so are removed.
 */
async function beat($: $, state: SessionState | 'ended' = myState()) {
  const dir = sessionsDir($)
  if (!sessionFile) sessionFile = `${await $.session.id()}.json`
  // $.fs writes but doesn't remove: rm -f on named files, never a folder
  if (state === 'ended') {
    await removeFiles($, [`${dir}/${sessionFile}`, `${dir}/${deskFile()}`])
    return
  }
  // The host id lets the desktop Satoru open, clicked, the conversation that finished, and the app brings back the
  // terminal a CLI one runs in; the line is what he says
  // above him then
  const said = state === 'done' && doneLine ? { line: doneLine } : {}
  await $.fs.write(`${dir}/${sessionFile}`, JSON.stringify({ state, host: await hostSessionId($), app: await hostAppId($), ...said }))
  const now = Date.now()
  const entries = await $.fs.list(dir)
  const forgotten = entries.filter(f => f.kind === 'file' && /\.(json|svg)$/.test(f.name) && now - f.mtimeMs > FORGET_MS)
  if (forgotten.length > 0) void removeFiles($, forgotten.map(f => `${dir}/${f.name}`)).catch(() => {})
  const fresh = entries.filter(f => f.kind === 'file' && f.name.endsWith('.json') && f.name !== sessionFile && now - f.mtimeMs < STALE_MS)
  const states = await Promise.all(
    fresh.map(f => $.fs.read(`${dir}/${f.name}`).then(text => (JSON.parse(String(text)) as { state?: unknown }).state).catch(() => undefined)),
  )
  const others = states.filter(isSessionState).sort((a, b) => STATE_ORDER.indexOf(a) - STATE_ORDER.indexOf(b))
  const key = others.join(',')
  if (key !== othersKey) {
    othersKey = key
    satoru.others = others
    redrawDesktop($)
  }
}

const TECHNIQUE_DUCKED_GAIN = 0.4
// The kya when Infinity blocks a command, kept low: louder, it startles
const KYA_GAIN = 0.3
// The techniques' voice, level with the effect under it and with Purple's own clip (gain runs 0 to 4)
const TECHNIQUE_VOICE_GAIN = 0.5

/**
 * A technique's sound, all in sounds/: a whole clip of its own (murasaki.mp3, domain.mp3) plays alone; without one,
 * <name>-effect.wav plays with <name>-voice.mp3 over it (ao, aka).
 */
async function cast($: $, name: string) {
  try {
    await play($, { asset: `sounds/${name}.mp3` })
    return
  } catch {}
  // Under the voice the effect ducks, so the technique's name comes through
  await Promise.all([
    play($, { asset: `sounds/${name}-effect.wav` }, TECHNIQUE_DUCKED_GAIN).catch(() => {}),
    play($, { asset: `sounds/${name}-voice.mp3` }, TECHNIQUE_VOICE_GAIN).catch(() => {}),
  ])
}

const BUSY = 'Espera, todavía hay una técnica en curso.'

// The domain is yours to close: kept in the store, a reload or a new conversation brings it back open
const KEPT_SCENE = 'scene'

/** Fires Murasaki, only once Blue and Red are both waiting. */
function murasaki($: $) {
  if (isCasting()) return BUSY
  if (!(scene.holdBlue && scene.holdRed)) {
    const missing = [!scene.holdBlue && '/ao', !scene.holdRed && '/aka'].filter(Boolean).join(' y ')
    return `Falta ${missing}: Púrpura necesita a Azul y Rojo.`
  }
  fireMurasaki()
  redrawDesktop($)
  void cast($, 'murasaki').catch(() => {})
  return 'Púrpura.'
}

function ao($: $) {
  if (isCasting()) return BUSY
  fireAo()
  redrawDesktop($)
  void cast($, 'ao').catch(() => {})
  return scene.holdRed ? 'Azul. Rojo te espera: /murasaki.' : 'Azul.'
}

function aka($: $) {
  if (isCasting()) return BUSY
  fireAka()
  redrawDesktop($)
  void cast($, 'aka').catch(() => {})
  return scene.holdBlue ? 'Rojo. Azul te espera: /murasaki.' : 'Rojo.'
}

async function checkContext($: $) {
  const usage = await $.session.usage()
  const { percent: reported, tokens, window } = usage.context
  const percent = reported ?? (tokens ? (tokens / window) * 100 : 0)
  if (percent >= CONTEXT_ALERT.at && !isContextAlerted) {
    isContextAlerted = true
    feel($, 'oops', OOPS_MS)
    $.ui.toast(`∞ Contexto al ${Math.round(percent)}%`)
  } else if (percent < CONTEXT_ALERT.rearm) {
    isContextAlerted = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await Promise.all([
      $.command.register({ name: 'ao', description: 'Azul: atrae todo hacia un punto y lo aplasta' }),
      $.command.register({ name: 'aka', description: 'Rojo: carga y lo repele todo con una onda expansiva' }),
      $.command.register({ name: 'murasaki', description: 'Púrpura: Azul y Rojo se funden y borran todo a su paso' }),
      $.command.register({ name: 'domain', description: 'Expansión de Dominio: Vacío Ilimitado (on/off)' }),
      $.command.register({ name: 'satoru', description: 'Muestra u oculta a Satoru sobre el input' }),    ])
    restoreScene((await $.store.get(KEPT_SCENE).catch(() => undefined)) as Parameters<typeof restoreScene>[0])
    // The domain used to pin a status line; a reload clears whatever is left of it
    $.ui.status(undefined)
    feel($, 'happy', GREET_MS)
    presence?.cancel()
    presence = $.clock.every(PRESENCE_MS, () => void beat($).catch(() => {}))
    // The first beat names this conversation's files; the desktop Satoru's band goes beside them
    void beat($).then(() => redrawDesk($)).catch(() => {})
    void checkContext($).catch(() => {})
    void launchDesk($).catch(() => {})

    return next(e)
  })

  on('command.run', { command: 'murasaki' }, async $ => ({ text: murasaki($) }))
  on('command.run', { command: 'ao' }, async $ => ({ text: ao($) }))
  on('command.run', { command: 'aka' }, async $ => ({ text: aka($) }))

  on('command.run', { command: 'domain' }, async $ => {
    const isOn = toggleDomain()
    void $.store.set(KEPT_SCENE, keptScene()).catch(() => {})
    if (isOn) void cast($, 'domain').catch(() => {})
    redrawDesktop($)
  
    return { text: isOn ? 'Expansión de Dominio: Vacío Ilimitado.' : 'Dominio cerrado.' }
  })

  on('command.run', { command: 'satoru' }, async $ => {
    isSatoruShown = !isSatoruShown
    if (isSatoruShown) feel($, 'happy', HAPPY_MS)
    else {
      stopBand()
      stopDesktop()
    }
    $.ui.invalidate('ui.render')

    return { text: isSatoruShown ? '✻ Satoru está aquí.' : '✻ Satoru se fue a dormir.' }
  })

  on('session.end', async ($, e, next) => {
    presence?.cancel()
    presence = undefined
    await beat($, 'ended').catch(() => {})

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    scene.isWorking = true
    hasFinished = false
    doneLine = ''
    hasRead = false
    hasWritten = false
    turnStartedAt = Date.now()
    feel($, 'thinking')
    await reanchorHostOnWSL($)
    void beat($).catch(() => {})

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      yujiDone($, e.agentId)
      return next(e)
    }
    scene.isWorking = false
    // A turn stopped mid-dialog leaves nothing asked
    setAsking($, false)
    // A stopped turn takes its subagents with it: their Yuji come back
    if (e.isAborted) for (const yuji of satoru.crew) yujiDone($, yuji.id)
    hasFinished = !e.isAborted && e.reason === 'answer'
    if (hasFinished && hasRead && hasWritten && !isCasting()) finishMurasaki()
    feel($, hasFinished ? 'done' : 'idle', hasFinished ? DONE_MS : undefined)
    void beat($).catch(() => {})
    void checkContext($).catch(() => {})
    if (!e.isAborted && e.reason === 'answer') {
      void announceDone($).catch(() => {})
    }

    return next(e)
  })

  // Each subagent is Yuji or Megumi: he leaves Gojo's side when it starts and comes back when it answers
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.agentId !== undefined) {
      // Yuji goes first; Megumi when Yuji is already out; each keeps the first free spot until he is back
      const who = satoru.crew.some(y => y.who === 'yuji') && !satoru.crew.some(y => y.who === 'megumi') ? 'megumi' : 'yuji'
      let slot = 0
      while (satoru.crew.some(y => y.slot === slot)) slot += 1
      satoru.crew.push({ id: started.agentId, who, slot, since: Date.now(), doneAt: null })
      redrawDesktop($)
    }

    return started
  })

  // Lo irreversible no pasa sin ti: Infinity mide qué tocaría y te lo pregunta en el diálogo de permiso. Where nobody
  // can be asked (claude -p, a host without a person) the engine takes the ask as a refusal
  on('tool.check', async ($, e, next) => {
    const command = e.tool === 'Bash' ? (e.input as { command?: unknown }).command : undefined
    const part = typeof command === 'string' ? lethalPart(command) : null
    if (!part) {
      const verdict = await next(e)
      // A real call that will be put to you: Gojo steps out of the band while the dialog asks
      if (verdict.decision === 'ask' && e.tool_use_id !== undefined) setAsking($, true)

      return verdict
    }
    // Only a real call hits the ring, with a kya!; a query asks nothing of anyone
    if (e.tool_use_id !== undefined) {
      scene.infinitySince = Date.now()
      feel($, 'oops', OOPS_MS)
      void play($, { asset: 'sounds/kya.mp3' }, KYA_GAIN).catch(() => {})
    }
    const radius = await measure($, part).catch(() => ['No pude medir qué tocaría.'])
    // He flinches while it's measured; he steps aside only now, as the dialog comes up
    if (e.tool_use_id !== undefined) setAsking($, true)

    return { decision: 'ask', reason: [`∞ Infinity: "${part.label}" es irreversible.`, ...radius].join('\n') }
  }).catch(($, e, next) => {
    // Fail closed: a check that broke, or one asked beneath its own measuring, lets nothing irreversible through
    const command = e.tool === 'Bash' ? (e.input as { command?: unknown }).command : undefined
    const label = typeof command === 'string' ? lethal(command) : null

    return label ? { decision: 'deny', reason: `∞ Infinity no pudo revisar "${label}", así que no lo deja pasar.` } : next(e)
  })

  on('tool.call', async ($, e, next) => {
    // A subagent's own calls are Yuji's work, not Gojo's: they don't change his face
    if (e.agentId !== undefined) return next(e)
    const isSpawn = e.tool === 'Agent'
    if (!isSpawn) feel($, moodOf(e.tool))
    const ran = await next(e)
    // Answered: whatever was asked about this call is over, and Gojo comes back
    setAsking($, false)
    const hasFailed = ran.deny !== undefined || ran.isError === true
    if (!hasFailed && READING_TOOLS.has(e.tool)) hasRead = true
    if (!hasFailed && WRITING_TOOLS.has(e.tool)) hasWritten = true
    if (hasFailed && !isSpawn) feel($, 'oops', OOPS_MS)
    // Reading and writing hold their sphere until the next kind of work, so Blue and Red don't flicker per call
    else if (!isSpawn && !(satoru.mood === 'reading' || satoru.mood === 'editing')) feel($, 'thinking')

    return ran
  }).catch(($, e, next) => {
    // Fail closed: if this hook broke before the call ran, a lethal command still doesn't run
    const label = e.tool === 'Bash' ? lethal(e.command) : null

    return label && !next.called ? { deny: `∞ Infinity detuvo "${label}".` } : next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A survey owns the band while it asks. On the terminal so does a question, a plan to approve or a permission
    // dialog, which draw where he stands; the desktop app clears the band for them itself
    const isAskedOnTerminal = e.surface === 'terminal' && (isAsking || satoru.mood === 'asking')
    if (!isSatoruShown || e.props.hasSurvey || isAskedOnTerminal) return next(e)
    if (e.surface === 'desktop') {
      const { Svg } = $.ui.resolve(e)
      const { source, redrawAt, height } = bandSvg(DESKTOP_COLUMNS, DESKTOP_ROWS)
      isDesktopShown = true
      lastDesktopDraw = Date.now()
      desktopLoop?.cancel()
      // A steady scene loops by itself and a technique plays whole in one drawing: draw again only once it has
      // settled, or when the blindfold goes back on
      desktopLoop = redrawAt === null
        ? undefined
        : $.clock.after(Math.max(0, redrawAt - Date.now()), () => {
          desktopLoop = undefined
          redrawDesktop($)
        })

      return <Svg source={source} alt="Satoru" width={BAND_MAX_PX} height={height} isInteractive />
    }
    // Only the terminal and the desktop draw pixels, so the other surfaces keep theirs
    if (e.surface !== 'terminal') return next(e)
    if (e.props.maxRows < BAND_ROWS) {
      stopBand()
      return next(e)
    }
    const { Raster } = $.ui.resolve(e)
    const columns = Math.max(40, Math.min(160, e.props.bodyColumns))
    const rows = BAND_ROWS
    if (columns !== band.columns || rows !== band.rows || e.requestId !== band.requestId) stopBand()
    band = { requestId: e.requestId, columns, rows }
    animateBand($)

    return <Raster key={BAND_RASTER} columns={columns} rows={rows} cells={bandFrame(columns, rows)} />
  })
}
