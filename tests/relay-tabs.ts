// E2E test for tabs (TELEGRAM_TOPICS=1): a topic per session, typing in a tab reaches that session,
// the relay answers in the tab it was asked in, a fork keeps the tab, /close removes it, a session
// that goes to sleep keeps it (marked 💤), a message there resumes it, /close there drops it. Older sessions (no `topics` in hello) get no tab.
// A mock Bot API and fake sessions on relay.sock, in a temporary state dir (never touches a real bot).
// Takes about 25 s (one 15 s grace period, set via TELEGRAM_RELAY_GRACE_MS). Usage: bun run tests/relay-tabs.ts "$PWD/relay.ts"
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { createConnection } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

const RELAY = process.argv[2]
const VERSION = createHash('sha256').update(readFileSync(RELAY)).digest('hex').slice(0, 12)
const dir = mkdtempSync(join(tmpdir(), 'tabs-'))
writeFileSync(join(dir, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'] }))
const resumed = join(dir, 'resumed')
const resumeCmd = join(dir, 'resume.sh')
writeFileSync(resumeCmd, `#!/bin/sh\necho "$1" >> ${resumed}\n`)
chmodSync(resumeCmd, 0o755)

const calls: { method: string, body: any }[] = []
const queue: any[] = []
let nextId = 5000, updId = 1, nextTopic = 100
const deleted = new Set<number>() // tabs the owner deleted in the app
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
    if (method === 'editForumTopic' && deleted.has(Number(body.message_thread_id))) {
      return Response.json({ ok: false, error_code: 400, description: 'Bad Request: TOPIC_ID_INVALID' })
    }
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
  TELEGRAM_CLOSE_CMD: '/bin/true', TELEGRAM_RESUME_CMD: resumeCmd, TELEGRAM_TOPICS: '1', TELEGRAM_SESSION_DOTS: '0', TELEGRAM_RELAY_GRACE_MS: '15000',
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
  await Bun.sleep(300)
  check('tab mode turned on, with the sidebar', of('setMySettings').some(c => c.body.has_topics_enabled === true && c.body.has_topic_sidebar === true && c.body.allows_users_to_create_topics === false), of('setMySettings'))

  // 1. Each session that can use one gets a tab; an older one doesn't.
  const a = await connect('aaaa')
  const b = await connect('bbbb')
  const old = await connect('cccc', false)
  await wait(() => a.topic > 0 && b.topic > 0)
  check('A and B got a tab', a.topic > 0 && b.topic > 0 && a.topic !== b.topic, { a: a.topic, b: b.topic })
  check('older session: no tab', old.topic === 0 && of('createForumTopic').length === 2, of('createForumTopic'))
  check('tab named after the session', of('createForumTopic').some(c => c.body.name === '1') && of('createForumTopic').some(c => c.body.name === '2'), of('createForumTopic'))
  check('tabs saved', topicsFile().aaaa === a.topic && topicsFile().bbbb === b.topic, topicsFile())

  // 2. The active one is the newest (old, 3); typing in A's tab reaches A only.
  say('hello A', a.topic)
  await wait(() => a.got.includes('hello A'))
  check('message in A\'s tab reaches A', a.got.includes('hello A') && !b.got.includes('hello A') && !old.got.includes('hello A'), { a: a.got, b: b.got, old: old.got })
  say('no tab: to the active one')
  await wait(() => a.got.length > 1 || b.got.length > 0 || old.got.length > 0)
  check('message in the general chat goes to the session last talked to (A)', a.got.includes('no tab: to the active one'), { a: a.got, old: old.got })

  // 3. The relay answers in the tab it was asked in.
  say('/sessions', b.topic)
  await wait(() => of('sendMessage').some(c => String(c.body.text).includes('● = active')), 12000)
  const list = of('sendMessage').find(c => String(c.body.text).includes('● = active'))
  check('/sessions in B\'s tab answered there', list?.body.message_thread_id === b.topic, list?.body)
  const btn = (list?.body.reply_markup?.inline_keyboard ?? []).flat().find((x: any) => x.url)
  check('list buttons open the tabs', !!btn && /^https:\/\/t\.me\/test_bot\/\d+$/.test(btn.url), list?.body.reply_markup)

  // 3b. An auto-mode denial (from the hook, not from an update) lands in the session's tab.
  const ovr = (sessionId: string) => {
    const s = createConnection(join(dir, 'relay.sock'))
    s.on('connect', () => s.end(JSON.stringify({ t: 'ovr-ask', session_id: sessionId, tool_name: 'Bash', tool_input: { command: `ls ${sessionId}` }, reason: 'test', cwd: dir }) + '\n'))
  }
  ovr('aaaa'); ovr('cccc')
  const denied = (id: string) => of('sendMessage').find(c => String(c.body.text).includes(`ls ${id}`))
  await wait(() => !!denied('aaaa') && !!denied('cccc'))
  check('denial in A\'s tab, without a label', denied('aaaa')?.body.message_thread_id === a.topic && String(denied('aaaa')?.body.text).startsWith('🛑'), denied('aaaa')?.body)
  check('denial for a session without a tab: general chat, labelled', denied('cccc')?.body.message_thread_id == null && String(denied('cccc')?.body.text).startsWith('['), denied('cccc')?.body)

  // 4. A fork (/model …) keeps the tab under its new conversation id.
  writeFileSync(join(dir, 'relay-handover'), JSON.stringify({ from: a.pid }))
  const a2 = await connect('aaaa-fork')
  await wait(() => a2.topic > 0)
  check('fork has A\'s tab', a2.topic === a.topic && of('createForumTopic').length === 2, { a2: a2.topic, made: of('createForumTopic').length })
  check('tab moved to the new id', topicsFile()['aaaa-fork'] === a.topic && !topicsFile().aaaa, topicsFile())
  a.sock.destroy()
  await Bun.sleep(500)
  check('replaced session does not remove the tab', of('deleteForumTopic').length === 0, of('deleteForumTopic'))
  say('after the fork', a.topic)
  await wait(() => a2.got.includes('after the fork'))
  check('tab now reaches the fork', a2.got.includes('after the fork'), a2.got)

  // 5. /close removes the tab.
  queue.push({ callback_query: { id: 'c1', from, chat_instance: 'x', data: `relay:close:${b.pid}`, message: { message_id: 4000, date: 0, chat, from: bot, text: 'Close?' } } })
  await wait(() => of('answerCallbackQuery').some(c => c.body.callback_query_id === 'c1'))
  b.sock.destroy()
  await wait(() => of('deleteForumTopic').length > 0)
  check('closed session\'s tab removed', of('deleteForumTopic').some(c => c.body.message_thread_id === b.topic), of('deleteForumTopic'))
  check('and forgotten', !topicsFile().bbbb, topicsFile())

  // 6. Gone without /close: asleep, the tab stays (renamed 💤); a message there resumes it and is handed over.
  const t = a2.topic
  a2.sock.destroy()
  await wait(() => !!sleepFile()['aaaa-fork'], 20000)
  check('sleeper keeps its tab', sleepFile()['aaaa-fork']?.topic === t, sleepFile())
  await wait(() => of('editForumTopic').some(c => String(c.body.name).startsWith('💤')))
  check('tab marked 💤', of('editForumTopic').some(c => c.body.message_thread_id === t && String(c.body.name).startsWith('💤')), of('editForumTopic'))
  check('tab not removed', !of('deleteForumTopic').some(c => c.body.message_thread_id === t))
  say('/name x', t)
  await wait(() => of('sendMessage').some(c => String(c.body.text).includes('is asleep')))
  const asleep = of('sendMessage').find(c => String(c.body.text).includes('is asleep'))
  check('a command in an asleep tab still offers resume, in that tab', asleep?.body.message_thread_id === t && asleep?.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === 'relay:wake:aaaa-fork', asleep?.body)
  check('command did not resume', !existsSync(resumed))
  say('are you there?', t)
  await wait(() => existsSync(resumed))
  check('message in an asleep tab resumes it', existsSync(resumed) && readFileSync(resumed, 'utf8').trim() === 'aaaa-fork', existsSync(resumed) && readFileSync(resumed, 'utf8'))
  await wait(() => of('sendMessage').some(c => String(c.body.text).startsWith('▶ Resuming')))
  const going = of('sendMessage').find(c => String(c.body.text).startsWith('▶ Resuming'))
  check('told in that tab, no button', going?.body.message_thread_id === t && !going?.body.reply_markup, going?.body)
  check('off the 💤 list', !sleepFile()['aaaa-fork'], sleepFile())
  say('and this too', t)
  await Bun.sleep(300)
  check('nothing delivered elsewhere', !old.got.includes('are you there?') && !old.got.includes('and this too'), old.got)
  const woke = await connect('aaaa-woke')
  await wait(() => woke.got.length >= 2)
  check('resumed session gets both messages, in order', woke.got.join('|') === 'are you there?|and this too', woke.got)
  check('and keeps the tab', woke.topic === t && topicsFile()['aaaa-woke'] === t, { topic: woke.topic, file: topicsFile() })
  check('resumed once', readFileSync(resumed, 'utf8').trim().split('\n').length === 1, readFileSync(resumed, 'utf8'))

  // 6b. /close in an asleep tab: off the list and the tab removed at once, no resume.
  writeFileSync(join(dir, 'relay-sleeping.json'), JSON.stringify({ zzzz: { name: 'zz', title: '9·zz', at: Date.now(), topic: 777 } }))
  say('/close', 777)
  await wait(() => of('deleteForumTopic').some(c => c.body.message_thread_id === 777))
  check('/close in asleep tab removes the tab', of('deleteForumTopic').some(c => c.body.message_thread_id === 777), of('deleteForumTopic'))
  check('and drops it from the list', !sleepFile().zzzz, sleepFile())
  check('without resuming it', !readFileSync(resumed, 'utf8').includes('zzzz'))
  await wait(() => of('sendMessage').some(c => String(c.body.text).includes('9·zz closed')))
  const shut = of('sendMessage').find(c => String(c.body.text).includes('9·zz closed'))
  check('told in the general chat', !!shut && shut.body.message_thread_id == null, shut?.body)

  // 6c. Off the 💤 list (a week later) but its tab still there: a message in it still resumes the
  // tab's newest conversation, not the "which session" picker. Telegram sends a message in a tab
  // as a reply to the tab's first message, which the bot sent.
  writeFileSync(join(dir, 'relay-topics.json'), JSON.stringify({ ...topicsFile(), 'ffff-old': 800, 'ffff-new': 800 }))
  const inTab = (text: string) => queue.push({ message: {
    message_id: mid++, date: 0, chat, from, text, message_thread_id: 800, is_topic_message: true,
    reply_to_message: { message_id: 800, date: 0, chat, from: bot, forum_topic_created: { name: '💤 8·ff', icon_color: 0 } },
    ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}),
  } })
  const sent = () => of('sendMessage').length
  const before = sent()
  inTab('/name ff')
  await wait(() => of('sendMessage').slice(before).some(c => String(c.body.text).includes('is asleep')))
  const asleep2 = of('sendMessage').slice(before).find(c => String(c.body.text).includes('is asleep'))
  check('expired sleeper: a command offers resume', asleep2?.body.message_thread_id === 800 && asleep2?.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === 'relay:wake:ffff-new', asleep2?.body)
  inTab('still there?')
  await wait(() => readFileSync(resumed, 'utf8').includes('ffff'))
  check('expired sleeper: a message resumes the newest conversation of the tab', readFileSync(resumed, 'utf8').trim().split('\n').at(-1) === 'ffff-new', readFileSync(resumed, 'utf8'))
  queue.push({ callback_query: { id: 'w2', from, chat_instance: 'x', data: 'relay:wake:ffff-new', message: { message_id: 4100, date: 0, chat, from: bot, text: 'asleep' } } })
  await wait(() => of('answerCallbackQuery').some(c => c.body.callback_query_id === 'w2'))
  check('the resume button after that does not resume it twice', readFileSync(resumed, 'utf8').trim().split('\n').filter(x => x.startsWith('ffff')).length === 1, readFileSync(resumed, 'utf8'))
  await Bun.sleep(300)
  check('no picker for a message in a tab', !of('sendMessage').slice(before).some(c => /Which session/.test(String(c.body.text))), of('sendMessage').slice(before).map(c => c.body.text))
  check('nothing delivered to an open session', !old.got.includes('still there?') && !woke.got.includes('still there?'), { old: old.got, woke: woke.got })
  const fwoke = await connect('ffff-woke')
  await wait(() => fwoke.got.length >= 1)
  check('resumed session gets the message, in its tab', fwoke.got.join('|') === 'still there?' && fwoke.topic === 800, { got: fwoke.got, topic: fwoke.topic })

  // 7. A tab the owner deleted (seen when renaming it) closes its session, and gets no new tab.
  const d = await connect('dddd')
  await wait(() => d.topic > 0)
  deleted.add(d.topic)
  const made = of('createForumTopic').length
  say('/name gone', d.topic)
  await wait(() => of('sendMessage').some(c => String(c.body.text).includes('You deleted the tab')))
  const bye = of('sendMessage').find(c => String(c.body.text).includes('You deleted the tab'))
  check('deleted tab: told in the general chat', !!bye && bye.body.message_thread_id == null, bye?.body)
  check('deleted tab forgotten', !topicsFile().dddd, topicsFile())
  await Bun.sleep(1000)
  check('no new tab for the closing session', of('createForumTopic').length === made, of('createForumTopic').slice(made))

  // 8. Resumed with a tab that was deleted while it was away: a new tab, not closed.
  writeFileSync(join(dir, 'relay-topics.json'), JSON.stringify({ ...topicsFile(), eeee: 900 }))
  deleted.add(900)
  const byes = of('sendMessage').filter(c => String(c.body.text).includes('You deleted the tab')).length
  const e = await connect('eeee')
  await wait(() => e.topic > 0 && e.topic !== 900)
  check('stale tab replaced by a new one', e.topic > 0 && e.topic !== 900 && topicsFile().eeee === e.topic, { topic: e.topic, file: topicsFile() })
  check('and the session is not closed', of('sendMessage').filter(c => String(c.body.text).includes('You deleted the tab')).length === byes, of('sendMessage').map(c => c.body.text).slice(-3))
} finally {
  relay.kill(); procs.forEach(p => p.kill()); server.stop(true)
  console.log(failed ? `${failed} FAILED` : 'ALL PASS')
  process.exit(failed ? 1 : 0)
}
