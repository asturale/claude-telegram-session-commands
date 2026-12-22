// E2E test: with tabs (TELEGRAM_TOPICS=1) a message in the general chat opens a new session (as /new
// with that text), and the session gets it once it connects. Commands, replies and tab messages still
// reach the open session. A file, photo or forward without words is held until the request follows
// (or TELEGRAM_BARE_WAIT_MS passes), then opens one session with both. Mock Bot API and fake sessions in a temporary state dir (never a real bot).
// Usage: bun run tests/relay-general-new.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'tabs-'))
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
  TELEGRAM_NEW_CMD: newCmd, TELEGRAM_DEFAULT_MODEL: 'test-model', TELEGRAM_BARE_WAIT_MS: '1500',
}
const relay = spawn(process.execPath, [RELAY], { env, cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] })

type Fake = { sock: ReturnType<typeof createConnection>, got: string[], topic: number }
const procs: ReturnType<typeof spawn>[] = []
const connect = (sessionId: string, topics = true) => new Promise<Fake & { pid: number }>(resolve => {
  const proc = spawn('sleep', ['120'])
  procs.push(proc)
  const sock = createConnection(join(dir, 'relay.sock'))
  const f = { sock, got: [] as string[], topic: 0, pid: proc.pid! }
  let buf = ''
  sock.on('data', d => {
    buf += d
    for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
      const m = JSON.parse(buf.slice(0, n))
      const msg = m.t === 'update' ? m.update.message : undefined
      if (msg?.photo) f.got.push(`[photo] ${msg.caption ?? ''}`.trim())
      else if (msg?.text) f.got.push(msg.forward_origin ? `[fwd] ${msg.text}` : msg.text)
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

  // 1. What still goes to the open session: its tab, a command for it, a reply to a bot message.
  say('in my tab', a.topic)
  say('/status')
  queue.push({ message: { message_id: mid++, date: 0, chat, from, text: 'reply to a script',
    reply_to_message: { message_id: 3000, date: 0, chat, from: bot, text: 'alert' } } })
  await wait(() => a.got.length >= 3)
  check('tab, /status and a reply reach the open session', ['in my tab', '/status', 'reply to a script'].every(t => a.got.includes(t)), a.got)
  check('no new session for those', newRuns().length === 0, newRuns())

  // 2. A plain message in the general chat opens a new session.
  say('#plan write a plan')
  await wait(() => newRuns().length > 0)
  check('new session started on the default model', newRuns()[0] === 'test-model', newRuns())
  check('"Opening a new session" said', of('sendMessage').some(c => String(c.body.text).startsWith('Opening a new session')), of('sendMessage').map(c => c.body.text))
  check('not delivered to the open session', !a.got.some(t => t.includes('write a plan')), a.got)

  // 3. The new session gets the message (without the #name) when it connects, and its own tab.
  const b = await connect('bbbb')
  await wait(() => b.got.length > 0 && b.topic > 0)
  check('new session got the message', b.got[0] === 'write a plan', b.got)
  check('new session named and in its own tab', b.topic > 0 && b.topic !== a.topic && of('createForumTopic').some(c => String(c.body.name).includes('plan')), of('createForumTopic').map(c => c.body.name))
  check('only one new session', newRuns().length === 1, newRuns())

  // 4. A photo without words waits (👀, no session); the question after it opens one session
  //    that gets the photo with the question as its caption.
  const photo = () => queue.push({ message: { message_id: mid++, date: 0, chat, from, photo: [{ file_id: 'p1', file_unique_id: 'u1', width: 1, height: 1 }] } })
  photo()
  await wait(() => of('setMessageReaction').length > 0)
  check('photo gets 👀', of('setMessageReaction')[0]?.body.reaction?.[0]?.emoji === '👀', of('setMessageReaction'))
  await Bun.sleep(500)
  check('no session opened for the photo alone (yet)', newRuns().length === 1, newRuns())
  say('what is this?')
  await wait(() => newRuns().length > 1)
  await Bun.sleep(1500) // past the wait: nothing extra may open
  check('one new session for photo + question', newRuns().length === 2, newRuns())
  const c = await connect('cccc')
  await wait(() => c.got.length > 0)
  await Bun.sleep(300)
  check('it got the photo with the question as caption', JSON.stringify(c.got) === JSON.stringify(['[photo] what is this?']), c.got)

  // 5. A forward without words, then the question: question first, the forward after it.
  queue.push({ message: { message_id: mid++, date: 0, chat, from, text: 'their mail', forward_origin: { type: 'hidden_user', date: 0, sender_user_name: 'X' } } })
  await Bun.sleep(400)
  say('reply to this')
  await wait(() => newRuns().length > 2)
  const d = await connect('dddd')
  await wait(() => d.got.length > 1)
  check('question, then the forward', JSON.stringify(d.got) === JSON.stringify(['reply to this', '[fwd] their mail']), d.got)

  // 6. A photo with no question after it opens a session alone once the wait is over.
  photo()
  await Bun.sleep(700)
  check('still waiting', newRuns().length === 3, newRuns())
  await wait(() => newRuns().length > 3)
  const e = await connect('eeee')
  await wait(() => e.got.length > 0)
  check('after the wait: a session with the photo alone', JSON.stringify(e.got) === JSON.stringify(['[photo]']), e.got)

  // 7. An album and "#name question": photos first, then the question; the session gets the name.
  photo(); photo()
  await Bun.sleep(300)
  say('#inv check these')
  await wait(() => newRuns().length > 4)
  const f = await connect('ffff')
  await wait(() => f.got.length > 2 && f.topic > 0)
  check('album then the question, without the #name', JSON.stringify(f.got) === JSON.stringify(['[photo]', '[photo]', 'check these']), f.got)
  check('session named from #name', of('createForumTopic').some(c => String(c.body.name).includes('inv')), of('createForumTopic').map(c => c.body.name))

  // 8. A voice note is the request itself: no waiting.
  queue.push({ message: { message_id: mid++, date: 0, chat, from, voice: { file_id: 'v1', file_unique_id: 'v1', duration: 2 } } })
  await wait(() => newRuns().length > 5, 1000)
  check('voice note opens a session at once', newRuns().length === 6, newRuns())

  check('nothing reached the first session', a.got.length === 3, a.got)
} finally {
  relay.kill(); procs.forEach(p => p.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
