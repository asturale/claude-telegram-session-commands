// E2E test: with tabs and TELEGRAM_BUSY_CMD, the relay keeps "typing…" going in the tab of every busy
// session (and only there), with ⚙️ in its tab name once it has worked 10 s, gone when it stops. Mock Bot API and fake sessions in a temporary state dir (never a real bot).
// Usage: bun run tests/relay-typing.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'tabs-'))
// The busy script prints the file `busy`: B at first.
const busyCmd = join(dir, 'busy.sh')
writeFileSync(join(dir, 'busy'), 'bbbb\n')
writeFileSync(busyCmd, `#!/bin/sh\ncat ${join(dir, 'busy')}\n`, { mode: 0o755 })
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
  TELEGRAM_BUSY_CMD: busyCmd,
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

try {
  await wait(() => existsSync(join(dir, 'relay.pid')))
  const a = await connect('aaaa')
  const b = await connect('bbbb')
  await wait(() => a.topic > 0 && b.topic > 0)
  const typing = (t: number) => of('sendChatAction').filter(c => c.body.message_thread_id === t && c.body.action === 'typing').length
  await wait(() => typing(b.topic) >= 2, 12000)
  check('busy B: typing in its tab, renewed', typing(b.topic) >= 2, of('sendChatAction'))
  check('idle A: no typing', typing(a.topic) === 0, of('sendChatAction'))
  check('no typing outside a tab', of('sendChatAction').every(c => c.body.message_thread_id), of('sendChatAction'))

  const renames = (t: number) => of('editForumTopic').filter(c => c.body.message_thread_id === t).map(c => String(c.body.name))
  check('no ⚙️ before 10 s', !renames(b.topic).some(n => n.startsWith('⚙️')), renames(b.topic))
  await wait(() => renames(b.topic).some(n => n.startsWith('⚙️')), 12000)
  check('⚙️ in B\'s tab name after 10 s busy', renames(b.topic).at(-1) === '⚙️ 2', renames(b.topic))
  check('A never ⚙️', !renames(a.topic).some(n => n.startsWith('⚙️')), renames(a.topic))
  writeFileSync(join(dir, 'busy'), '')
  await wait(() => renames(b.topic).at(-1) === '2', 8000)
  check('⚙️ gone when B stops', renames(b.topic).at(-1) === '2', renames(b.topic))
} finally {
  relay.kill(); procs.forEach(p => p.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
