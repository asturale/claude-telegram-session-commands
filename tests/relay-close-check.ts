// E2E test for the close check: /close and ✕ ask the session first (close_check), with a mock Bot API
// and fake sessions on relay.sock in a temporary state dir (never touches a real bot).
// Needs the dependencies installed (bun install). Takes about 70 s (waits out the one-minute timeout).
// Usage: bun run tests/relay-close-check.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'closecheck-'))
writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'] }))
const closeLog = join(dir, 'closed.log')
const closeCmd = join(dir, 'close.sh')
writeFileSync(closeCmd, `#!/bin/sh\necho "$TELEGRAM_SESSION_PID" >> '${closeLog}'\n`)
chmodSync(closeCmd, 0o755)
const closed = () => { try { return readFileSync(closeLog, 'utf8').trim().split('\n').map(Number) } catch { return [] } }

const queue: any[] = []
const calls: { method: string, body: any }[] = []
let nextId = 5000, updId = 1, msgNo = 100
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const method = new URL(req.url).pathname.split('/').pop()!
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    if (method === 'sendMessage') body.message_id = nextId
    calls.push({ method, body })
    if (method === 'getUpdates') {
      for (let i = 0; i < 20 && !queue.length; i++) await Bun.sleep(50)
      const out = queue.splice(0).map(u => ({ update_id: updId++, ...u }))
      return Response.json({ ok: true, result: out })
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
  TELEGRAM_CLOSE_CMD: closeCmd,
}
const relay = spawn(process.execPath, [RELAY], { env, cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] })

const sleepers = [1, 2, 3, 4].map(() => spawn('sleep', ['300']))
type Fake = { pid: number, got: any[], sock: ReturnType<typeof createConnection> }
const connectFake = (pid: number, closeCheck: boolean) => new Promise<Fake>(resolve => {
  const f: Fake = { pid, got: [], sock: createConnection(join(dir, 'relay.sock')) }
  let buf = ''
  f.sock.setEncoding('utf8')
  f.sock.on('data', (d: string) => {
    buf += d
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
      if (m.t === 'update') f.got.push(m.update)
    }
  })
  f.sock.on('connect', () => {
    f.sock.write(JSON.stringify({ t: 'hello', pid, version: VERSION, sessionId: `s-${pid}`, ...(closeCheck ? { closeCheck } : {}) }) + '\n')
    resolve(f)
  })
})
const answerCheck = (f: Fake, ready: string, reason: string, note = '') =>
  f.sock.write(JSON.stringify({ t: 'closecheck', ready, reason, note }) + '\n')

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
const edits = () => calls.filter(c => c.method === 'editMessageText')
// The id of the newest "Asking session n…" message.
const askId = (slot: number) => sends().filter(s => new RegExp(`^Asking session \\S* ?${slot}\\b`).test(String(s.body.text))).at(-1)?.body.message_id ?? 0
const lastEdit = (id: number) => edits().filter(e => e.body.message_id === id).at(-1)?.body
const tap = (qid: string, data: string, msgId = 1) => queue.push({ callback_query: { id: qid, from, chat_instance: 'x', data, message: { message_id: msgId, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: 'x' } } })
const send = (text: string) => queue.push({ message: { message_id: msgNo++, date: 0, chat, from, text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } })
const isAsk = (u: any) => String(u?.message?.text).startsWith('[close-check]')

