// E2E test for the pinned /sessions list: grouped by state (TELEGRAM_SESSION_STATE_CMD), pinned,
// edited when a state changes, the previous list unpinned, and "Close all done" asking only done sessions.
// A mock Bot API and fake sessions on relay.sock, in a temporary state dir (never touches a real bot).
// Takes about 70 s (waits for one refresh round). Usage: bun run tests/relay-overview.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'overview-'))
writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'] }))
// The state command reads states.json: { sessionId: {state, note} }.
const states = join(dir, 'states.json')
const setStates = (s: Record<string, { state: string, note: string }>) => writeFileSync(states, JSON.stringify(s))
const stateCmd = join(dir, 'state.sh')
writeFileSync(stateCmd, `#!/usr/bin/env python3\nimport json,sys,time\nprint(json.dumps({**json.load(open(${JSON.stringify(states)})).get(sys.argv[1], {}), "at": int(time.time() * 1000)}))\n`)
chmodSync(stateCmd, 0o755)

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
      calls.at(-1)!.body._id = nextId
      return Response.json({ ok: true, result: { message_id: nextId++, date: 0, chat: { id: Number(body.chat_id), type: 'private' }, text: body.text } })
    }
    return Response.json({ ok: true, result: true })
  },
})

const env: Record<string, string> = {
  PATH: process.env.PATH!, HOME: process.env.HOME!,
  TELEGRAM_STATE_DIR: dir, TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_API_ROOT: `http://127.0.0.1:${server.port}`,
  TELEGRAM_CLOSE_CMD: '/bin/true', TELEGRAM_SESSION_STATE_CMD: stateCmd, TELEGRAM_SESSION_DOTS: '0',
}
const SID = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333']
setStates({ [SID[0]]: { state: 'waiting', note: 'pick a price' }, [SID[1]]: { state: 'done', note: 'merged' }, [SID[2]]: { state: 'open', note: '' } })
const relay = spawn(process.execPath, [RELAY], { env, cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] })

const procs = SID.map(() => spawn('sleep', ['200']))
const got: string[][] = SID.map(() => []) // texts each fake session was handed
const connect = (i: number) => new Promise<void>(resolve => {
  const sock = createConnection(join(dir, 'relay.sock'))
  let buf = ''
  sock.on('data', d => {
    buf += d
    for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
      const m = JSON.parse(buf.slice(0, n))
      if (m.t === 'update' && m.update.message?.text) got[i].push(m.update.message.text)
    }
  })
  sock.on('connect', () => {
    sock.write(JSON.stringify({ t: 'hello', pid: procs[i].pid, version: VERSION, sessionId: SID[i], closeCheck: true }) + '\n')
    resolve()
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
const lists = () => calls.filter(c => c.method === 'sendMessage' && String(c.body.text).includes('● = active'))
const firstLine = (t: string) => String(t).split('\n')[0]
const sessions = () => queue.push({ message: { message_id: 2, date: 0, chat, from, text: '/sessions', entities: [{ type: 'bot_command', offset: 0, length: 9 }] } })
const tap = (id: string, data: string) => queue.push({ callback_query: { id, from, chat_instance: 'x', data, message: { message_id: 4000, date: 0, chat, from: bot, text: 'x' } } })

try {
  await wait(() => existsSync(join(dir, 'relay.pid')))
  await Bun.sleep(300)
  for (let i = 0; i < SID.length; i++) await connect(i)
  // The first refresh round runs 5 s after start.
  await Bun.sleep(7000)

  // 1. /sessions: grouped, the bar names who waits, pinned without a notification.
  sessions()
  await wait(() => lists().length === 1, 12000)
  const l1 = lists()[0]
  check('bar names the waiting one and counts the rest', firstLine(l1?.body.text) === '❓ 1 · ✅ 1 · 💬 1', firstLine(l1?.body.text))
  check('note and age shown', String(l1?.body.text).includes('1 · <1h · pick a price'), l1?.body.text)
  const rows = l1?.body.reply_markup?.inline_keyboard ?? []
  check('waiting session first', rows[0]?.[0]?.text?.startsWith('❓'), rows[0])
  check('close-all-done button', rows.some((r: any) => r[0].callback_data === 'relay:sweep' && r[0].text.includes('(1)')), rows)
  const id1 = l1?.body._id
  await wait(() => calls.some(c => c.method === 'pinChatMessage'))
  const pin = calls.find(c => c.method === 'pinChatMessage')
  check('list pinned silently', pin?.body.message_id === id1 && pin?.body.disable_notification === true, pin?.body)

  // 2. Session 1 answered: next round edits the pinned list.
  setStates({ [SID[0]]: { state: 'open', note: '' }, [SID[1]]: { state: 'done', note: 'merged' }, [SID[2]]: { state: 'open', note: '' } })
  await wait(() => calls.some(c => c.method === 'editMessageText' && c.body.message_id === id1), 65000)
  const ed = calls.filter(c => c.method === 'editMessageText' && c.body.message_id === id1).at(-1)
  check('pinned list edited', firstLine(ed?.body.text) === '❓ nothing waits for you · ✅ 1 · 💬 2', firstLine(ed?.body.text))
  check('edit keeps the buttons', (ed?.body.reply_markup?.inline_keyboard ?? []).some((r: any) => r[0].callback_data === 'relay:sweep'), ed?.body)

  // 3. A second /sessions is pinned instead; the first is unpinned.
  sessions()
  await wait(() => lists().length === 2, 12000)
  await wait(() => calls.some(c => c.method === 'unpinChatMessage'))
  check('old list unpinned', calls.find(c => c.method === 'unpinChatMessage')?.body.message_id === id1, calls.filter(c => c.method.includes('pin')))

  // 4. Close all done: confirmation lists only session 2; yes asks only session 2.
  tap('s1', 'relay:sweep')
  await wait(() => calls.some(c => c.method === 'sendMessage' && String(c.body.text).startsWith('Close these')))
  const conf = calls.find(c => c.method === 'sendMessage' && String(c.body.text).startsWith('Close these'))
  check('confirmation lists the done one', String(conf?.body.text).includes('2 · merged') && !String(conf?.body.text).includes('\n1'), conf?.body.text)
  tap('s2', 'relay:sweepgo')
  await wait(() => got[1].some(t => t.startsWith('[close-check]')))
  check('done session asked', got[1].some(t => t.startsWith('[close-check]')), got[1])
  check('others not asked', !got[0].concat(got[2]).some(t => t.startsWith('[close-check]')), got)
  tap('s3', 'relay:sweepgo')
  await wait(() => calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 's3'))
  await Bun.sleep(300)
  check('second yes asks nobody again', got[1].filter(t => t.startsWith('[close-check]')).length === 1, got[1])
} finally {
  relay.kill(); procs.forEach(p => p.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
