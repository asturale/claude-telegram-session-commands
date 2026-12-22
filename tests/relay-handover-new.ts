// E2E test: a message that opens a new session survives a relay handover. The new session loaded a
// newer relay.ts, so its hello makes the running relay exit; the next relay must still hand the held
// message to that session. Mock Bot API and fake sessions in a temporary state dir (never a real bot).
// Usage: bun run tests/relay-handover-new.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const dir = mkdtempSync(join(tmpdir(), 'handover-'))
// A copy, so the test can put a newer relay.ts on disk.
const RELAY = join(dir, 'relay.ts')
copyFileSync(process.argv[2], RELAY)
const version = () => createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
let VERSION = version()
// /new's script only notes that it ran; the test then connects the new session itself.
const newCmd = join(dir, 'new.sh')
writeFileSync(newCmd, `#!/bin/sh\necho "$@" >> ${join(dir, 'new-ran')}\n`, { mode: 0o755 })
writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'] }))

const calls: { method: string, body: any }[] = []
const queue: any[] = []
let nextId = 5000, updId = 1, nextTopic = 100
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const method = new URL(req.url).pathname.split('/').pop()!
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    calls.push({ method, body })
    if (method === 'getUpdates') {
      for (let i = 0; i < 20 && !queue.length; i++) await Bun.sleep(50)
      return Response.json({ ok: true, result: queue.splice(0).map(u => ({ update_id: updId++, ...u })) })
    }
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: 'Bot', username: 'test_bot' } })
    if (method === 'createForumTopic') {
      return Response.json({ ok: true, result: { message_thread_id: nextTopic++, name: body.name, icon_color: 0 } })
    }
    if (method === 'sendMessage') {
      return Response.json({ ok: true, result: { message_id: nextId++, date: 0, chat: { id: Number(body.chat_id), type: 'private' }, text: body.text } })
    }
    return Response.json({ ok: true, result: true })
  },
})

const env: Record<string, string> = {
  PATH: process.env.PATH!, HOME: process.env.HOME!,
  TELEGRAM_STATE_DIR: dir, TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_API_ROOT: `http://127.0.0.1:${server.port}`,
  TELEGRAM_CLOSE_CMD: '/bin/true', TELEGRAM_TOPICS: '1', TELEGRAM_SESSION_DOTS: '0',
  TELEGRAM_NEW_CMD: newCmd, TELEGRAM_DEFAULT_MODEL: 'test-model',
}
const start = () => spawn(process.execPath, [RELAY], { env, cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] })
const relays = [start()]

type Fake = { sock: ReturnType<typeof createConnection>, got: string[], topic: number }
const procs: ReturnType<typeof spawn>[] = []
const connect = (sessionId: string, topics = true, pid?: number) => new Promise<Fake & { pid: number }>(resolve => {
  const proc = pid ? { pid } : spawn('sleep', ['120'])
  if (!pid) procs.push(proc as ReturnType<typeof spawn>)
  const sock = createConnection(join(dir, 'relay.sock'))
  const f = { sock, got: [] as string[], topic: 0, pid: proc.pid! }
  let buf = ''
  sock.on('data', d => {
    buf += d
    for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
      const m = JSON.parse(buf.slice(0, n))
      if (m.t === 'update' && m.update.message?.text) f.got.push(m.update.message.text)
      if (m.t === 'state') f.topic = Number(m.topic) || 0
    }
  })
  sock.on('connect', () => {
    sock.write(JSON.stringify({ t: 'hello', pid: proc.pid, version: VERSION, sessionId, closeCheck: true, ...(topics ? { topics: true } : {}) }) + '\n')
    resolve(f)
  })
})

let failed = 0
const check = (name: string, ok: boolean, info?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(info)}`)
  if (!ok) failed++
}
const wait = async (cond: () => boolean, ms = 4000) => {
  for (let t = 0; t < ms && !cond(); t += 50) await Bun.sleep(50)
  return cond()
}
const chat = { id: 111, type: 'private' }
const from = { id: 111, is_bot: false, first_name: 'K' }
const bot = { id: 1, is_bot: true, first_name: 'Bot' }
let mid = 10
const say = (text: string, topic?: number) => queue.push({ message: {
  message_id: mid++, date: 0, chat, from, text, ...(topic ? { message_thread_id: topic, is_topic_message: true } : {}),
  ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}),
} })
const of = (m: string) => calls.filter(c => c.method === m)
const topicsFile = () => existsSync(join(dir, 'relay-topics.json')) ? JSON.parse(readFileSync(join(dir, 'relay-topics.json'), 'utf8')) : {}
const sleepFile = () => existsSync(join(dir, 'relay-sleeping.json')) ? JSON.parse(readFileSync(join(dir, 'relay-sleeping.json'), 'utf8')) : {}

const newRuns = () => existsSync(join(dir, 'new-ran')) ? readFileSync(join(dir, 'new-ran'), 'utf8').trim().split('\n') : []

try {
  await wait(() => existsSync(join(dir, 'relay.pid')))
  await Bun.sleep(300)
  const a = await connect('aaaa')
  await wait(() => a.topic > 0)

  // /new with a prompt opens a new session; the relay holds the prompt until that session connects.
  say('/new open the window')
  await wait(() => newRuns().length > 0)
  check('new session started', newRuns().length === 1, newRuns())

  // The new session loaded a newer relay.ts: its hello makes this relay make way.
  appendFileSync(RELAY, '\n// newer\n')
  VERSION = version()
  const b1 = await connect('bbbb')
  check('old relay made way for the newer version', await wait(() => relays[0].exitCode !== null))

  // The session respawns the relay from the new file; all sessions reconnect.
  relays.push(start())
  await wait(() => existsSync(join(dir, 'relay.sock')))
  await Bun.sleep(300)
  const a2 = await connect('aaaa', true, a.pid)
  const b = await connect('bbbb', true, b1.pid)
  await wait(() => b.got.length > 0)
  check('new session got the held message after the handover', b.got[0] === 'open the window', b.got)
  check('not a second new session', newRuns().length === 1, newRuns())
  check('the reconnecting old session did not take it', !a2.got.includes('open the window'), a2.got)
} finally {
  relays.forEach(r => r.kill()); procs.forEach(p => p.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
