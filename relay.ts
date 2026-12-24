#!/usr/bin/env bun
/**
 * Multi-session relay for the Telegram channel.
 *
 * Telegram allows exactly one getUpdates consumer per bot token, so normally
 * only one Claude Code session can be reached from Telegram. With
 * TELEGRAM_RELAY=1 in the state-dir .env, server.ts stops polling itself and
 * connects to this relay over a unix socket instead, starting it when it isn't
 * running. The relay is the single poller and hands every update to one
 * connected session, which runs it through its own bot handlers as before.
 * Sending stays direct: every session calls the Bot API itself.
 *
 * Routing:
 *   - plain messages go to the active session;
 *   - a swipe-reply to a message goes to the session that sent it (and makes
 *     that session active), button taps go to the session that sent the button;
 *   - a swipe-reply to a bot message no session sent (a script's notification
 *     through the Bot API) asks which session it is for, when two or more are open;
 *   - permission replies ("yes abcde") go to every session; only the one that
 *     asked knows the id.
 *
 * With two or more sessions connected, outgoing messages are tagged with the
 * session's label ("[2·sonnet] …"), and messages from a session that is not
 * active carry a "Reply" button that makes it active.
 *
 * Handled by the relay itself (owner-only, so they work with no session open):
 *   /sessions          list sessions; tap one to switch, ✕ to close it, 📈 to
 *                      run /progress in it without switching. The list is
 *                      pinned and kept up to date: its first line (what
 *                      Telegram shows in the pinned bar) names the sessions
 *                      waiting for you and counts the rest. With
 *                      TELEGRAM_SESSION_STATE_CMD, `<cmd> <session id>` prints
 *                      JSON {"state": "waiting"|"done"|"open", "note", "at": ms
 *                      of the last change} for an idle session; the list groups
 *                      by it and offers to close all done sessions at once
 *   /new [#name] [prompt]  `TELEGRAM_NEW_CMD <model>` on TELEGRAM_DEFAULT_MODEL,
 *                      named `name` when it connects. The prompt (or a photo or
 *                      file captioned /new …) and everything sent after /new
 *                      until the session connects are handed to it then,
 *                      unless you switch sessions in between
 *                      (with TELEGRAM_NEW_MODEL_MENU=1: pick a model first)
 *   /close [n]         close the active session or session n (`TELEGRAM_CLOSE_CMD`)
 *                      after asking it (close_check): "yes" closes, anything else asks the owner
 *   /switch [n]        switch to session n (no number: the list)
 *   /progress n, /stop n   handed to session n (without a number: the active one)
 *   /name [n] [name]   name the active session or session n (empty: back to the model name)
 *   /2 [text]          text (or a photo or file captioned /2 …) to session 2 only,
 *                      without switching (forwards, photos and files sent
 *                      right after it go there too); /2 alone switches to it
 *   /search words      `TELEGRAM_RESUME_CMD search <words>`: earlier conversations
 *                      with all of those words; a tap resumes one (`<cmd> <id>`)
 *   /recap [n|all]     `TELEGRAM_RECAP_CMD <session id>` for the active session,
 *                      session n or all of them: a few lines on where it stands
 *   /login             run TELEGRAM_LOGIN_CMD (`claude auth login`) in a
 *                      pseudo-terminal: its sign-in link goes to the chat, the
 *                      code you send back (as a reply) is typed in
 * Sessions get a fixed coloured dot per number (TELEGRAM_SESSION_DOTS=0: none).
 * With TELEGRAM_TOPICS=1 every session that supports it (hello `topics`) gets a
 * tab (a topic in the private chat) of its own: messages typed there go to it,
 * it sends into it, a fork keeps it, /close deletes it, a sleeper keeps it
 * (a message there resumes it and is handed over; /close there drops it).
 * A plain message in the main chat then asks which session it is for, with a
 * "+ New session" button (as /new <text>): only /new opens one unasked.
 * TELEGRAM_TOPICS=0 turns topic mode off for the bot again.
 * Names are kept per conversation in session-names.json, so scripts (such as a
 * /resume picker) can show them too, and carry over to a session's replacement.
 * With TELEGRAM_AUTO_NEW=1, closing the last session through /close or ✕ opens
 * a fresh one on TELEGRAM_DEFAULT_MODEL (default: the first TELEGRAM_MODELS
 * entry); at most once a minute, and never after a crash.
 * A session opened without a prompt is announced by the relay as soon as it
 * connects, so the session itself needn't spend a turn saying it's ready.
 * With TELEGRAM_AUTONAME_CMD, a session without a name is named after its
 * topic: a minute after a message, `<cmd> <session id>` prints a short name, or
 * nothing while the topic is unclear (then it tries again, up to three times).
 * Commands run with TELEGRAM_SESSION_PID set to the server.ts pid of the
 * session they concern (for /new: the active one, to copy settings from).
 * TELEGRAM_SESSION_INFO_CMD, run the same way, prints JSON with optional
 * "model" and "status" ("busy"/"idle") for labels and the session list.
 * TELEGRAM_PIN_CMD runs whenever the set of sessions changes, as
 * `--all <server.ts pid>…` (or `--none` when none is left): for pinning every
 * open session, so the daemon does not retire one while idle. A session that
 * goes away keeps its pin for a grace period, and the "closed" notice waits as
 * long: a session that reconnects in time (the daemon restarting after a
 * Claude Code update) is not reported.
 * Sessions spawn their own scripts with TELEGRAM_SESSION_PID set to their own
 * server.ts pid, so existing session commands act on the session that ran them.
 *
 * bot.pid holds the server.ts pid of the active session, as it does without
 * the relay. Before restarting a session in place (/clear, /model …), a script
 * can write that pid to relay-handover; the next session to connect within two
 * minutes then takes over its number instead of getting a new one, and its
 * name unless the handover says {"fresh": true} (/clear: a new conversation).
 *
 * A script can also switch the active session: connect to relay.sock and send
 * {"t": "use", "pid": <server.ts pid>}; the relay answers {"ok": true|false}.
 * Or open a new session: {"t": "new", "text": "[#name] <prompt>"}, as if the
 * owner sent `/new [#name] <prompt>`; answer {"ok": true|false}. With
 * "mode": "plan" the session starts in plan mode (TELEGRAM_NEW_CMD gets
 * CLAUDE_TG_NEW_PERM=plan); no other mode is accepted.
 */

import { Api, GrammyError, type Bot } from 'grammy'
import type { Update } from 'grammy/types'
import { AsyncLocalStorage } from 'async_hooks'
import { createHash } from 'crypto'
import { execFile, spawn } from 'child_process'
import { readFileSync, writeFileSync, rmSync, openSync, readSync, closeSync, statSync } from 'fs'
import { createConnection, createServer, type Socket } from 'net'
import { homedir } from 'os'
import { join } from 'path'

const STATE_DIR = process.env.TELEGRAM_STATE_DIR
  ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'channels', 'telegram')
const SOCK = join(STATE_DIR, 'relay.sock')
const LOCK = join(STATE_DIR, 'relay.pid')
const LOG = join(STATE_DIR, 'relay.log')
const BOT_PID = join(STATE_DIR, 'bot.pid')
const HANDOVER = join(STATE_DIR, 'relay-handover')
const STATE_FILE = join(STATE_DIR, 'relay-state.json')
const NAMES_FILE = join(STATE_DIR, 'session-names.json')
// Sessions that went away without /close (the daemon retires idle ones when memory runs low):
// listed with 💤 under /sessions for a week, a tap resumes the conversation (TELEGRAM_RESUME_CMD).
const SLEEPING_FILE = join(STATE_DIR, 'relay-sleeping.json')
const SLEEPING_MS = 7 * 24 * 3600_000
const HANDOVER_MS = 120_000
const RESTART_FILE = join(STATE_DIR, 'relay-restart.json')
const RESTART_MS = 30_000
const OVERVIEW_FILE = join(STATE_DIR, 'relay-overview.json') // the pinned /sessions message
const TOPICS_FILE = join(STATE_DIR, 'relay-topics.json') // session id → its tab (topic)
const OVERVIEW_MS = 60_000 // how often the pinned list is brought up to date
const QUIET_MS = 3 * 24 * 3600_000 // idle this long, and not waiting or done: "quiet"
const RELAY_PATH = import.meta.path
const diskVersion = () => {
  try {
    return createHash('sha256').update(readFileSync(RELAY_PATH)).digest('hex').slice(0, 12)
  } catch {
    return ''
  }
}
const VERSION = diskVersion()

type Msg = Record<string, any>

function writeLine(sock: Socket, msg: Msg): void {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n')
}

// Newline-delimited JSON in both directions.
function onLines(sock: Socket, handle: (msg: Msg) => void): void {
  let buf = ''
  sock.setEncoding('utf8')
  sock.on('data', (data: string) => {
    buf += data
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      try {
        handle(JSON.parse(line))
      } catch (err) {
        process.stderr.write(`telegram relay: bad line: ${err}\n`)
      }
    }
  })
}

// ---------------------------------------------------------------------------
// Client side: runs inside server.ts.

type MenuItem = { command: string; description: string; help: string }

// Bot menu: daily use, managing the session, settings, information, rarely.
const MENU_ORDER = 'sessions,switch,new,progress,recap,stop,btw,search,' +
  'clear,resume,name,close,compact,reload,' +
  'model,effort,mode,accept,skill,mcp,' +
  'status,usage,tasks,remember,' +
  'login,help,start'

export function startRelayClient(o: {
  bot: Bot
  menu: MenuItem[]
  onReady: (username: string) => void
  isShuttingDown: () => boolean
}): (msg: Msg) => boolean {
  const { bot } = o
  const log = (s: string) => process.stderr.write(`telegram channel: ${s}\n`)
  // Scripts spawned by this server act on this session.
  process.env.TELEGRAM_SESSION_PID = String(process.pid)
  o.menu.push(
    { command: 'sessions', description: 'Open sessions: switch or close', help: '/sessions — open sessions: switch or close' },
    { command: 'new', description: 'Open an extra session', help: '/new [prompt] — open an extra session' },
    { command: 'switch', description: 'Switch to another session', help: '/switch [n] — switch to session n (no number: the list)' },
    { command: 'close', description: 'Close the active session', help: '/close [n] — close the active session, or session n' },
    { command: 'name', description: 'Name the active session', help: '/name [name] — name the active session (empty: model name)' },
    ...(process.env.TELEGRAM_RESUME_CMD ? [{ command: 'search', description: 'Find an earlier conversation by its words', help: '/search <words> — find an earlier conversation by its words, tap to resume it' }] : []),
    ...(process.env.TELEGRAM_RECAP_CMD ? [{ command: 'recap', description: 'Where a session stands, in a few lines', help: '/recap [n|all] — where the active session (n, or all) stands, in a few lines' }] : []),
    ...(process.env.TELEGRAM_LOGIN_CMD ? [{ command: 'login', description: 'Sign Claude Code in again', help: '/login — sign Claude Code in again (link, then send the code back)' }] : []),
  )

  let state = { label: '', active: true, multi: false, topic: 0 }
  let sock: Socket | null = null
  let lastSpawn = 0

  // Tag messages and report what we sent, so taps and swipe-replies on them
  // find their way back to this session.
  bot.api.config.use(async (prev, method, payload, signal) => {
    const p = payload as Msg
    // With a tab (topic) of its own, everything this session sends to a private chat goes there,
    // and needs no label: the tab says where it comes from.
    if (state.topic && (method.startsWith('send') || method === 'copyMessage' || method === 'forwardMessage') &&
      Number(p.chat_id) > 0 && p.message_thread_id == null) {
      payload = { ...payload, message_thread_id: state.topic }
    }
    // A message from a session that isn't active gets a "↩ Reply to <label>"
    // button, which also says where it comes from; the text stays clean, so it
    // can be copied as is. Only when the message has buttons of its own does
    // the label go in front of the text instead.
    if (!state.topic && state.multi && !state.active && (method === 'sendMessage' || method === 'editMessageText') && typeof p.text === 'string') {
      const tag = p.parse_mode === 'MarkdownV2'
        ? `\\[${state.label.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&')}\\] `
        : `[${state.label}] `
      if (p.reply_markup && !p.text.startsWith(tag) && p.text.length + tag.length <= 4096) {
        payload = { ...payload, text: tag + p.text }
      }
      if (!p.reply_markup) {
        payload = { ...payload, reply_markup: { inline_keyboard: [[
          { text: `↩ Reply to ${state.label}`, callback_data: `relay:use:${process.pid}` },
        ]] } }
      }
    }
    const res = await prev(method, payload, signal)
    const r = res.ok ? (res.result as Msg) : null
    if (sock && r && typeof r === 'object' && r.message_id && r.chat) {
      writeLine(sock, { t: 'sent', chat: String(r.chat.id), id: r.message_id })
    }
    return res
  })

  const connect = () => {
    if (o.isShuttingDown()) return
    const s = createConnection(SOCK)
    s.on('connect', () => {
      sock = s
      writeLine(s, { t: 'hello', pid: process.pid, version: VERSION, sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? '', closeCheck: true, topics: true })
      log('connected to relay')
    })
    onLines(s, msg => {
      if (msg.t === 'update') {
        bot.handleUpdate(msg.update as Update).catch(err => log(`handler error: ${err}`))
      } else if (msg.t === 'state') {
        state = { label: msg.label, active: msg.active, multi: msg.multi, topic: Number(msg.topic) || 0 }
      }
    })
    s.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code
      if ((code === 'ENOENT' || code === 'ECONNREFUSED') && Date.now() - lastSpawn > 10_000) {
        lastSpawn = Date.now()
        spawnRelay()
      }
    })
    s.on('close', () => {
      if (sock === s) sock = null
      if (!o.isShuttingDown()) setTimeout(connect, 1500)
    })
  }

  void (async () => {
    for (let attempt = 1; !o.isShuttingDown(); attempt++) {
      try {
        await bot.init()
        break
      } catch (err) {
        log(`getMe failed: ${err}, retrying`)
        await new Promise(r => setTimeout(r, Math.min(1000 * attempt, 15000)))
      }
    }
    o.onReady(bot.botInfo.username)
    // Most used first (TELEGRAM_MENU_ORDER overrides); commands not listed
    // follow in their own order. A session command replaces a built-in one
    // of the same name (/status).
    const all = new Map<string, string>([
      ['start', 'Welcome and setup guide'],
      ['help', 'What this bot can do'],
      ['status', 'Check your pairing status'],
    ])
    for (const m of o.menu) all.set(m.command, m.description)
    const order = (process.env.TELEGRAM_MENU_ORDER ?? MENU_ORDER).split(',').map(s => s.trim().replace(/^\//, ''))
    const rank = (c: string) => (order.includes(c) ? order.indexOf(c) : order.length)
    const commands = [...all].map(([command, description]) => ({ command, description }))
      .sort((a, b) => rank(a.command) - rank(b.command)) // stable: unlisted keep their order
    void bot.api.setMyCommands(commands, { scope: { type: 'all_private_chats' } }).catch(() => {})
    connect()
  })()
  // For tools that answer the relay (close_check): false while not connected.
  return msg => {
    if (!sock) return false
    writeLine(sock, msg)
    return true
  }
}

function spawnRelay(): void {
  // Not a child of any one session: it outlives the session that started it.
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('CLAUDE') && k !== 'TELEGRAM_SESSION_PID') env[k] = v
  }
  const fd = openSync(LOG, 'a')
  const child = spawn(process.execPath, [RELAY_PATH], { detached: true, stdio: ['ignore', fd, fd], env, cwd: STATE_DIR })
  child.unref()
}

