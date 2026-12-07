// E2E test for /search: the relay runs `TELEGRAM_RESUME_CMD search <words>`, shows the hits with
// their snippets as buttons (open sessions switch, others resume), and a tap resumes that one.
// A mock Bot API and a fake session on relay.sock, in a temporary state dir (never touches a real bot).
// Usage: bun run tests/relay-search.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'search-'))
writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'] }))
const ran = join(dir, 'ran')
const resumeCmd = join(dir, 'resume.sh')
writeFileSync(resumeCmd, `#!/bin/sh
if [ "$1" = search ]; then
  [ "$2" = "indeed jobs" ] || exit 0
  printf 'use-4242\\t● vacatureplan (open)\\tthe Indeed jobs feed\\n'
  printf '1111-2222\\t09 Nov indeedvacatures\\tput the Indeed jobs on the site\\n'
  printf 'bad value!\\tignored\\tx\\n'
else
  echo "$1" >> ${ran}
fi
`)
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
  TELEGRAM_RESUME_CMD: resumeCmd,
}
const relay = spawn(process.execPath, [RELAY], { env, cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] })
const proc = spawn('sleep', ['60'])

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
const say = (text: string) => queue.push({ message: { message_id: 2, date: 0, chat, from, text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } })
const edits = () => calls.filter(c => c.method === 'editMessageText')

try {
  await wait(() => existsSync(join(dir, 'relay.pid')))
  await Bun.sleep(300)
  const sock = createConnection(join(dir, 'relay.sock'))
  sock.on('connect', () => sock.write(JSON.stringify({ t: 'hello', pid: proc.pid, version: VERSION, sessionId: 's1' }) + '\n'))
  await Bun.sleep(500)

  say('/search')
  await wait(() => calls.some(c => c.method === 'sendMessage' && String(c.body.text).startsWith('Usage: /search')))
  check('no words: usage', calls.some(c => c.method === 'sendMessage' && String(c.body.text).startsWith('Usage: /search')))

  say('/search indeed jobs')
  await wait(() => edits().some(c => String(c.body.text).includes('found in')), 8000)
  const res = edits().find(c => String(c.body.text).includes('found in'))
  const rows = res?.body.reply_markup?.inline_keyboard ?? []
  check('hits with snippets', String(res?.body.text).includes('1. ● vacatureplan (open)\n…the Indeed jobs feed…') && String(res?.body.text).includes('2. 09 Nov indeedvacatures'), res?.body.text)
  check('open one switches, other resumes, bad value dropped',
    rows.length === 2 && rows[0][0].callback_data === 'relay:use:4242' && rows[1][0].callback_data === 'relay:resume:1111-2222', rows)

  say('/search nothing here')
  await wait(() => edits().some(c => String(c.body.text).startsWith('🔎 Nothing found')), 8000)
  check('no hits: says so', edits().some(c => String(c.body.text).startsWith('🔎 Nothing found for "nothing here"')))

  queue.push({ callback_query: { id: 'r1', from, chat_instance: 'x', data: 'relay:resume:1111-2222', message: { message_id: 5001, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: 'x' } } })
  await wait(() => existsSync(ran))
  check('tap resumes that conversation', existsSync(ran) && readFileSync(ran, 'utf8').trim() === '1111-2222')
  queue.push({ callback_query: { id: 'r2', from, chat_instance: 'x', data: 'relay:resume:../../etc', message: { message_id: 5001, date: 0, chat, from: { id: 1, is_bot: true, first_name: 'Bot' }, text: 'x' } } })
  await wait(() => calls.some(c => c.method === 'answerCallbackQuery' && c.body.callback_query_id === 'r2'))
  await Bun.sleep(300)
  check('odd id refused', readFileSync(ran, 'utf8').trim() === '1111-2222')
} finally {
  relay.kill(); proc.kill(); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
