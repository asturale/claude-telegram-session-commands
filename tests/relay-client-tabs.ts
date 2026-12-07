// Session side of tabs: once the relay hands a session its tab, everything it sends to a private
// chat goes into that tab, without the "[label]" tag or "↩ Reply" button; groups and explicit
// threads are left alone. A mock Bot API and a fake relay.sock in a temporary state dir.
// Usage: bun run tests/relay-client-tabs.ts "$PWD/relay.ts"
import { mkdtempSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const dir = mkdtempSync(join(tmpdir(), 'client-tabs-'))
process.env.TELEGRAM_STATE_DIR = dir
const calls: { method: string, body: any }[] = []
const api = Bun.serve({
  port: 0,
  async fetch(req) {
    const method = new URL(req.url).pathname.split('/').pop()!
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    calls.push({ method, body })
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: 'Bot', username: 'test_bot' } })
    if (method === 'sendMessage') return Response.json({ ok: true, result: { message_id: 1, date: 0, chat: { id: Number(body.chat_id), type: 'private' }, text: body.text } })
    return Response.json({ ok: true, result: true })
  },
})

let hello: any = null
const relaySock = createServer(s => {
  let buf = ''
  s.on('data', d => {
    buf += d
    for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
      const m = JSON.parse(buf.slice(0, n))
      if (m.t === 'hello') {
        hello = m
        // Not active, more than one session: without a tab this would get the tag and button.
        s.write(JSON.stringify({ t: 'state', label: '2·test', active: false, multi: true, topic: 77 }) + '\n')
      }
    }
  })
}).listen(join(dir, 'relay.sock'))

let failed = 0
const check = (name: string, ok: boolean, info?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(info)}`)
  if (!ok) failed++
}
const wait = async (cond: () => boolean, ms = 4000) => {
  for (let t = 0; t < ms && !cond(); t += 50) await Bun.sleep(50)
  return cond()
}

try {
  const { Bot } = await import('grammy')
  const { startRelayClient } = await import(RELAY)
  const bot = new Bot('test', { client: { apiRoot: `http://127.0.0.1:${api.port}` } })
  startRelayClient({ bot, menu: [], onReady: () => {}, isShuttingDown: () => false })
  await wait(() => !!hello)
  check('hello says it can use a tab', hello?.topics === true, hello)
  await Bun.sleep(200) // the state line

  await bot.api.sendMessage(111, 'hi')
  const m = calls.filter(c => c.method === 'sendMessage').at(-1)
  check('private message goes to the tab', m?.body.message_thread_id === 77, m?.body)
  check('no tag, no reply button', m?.body.text === 'hi' && !m?.body.reply_markup, m?.body)

  await bot.api.sendChatAction(111, 'typing')
  check('typing shows in the tab', calls.filter(c => c.method === 'sendChatAction').at(-1)?.body.message_thread_id === 77)

  await bot.api.sendMessage(-100123, 'group')
  check('group message untouched', calls.filter(c => c.method === 'sendMessage').at(-1)?.body.message_thread_id === undefined)

  await bot.api.sendMessage(111, 'elsewhere', { message_thread_id: 5 })
  check('explicit thread kept', calls.filter(c => c.method === 'sendMessage').at(-1)?.body.message_thread_id === 5)
} finally {
  api.stop(true)
  relaySock.close()
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
