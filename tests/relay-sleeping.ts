// E2E test for sleeping sessions: a session that goes away without /close is listed with 💤 under
// /sessions and a tap resumes it (TELEGRAM_RESUME_CMD); /close does not make it sleep.
// A mock Bot API and fake sessions on relay.sock, in a temporary state dir (never touches a real bot).
// Takes ~40 s (two 15 s grace periods, set via TELEGRAM_RELAY_GRACE_MS). Usage: bun run tests/relay-sleeping.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'sleeping-'))
writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'] }))
const resumed = join(dir, 'resumed')
const resumeCmd = join(dir, 'resume.sh')
writeFileSync(resumeCmd, `#!/bin/sh\necho "$1" >> ${resumed}\n`)
chmodSync(resumeCmd, 0o755)

const calls: { method: string, body: any }[] = []
const queue: any[] = []
let nextId = 5000, updId = 1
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
    if (method === 'sendMessage') {
      return Response.json({ ok: true, result: { message_id: nextId++, date: 0, chat: { id: Number(body.chat_id), type: 'private' }, text: body.text } })
    }
    return Response.json({ ok: true, result: true })
  },
})

const env: Record<string, string> = {
  PATH: process.env.PATH!, HOME: process.env.HOME!,
  TELEGRAM_STATE_DIR: dir, TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_API_ROOT: `http://127.0.0.1:${server.port}`,
  TELEGRAM_RESUME_CMD: resumeCmd, TELEGRAM_CLOSE_CMD: '/bin/true', TELEGRAM_RELAY_GRACE_MS: '15000',
}
const relay = spawn(process.execPath, [RELAY], { env, cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] })

const procs = [spawn('sleep', ['120']), spawn('sleep', ['120']), spawn('sleep', ['120'])]
const connect = (pid: number, sessionId: string) => new Promise<ReturnType<typeof createConnection>>(resolve => {
  const sock = createConnection(join(dir, 'relay.sock'))
  sock.on('connect', () => {
    sock.write(JSON.stringify({ t: 'hello', pid, version: VERSION, sessionId }) + '\n')
    resolve(sock)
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
const sends = () => calls.filter(c => c.method === 'sendMessage')
const lastList = () => sends().filter(s => String(s.body.text).includes('● = active')).at(-1)
const sleepFile = () => existsSync(join(dir, 'relay-sleeping.json')) ? JSON.parse(readFileSync(join(dir, 'relay-sleeping.json'), 'utf8')) : {}
const SID_A = '11111111-1111-1111-1111-111111111111'
const SID_B = '22222222-2222-2222-2222-222222222222'

try {
  await wait(() => existsSync(join(dir, 'relay.pid')))
  await Bun.sleep(300)
  await connect(procs[0].pid!, 'keep-open')
  const a = await connect(procs[1].pid!, SID_A)
  const b = await connect(procs[2].pid!, SID_B)
  await Bun.sleep(500)
  calls.length = 0

  // 1. A disappears without /close: after the grace period it sleeps, with a resume button.
  a.destroy()
  await wait(() => sends().some(s => String(s.body.text).startsWith('💤')), 20000)
  const note = sends().find(s => String(s.body.text).startsWith('💤'))
  check('sleep notice sent', !!note, sends().map(s => s.body.text))
  check('notice has resume button', note?.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `relay:wake:${SID_A}`, note?.body.reply_markup)
  check('sleeping file has A', !!sleepFile()[SID_A], sleepFile())

  // 2. /close on B: no sleeping entry.
  queue.push({ callback_query: { id: 'c1', from, chat_instance: 'x', data: `relay:close:${procs[2].pid}`, message: { message_id: 4000, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: 'Close session?' } } })
  await wait(() => calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'c1'))
  b.destroy()
  await Bun.sleep(16500)
  check('closed session does not sleep', !sleepFile()[SID_B], sleepFile())

  // 3. /sessions lists the sleeper.
  queue.push({ message: { message_id: 2, date: 0, chat, from, text: '/sessions', entities: [{ type: 'bot_command', offset: 0, length: 9 }] } })
  await wait(() => !!lastList(), 12000)
  const rows = lastList()?.body.reply_markup?.inline_keyboard ?? []
  check('list shows 💤 row', rows.some((r: any) => r[0].callback_data === `relay:wake:${SID_A}` && r[0].text.startsWith('💤')), rows)

  // 4. Tap: resume command runs with the session id, entry removed; a second tap does nothing.
  const tap = (id: string) => queue.push({ callback_query: { id, from, chat_instance: 'x', data: `relay:wake:${SID_A}`, message: { message_id: 4001, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: '💤 Session …' } } })
  tap('w1')
  await wait(() => existsSync(resumed))
  check('resume command got the id', existsSync(resumed) && readFileSync(resumed, 'utf8').trim() === SID_A)
  check('entry removed', !sleepFile()[SID_A], sleepFile())
  tap('w2')
  await wait(() => calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'w2'))
  check('second tap: no second resume', readFileSync(resumed, 'utf8').trim().split('\n').length === 1)

  // 5. An unknown or prototype key is refused.
  queue.push({ callback_query: { id: 'w3', from, chat_instance: 'x', data: 'relay:wake:__proto__', message: { message_id: 4002, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: 'x' } } })
  await wait(() => calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'w3'))
  check('__proto__ refused', readFileSync(resumed, 'utf8').trim().split('\n').length === 1)

  // 6. A sleeping session that reconnects late (slow daemon restart) is awake again: entry removed.
  const lateProc = spawn('sleep', ['120']); procs.push(lateProc)
  const SID_C = '33333333-3333-3333-3333-333333333333'
  const c1 = await connect(lateProc.pid!, SID_C)
  await Bun.sleep(300)
  c1.destroy()
  await wait(() => !!sleepFile()[SID_C], 20000)
  check('C sleeps', !!sleepFile()[SID_C], sleepFile())
  await connect(lateProc.pid!, SID_C)
  await wait(() => !sleepFile()[SID_C])
  check('late reconnect removes the entry', !sleepFile()[SID_C], sleepFile())

  // 7. ✕ next to a sleeper drops it from the list without resuming it.
  const dProc = spawn('sleep', ['120']); procs.push(dProc)
  const SID_D = '44444444-4444-4444-4444-444444444444'
  const d1 = await connect(dProc.pid!, SID_D)
  await Bun.sleep(300)
  d1.destroy()
  await wait(() => !!sleepFile()[SID_D], 20000)
  queue.push({ message: { message_id: 3, date: 0, chat, from, text: '/sessions', entities: [{ type: 'bot_command', offset: 0, length: 9 }] } })
  const before = sends().length
  await wait(() => sends().length > before && !!lastList(), 12000)
  const dRow = (lastList()?.body.reply_markup?.inline_keyboard ?? []).find((r: any) => r[0].callback_data === `relay:wake:${SID_D}`)
  check('sleeper row has ✕', dRow?.[1]?.callback_data === `relay:forget:${SID_D}`, dRow)
  queue.push({ callback_query: { id: 'f1', from, chat_instance: 'x', data: `relay:forget:${SID_D}`, message: { message_id: 4003, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: 'x' } } })
  await wait(() => calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'f1'))
  check('forget removes the entry', !sleepFile()[SID_D], sleepFile())
  check('forget does not resume', readFileSync(resumed, 'utf8').trim().split('\n').length === 1)
} finally {
  relay.kill(); procs.forEach(p => p.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