// ---------------------------------------------------------------------------
// Relay side: `bun relay.ts`.

type Client = {
  sock: Socket
  pid: number
  slot: number
  sessionId: string
  name: string
  model: string
  status: string
  lastActive: number
  state: string // TELEGRAM_SESSION_STATE_CMD: waiting, done, open or ''
  note: string
  at: number // last change of its conversation, ms (0: unknown)
  topics: boolean // its server.ts sends into its own tab (TELEGRAM_TOPICS)
  topic: number // that tab's message_thread_id (0: none yet)
  topicName: string // the tab's name as last set
  topicPending: boolean
  topicChecked: number // when its tab was last renamed, or checked by renaming it to the same name
  busySince: number // since when TELEGRAM_BUSY_CMD has seen it working (0: not)
  replaced: boolean
  closing: boolean
  closeCheck: boolean // its server.ts has the close_check tool
  closeAsk: { chat: string, msgId: number, late: boolean, timer: ReturnType<typeof setTimeout> } | null
  closeNote: string // the session's note for the owner, sent with the "closed" notice
  nameTries: number
  nameTimer: ReturnType<typeof setTimeout> | null
}

async function runRelay(): Promise<void> {
  const log = (s: string) => process.stderr.write(`${new Date().toISOString()} ${s}\n`)
  const ENV_FILE = join(STATE_DIR, '.env')
  try {
    for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
    }
  } catch {}
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN
  if (!TOKEN) {
    log('TELEGRAM_BOT_TOKEN missing')
    process.exit(1)
  }
  const NEW_CMD = process.env.TELEGRAM_NEW_CMD
  const CLOSE_CMD = process.env.TELEGRAM_CLOSE_CMD
  const INFO_CMD = process.env.TELEGRAM_SESSION_INFO_CMD
  const STATE_CMD = process.env.TELEGRAM_SESSION_STATE_CMD
  const TOPICS = process.env.TELEGRAM_TOPICS === '1'
  const BUSY_CMD = process.env.TELEGRAM_BUSY_CMD
  const PIN_CMD = process.env.TELEGRAM_PIN_CMD
  const PROGRESS = !!process.env.TELEGRAM_PROGRESS_CMD // handled by server.ts
  const RECAP_CMD = process.env.TELEGRAM_RECAP_CMD
  const RESUME_CMD = process.env.TELEGRAM_RESUME_CMD
  const LOGIN_CMD = process.env.TELEGRAM_LOGIN_CMD
  const REPLY_SWITCHES = process.env.TELEGRAM_REPLY_SWITCHES === '1'
  const LOGIN_MS = 10 * 60_000
  const AUTONAME_CMD = process.env.TELEGRAM_AUTONAME_CMD
  const AUTONAME_MS = 60_000 // after a message, wait this long before naming
  const AUTONAME_TRIES = 3
  let pinned = '' // pids last handed to PIN_CMD
  let pinTimer: ReturnType<typeof setTimeout> | null = null
  let pinning = Promise.resolve('')
  // A disconnected session may come back within this before it is reported asleep. A daemon
  // restart after a Claude Code update takes ~20-30 s before all sessions are back.
  const GRACE_MS = Number(process.env.TELEGRAM_RELAY_GRACE_MS) || 60_000
  const gone = new Map<string, { timer: ReturnType<typeof setTimeout>, slot: number, wasActive: boolean }>() // by sessionId
  const MODELS = (process.env.TELEGRAM_MODELS ?? 'opus=opus,sonnet=sonnet,haiku=haiku')
    .split(',').map(e => e.trim()).filter(Boolean)
    .map(e => {
      const [label, value] = e.includes('=') ? e.split('=', 2) : [e, e]
      return { label: label.trim(), value: value.trim() }
    })
  const AUTO_NEW = process.env.TELEGRAM_AUTO_NEW === '1'
  const DEFAULT_MODEL = process.env.TELEGRAM_DEFAULT_MODEL ?? MODELS[0]?.value ?? ''
  const AUTO_NEW_MS = 60_000
  let lastAutoNew = 0
  const NEW_MODEL_MENU = process.env.TELEGRAM_NEW_MODEL_MENU === '1'
  const READY_MS = 180_000 // a /new session that connects within this is announced
  const BUNDLE_MAX_MS = 3000
  // Sessions /new is opening: named on connect, announced if they have nothing
  // to do, handed `updates` (the prompt, and all that was sent after /new while
  // the session was starting) once they're there.
  type Opening = { model: string, until: number, name?: string, topic?: number, announce: boolean, updates: Update[] }
  let expectReady: Opening[] = []
  // The session the last /new is opening: messages go there, not to the active
  // one, until it connects or the user switches.
  let opening: Opening | null = null

  // One relay at a time.
  try {
    writeFileSync(LOCK, String(process.pid), { flag: 'wx' })
  } catch {
    try {
      const other = parseInt(readFileSync(LOCK, 'utf8'), 10)
      process.kill(other, 0)
      if (readFileSync(`/proc/${other}/cmdline`, 'utf8').includes('relay.ts')) {
        log(`relay already running (pid ${other})`)
        process.exit(0)
      }
    } catch {}
    writeFileSync(LOCK, String(process.pid))
  }

  // Left by the previous relay when it exited (see shutdown).
  type Snapshot = {
    active: number | null
    sessions: { pid: number, slot: number, name: string, model: string }[]
    owners?: [string, number][]
    expect?: Opening[]
    opening?: number // index in `expect`
  }
  let restart: Snapshot | null = null
  const restartUntil = Date.now() + RESTART_MS
  try {
    if (Date.now() - statSync(RESTART_FILE).mtimeMs < RESTART_MS) restart = JSON.parse(readFileSync(RESTART_FILE, 'utf8'))
  } catch {}
  rmSync(RESTART_FILE, { force: true })
  const restarting = () => !!restart && Date.now() < restartUntil
  const replacedPids = new Set<number>()
  // A slot still held for a session that hasn't reconnected yet.
  const reserved = (slot: number) =>
    restarting() && restart!.sessions.some(s => s.slot === slot && !byPid(s.pid))

  // TELEGRAM_API_ROOT: a stand-in Bot API, for testing.
  const api = new Api(TOKEN, process.env.TELEGRAM_API_ROOT ? { apiRoot: process.env.TELEGRAM_API_ROOT } : undefined)
  const clients: Client[] = []
  let active: Client | null = null
  let offset = 0
  let exiting = false
  const owners = new Map<string, number>(restart?.owners ?? []) // `${chat}:${message_id}` → client pid
  const pendingNew = new Map<string, { prompt: string, update?: Update }>() // `${chat}:${message_id}` →
  // picker `${chat}:${message_id}` → the messages waiting for a session, and how "+ New session" opens one for them
  const pendingPick = new Map<string, { updates: Update[], open?: (us: Update[]) => Promise<void> }>()
  let waiting: Update[] = []
  let waitTimer: ReturnType<typeof setTimeout> | null = null

  // Allowlisted DM senders, as in server.ts (static mode not supported here).
  const owner = (id: number | undefined) => {
    if (id == null) return false
    try {
      const access = JSON.parse(readFileSync(join(STATE_DIR, 'access.json'), 'utf8'))
      if (access.dmPolicy === 'disabled') return false
      return (access.allowFrom ?? []).includes(String(id))
    } catch {
      return false
    }
  }
  const ownerChats = (): string[] => {
    try {
      return JSON.parse(readFileSync(join(STATE_DIR, 'access.json'), 'utf8')).allowFrom ?? []
    } catch {
      return []
    }
  }
  const byPid = (pid: number) => clients.find(c => c.pid === pid) ?? null
  // The session a message came from, by the label it starts with ("[🔵 2·opus] …"):
  // for messages the relay has no owner for (sent before it started, or by a
  // session that has since been replaced under the same number).
  const bySlotTag = (text: string | undefined) => {
    const t = /^\[(?:\S+ )?(\d+)(?:·[^\]]*)?\]/.exec(text ?? '')
    const of = t ? clients.filter(c => c.slot === Number(t[1])) : []
    return of.find(c => !c.replaced) ?? of[0] ?? null
  }
  const shortModel = (m: string) => m.replace(/\[.*\]$/, '').replace(/^claude-/, '').replace(/[-.\d]+$/, '')
  // A fixed colour per number, so sessions are recognisable at a glance.
  const DOTS = ['🟢', '🔵', '🟣', '🟠', '🟡', '🔴', '🟤', '⚪']
  const dot = (slot: number) => (process.env.TELEGRAM_SESSION_DOTS === '0' ? '' : `${DOTS[(slot - 1) % DOTS.length]} `)
  const label = (c: Client) =>
    dot(c.slot) + (c.name ? `${c.slot}·${c.name}` : c.model ? `${c.slot}·${shortModel(c.model)}` : `${c.slot}`)
  const loadNames = (): Record<string, string> => {
    try {
      return JSON.parse(readFileSync(NAMES_FILE, 'utf8'))
    } catch {
      return {}
    }
  }
  const saveName = (c: Client) => {
    if (!c.sessionId) return
    const names = loadNames()
    if (c.name) names[c.sessionId] = c.name
    else delete names[c.sessionId]
    try {
      writeFileSync(NAMES_FILE, JSON.stringify(names, null, 1))
    } catch (e) {
      log(`saving names failed: ${e}`)
    }
  }
  const notify = (text: string, other?: Parameters<Api['sendMessage']>[2]) => {
    for (const chat of ownerChats()) void api.sendMessage(chat, text, other).catch(e => log(`notify failed: ${e}`))
  }

  // name: set with /name or automatically, carried over on resume; title: what the list shows.
  type Sleeper = { name: string, title: string, at: number, topic?: number }
  const loadSleeping = (): Record<string, Sleeper> => {
    try {
      const all: Record<string, Sleeper> = JSON.parse(readFileSync(SLEEPING_FILE, 'utf8'))
      return Object.fromEntries(Object.entries(all).filter(([, z]) => Date.now() - z.at < SLEEPING_MS))
    } catch {
      return {}
    }
  }
  // The conversation a tab without a session belongs to: its 💤 entry, or else (off the list
  // after a week) the last conversation relay-topics.json gives that tab, still resumable.
  // Not one in its grace period (`gone`), nor right after the relay started (sessions are still
  // reconnecting and `gone` is empty): those may come back by themselves. Nor one being resumed.
  const relayStarted = Date.now()
  const asSleeper = (id: string, topic?: number): Sleeper => {
    const name = loadNames()[id] ?? ''
    return { name, title: name || 'this session', at: 0, topic }
  }
  const tabSleeper = (topic: number): [string, Sleeper] | undefined => {
    const z = Object.entries(loadSleeping()).find(([, x]) => x.topic === topic)
    if (z) return z
    if (Date.now() - relayStarted < GRACE_MS || expectReady.some(e => e.topic === topic)) return
    // A resumed fork is added after the conversation it continues: the last one is the newest.
    const id = Object.entries(loadTopics()).filter(([, t]) => t === topic).at(-1)?.[0]
    if (!id || !/^[A-Za-z0-9-]{1,40}$/.test(id) || gone.has(id) || clients.some(c => c.sessionId === id)) return
    return [id, asSleeper(id, topic)]
  }
  const saveSleeping = (all: Record<string, Sleeper>) => {
    try {
      writeFileSync(SLEEPING_FILE, JSON.stringify(all, null, 1))
    } catch (e) {
      log(`saving sleeping sessions failed: ${e}`)
    }
  }

  // relay-state.json mirrors this for scripts that send to Telegram directly.
  const pushState = () => {
    const multi = clients.length > 1
    for (const c of clients) writeLine(c.sock, { t: 'state', label: label(c), active: c === active, multi, topic: TOPICS ? c.topic : 0 })
    try {
      writeFileSync(STATE_FILE, JSON.stringify({
        multi,
        active: active?.pid ?? null,
        sessions: clients.map(c => ({
          pid: c.pid, slot: c.slot, label: label(c), name: c.name, sessionId: c.sessionId, model: c.model, status: c.status,
        })),
      }))
    } catch {}
    scheduleOverview()
    for (const c of clients) void syncTopic(c)
  }

  const setActive = (c: Client | null) => {
    active = c
    opening = null
    if (c) {
      c.lastActive = Date.now()
      try {
        writeFileSync(BOT_PID, String(c.pid))
      } catch {}
    }
    pushState()
  }

  // ---- the pinned /sessions list ----------------------------------------
  const GROUPS = [
    { key: 'waiting', icon: '❓', title: 'Waiting for you' },
    { key: 'busy', icon: '⚙️', title: 'Busy' },
    { key: 'done', icon: '✅', title: 'Done, can close' },
    { key: 'open', icon: '💬', title: 'Open' },
    { key: 'quiet', icon: '🕸', title: 'Quiet for 3+ days' },
  ]
  const groupOf = (c: Client) =>
    c.status === 'busy' ? 'busy'
      : c.state === 'waiting' || c.state === 'done' ? c.state
        : c.at && Date.now() - c.at > QUIET_MS ? 'quiet' : 'open'
  const iconOf = (c: Client) => GROUPS.find(g => g.key === groupOf(c))!.icon
  // Coarse on purpose: the pinned list is edited only when its text changes.
  const ago = (ms: number) => {
    const min = (Date.now() - ms) / 60_000
    return min < 60 ? '<1h' : min < 1440 ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 1440)}d`
  }
  // The /sessions message, and what the pinned one is edited to.
  const renderSessions = () => {
    const sleeping = Object.entries(loadSleeping()).sort((a, b) => b[1].at - a[1].at)
    const rows: ({ text: string, callback_data: string } | { text: string, url: string })[][] = []
    if (clients.length === 0 && sleeping.length === 0) {
      if (NEW_CMD) rows.push([{ text: '+ New session', callback_data: 'relay:newmenu' }])
      return { text: 'No sessions open. Start one with /new.', other: { reply_markup: { inline_keyboard: rows } } }
    }
    const rank = (c: Client) => GROUPS.findIndex(g => g.key === groupOf(c))
    const sorted = [...clients].sort((a, b) => rank(a) - rank(b) || a.slot - b.slot)
    const of = (key: string) => sorted.filter(c => groupOf(c) === key)
    // The first line is what Telegram shows in the pinned bar: who waits for you by name, the rest counted.
    const short = (c: Client) => label(c).slice(dot(c.slot).length)
    const waiting = of('waiting')
    const bar = [
      ...(waiting.length ? [`❓ ${waiting.map(short).join(', ')}`] : STATE_CMD ? ['❓ nothing waits for you'] : []),
      ...GROUPS.slice(1).filter(g => of(g.key).length).map(g => `${g.icon} ${of(g.key).length}`),
      ...(sleeping.length ? [`💤 ${sleeping.length}`] : []),
    ].join(' · ')
    const lines = [bar]
    for (const g of GROUPS) {
      const cs = of(g.key)
      if (!cs.length) continue
      lines.push('', `${g.icon} ${g.title} (${cs.length})`)
      for (const c of cs) {
        lines.push(`${c === active ? '● ' : ''}${label(c)}${c.at ? ` · ${ago(c.at)}` : ''}${c.note && g.key !== 'busy' ? ` · ${c.note}` : ''}`)
      }
    }
    if (sleeping.length) lines.push('', `💤 Asleep (${sleeping.length})`, ...sleeping.map(([, z]) => z.title))
    lines.push('', `● = active. Tap a name to switch${PROGRESS ? ', 📈 to follow' : ''}${RECAP_CMD ? ', 📝 for a recap' : ''}, ✕ to close${sleeping.length ? ', 💤 to resume (✕ next to it: drop it from the list)' : ''}.`)
    // The name gets a full-width row of its own, the actions a row below it:
    // squeezed next to three buttons, names were cut off after a few letters.
    for (const c of sorted) {
      const text = `${c === active ? '● ' : ''}${iconOf(c)} ${label(c)}${c.name && c.model ? ` (${shortModel(c.model)})` : ''}`
      rows.push([TOPICS && c.topic && botName
        ? { text, url: `https://t.me/${botName}/${c.topic}` } // opens its tab
        : { text, callback_data: `relay:use:${c.pid}` },
      ], [
        ...(PROGRESS ? [{ text: '📈', callback_data: `relay:progress:${c.pid}` }] : []),
        ...(RECAP_CMD ? [{ text: '📝', callback_data: `relay:recap:${c.pid}` }] : []),
        { text: '✕', callback_data: `relay:ask:${c.pid}` },
      ])
    }
    for (const [id, z] of sleeping) {
      rows.push([{ text: `💤 ${z.title}`, callback_data: `relay:wake:${id}` }, { text: '✕', callback_data: `relay:forget:${id}` }])
    }
    const done = of('done').length
    if (done && CLOSE_CMD) rows.push([{ text: `🧹 Close all done (${done})`, callback_data: 'relay:sweep' }])
    if (NEW_CMD) rows.push([{ text: '+ New session', callback_data: 'relay:newmenu' }])
    const text = lines.join('\n')
    // Telegram refuses longer texts, and the list would not show at all.
    return { text: text.length > 4096 ? text.slice(0, 4095) + '…' : text, other: { reply_markup: { inline_keyboard: rows } } }
  }
  let overview: { chat: string, id: number } | null = null
  try {
    overview = JSON.parse(readFileSync(OVERVIEW_FILE, 'utf8'))
  } catch {}
  let shown = '' // what the pinned list shows: edited only on a change
  let overviewTimer: ReturnType<typeof setTimeout> | null = null
  const updateOverview = async () => {
    if (!overview) return
    const view = renderSessions()
    const key = JSON.stringify(view)
    if (key === shown) return
    shown = key
    const { chat, id } = overview
    await api.editMessageText(chat, id, view.text, view.other).catch(e => {
      if (/not modified/.test(String(e))) return
      if (/not found|can't be edited/.test(String(e))) {
        overview = null
        rmSync(OVERVIEW_FILE, { force: true })
      } else shown = '' // try again next time
      log(`updating the pinned list failed: ${e}`)
    })
  }
  const scheduleOverview = () => {
    if (!overview || overviewTimer) return
    overviewTimer = setTimeout(() => {
      overviewTimer = null
      void updateOverview()
    }, 2000)
  }
  let sweep: number[] = [] // the done sessions "Close all done" offered to close

  // ---- tabs: a topic per session (TELEGRAM_TOPICS=1) ---------------------
  const loadTopics = (): Record<string, number> => {
    try {
      return JSON.parse(readFileSync(TOPICS_FILE, 'utf8'))
    } catch {
      return {}
    }
  }
  const saveTopic = (sessionId: string, topic: number) => {
    if (!sessionId) return
    const all = loadTopics()
    if (topic) all[sessionId] = topic
    else delete all[sessionId]
    try {
      writeFileSync(TOPICS_FILE, JSON.stringify(all, null, 1))
    } catch (e) {
      log(`saving tabs failed: ${e}`)
    }
  }
  // shortcut: one owner chat holds the tabs, the first allowlisted one; more owners would need a tab each.
  const topicChat = () => ownerChats()[0]
  // Telegram limits how fast tabs are made and renamed: one call at a time, waiting out a 429.
  let topicOps: Promise<unknown> = Promise.resolve()
  const topicCall = <T>(what: string, f: () => Promise<T>): Promise<T | null> => {
    const run = topicOps.then(async () => {
      for (let i = 0; i < 3; i++) {
        try {
          return await f()
        } catch (e) {
          const wait = e instanceof GrammyError ? e.parameters?.retry_after : undefined
          if (!wait) {
            log(`${what} failed: ${e}`)
            return null
          }
          await new Promise(r => setTimeout(r, wait * 1000 + 500))
        }
      }
      return null
    })
    topicOps = run.catch(() => null)
    return run
  }
  // The tab's name: the session's label after an icon for what it needs (not "busy": that changes every turn).
  // With TELEGRAM_BUSY_CMD, ⚙️ once a turn has run BUSY_ICON_MS (short turns would only flicker).
  const BUSY_ICON_MS = 10_000
  const topicName = (c: Client) => {
    const g = groupOf(c)
    if (c.busySince && Date.now() - c.busySince >= BUSY_ICON_MS) return `⚙️ ${label(c)}`.slice(0, 128)
    return `${g === 'busy' || g === 'open' ? '' : `${iconOf(c)} `}${label(c)}`.slice(0, 128)
  }
  // Telegram tells a bot nothing when the owner deletes a tab; renaming it (even to the same
  // name, which shows nothing) is the only quiet way to find out.
  const TAB_CHECK_MS = 5 * 60_000
  const syncTopic = async (c: Client) => {
    const chat = topicChat()
    if (!TOPICS || !c.topics || c.replaced || c.closing || c.topicPending || !chat) return
    const name = topicName(c)
    if (c.topic) {
      if (name === c.topicName && Date.now() - c.topicChecked < TAB_CHECK_MS) return
      c.topicName = name
      // Gone at the first rename (a resumed session whose tab was deleted while asleep): only a new tab.
      const known = c.topicChecked > 0
      c.topicChecked = Date.now()
      const r = await topicCall('renaming a tab', () => api.editForumTopic(chat, c.topic, { name }).catch(e => {
        if (/TOPIC_ID_INVALID/.test(String(e))) return 'gone' as const
        if (!/not modified/i.test(String(e))) throw e // the same name it already had
        return true
      }))
      if (r === 'gone') tabDeleted(c, known)
      return
    }
    c.topicPending = true
    const t = await topicCall('making a tab', () => api.createForumTopic(chat, name))
    c.topicPending = false
    if (!t) return
    if (!clients.includes(c)) {
      void topicCall('removing a tab', () => api.deleteForumTopic(chat, t.message_thread_id))
      return
    }
    c.topic = t.message_thread_id
    c.topicName = name
    c.topicChecked = Date.now()
    saveTopic(c.sessionId, c.topic)
    pushState()
  }
  // The owner deleted a session's tab: done with it, so close it (it can be resumed).
  // Without TELEGRAM_CLOSE_CMD, or a tab that was already gone when it connected: a new tab.
  const tabDeleted = (c: Client, close: boolean) => {
    close &&= !!CLOSE_CMD && !c.closing && clients.includes(c)
    log(`tab of session ${label(c)} was deleted, ${close ? 'closing it' : 'making a new one'}`)
    c.topic = 0
    c.topicName = ''
    saveTopic(c.sessionId, 0)
    if (!close) return pushState()
    // Not into the tab of the update that found it gone (thread): that is the deleted one.
    thread.exit(() => notify(`You deleted the tab of ${label(c)}, so that session is closed. /resume brings it back.`))
    closeNow(c)
    pushState()
  }
  // shortcut: a sleeper's tab outlives its 💤 entry (a week), until deleted by hand; fine for a few a week.
  // A message there still resumes it: see `tabSleeper`.
  const dropTopic = (sessionId: string, topic: number | undefined) => {
    saveTopic(sessionId, 0)
    // The conversations this one continued share its tab: off too, or a message there would resume them.
    if (topic) for (const [id, t] of Object.entries(loadTopics())) if (t === topic && !clients.some(c => c.sessionId === id)) saveTopic(id, 0)
    const chat = topicChat()
    if (topic && chat && !clients.some(c => c.topic === topic)) {
      void topicCall('removing a tab', () => api.deleteForumTopic(chat, topic))
    }
  }
  // The tab an update was sent from, so the relay's own answers land there too.
  const thread = new AsyncLocalStorage<number>()
  api.config.use((prev, method, payload, signal) => {
    const p = payload as Record<string, unknown>
    const t = thread.getStore()
    if (t && method.startsWith('send') && Number(p.chat_id) > 0 && p.message_thread_id == null) {
      payload = { ...payload, message_thread_id: t }
    }
    return prev(method, payload, signal)
  })
  // TELEGRAM_TOPICS=1 turns tab mode on for the bot (with the tab list in a sidebar), =0 back off.
  if (process.env.TELEGRAM_TOPICS === '1' || process.env.TELEGRAM_TOPICS === '0') {
    void api.raw.setMySettings(TOPICS
      ? { has_topics_enabled: true, has_topic_sidebar: true, allows_users_to_create_topics: false }
      : { has_topics_enabled: false, has_topic_sidebar: false } as never).catch(e => log(`setting tab mode failed: ${e}`))
  }
  let botName = ''
  if (TOPICS) void api.getMe().then(me => (botName = me.username)).catch(() => {})

  // Pin every open session; after `delay` ms, so one that is only reconnecting keeps its pin.
  const syncPins = (delay = 0) => {
    if (!PIN_CMD) return
    if (pinTimer) clearTimeout(pinTimer)
    pinTimer = setTimeout(() => {
      pinTimer = null
      // Right after a relay restart the sessions reconnect one by one: keep the
      // ones the previous relay had pinned too, or the daemon may retire them meanwhile.
      const pids = [...new Set([...clients.map(c => c.pid), ...(restarting() ? restart!.sessions.map(s => s.pid) : [])])]
        .map(String).sort()
      if (pids.join(' ') === pinned) return
      pinned = pids.join(' ')
      // One at a time, in order: each run unpins what the previous one pinned.
      pinning = pinning.then(() => runWith(PIN_CMD, pids.length ? ['--all', ...pids] : ['--none'], undefined, false))
    }, delay)
  }
  // Once the restart window is over, pin only the sessions that came back.
  if (restarting()) setTimeout(() => syncPins(), restartUntil - Date.now() + 100)

  const runWith =(cmd: string, args: string[], pid: number | undefined, detached: boolean, timeout = 20000, extraEnv: Record<string, string> = {}): Promise<string> => {
    const env = { ...process.env, ...(pid ? { TELEGRAM_SESSION_PID: String(pid) } : {}), ...extraEnv }
    if (detached) {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env })
      child.on('error', err => log(`${cmd} failed: ${err}`))
      child.unref()
      return Promise.resolve('')
    }
    return new Promise(resolve => {
      execFile(cmd, args, { timeout, encoding: 'utf8', env }, (_err, stdout) => resolve(stdout ?? ''))
    })
  }

  const refresh = async (c: Client) => {
    if (!INFO_CMD) return
    try {
      const info = JSON.parse((await runWith(INFO_CMD, [], c.pid, false)) || '{}')
      const before = label(c)
      c.model = info.model || c.model
      c.status = info.status || c.status
      if (label(c) !== before) pushState()
    } catch {}
  }

  // Name a session after its topic, a while after a message: once the name
  // command answers, or after AUTONAME_TRIES tries. A name set with /name stays.
  const autoName = (c: Client) => {
    if (!AUTONAME_CMD || c.name || !c.sessionId || c.nameTimer || c.nameTries >= AUTONAME_TRIES) return
    c.nameTimer = setTimeout(async () => {
      c.nameTimer = null
      if (c.name || !clients.includes(c)) return
      c.nameTries++
      const out = await runWith(AUTONAME_CMD, [c.sessionId], c.pid, false, 60000)
      const name = (out.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
      if (!name || c.name || !clients.includes(c)) return
      const before = label(c)
      c.name = name
      saveName(c)
      pushState()
      log(`session ${before} named ${label(c)}`)
    }, AUTONAME_MS)
  }

  const deliver = (c: Client, u: Update) => {
    writeLine(c.sock, { t: 'update', update: u })
    if (u.message) autoName(c)
  }

  const flushWaiting = () => {
    if (!active) return
    for (const u of waiting) deliver(active, u)
    waiting = []
    if (waitTimer) clearTimeout(waitTimer)
    waitTimer = null
  }

  // What belongs with "/2 look at this": forwards, photos and files sent along
  // with it arrive as separate updates, the screenshots only after they've
  // uploaded. Those from the same chat within BUNDLE_MAX_MS of the command go
  // to `to`, not to the active session; any other message closes the window.
  let gather: { chat: number, since: number, to: (u: Update) => void } | null = null

  const takeForward = (u: Update): boolean => {
    const m = u.message
    if (!gather || !m || m.chat.id !== gather.chat || !owner(m.from?.id)) return false
    if (Date.now() - gather.since > BUNDLE_MAX_MS) return false
    // A forward, or a photo/file without a command of its own.
    if (!m.forward_origin && (m.text != null || (m.caption ?? '').startsWith('/'))) return false
    gather.to(u)
    return true
  }

  // ---- relay commands --------------------------------------------------

  const sessionsList = async (chat: string) => {
    await Promise.race([Promise.all(clients.map(refresh)), new Promise(r => setTimeout(r, 10000))])
    const view = renderSessions()
    const sent = await api.sendMessage(chat, view.text, view.other).catch(e => (log(`sessions failed: ${e}`), null))
    if (!sent || !clients.length) return
    // The newest list is the pinned one, kept up to date (tick); the one before is unpinned.
    const old = overview
    overview = { chat, id: sent.message_id }
    shown = JSON.stringify(view)
    try {
      writeFileSync(OVERVIEW_FILE, JSON.stringify(overview))
    } catch {}
    await api.pinChatMessage(chat, sent.message_id, { disable_notification: true }).catch(e => log(`pinning the list failed: ${e}`))
    if (old && old.chat === chat && old.id !== sent.message_id) await api.unpinChatMessage(chat, old.id).catch(() => {})
  }

  // Every OVERVIEW_MS: the status of every session, then the state of the idle
  // ones one at a time (each may run a model), then the pinned list.
  let ticking = false
  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      // One at a time: twenty `claude agents` at once every minute would weigh on a small server.
      for (const c of [...clients]) {
        await refresh(c)
        if (!STATE_CMD || c.status === 'busy' || !c.sessionId || !clients.includes(c)) continue
        try {
          const r = JSON.parse((await runWith(STATE_CMD, [c.sessionId], c.pid, false, 120000)) || '{}')
          c.state = r.state ?? c.state
          c.note = r.note ?? c.note
          c.at = r.at || c.at
        } catch {}
      }
      for (const c of clients) void syncTopic(c)
      await updateOverview()
    } finally {
      ticking = false
    }
  }
  setTimeout(() => void tick(), 5000)
  setInterval(() => void tick(), OVERVIEW_MS)

  // "typing…" in the tab of every busy session, renewed before Telegram's 5 s run out,
  // and ⚙️ in its name (topicName) while it works.
  let typingRun = false
  if (TOPICS && BUSY_CMD) setInterval(async () => {
    const chat = topicChat()
    if (typingRun || !chat || !clients.some(c => c.topic)) return
    typingRun = true
    try {
      const busy = new Set((await runWith(BUSY_CMD, [], undefined, false, 4000)).split('\n').filter(Boolean))
      for (const c of clients) {
        if (busy.has(c.sessionId)) {
          // Working again: no longer waiting or done; the next tick says what it is after this turn.
          if (!c.busySince) Object.assign(c, { busySince: Date.now(), state: '' })
          c.status = 'busy'
          if (c.topic) await api.sendChatAction(chat, 'typing', { message_thread_id: c.topic }).catch(() => {})
        } else if (c.busySince) {
          Object.assign(c, { busySince: 0, status: 'idle' })
        }
        void syncTopic(c)
      }
    } finally {
      typingRun = false
    }
  }, 4500)

  const modelLabel = (value: string) => MODELS.find(x => x.value === value)?.label ?? value

  // `text` is what followed /new: an optional #name, then the prompt. With
  // `update` (the /new message itself), the session gets the prompt as a
  // message once it connects (a photo or file with the prompt as its caption),
  // followed by whatever was sent after /new in the meantime, so a text and the
  // screenshots that upload after it arrive together.
  const startNew = (model: string, text: string, update?: Update, perm?: string) => {
    const nm = /^#(\S+)\s*([\s\S]*)$/.exec(text.trim())
    const name = nm ? nm[1].slice(0, 24) : undefined
    const prompt = (nm ? nm[2] : text).trim()
    const updates: Update[] = []
    const m = update?.message
    if (m && m.text == null) {
      const msg: Record<string, unknown> = { ...m }
      if (prompt) msg.caption = prompt
      else delete msg.caption
      delete msg.caption_entities
      updates.push({ ...update, message: msg } as Update)
    } else if (m && prompt) {
      const msg: Record<string, unknown> = { ...m, text: prompt }
      delete msg.entities
      updates.push({ ...update, message: msg } as Update)
    }
    const entry: Opening = { model, until: Date.now() + READY_MS, name, announce: !prompt, updates }
    expectReady.push(entry)
    opening = entry
    expire(entry)
    void runWith(NEW_CMD!, [model], active?.pid, true, undefined, perm ? { CLAUDE_TG_NEW_PERM: perm } : {})
  }

  // Resume a sleeper (TELEGRAM_RESUME_CMD); `updates` are handed to it once it connects.
  const wake = (id: string, z: Sleeper, updates: Update[]) => {
    const all = loadSleeping()
    delete all[id]
    saveSleeping(all)
    // The resumed fork gets a new conversation id: hand it the name on connect, like /new #name.
    const entry: Opening = { model: '', until: Date.now() + READY_MS, name: z.name || undefined, topic: z.topic, announce: false, updates }
    expectReady.push(entry)
    expire(entry)
    void runWith(RESUME_CMD!, [id], active?.pid, true)
    scheduleOverview()
  }

  // Never connected: say so, rather than hold the messages forever.
  const expire = (entry: Opening) => setTimeout(() => {
    if (!expectReady.includes(entry)) return
    expectReady.splice(expectReady.indexOf(entry), 1)
    if (opening === entry) opening = null
    notify(`The new session did not start${entry.updates.length ? `; ${entry.updates.length} message(s) sent to it were not delivered` : ''}.`)
  }, Math.max(0, entry.until - Date.now()))

  // Sessions the previous relay was still opening, with the messages held for them: a session that
  // loaded a newer relay.ts makes the relay restart right as it connects (see `hello`).
  {
    const held = restart?.expect ?? []
    expectReady = held.filter(e => e.until > Date.now())
    opening = held[restart?.opening ?? -1] ?? null
    if (opening && !expectReady.includes(opening)) opening = null
    expectReady.forEach(expire)
  }

  const newMenu = async (chat: string, prompt: string, update?: Update) => {
    if (!NEW_CMD) {
      await api.sendMessage(chat, '/new is not configured (TELEGRAM_NEW_CMD).').catch(() => {})
      return
    }
    if (!NEW_MODEL_MENU && DEFAULT_MODEL) {
      // Before the await: what is sent right after /new must already find `opening`.
      startNew(DEFAULT_MODEL, prompt, update)
      await api.sendMessage(chat, `Opening a new session on ${modelLabel(DEFAULT_MODEL)}…`).catch(() => {})
      return
    }
    // shortcut: with the model menu, messages sent before the tap still go to the active session.
    const sent = await api.sendMessage(chat, 'Open a new session on:', {
      reply_markup: { inline_keyboard: [MODELS.map((m, i) => ({ text: m.label, callback_data: `relay:new:${i}` }))] },
    }).catch(() => null)
    if (sent && (prompt || update)) pendingNew.set(`${chat}:${sent.message_id}`, { prompt, update })
  }

  // With tabs, a file, photo or forward without words of its own in the general chat
  // is held: the request usually follows it. The first own message within BARE_WAIT_MS
  // opens one session with both; without one, the held messages open it alone.
  // shortcut: held messages are lost if the relay restarts within the wait; keep them in relay-restart.json if that bites.
  const BARE_WAIT_MS = Number(process.env.TELEGRAM_BARE_WAIT_MS ?? 60_000)
  let bareHeld: { chat: string, updates: Update[], timer: ReturnType<typeof setTimeout> } | null = null
  const holdBare = (chat: string, u: Update) => {
    if (bareHeld) clearTimeout(bareHeld.timer)
    else {
      bareHeld = { chat, updates: [], timer: undefined! }
      void api.setMessageReaction(chat, u.message!.message_id, [{ type: 'emoji', emoji: '👀' }]).catch(() => {})
    }
    bareHeld.updates.push(u)
    bareHeld.timer = setTimeout(() => void releaseBare(), BARE_WAIT_MS)
  }
  const releaseBare = async (request?: Update) => {
    const h = bareHeld!
    clearTimeout(h.timer)
    bareHeld = null
    const q = request?.message
    const held = h.updates
    // Forwards after the question (server.ts bundles them with it), files and photos before it.
    const fwd = held.some(x => x.message!.forward_origin)
    const order = (ask: Update[]) => fwd ? [...ask, ...held] : [...held, ...ask]
    const all = order(request ? [request] : [])
    await askGeneral(h.chat, all, async us => {
      const extra = us.slice(all.length) // sent while the picker was open
      // One photo or file and a plain question: the question becomes its caption, one message.
      if (q?.text != null && held.length === 1 && !fwd) return openNew(h.chat, [{ ...held[0], message: { ...held[0].message, caption: q.text } } as Update, ...extra])
      // "/new #name"-style name in front of the question: it names the session whichever message goes first.
      const tag = /^#\S+\s*/.exec(q?.text ?? '')?.[0] ?? ''
      const ask = request ? [tag ? { ...request, message: { ...q, text: q!.text!.slice(tag.length) } } as Update : request] : []
      await openNew(h.chat, [...order(ask), ...extra], tag)
    })
  }

  // Opens a session for messages from the general chat: the first is its prompt, the rest follow it.
  const openNew = async (chat: string, us: Update[], tag = '') => {
    const [first, ...rest] = us
    const before = opening
    const p = newMenu(chat, tag + (first.message!.text ?? first.message!.caption ?? ''), first)
    // startNew has set `opening` before newMenu's first await.
    // shortcut: with TELEGRAM_NEW_MODEL_MENU the rest is dropped; hold it in pendingNew if that is ever used with tabs.
    if (opening !== before) opening?.updates.push(...rest)
    await p
  }

  // Only /new opens a session: anything else in the general chat asks which session it is for.
  // Messages sent there while that question is open (PICK_GATHER_MS) join it.
  // shortcut: only the latest picker gathers; an older untapped one keeps what it had.
  const PICK_GATHER_MS = 60_000
  let pickGather: { key: string, until: number } | null = null
  const pickKeyboard = () => ({
    inline_keyboard: [
      ...clients.filter(x => !x.replaced && !x.closing).map(x => [{ text: `${x === active ? '● ' : ''}${label(x)}`, callback_data: `relay:pick:${x.pid}` }]),
      ...(NEW_CMD ? [[{ text: '+ New session', callback_data: 'relay:pick:new' }]] : []),
    ],
  })
  const keepPick = (key: string, updates: Update[], open?: (us: Update[]) => Promise<void>) => {
    pendingPick.set(key, { updates: [...updates], open })
    if (pendingPick.size > 100) pendingPick.delete(pendingPick.keys().next().value!) // never tapped
  }
  const gathering = (chat: string) => pickGather && pickGather.until > Date.now() && pickGather.key.startsWith(`${chat}:`) ? pendingPick.get(pickGather.key) : undefined
  const askGeneral = async (chat: string, updates: Update[], open = (us: Update[]) => openNew(chat, us)) => {
    const sent = await api.sendMessage(chat, 'Which session is this for?', {
      reply_parameters: { message_id: updates.at(-1)!.message!.message_id, allow_sending_without_reply: true },
      reply_markup: pickKeyboard(),
    }).catch(() => null)
    if (!sent) return open(updates) // Telegram refused the question: a new session beats losing the message
    keepPick(`${chat}:${sent.message_id}`, updates, open)
    pickGather = { key: `${chat}:${sent.message_id}`, until: Date.now() + PICK_GATHER_MS }
  }

  // /close and ✕: a session whose server.ts has the close_check tool is asked
  // first whether it is done. "yes" closes it; "no", "unsure" or no answer
  // within CLOSE_ASK_MS asks the owner. Older sessions: a plain yes/no question.
  const CLOSE_ASK_MS = 60_000
  const closeButtons = (c: Client) => ({ inline_keyboard: [[
    { text: 'Close anyway', callback_data: `relay:close:${c.pid}` },
    { text: 'Keep open', callback_data: `relay:cancel:${c.pid}` },
  ]] })
  const endCloseAsk = (c: Client) => {
    if (c.closeAsk) clearTimeout(c.closeAsk.timer)
    c.closeAsk = null
  }
  const closeNow = (c: Client) => {
    endCloseAsk(c)
    c.closing = true
    void runWith(CLOSE_CMD!, [], c.pid, true)
  }

  const askClose = async (chat: string, c: Client | null, u: Update) => {
    if (!c) {
      await api.sendMessage(chat, 'No active session.').catch(() => {})
      return
    }
    if (!c.closeCheck || !CLOSE_CMD) {
      await api.sendMessage(chat, `Close session ${label(c)}? The conversation is kept and can be resumed later.`, {
        reply_markup: { inline_keyboard: [[
          { text: 'Yes, close', callback_data: `relay:close:${c.pid}` },
          { text: 'No', callback_data: 'relay:cancel' },
        ]] },
      }).catch(() => {})
      return
    }
    endCloseAsk(c)
    const sent = await api.sendMessage(chat, `Asking session ${label(c)} whether it is ready to close…`).catch(() => null)
    if (!sent || !clients.includes(c)) return
    const ask = { chat, msgId: sent.message_id, late: false, timer: setTimeout(() => {
      ask.late = true
      if (c.closeAsk !== ask || !clients.includes(c)) return
      void api.editMessageText(chat, ask.msgId, `Session ${label(c)} did not answer within a minute (busy?). Close it anyway?`,
        { reply_markup: closeButtons(c) }).catch(() => {})
    }, CLOSE_ASK_MS) }
    c.closeAsk = ask
    forward(c, u, '[close-check] The owner wants to close this session (/close). Is your work finished and safe to close: ' +
      'changes committed and pushed, nothing still running or waiting on you or the owner? Answer only by calling the ' +
      'close_check tool (ready: yes, no or unsure, with a one-sentence reason). Anything the owner should remember or ' +
      'pick up later goes in its note: that is sent with the closing notice. No separate reply needed.', true)
  }

  // The session's close_check answer.
  const closeAnswer = (c: Client, ready: string, reason: string, note: string) => {
    const ask = c.closeAsk
    if (!ask) return // nothing asked, or the owner already decided
    c.closeNote = note
    const why = reason ? `: ${reason}` : '.'
    if (ready === 'yes' && !ask.late) {
      void api.editMessageText(ask.chat, ask.msgId, `Session ${label(c)} is ready${why} Closing…`).catch(() => {})
      closeNow(c)
      return
    }
    clearTimeout(ask.timer)
    ask.late = true // keep closeAsk until a tap: a later answer still updates the text
    const verdict = ready === 'yes' ? 'says it is ready' : ready === 'no' ? 'is not ready' : 'is not sure'
    void api.editMessageText(ask.chat, ask.msgId,
      `Session ${label(c)} ${verdict}${why}${note ? `\n\nNote: ${note}` : ''}\n\nClose it anyway?`,
      { reply_markup: closeButtons(c) }).catch(() => {})
  }

  const nameSession = async (chat: string, c: Client | null, name: string) => {
    if (!c) {
      await api.sendMessage(chat, 'No active session.').catch(() => {})
      return
    }
    const before = label(c)
    c.name = name.replace(/\s+/g, ' ').slice(0, 24)
    saveName(c)
    pushState()
    await api.sendMessage(chat, c.name
      ? `Session ${before} is now called ${label(c)}.`
      : `Session ${before} is back to its model name: ${label(c)}.`).catch(() => {})
  }

  // /login: LOGIN_CMD (`claude auth login`) in a pseudo-terminal. Its sign-in
  // link goes to the chat; the code that comes back is typed in.
  let login: { proc: ReturnType<typeof spawn>, chat: string, prompt: number, timer: ReturnType<typeof setTimeout> } | null = null

  const startLogin = async (chat: string) => {
    if (!LOGIN_CMD) {
      await api.sendMessage(chat, '/login is not configured (TELEGRAM_LOGIN_CMD).').catch(() => {})
      return
    }
    if (login) login.proc.kill()
    const env = { ...process.env, TERM: 'dumb', BROWSER: 'true' }
    const proc = spawn('script', ['-qfec', LOGIN_CMD, '/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'], env })
    const me = { proc, chat, prompt: 0, timer: setTimeout(() => proc.kill(), LOGIN_MS) }
    login = me
    let out = ''
    let asked = false
    const onData = async (d: Buffer) => {
      // Drop terminal links (OSC 8, keeps the visible text) and other escapes.
      out += d.toString().replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')
      const url = /https:\/\/\S+/.exec(out)?.[0]
      if (asked || !url || !/paste|code/i.test(out.slice(out.indexOf(url) + url.length))) return
      asked = true
      const sent = await api.sendMessage(chat, `Open this link, sign in, then send me the code you get (as a reply to this message):\n\n${url}`, {
        reply_markup: { force_reply: true, input_field_placeholder: 'Code' },
        link_preview_options: { is_disabled: true },
      }).catch(e => (log(`login link failed: ${e}`), null))
      if (sent) me.prompt = sent.message_id
    }
    proc.stdout!.on('data', onData)
    proc.stderr!.on('data', onData)
    proc.on('exit', code => {
      clearTimeout(me.timer)
      if (login === me) login = null
      // The last line, without the prompt the code was typed after.
      const last = (out.trim().split('\n').map(l => l.trim()).filter(Boolean).pop() ?? '').replace(/^.*>\s*/, '')
      log(`login exited ${code}: ${last}`)
      void api.sendMessage(chat, code === 0
        ? 'Signed in. Sessions that asked for /login: /reload them.'
        : `Sign-in didn't finish (exit ${code ?? 'killed'}). ${last}`).catch(() => {})
    })
    log('login started')
  }

  // The code for a pending /login: a reply to the link, or any message that
  // looks like one (code#state).
  const handleLoginCode = (u: Update): boolean => {
    const m = u.message
    if (!login || !m?.text || m.chat.type !== 'private' || !owner(m.from?.id) || String(m.chat.id) !== login.chat) return false
    const code = m.text.trim()
    const isReply = !!login.prompt && m.reply_to_message?.message_id === login.prompt
    if (!isReply && !/^[\w-]{20,}#[\w-]+$/.test(code)) return false
    login.proc.stdin!.write(`${code}\r`)
    // The code is single-use, but needn't stay in the chat.
    void api.deleteMessage(login.chat, m.message_id).catch(() => {})
    void api.sendMessage(login.chat, 'Code entered, checking…').catch(() => {})
    return true
  }

  // /recap: RECAP_CMD <session id> prints a few lines on where a session
  // stands. Run here, so a busy session isn't disturbed and nothing switches.
  const recap = async (chat: string, c: Client) => {
    const sent = await api.sendMessage(chat, `⏳ Recap of ${label(c)}…`).catch(() => null)
    const out = c.sessionId ? (await runWith(RECAP_CMD!, [c.sessionId], c.pid, false, 120000)).trim() : ''
    const text = `📝 ${label(c)}\n${out || '(no recap: nothing to summarize yet, or it failed)'}`
    if (sent) await api.editMessageText(chat, sent.message_id, text).catch(() => {})
    else await api.sendMessage(chat, text).catch(() => {})
  }

  const recapCommand = async (chat: string, arg: string) => {
    if (!RECAP_CMD) {
      await api.sendMessage(chat, '/recap is not configured (TELEGRAM_RECAP_CMD).').catch(() => {})
      return
    }
    const sorted = [...clients].sort((a, b) => a.slot - b.slot)
    const targets = !arg ? (active ? [active] : [])
      : /^all$/i.test(arg) ? sorted
      : sorted.filter(c => c.slot === Number(arg.replace(/^#/, '')))
    if (targets.length === 0) {
      await api.sendMessage(chat, arg ? `No session ${arg}. See /sessions.` : 'No active session.').catch(() => {})
      return
    }
    await Promise.all(targets.map(c => recap(chat, c)))
  }

  // Hand a session a command of its own (/progress, /stop), without making it
  // the active session. `u` is the update it answers (message or button tap).
  const forward = (c: Client, u: Update, command: string, plain = false) => {
    const q = u.callback_query
    const m = u.message
    writeLine(c.sock, { t: 'update', update: {
      update_id: u.update_id,
      message: {
        message_id: m?.message_id ?? q?.message?.message_id ?? 0, date: Math.floor(Date.now() / 1000),
        chat: m?.chat ?? q?.message?.chat ?? { id: q!.from.id, type: 'private' },
        from: m?.from ?? q!.from, text: command,
        ...(plain ? {} : { entities: [{ type: 'bot_command', offset: 0, length: command.length }] }),
      },
    } })
  }

  // /2 text (or a photo or file with /2 at the start of its caption): to
  // session 2 only, without switching. /2 alone switches to session 2.
  const handleShortcut = async (u: Update): Promise<boolean> => {
    const m = u.message
    if (!m || m.chat.type !== 'private' || !owner(m.from?.id)) return false
    const isText = m.text != null
    const body = isText ? m.text! : m.caption ?? ''
    const sc = /^\/(\d+)(?:@\w+)?(?:\s+|$)/.exec(body)
    if (!sc) return false
    const chat = String(m.chat.id)
    const c = clients.find(x => x.slot === Number(sc[1]) && !x.replaced)
    if (!c) {
      await api.sendMessage(chat, `No session ${sc[1]}. See /sessions.`).catch(() => {})
      return true
    }
    const rest = body.slice(sc[0].length)
    if (isText && !rest.trim()) {
      setActive(c)
      await api.sendMessage(chat, `→ Now talking to ${label(c)}.`).catch(() => {})
      return true
    }
    // Hand it on without the /2, entities shifted to match.
    const cut = sc[0].length
    const shift = (es?: { offset: number, length: number, type: string }[]) =>
      es?.filter(e => e.offset >= cut).map(e => ({ ...e, offset: e.offset - cut }))
    const msg: Record<string, unknown> = { ...m }
    if (isText) {
      msg.text = rest
      msg.entities = shift(m.entities)
    } else {
      if (rest) msg.caption = rest
      else delete msg.caption
      msg.caption_entities = shift(m.caption_entities)
    }
    deliver(c, { ...u, message: msg } as Update)
    // Forwards and screenshots sent along with it go to the same session.
    gather = { chat: m.chat.id, since: Date.now(), to: f => {
      if (clients.includes(c)) deliver(c, f)
      else if (active) deliver(active, f)
    } }
    return true
  }

  // /search words: earlier conversations with those words (`<RESUME_CMD> search`), a tap resumes one.
  const searchCommand = async (chat: string, words: string) => {
    if (!RESUME_CMD) {
      await api.sendMessage(chat, '/search is not configured (TELEGRAM_RESUME_CMD).').catch(() => {})
      return
    }
    if (!words) {
      await api.sendMessage(chat, 'Usage: /search <words>: finds earlier conversations with all of those words.').catch(() => {})
      return
    }
    const wait = await api.sendMessage(chat, `🔎 Searching for "${words}"…`).catch(() => null)
    const out = await runWith(RESUME_CMD, ['search', words], active?.pid, false, 90000)
    const hits = out.split('\n').map(l => l.split('\t'))
      .filter(([v, l]) => l && /^(use-\d+|[A-Za-z0-9-]{1,40})$/.test(v))
    const text = hits.length
      ? `🔎 "${words}" found in:\n\n${hits.map(([, l, s], i) => `${i + 1}. ${l}${s ? `\n…${s}…` : ''}`).join('\n\n')}\n\nTap one to resume it (● = still open: switch to it).`
      : `🔎 Nothing found for "${words}".`
    const other = { reply_markup: { inline_keyboard: hits.map(([v, l], i) => [{
      text: `${i + 1}. ${l}`,
      callback_data: v.startsWith('use-') ? `relay:use:${v.slice(4)}` : `relay:resume:${v}`,
    }]) } }
    const body = text.length > 4096 ? text.slice(0, 4095) + '…' : text
    if (wait) await api.editMessageText(chat, wait.message_id, body, other).catch(e => log(`search failed: ${e}`))
    else await api.sendMessage(chat, body, other).catch(e => log(`search failed: ${e}`))
  }

  const handleCommand = async (u: Update): Promise<boolean> => {
    const m = u.message
    if (!m || m.chat.type !== 'private' || !owner(m.from?.id)) return false
    // A photo or file captioned /new …: opens a session that gets it.
    const cn = m.text == null ? /^\/new(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(m.caption ?? '') : null
    if (cn) {
      await newMenu(String(m.chat.id), (cn[1] ?? '').trim(), u)
      return true
    }
    const cm = /^\/(sessions|new|close|name|login|recap|switch|progress|stop|search)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(m.text ?? '')
    if (!cm) return false
    const chat = String(m.chat.id)
    const arg = (cm[2] ?? '').trim()
    // A session number: /switch 2, /progress 2, /stop 2, /close 2.
    const num = /^#?(\d+)$/.exec(arg)
    const target = num ? clients.find(c => c.slot === Number(num[1]) && !c.replaced) ?? null : null
    const noSuch = () => api.sendMessage(chat, `No session ${num![1]}. See /sessions.`).catch(() => {})
    if (cm[1] === 'progress' || cm[1] === 'stop') {
      if (!num) return false // the active session handles it
      if (target) forward(target, u, `/${cm[1]}`)
      else await noSuch()
      return true
    }
    if (cm[1] === 'switch') {
      if (!num) await sessionsList(chat)
      else if (!target) await noSuch()
      else {
        setActive(target)
        await api.sendMessage(chat, `→ Now talking to ${label(target)}.`).catch(() => {})
      }
      return true
    }
    if (cm[1] === 'close' && num) {
      if (target) await askClose(chat, target, u)
      else await noSuch()
      return true
    }
    if (cm[1] === 'sessions') await sessionsList(chat)
    else if (cm[1] === 'search') await searchCommand(chat, arg)
    else if (cm[1] === 'recap') await recapCommand(chat, (cm[2] ?? '').trim())
    else if (cm[1] === 'login') await startLogin(chat)
    else if (cm[1] === 'new') await newMenu(chat, (cm[2] ?? '').trim(), u)
    else if (cm[1] === 'name') {
      // /name 6 mail: session 6 (/name 6 alone: back to its model name).
      const nm = /^#?(\d+)(?:\s+([\s\S]*))?$/.exec(arg)
      const c = nm ? clients.find(x => x.slot === Number(nm[1]) && !x.replaced) ?? null : active
      if (nm && !c) await api.sendMessage(chat, `No session ${nm[1]}. See /sessions.`).catch(() => {})
      else await nameSession(chat, c, nm ? (nm[2] ?? '').trim() : arg)
    }
    else await askClose(chat, active, u)
    return true
  }

  // Overrule an auto-mode denial (scripts/claude-tg-overrule). Everything lives
  // here, in memory: the hook only passes on what Claude Code gave it. The
  // message and the key are made from the same tool_input, so what the owner
  // sees is what gets allowed, and a session can't write itself a ticket.
  const overruleAsks = new Map<string, { key: string, tool: string, sessionId: string, at: number }>()
  const overruleTickets = new Map<string, number>() // key → expiry (ms)
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable)
      : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable((v as Record<string, unknown>)[k])]))
      : v
  // Same session, tool and input (minus the free-text description) = same call.
  // Bash's description is free text Claude rewrites on a retry; every other field counts.
  const overruleFields = (tool: string, input: Record<string, unknown>) => {
    if (tool !== 'Bash') return input
    const { description: _, ...rest } = input
    return rest
  }
  // For Bash: the contents of every existing file the command names (scripts, configs,
  // inputs) are part of the key, so a file changed after the tap no longer matches.
  // Catches what RUNS_A_FILE misses (env/nohup/timeout/make/npm run …).
  const fileHashes = (tool: string, input: Record<string, unknown>, cwd: string): string[] => {
    if (tool !== 'Bash' || typeof input.command !== 'string') return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of input.command.split(/[\s;&|()<>`=]+/)) {
      if (seen.size >= 20) break // bounded work per call
      const tok = raw.replace(/^['"]+|['"]+$/g, '')
      if (!tok || tok.startsWith('-')) continue
      const p = tok.startsWith('/') ? tok : tok.startsWith('~/') ? join(homedir(), tok.slice(2)) : cwd ? join(cwd, tok) : ''
      if (!p || seen.has(p) || /^\/(proc|sys|dev)(\/|$)/.test(p)) continue
      seen.add(p)
      try {
        const st = statSync(p)
        if (!st.isFile()) continue
        // Bounded read: at most 1 MB hashed, plus size and mtime for anything bigger.
        const buf = Buffer.alloc(Math.min(st.size, 1_000_000))
        const fd = openSync(p, 'r')
        try { readSync(fd, buf, 0, buf.length, 0) } finally { closeSync(fd) }
        out.push(`${p}:${st.size}:${st.size > buf.length ? st.mtimeMs : ''}:${createHash('sha256').update(buf).digest('hex')}`)
      } catch {}
    }
    return out.sort()
  }
  const overruleKey = (sessionId: string, tool: string, input: Record<string, unknown>, cwd = '') =>
    createHash('sha256').update(JSON.stringify([sessionId, tool, stable(overruleFields(tool, input)), fileHashes(tool, input, cwd)])).digest('hex')
  // Control, bidi and other invisible characters shown as \u{…}, so the text can't hide what runs.
  const visible = (t: string) => t.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => ch === '\n' ? ch : `\\u{${ch.codePointAt(0)!.toString(16)}}`)
  const overruleShow = (tool: string, input: Record<string, unknown>) => {
    const fields = overruleFields(tool, input)
    const { command, ...other } = fields
    return visible(tool === 'Bash' && typeof command === 'string'
      ? command + (Object.keys(other).length ? `\n\n${JSON.stringify(other)}` : '')
      : JSON.stringify(fields, null, 1))
  }
  // Calls an overrule can't safely cover: Claude Code still runs the classifier on
  // file-edit tools after a hook "allow" (so the button would only burn a ticket), and a
  // command that runs a file approves its name, not the contents Claude can still change.
  const NO_OVERRULE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
  // Fail closed: a command may run a file when any word is a path to one, starts at a
  // path, or is a program that runs scripts, packages or other commands.
  const RUNNER = /^(?:(?:ba|z|da|k|c|tc|fi)?sh|pwsh|python[\d.]*|node|bun|bunx|deno|perl|ruby|php|lua|awk|gawk|source|\.|exec|xargs|env|nohup|timeout|sudo|doas|make|npm|npx|pnpm|yarn|uv|uvx|pytest|cargo|go|tsx|ts-node|eval|watch|parallel|nice|ionice|stdbuf|setsid|chroot|busybox|command|builtin|time|strace|ltrace|flock|script|taskset|chrt|unbuffer|systemd-run|find|bwrap|firejail|flatpak|snap)$/
  const mayRunFile = (command: string, cwd: string) => {
    const words = command.split(/[\s;&|()<>`]+/).map(w => w.replace(/^['"]+|['"]+$/g, '')).filter(Boolean)
    if (/<|\|\s*(?:\S*\/)?(?:(?:ba|z|da)?sh|python[\d.]*|node|perl|ruby|bun)\b/.test(command)) return true
    if (words.some(w => RUNNER.test(w.replace(/^.*\//, '')) || w.startsWith('$'))) return true
    const first = words[0] ?? ''
    if (first.includes('/') || first.startsWith('~')) return true
    if (words.some(w => /\.(?:sh|py|js|mjs|cjs|ts|pl|rb|php|lua)$/.test(w))) return true
    // Any word with a slash that is an executable file, or can't be checked: fail closed.
    return words.slice(1).some(w => {
      if (!w.includes('/') || /^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return false // URLs are fine
      const p = w.startsWith('/') ? w : w.startsWith('~/') ? join(homedir(), w.slice(2)) : cwd ? join(cwd, w) : ''
      if (!p) return true
      try { const st = statSync(p); return st.isFile() && (st.mode & 0o111) !== 0 } catch { return false }
    })
  }
  const noOverruleWhy = (tool: string, input: Record<string, unknown>, cwd: string): string | null => {
    if (NO_OVERRULE_TOOLS.has(tool)) return process.env.TELEGRAM_ACCEPT_CMD
      ? 'file edits can\'t be overruled with a button; send /accept (acceptEdits until the turn ends), then ask for the edit again'
      : 'file edits can\'t be overruled from here; approve in the terminal'
    if (tool === 'Bash' && typeof input.command === 'string' && mayRunFile(input.command, cwd))
      return 'it runs a file whose contents you can\'t see here; approve in the terminal'
    return null
  }
  const overruleAsk = async (msg: Msg) => {
    const sessionId = String(msg.session_id ?? '')
    const tool = String(msg.tool_name ?? '')
    const input = msg.tool_input
    const c = clients.find(x => x.sessionId === sessionId && sessionId && !x.replaced)
    const chat = ownerChats()[0]
    if (!c || !tool || !chat || !input || typeof input !== 'object' || Array.isArray(input)) return
    const now = Date.now()
    for (const [id, a] of overruleAsks) if (now - a.at > 30 * 60_000) overruleAsks.delete(id)
    const id = createHash('sha256').update(`${now}${Math.random()}`).digest('hex').slice(0, 12)
    const inp = input as Record<string, unknown>
    overruleAsks.set(id, { key: overruleKey(sessionId, tool, inp, String(msg.cwd ?? '')), tool, sessionId, at: now })
    // The reason comes from the hook, i.e. from the session's side: shown, but marked as such.
    const reason = visible(String(msg.reason ?? '?')).slice(0, 300)
    const body = overruleShow(tool, inp)
    const why = noOverruleWhy(tool, inp, String(msg.cwd ?? ''))
    // Hook messages come from no update, so name the session's tab here (no tab: the main chat).
    const say = (text: string, other?: Parameters<Api['sendMessage']>[2]) =>
      thread.run(c.topic, () => api.sendMessage(chat, `${c.topic ? '' : `[${label(c)}] `}${text}`, other))
    if (why) {
      overruleAsks.delete(id)
      await say(`🛑 Auto mode denied ${tool}:\n\n${body.slice(0, 1500)}\n\nReason (as reported): ${reason}\n\nNo overrule: ${why}.`)
        .catch(err => log(`overrule message failed: ${err}`))
      return
    }
    if (body.length > 3000) {
      // Too long to review on a phone: no button rather than a cut-off approval.
      overruleAsks.delete(id)
      await say(`🛑 Auto mode denied ${tool} (${body.length} characters, too long to review here; no overrule).\n\nReason (as reported): ${reason}`)
        .catch(err => log(`overrule message failed: ${err}`))
      return
    }
    await say(`🛑 Auto mode denied ${tool}:\n\n${body}\n\nReason (as reported): ${reason}\n\nAllow this exact call once?`, {
      reply_markup: { inline_keyboard: [[
        { text: '✅ Do it anyway', callback_data: `ovr:yes:${id}` },
        { text: '❌ No', callback_data: `ovr:no:${id}` },
      ]] },
    }).catch(err => log(`overrule message failed: ${err}`))
  }
  // A PreToolUse check: true once for a ticketed call, then the ticket is gone.
  const overruleUse = (msg: Msg): boolean => {
    const input = msg.tool_input
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false
    if (overruleTickets.size === 0) return false // the common case: no work on every tool call
    const key = overruleKey(String(msg.session_id ?? ''), String(msg.tool_name ?? ''), input as Record<string, unknown>, String(msg.cwd ?? ''))
    const now = Date.now()
    for (const [k, t] of overruleTickets) if (t <= now) overruleTickets.delete(k)
    const until = overruleTickets.get(key)
    if (until == null) return false
    overruleTickets.delete(key)
    return until > Date.now()
  }
  const handleOverrule = async (u: Update): Promise<boolean> => {
    const q = u.callback_query
    const m = /^ovr:(yes|no):([0-9a-f]{12})$/.exec(q?.data ?? '')
    if (!q || !m) return false
    const answer = (text: string) => api.answerCallbackQuery(q.id, { text }).catch(() => {})
    if (!owner(q.from.id) || (q.message && q.message.chat.type !== 'private')) {
      await answer('Not authorized.')
      return true
    }
    const req = overruleAsks.get(m[2])
    overruleAsks.delete(m[2]) // one answer per request
    if (!req || Date.now() - req.at > 30 * 60_000) {
      await answer('Expired or already answered.')
      return true
    }
    const yes = m[1] === 'yes'
    if (yes) overruleTickets.set(req.key, Date.now() + 10 * 60_000)
    await answer(yes ? 'Allowed once' : 'Kept denied')
    const chat = String(q.message?.chat.id ?? q.from.id)
    if (q.message && 'text' in q.message && q.message.text) {
      const verdict = yes ? '→ ✅ Allowed once (10 min)' : '→ ❌ Kept denied'
      await api.editMessageText(chat, q.message.message_id, `${q.message.text}\n\n${verdict}`).catch(() => {})
    }
    const c = clients.find(x => x.sessionId === req.sessionId && !x.replaced)
    if (c) {
      const text = yes
        ? `[overrule] The owner allowed your auto-mode-denied ${req.tool} call once (valid 10 minutes). Run exactly the same call again now.`
        : `[overrule] The owner kept your auto-mode-denied ${req.tool} call denied. Do not retry it.`
      writeLine(c.sock, { t: 'update', update: {
        update_id: u.update_id,
        message: {
          message_id: q.message?.message_id ?? 0, date: Math.floor(Date.now() / 1000),
          chat: q.message?.chat ?? { id: q.from.id, type: 'private' }, from: q.from, text,
        },
      } })
    }
    return true
  }

  // The /sessions list, whose buttons stay when one is tapped: the only message with ✕ buttons.
  const isList = (m: NonNullable<Update['callback_query']>['message']) =>
    !!m && 'reply_markup' in m && !!m.reply_markup?.inline_keyboard.flat().some(b => 'callback_data' in b && b.callback_data.startsWith('relay:ask:'))

  const handleCallback = async (u: Update): Promise<boolean> => {
    const q = u.callback_query
    if (!q?.data?.startsWith('relay:')) return false
    const answer = (text?: string) => api.answerCallbackQuery(q.id, text ? { text } : {}).catch(() => {})
    if (!owner(q.from.id) || (q.message && q.message.chat.type !== 'private')) {
      await answer('Not authorized.')
      return true
    }
    const chat = String(q.message?.chat.id ?? q.from.id)
    const msgId = q.message?.message_id
    const edit = (text: string) =>
      msgId ? api.editMessageText(chat, msgId, text).catch(() => {}) : Promise.resolve()
    const [, action, arg] = q.data.split(':')
    const c = arg ? byPid(Number(arg)) : null
    switch (action) {
      case 'use':
        if (!c) {
          await answer('That session is closed.')
          break
        }
        setActive(c)
        await answer(`Now talking to ${label(c)}`)
        if (msgId && q.message && !isList(q.message)) await api.editMessageReplyMarkup(chat, msgId).catch(() => {})
        await api.sendMessage(chat, `→ Now talking to ${label(c)}.`).catch(() => {})
        break
      case 'ask':
        await answer()
        await askClose(chat, c, u)
        break
      case 'progress':
        if (!c) {
          await answer('That session is closed.')
          break
        }
        await answer(`Following ${label(c)}`)
        forward(c, u, '/progress')
        break
      case 'recap':
        if (!c || !RECAP_CMD) {
          await answer(c ? 'Not configured (TELEGRAM_RECAP_CMD).' : 'That session is closed.')
          break
        }
        await answer(`Recap of ${label(c)}`)
        void recap(chat, c)
        break
      case 'close':
        if (!c) {
          await answer('Already closed.')
          await edit('Session already closed.')
          break
        }
        if (!CLOSE_CMD) {
          await answer('Not configured (TELEGRAM_CLOSE_CMD).')
          break
        }
        await answer('Closing…')
        await edit(`Closing session ${label(c)}…`)
        closeNow(c)
        break
      case 'cancel':
        if (c) endCloseAsk(c)
        await answer()
        await edit('Cancelled.')
        break
      case 'wake': {
        const all = loadSleeping()
        const t = Object.hasOwn(all, arg) ? undefined : tabSleeper(loadTopics()[arg] ?? 0) // off the list, its tab still there
        const z = Object.hasOwn(all, arg) ? all[arg] : t?.[0] === arg ? t[1] : undefined
        if (!z || !RESUME_CMD) {
          await answer(z ? 'Not configured (TELEGRAM_RESUME_CMD).' : 'Already resumed, or older than a week: see /resume.')
          break
        }
        wake(arg, z, [])
        await answer(`Resuming ${z.title}…`)
        if (msgId && q.message && !isList(q.message)) await edit(`▶ Resuming ${z.title}…`)
        break
      }
      case 'resume': {
        // From /search: an earlier conversation, resumed next to the others (the list stays for more taps).
        if (!RESUME_CMD || !/^[A-Za-z0-9-]{1,40}$/.test(arg)) {
          await answer()
          break
        }
        const all = loadSleeping()
        if (Object.hasOwn(all, arg)) {
          delete all[arg]
          saveSleeping(all)
        }
        expectReady.push({ model: '', until: Date.now() + READY_MS, name: loadNames()[arg] || undefined, announce: false, updates: [] })
        await answer('Resuming…')
        void runWith(RESUME_CMD, [arg], active?.pid, true)
        break
      }
      case 'forget': {
        // Only off the list: the conversation stays, and /resume still finds it.
        const all = loadSleeping()
        const z = Object.hasOwn(all, arg) ? all[arg] : undefined
        if (z) {
          delete all[arg]
          saveSleeping(all)
          dropTopic(arg, z.topic)
        }
        await answer(z ? `${z.title}: off the list (still under /resume)` : 'Already gone.')
        if (z && msgId && q.message && !isList(q.message)) await edit(`✕ ${z.title}: off the list (still under /resume).`)
        scheduleOverview()
        break
      }
      case 'newmenu':
        await answer()
        await newMenu(chat, '')
        break
      case 'sweep': {
        const done = clients.filter(x => groupOf(x) === 'done')
        await answer()
        if (!done.length || !CLOSE_CMD) {
          await api.sendMessage(chat, 'No done sessions to close.').catch(() => {})
          break
        }
        sweep = done.map(x => x.pid)
        await api.sendMessage(chat, `Close these ${done.length} done sessions? Each is asked first; one that is not sure ` +
          `stays open until you decide.\n\n${done.map(x => `${label(x)}${x.note ? ` · ${x.note}` : ''}`).join('\n')}`, {
          reply_markup: { inline_keyboard: [[
            { text: 'Yes, close them', callback_data: 'relay:sweepgo' },
            { text: 'Cancel', callback_data: 'relay:cancel' },
          ]] },
        }).catch(() => {})
        break
      }
      case 'sweepgo': {
        // Only those still done: one that got busy or asked something since is left alone.
        const todo = sweep.map(byPid).filter((x): x is Client => !!x && groupOf(x) === 'done')
        sweep = []
        await answer()
        await edit(todo.length ? `Closing ${todo.length} done sessions…` : 'Nothing left to close.')
        for (const x of todo) await askClose(chat, x, u)
        break
      }
      case 'pick': {
        const key = `${chat}:${msgId}`
        const held = pendingPick.get(key)
        pendingPick.delete(key)
        if (!held?.updates.length) {
          await answer('Already handled.')
          break
        }
        if (arg === 'new') {
          await answer()
          await edit('→ New session.')
          await (held.open ?? (us => openNew(chat, us)))(held.updates)
          break
        }
        if (!c) {
          pendingPick.set(key, held) // still undecided: another tap can pick an open session
          await answer('That session is closed.')
          break
        }
        if (REPLY_SWITCHES) setActive(c)
        for (const x of held.updates) deliver(c, x)
        await answer(`Sent to ${label(c)}`)
        await edit(`→ Sent to ${label(c)}.`)
        break
      }
      case 'new': {
        const model = MODELS[Number(arg)]
        if (!model || !NEW_CMD) {
          await answer()
          break
        }
        const key = `${chat}:${msgId}`
        const pending = pendingNew.get(key)
        pendingNew.delete(key)
        await answer(`Starting ${model.label}…`)
        await edit(`Opening a new session on ${model.label}…`)
        startNew(model.value, pending?.prompt ?? '', pending?.update)
        break
      }
      default:
        await answer()
    }
    return true
  }

  // ---- routing ---------------------------------------------------------

  const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

  const route = async (u: Update) => {
    // Typed in a session's tab: that session is the one talked to, for commands too.
    const tm = u.message
    if (tm && ('forum_topic_created' in tm || 'forum_topic_edited' in tm)) return
    const tab = TOPICS && tm?.message_thread_id ? clients.find(c => c.topic === tm.message_thread_id && !c.replaced) ?? null : null
    if (tab && tab !== active && owner(tm!.from?.id)) setActive(tab)
    if (TOPICS && tm?.message_thread_id && !tab && owner(tm.from?.id)) {
      // Woken by an earlier message here and still starting: this one goes along.
      // shortcut: a command sent in that window is handed to the session too, not handled here; fine, it lasts seconds.
      const waking = expectReady.find(e => e.topic === tm.message_thread_id)
      if (waking) {
        waking.updates.push(u)
        return
      }
      const z = tabSleeper(tm.message_thread_id)
      if (z) {
        const [id, sl] = z
        const text = tm.text ?? tm.caption ?? ''
        if (/^\/close(?:@\w+)?\s*$/.test(text)) {
          // Already gone: off the list with its tab; the conversation stays under /resume.
          const all = loadSleeping()
          delete all[id]
          saveSleeping(all)
          dropTopic(id, sl.topic)
          scheduleOverview()
          thread.exit(() => notify(`${sl.title} closed. /resume brings it back.`))
          return
        }
        if (RESUME_CMD && !text.startsWith('/')) {
          // A message in a sleeper's tab: resume it right away and hand it the message.
          wake(id, sl, [u])
          await api.sendMessage(tm.chat.id, `▶ Resuming ${sl.title}…`).catch(() => {})
          return
        }
        await api.sendMessage(tm.chat.id, `💤 ${sl.title} is asleep. Resume it to continue here.`, {
          reply_markup: { inline_keyboard: [[{ text: `▶ Resume ${sl.title}`, callback_data: `relay:wake:${id}` }]] },
        }).catch(() => {})
        return
      }
    }
    if (takeForward(u)) return
    // Anything else ends the window first, so the order stays as sent.
    gather = null
    if (await handleShortcut(u)) return
    if (await handleCommand(u)) return
    if (handleLoginCode(u)) return
    if (await handleOverrule(u)) return
    if (await handleCallback(u)) return
    if (tab && owner(tm!.from?.id)) {
      deliver(tab, u)
      return
    }

    const q = u.callback_query
    const m = u.message
    if (q?.message) {
      const pid = owners.get(`${q.message.chat.id}:${q.message.message_id}`)
      const tagged = bySlotTag('text' in q.message ? q.message.text : undefined)
      if (pid != null || tagged) {
        const c = (pid != null ? byPid(pid) : null) ?? tagged
        if (c) deliver(c, u)
        else await api.answerCallbackQuery(q.id, { text: 'That session is closed.' }).catch(() => {})
        return
      }
    }
    if (m?.text && PERMISSION_REPLY_RE.test(m.text)) {
      for (const c of clients) deliver(c, u)
      return
    }
    if (m?.reply_to_message) {
      const pid = owners.get(`${m.chat.id}:${m.reply_to_message.message_id}`)
      const r = m.reply_to_message
      const c = (pid != null ? byPid(pid) : null) ?? bySlotTag('text' in r ? r.text : r.caption)
      if (c) {
        // A reply is a side remark: the active session stays, unless configured otherwise.
        if (REPLY_SWITCHES && c !== active && m.chat.type === 'private' && owner(m.from?.id)) setActive(c)
        deliver(c, u)
        return
      }
      // A bot message no session sent (a script notifying through the Bot API): the
      // active session is a guess, so with more than one open, ask which it is for.
      const live = clients.filter(x => !x.replaced && !x.closing)
      if (r.from?.is_bot && live.length > 1 && m.chat.type === 'private' && owner(m.from?.id)) {
        const sent = await api.sendMessage(m.chat.id, 'That message did not come from a session. Which session is your reply for?', {
          reply_parameters: { message_id: m.message_id },
          reply_markup: pickKeyboard(),
        }).catch(() => null)
        if (sent) {
          keepPick(`${m.chat.id}:${sent.message_id}`, [u])
          return
        }
      }
    }
    // Everything sent after /new is for the session it opens, also while that starts.
    if (opening && m?.chat.type === 'private' && owner(m.from?.id)) {
      opening.updates.push(u)
      return
    }
    // With tabs, a message in the general chat (not in a tab, no reply, no command
    // for the session) asks which session it is for, "+ New session" included.
    if (TOPICS && NEW_CMD && m && !m.message_thread_id && !m.reply_to_message && m.chat.type === 'private' &&
      owner(m.from?.id) && !(m.text ?? m.caption ?? '').startsWith('/')) {
      const chat = String(m.chat.id)
      // A voice or video note is the request itself (server.ts transcribes it).
      const bare = !!m.forward_origin || (m.text == null && !m.caption && !m.voice && !m.video_note)
      const g = gathering(chat)
      if (g) {
        g.updates.push(u)
        void api.setMessageReaction(chat, m.message_id, [{ type: 'emoji', emoji: '👀' }]).catch(() => {})
      } else if (bare && BARE_WAIT_MS > 0 && !NEW_MODEL_MENU && DEFAULT_MODEL) holdBare(chat, u)
      else if (bareHeld) await releaseBare(u)
      else await askGeneral(chat, [u])
      return
    }
    if (active) {
      deliver(active, u)
      return
    }
    // No session (yet): hold briefly, e.g. while a session reconnects.
    waiting.push(u)
    waitTimer ??= setTimeout(() => {
      waitTimer = null
      if (active || waiting.length === 0) return
      const chats = new Set(waiting.map(w => w.message?.chat.id).filter(id => id != null && owner(id)))
      waiting = []
      for (const chat of chats) {
        void api.sendMessage(chat!, 'No session open. Start one with /new.').catch(() => {})
      }
    }, 20000)
  }

  // ---- socket server ---------------------------------------------------

  const shutdown = async (why: string) => {
    if (exiting) return
    exiting = true
    log(`exiting: ${why}`)
    server.close()
    // Confirm what we already handled so the next relay doesn't get it again.
    await Promise.race([
      api.getUpdates({ offset, limit: 1, timeout: 0 }).catch(() => {}),
      new Promise(r => setTimeout(r, 3000)),
    ])
    for (const c of clients) c.sock.destroy()
    try {
      if (parseInt(readFileSync(LOCK, 'utf8'), 10) === process.pid) rmSync(LOCK)
    } catch {}
    rmSync(SOCK, { force: true })
    rmSync(STATE_FILE, { force: true })
    // For the next relay (sessions reconnect within seconds): same numbers,
    // names and active session.
    try {
      writeFileSync(RESTART_FILE, JSON.stringify({
        active: active?.pid ?? null,
        sessions: clients.map(c => ({ pid: c.pid, slot: c.slot, name: c.name, model: c.model })),
        owners: [...owners],
        expect: expectReady,
        opening: opening ? expectReady.indexOf(opening) : -1,
      }), { mode: 0o600 }) // holds message text now
    } catch {}
    process.exit(0)
  }

  rmSync(SOCK, { force: true })
  const server = createServer(sock => {
    let client: Client | null = null
    onLines(sock, msg => {
      if (msg.t === 'ovr-ask' && !client) {
        // From the overrule hook: auto mode denied a call.
        void overruleAsk(msg)
        sock.end()
      } else if (msg.t === 'ovr-use' && !client) {
        writeLine(sock, { allow: overruleUse(msg) })
        sock.end()
      } else if (msg.t === 'use' && !client) {
        // From a script, not a session: switch the active session.
        const c = byPid(Number(msg.pid))
        if (c) {
          setActive(c)
          notify(`→ Now talking to ${label(c)}.`)
        }
        writeLine(sock, { ok: !!c })
        sock.end()
      } else if (msg.t === 'new' && !client) {
        // From a script, not a session: open a session as `/new <text>` from the owner would.
        const chat = ownerChats()[0]
        const text = typeof msg.text === 'string' ? msg.text.slice(0, 8000) : ''
        // Only plan mode can be asked for: a script may restrict a session, never loosen it.
        const perm = msg.mode === 'plan' ? 'plan' : undefined
        const ok = !!(chat && text.trim() && NEW_CMD && DEFAULT_MODEL && (msg.mode == null || perm))
        if (ok) {
          const id = Number(chat)
          startNew(DEFAULT_MODEL, text, { update_id: 0, message: {
            message_id: 0, date: Math.floor(Date.now() / 1000),
            chat: { id, type: 'private', first_name: '' }, from: { id, is_bot: false, first_name: '' }, text,
          } } as Update, perm)
          notify(`Opening a new session on ${modelLabel(DEFAULT_MODEL)}…`)
        }
        writeLine(sock, { ok })
        sock.end()
      } else if (msg.t === 'hello') {
        if (msg.version !== VERSION) {
          // Versions differ. Only make way if relay.ts on disk changed since
          // this relay started: the session respawns it from the new file.
          // If this relay already matches the disk, the session is the stale
          // one (it loaded relay.ts before an update) and would just respawn
          // this same version, so restarting would loop forever: keep it.
          if (diskVersion() !== VERSION) {
            void shutdown(`version ${msg.version} connected, mine is ${VERSION}`)
            return
          }
          log(`session pid ${msg.pid} runs older relay.ts ${msg.version}, keeping ${VERSION}`)
        }
        const pid = Number(msg.pid)
        const prev = restarting() ? restart!.sessions.find(s => s.pid === pid) : undefined
        const old = !!prev && replacedPids.has(pid) // already replaced, see `took`
        let slot = 0
        let inherited: Client | null = null
        let took: Snapshot['sessions'][number] | undefined // replaced before it reconnected
        let fresh = false // /clear: a new conversation, so it gets its own name
        try {
          // Left for the session that replaces `from`. After a relay restart
          // all sessions reconnect at once: those the previous relay knew
          // aren't the replacement, so leave it for the next one.
          const h = JSON.parse(readFileSync(HANDOVER, 'utf8'))
          const from = Number(h.from)
          const recent = Date.now() - statSync(HANDOVER).mtimeMs < HANDOVER_MS
          if (recent && !prev && from !== pid) {
            inherited = byPid(from)
            if (!inherited && restarting()) took = restart!.sessions.find(s => s.pid === from)
            if (took) replacedPids.add(from)
            fresh = h.fresh === true
          }
          if (!recent || inherited || took) rmSync(HANDOVER, { force: true })
        } catch {}
        if (inherited) {
          inherited.replaced = true
          slot = inherited.slot
        }
        if (took) slot = took.slot
        if (old) slot = prev!.slot
        const sessionId = String(msg.sessionId ?? '')
        // Back after its grace period (a slow daemon restart): awake again, so no 💤 entry left to fork twice.
        const sleeping = sessionId ? loadSleeping() : {}
        if (Object.hasOwn(sleeping, sessionId)) {
          delete sleeping[sessionId]
          saveSleeping(sleeping)
        }
        const back = sessionId ? gone.get(sessionId) : undefined
        if (back) {
          // Back within the grace period: no "closed" notice, same number if free.
          clearTimeout(back.timer)
          gone.delete(sessionId)
          if (!inherited && !clients.some(c => c.slot === back.slot)) slot = back.slot
        }
        if (!slot && prev && !clients.some(c => c.slot === prev.slot)) slot = prev.slot
        if (!slot) for (slot = 1; clients.some(c => c.slot === slot) || reserved(slot); slot++);
        const keptName = fresh ? '' : inherited?.name || took?.name
        client = {
          sock, pid, slot, sessionId,
          name: keptName || (sessionId && loadNames()[sessionId]) || prev?.name || '',
          model: inherited?.model || took?.model || prev?.model || '', status: '', lastActive: Date.now(), state: '', note: '', at: 0, replaced: old, closing: false,
          closeCheck: msg.closeCheck === true, closeAsk: null, closeNote: '',
          nameTries: 0, nameTimer: null,
          topics: msg.topics === true, topic: inherited?.topic || (sessionId && loadTopics()[sessionId]) || 0, topicName: '', topicPending: false, topicChecked: 0, busySince: 0,
        }
        // Its tab already has this name (a relay restart, a reconnect): no rename, which would show in the tab.
        if (client.topic) client.topicName = topicName(client)
        // A fork (/model, /clear …) keeps the tab under its new conversation id.
        if (inherited?.topic) {
          saveTopic(inherited.sessionId, 0)
          saveTopic(sessionId, inherited.topic)
        }
        clients.push(client)
        // A fork (/model, /mode …) gets a new conversation id: keep the name.
        if (keptName) saveName(client)
        const replaces = inherited?.pid ?? took?.pid
        log(`session ${slot} connected (pid ${client.pid}${replaces ? `, replaces ${replaces}` : ''}${old ? ', replaced' : ''}${back ? ', reconnected' : ''})`)
        expectReady = expectReady.filter(e => e.until > Date.now())
        // A session the previous relay already had (`prev`) is reconnecting, not the one being opened.
        const ready = !inherited && !took && !back && !prev ? expectReady.shift() : undefined
        if (ready && ready === opening) opening = null
        if (ready) client.model ||= ready.model
        if (ready?.topic && !client.topic) {
          client.topic = ready.topic
          saveTopic(sessionId, ready.topic)
        }
        if (ready?.name && !client.name) {
          client.name = ready.name
          saveName(client)
        }
        // After a relay restart, the session that was active stays active.
        const wasActive = restarting() && [pid, took?.pid].includes(restart!.active ?? -1)
        // A brief reconnect gets the active spot back only if it had it; it doesn't steal it.
        const activate = back ? back.wasActive || !active : !restarting() || !active || wasActive || (inherited && inherited === active)
        if (!old && activate) setActive(client)
        else pushState()
        syncPins()
        flushWaiting()
        const c = client
        if (ready?.announce && ready.updates.length === 0) notify(`Session ${label(c)} is ready (${modelLabel(ready.model)}).`)
        for (const r of ready?.updates ?? []) deliver(c, r)
        for (const ms of [0, 5000, 20000, 60000]) setTimeout(() => void refresh(c), ms)
      } else if (msg.t === 'closecheck' && client) {
        closeAnswer(client, String(msg.ready), String(msg.reason ?? '').slice(0, 500), String(msg.note ?? '').slice(0, 2000))
      } else if (msg.t === 'sent' && client) {
        owners.set(`${msg.chat}:${msg.id}`, client.pid)
        if (owners.size > 5000) owners.delete(owners.keys().next().value!)
      }
    })
    sock.on('error', () => {})
    sock.on('close', () => {
      if (!client || exiting) return
      const c = client
      endCloseAsk(c)
      clients.splice(clients.indexOf(c), 1)
      log(`session ${c.slot} disconnected (pid ${c.pid})`)
      const wasActive = active === c
      if (wasActive) {
        const next = [...clients].sort((a, b) => b.lastActive - a.lastActive)[0] ?? null
        setActive(next)
        if (!next) rmSync(BOT_PID, { force: true })
      } else {
        pushState()
      }
      syncPins(c.closing ? 0 : GRACE_MS)
      if (c.replaced) return
      if (c.closing || !c.sessionId) dropTopic(c.sessionId, c.topic)
      const note = c.closing && c.closeNote ? `\n\n📌 ${c.closeNote}` : ''
      const autoNew = c.closing && !active && AUTO_NEW && !!NEW_CMD && !!DEFAULT_MODEL &&
        Date.now() - lastAutoNew > AUTO_NEW_MS
      if (autoNew) {
        lastAutoNew = Date.now()
        notify(`Session ${label(c)} closed. Opening a fresh session on ${modelLabel(DEFAULT_MODEL)}…${note}`)
        expectReady.push({ model: DEFAULT_MODEL, until: Date.now() + READY_MS, announce: true, updates: [] })
        void runWith(NEW_CMD!, [DEFAULT_MODEL], undefined, true)
        return
      }
      const tell = () => notify(
        `Session ${label(c)} closed. ` +
        (active ? `Now talking to ${label(active)}.` : 'No sessions open; start one with /new.') + note,
      )
      if (c.closing || !c.sessionId) return tell()
      const id = c.sessionId
      const sleep = () => {
        if (!RESUME_CMD) return tell()
        const all = loadSleeping()
        all[id] = { name: c.name, title: c.name || (c.model ? shortModel(c.model) : `session ${c.slot}`), at: Date.now(), topic: c.topic || undefined }
        saveSleeping(all)
        const chat = topicChat()
        if (TOPICS && c.topic && chat) void topicCall('renaming a tab', () => api.editForumTopic(chat, c.topic, { name: `💤 ${label(c)}`.slice(0, 128) }))
        notify(
          `💤 Session ${label(c)} went to sleep (closed without /close, e.g. low memory). Tap to resume it, or find it later under /sessions. ` +
          (active ? `Now talking to ${label(active)}.` : 'No sessions open.'),
          { reply_markup: { inline_keyboard: [[{ text: `▶ Resume ${all[id].title}`, callback_data: `relay:wake:${id}` }]] } },
        )
      }
      if (gone.has(id)) clearTimeout(gone.get(id)!.timer)
      gone.set(id, { slot: c.slot, wasActive, timer: setTimeout(() => { gone.delete(id); sleep() }, GRACE_MS) })
    })
  })
  server.on('error', err => {
    log(`socket error: ${err}`)
    process.exit(1)
  })
  server.listen(SOCK)
  log(`relay ${VERSION} listening on ${SOCK}`)

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('unhandledRejection', err => log(`unhandled rejection: ${err}`))

  // ---- polling ---------------------------------------------------------

  for (let attempt = 1; !exiting; attempt++) {
    try {
      // Telegram keeps the last allowed_updates any getUpdates caller sent for this token. Another
      // tool polling with ['message'] would silently stop button taps, so always ask for both.
      const updates = await api.getUpdates({ offset, timeout: 30, allowed_updates: ['message', 'callback_query'] })
      attempt = 0
      for (const u of updates) {
        offset = u.update_id + 1
        const t = u.message?.message_thread_id ?? u.callback_query?.message?.message_thread_id ?? 0
        await thread.run(t, () => route(u)).catch(err => log(`route failed: ${err}`))
      }
    } catch (err) {
      if (exiting) break
      const delay = Math.min(1000 * attempt, 15000)
      log(`polling error: ${err}, retrying in ${delay / 1000}s`)
      await new Promise(r => setTimeout(r, delay))
    }
  }
}

if (import.meta.main) await runRelay()