try {
  for (let i = 0; i < 100; i++) {
    try { readFileSync(join(dir, 'relay.pid')); break } catch { await Bun.sleep(50) }
  }
  await Bun.sleep(300)
  const fakes: Fake[] = []
  for (let i = 0; i < 4; i++) {
    fakes.push(await connectFake(sleepers[i].pid!, i > 0)) // slot 1 runs an older server.ts: no close_check
    await Bun.sleep(200)
  }
  const [old, a, b, c] = fakes
  await Bun.sleep(300)

  // 1. Older session: the plain yes/no question, nothing sent to the session.
  send('/close 1')
  await wait(() => sends().some(s => String(s.body.text).startsWith('Close session')))
  const q1 = sends().find(s => String(s.body.text).startsWith('Close session'))
  check('old session: plain question', q1?.body.reply_markup?.inline_keyboard?.[0]?.[0]?.text === 'Yes, close', sends().map(s => s.body.text))
  check('old session: not asked', !old.got.some(isAsk))

  // 2. /close 2 → session asked → "yes" with a note → closed, note in the closed notice.
  send('/close 2')
  await wait(() => a.got.some(isAsk))
  const ask = a.got.find(isAsk)
  check('session 2 asked', !!ask, a.got)
  check('ask is plain text, not a command', !!ask && !ask.message.entities, ask)
  const a1 = askId(2)
  check('status message sent', a1 > 0, sends().map(s => s.body.text))
  answerCheck(a, 'yes', 'all pushed', 'renew the cert on Friday')
  await wait(() => closed().includes(a.pid))
  check('yes: closed right away', closed().includes(a.pid), closed())
  check('yes: status edited', String(lastEdit(a1)?.text).includes('is ready: all pushed'), lastEdit(a1))
  a.sock.destroy()
  const closedNote = (t: string) => /closed\..*\n\n📌 renew the cert on Friday$/s.test(t)
  await wait(() => sends().some(s => closedNote(String(s.body.text))))
  check('note sent with the closed notice', sends().some(s => closedNote(String(s.body.text))), sends().map(s => s.body.text))

  // 3. ✕ on session 3 → "no" → reason + Close anyway / Keep open; Keep open → stays.
  tap('x1', `relay:ask:${b.pid}`)
  await wait(() => b.got.some(isAsk))
  check('✕ asks the session too', b.got.some(isAsk))
  const b1 = askId(3)
  answerCheck(b, 'no', 'tests still running', 'check the tests')
  await wait(() => String(lastEdit(b1)?.text).includes('is not ready'))
  const eb = lastEdit(b1)
  check('no: reason and note shown', String(eb?.text).includes('is not ready: tests still running') && String(eb?.text).includes('Note: check the tests') && String(eb?.text).includes('Close it anyway?'), eb)
  const kb = eb?.reply_markup?.inline_keyboard?.[0] ?? []
  check('no: two buttons', kb[0]?.text === 'Close anyway' && kb[0]?.callback_data === `relay:close:${b.pid}` && kb[1]?.text === 'Keep open', kb)
  check('no: not closed', !closed().includes(b.pid))
  tap('x2', `relay:cancel:${b.pid}`, b1)
  await wait(() => lastEdit(b1)?.text === 'Cancelled.')
  check('keep open: cancelled', lastEdit(b1)?.text === 'Cancelled.', lastEdit(b1))
  answerCheck(b, 'yes', 'late')
  await Bun.sleep(500)
  check('answer after keep open: ignored', !closed().includes(b.pid) && lastEdit(b1)?.text === 'Cancelled.')

  // 4. "unsure" → the owner decides; Close anyway closes.
  send('/close 3')
  await wait(() => b.got.filter(isAsk).length === 2)
  await wait(() => askId(3) !== b1)
  const b2 = askId(3)
  answerCheck(b, 'unsure', 'a branch is not pushed')
  await wait(() => String(lastEdit(b2)?.text).includes('is not sure'))
  check('unsure: shown', String(lastEdit(b2)?.text).includes('is not sure: a branch is not pushed'), lastEdit(b2))
  tap('x3', `relay:close:${b.pid}`, b2)
  await wait(() => closed().includes(b.pid))
  check('close anyway: closed', closed().includes(b.pid), closed())
  b.sock.destroy()
  await wait(() => sends().some(s => /^Session \S* ?3\b/.test(String(s.body.text)) && String(s.body.text).includes('closed.')))
  const n3 = sends().find(s => /^Session \S* ?3\b/.test(String(s.body.text)) && String(s.body.text).includes('closed.'))
  check('closed notice without an earlier note', !!n3 && !String(n3.body.text).includes('📌'), n3?.body.text)

  // 5. No answer within a minute → buttons; a late "yes" updates the text but does not close.
  send('/close 4')
  await wait(() => c.got.some(isAsk))
  const c1 = askId(4)
  await wait(() => String(lastEdit(c1)?.text).includes('did not answer'), 65000)
  const ec = lastEdit(c1)
  check('timeout: owner asked', String(ec?.text).includes('did not answer within a minute') && ec?.reply_markup?.inline_keyboard?.[0]?.[0]?.text === 'Close anyway', ec)
  answerCheck(c, 'yes', 'done after all')
  await wait(() => String(lastEdit(c1)?.text).includes('says it is ready'))
  check('late yes: shown, not closed', String(lastEdit(c1)?.text).includes('says it is ready: done after all') && !closed().includes(c.pid), lastEdit(c1))
} finally {
  relay.kill(); sleepers.forEach(s => s.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
