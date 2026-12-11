import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { validLiffId } from '../src/line-messages.ts'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

const secrets = {
  LINE_CHANNEL_SECRET: 'line-secret-test',
  LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token-test',
  LINE_ALLOWED_USER_IDS: 'U1',
  LINE_ALLOWED_GROUP_IDS: 'G1',
  MCP_REPLY_TOKEN: 'MCP_REPLY_TOKEN-test',
  LIFF_ID: '1234567890-AbCdEfGh',
  LIFF_CHANNEL_ID: '1234567890',
}

type LineCall = { url: string; method: string; body: Record<string, unknown> }

// ID tokens the fake verify endpoint accepts: token -> LINE user ID.
const idTokens: Record<string, string> = {
  'owner-token': 'U1',
  'family-token': 'U3',
  'stranger-token': 'U9',
}

function lineOutbound(calls: LineCall[]) {
  return async (request: Request) => {
    const url = new URL(request.url)
    if (url.hostname !== 'api.line.me' && url.hostname !== 'api-data.line.me') {
      return new Response(null, { status: 503 })
    }
    if (url.pathname === '/oauth2/v2.1/verify') {
      const form = new URLSearchParams(await request.text())
      const sub = idTokens[form.get('id_token') ?? '']
      if (!sub || form.get('client_id') !== secrets.LIFF_CHANNEL_ID) {
        return Response.json({ error: 'invalid_request' }, { status: 400 })
      }
      const names: Record<string, string> = { U1: 'おとうさん', U3: 'かぞく' }
      return Response.json({ sub, name: names[sub] ?? '他人' })
    }
    if (url.pathname === '/v2/bot/richmenu/list') {
      return Response.json({ richmenus: [] })
    }
    const text = await request.text()
    let body: Record<string, unknown> = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = { rawBytes: text.length }
    }
    calls.push({ url: url.pathname, method: request.method, body })
    if (url.pathname === '/v2/bot/richmenu' && request.method === 'POST') {
      return Response.json({ richMenuId: 'menu-1' })
    }
    return Response.json({})
  }
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` })

test('validLiffId accepts LIFF IDs and rejects anything else', () => {
  assert.equal(validLiffId('1234567890-AbCdEfGh'), '1234567890-AbCdEfGh')
  assert.equal(validLiffId(' 1234567890-AbCdEfGh '), '1234567890-AbCdEfGh')
  assert.equal(validLiffId(undefined), undefined)
  assert.equal(validLiffId(''), undefined)
  assert.equal(validLiffId('";alert(1);//'), undefined)
  assert.equal(validLiffId('https://example.com'), undefined)
})

test('LIFF page renders and the shopping API is allowlist-only', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())

  const page = await fetch(new URL('/liff/', worker.url))
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /家族買い物リスト/)
  assert.match(html, /static\.line-scdn\.net\/liff\/edge\/2\/sdk\.js/)
  assert.match(html, /1234567890-AbCdEfGh/)

  // No token and a non-allowlisted user are both refused.
  assert.equal((await fetch(new URL('/liff/api/items', worker.url))).status, 403)
  assert.equal(
    (await fetch(new URL('/liff/api/items', worker.url), { headers: auth('stranger-token') }))
      .status,
    403,
  )
  assert.equal(
    (await fetch(new URL('/liff/api/items', worker.url), { headers: auth('bogus') })).status,
    403,
  )

  // Owner: add, list, check, clear-checked, delete.
  const added = await fetch(new URL('/liff/api/items', worker.url), {
    method: 'POST',
    headers: { ...auth('owner-token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '牛乳' }),
  })
  assert.equal(added.status, 201)
  const { item } = (await added.json()) as { item: { id: string; addedByName: string } }
  assert.equal(item.addedByName, 'おとうさん')

  const empty = await fetch(new URL('/liff/api/items', worker.url), {
    method: 'POST',
    headers: { ...auth('owner-token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '  ' }),
  })
  assert.equal(empty.status, 400)

  const listed = await fetch(new URL('/liff/api/items', worker.url), {
    headers: auth('owner-token'),
  })
  const listBody = (await listed.json()) as {
    items: { id: string; name: string; checked: number }[]
    user: { displayName: string }
  }
  assert.equal(listBody.items.length, 1)
  assert.equal(listBody.items[0].name, '牛乳')
  assert.equal(listBody.user.displayName, 'おとうさん')

  const checked = await fetch(new URL(`/liff/api/items/${item.id}`, worker.url), {
    method: 'PATCH',
    headers: { ...auth('owner-token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ checked: true }),
  })
  assert.equal(checked.status, 200)
  assert.equal(((await checked.json()) as { item: { checked: number } }).item.checked, 1)

  const cleared = await fetch(new URL('/liff/api/items/clear-checked', worker.url), {
    method: 'POST',
    headers: auth('owner-token'),
  })
  assert.equal(((await cleared.json()) as { cleared: number }).cleared, 1)

  const missing = await fetch(new URL(`/liff/api/items/${item.id}`, worker.url), {
    method: 'DELETE',
    headers: auth('owner-token'),
  })
  assert.equal(missing.status, 404)
})

test('LIFF API fails closed before the channel is configured', async (t) => {
  const calls: LineCall[] = []
  const { LIFF_ID: _id, LIFF_CHANNEL_ID: _channel, ...withoutLiff } = secrets
  const worker = await startConfiguredWorker(lineOutbound(calls), withoutLiff)
  t.after(() => worker.close())

  // The page still renders (so the endpoint URL can be registered),
  // but the API refuses everyone.
  const page = await fetch(new URL('/liff/', worker.url))
  assert.equal(page.status, 200)
  assert.match(await page.text(), /準備中/)
  const api = await fetch(new URL('/liff/api/items', worker.url), {
    headers: auth('owner-token'),
  })
  assert.equal(api.status, 403)
  for (const path of ['/liff/api/memos', '/liff/api/events']) {
    const closed = await fetch(new URL(path, worker.url), { headers: auth('owner-token') })
    assert.equal(closed.status, 403)
  }
})

test('rich menu shopping area opens the LIFF app when LIFF_ID is set', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  const setup = await admin.callTool({ name: 'setup_line_rich_menu', arguments: {} })
  assert.equal(setup.isError, undefined)
  const body = setup.structuredContent as { shoppingListAction: string }
  assert.equal(body.shoppingListAction, 'liff')
  const created = calls.find((call) => call.url === '/v2/bot/richmenu' && call.method === 'POST')
  const areas = created?.body.areas as { action: Record<string, unknown> }[]
  assert.deepEqual(areas[0].action, {
    type: 'uri',
    label: '買い物リスト',
    uri: 'https://liff.line.me/1234567890-AbCdEfGh',
  })
  assert.equal(areas[1].action.type, 'message')
})

function postLine(url: URL, events: unknown[]) {
  const body = JSON.stringify({ events })
  const digest = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
  return fetch(new URL('/v1/hooks/line', url), {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json', 'X-Line-Signature': digest },
  })
}

function shoppingTextEvent(
  key: string,
  text: string,
  source: Record<string, unknown> = { type: 'user', userId: 'U1' },
) {
  return {
    type: 'message',
    webhookEventId: key,
    timestamp: Date.now(),
    replyToken: `token-${key}`,
    source,
    message: { id: `m-${key}`, type: 'text', text },
  }
}

function replyTexts(calls: LineCall[]): string[] {
  return calls
    .filter((call) => call.url === '/v2/bot/message/reply')
    .map((call) => (call.body.messages as { text: string }[])[0].text)
}

test('shopping list is answered in the talk by text and postback, never forwarded', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())

  // Empty list first.
  assert.equal((await postLine(worker.url, [shoppingTextEvent('S1', '買い物リスト')])).status, 200)
  assert.match(replyTexts(calls)[0], /買い物リストは空です/)
  assert.match(replyTexts(calls)[0], /https:\/\/liff\.line\.me\/1234567890-AbCdEfGh/)

  // Seed two items through the LIFF API and check one off.
  const add = async (name: string) => {
    const response = await fetch(new URL('/liff/api/items', worker.url), {
      method: 'POST',
      headers: { ...auth('owner-token'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    assert.equal(response.status, 201)
    return ((await response.json()) as { item: { id: string } }).item.id
  }
  await add('牛乳')
  const eggId = await add('卵')
  const check = await fetch(new URL(`/liff/api/items/${eggId}`, worker.url), {
    method: 'PATCH',
    headers: { ...auth('owner-token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ checked: true }),
  })
  assert.equal(check.status, 200)

  // /list in the 1:1 talk: unchecked with the adder's name, checked as a count.
  assert.equal((await postLine(worker.url, [shoppingTextEvent('S2', '/list')])).status, 200)
  const listReply = replyTexts(calls)[1]
  assert.match(listReply, /買い物リスト（未購入 1件）/)
  assert.match(listReply, /・牛乳（おとうさん）/)
  assert.doesNotMatch(listReply, /・卵/)
  assert.match(listReply, /購入済み: 1件/)

  // Card button postback in the allowed group answers the same way.
  const postback = {
    type: 'postback',
    webhookEventId: 'S3',
    timestamp: Date.now(),
    replyToken: 'token-S3',
    source: { type: 'group', groupId: 'G1', userId: 'U1' },
    postback: { data: 'shopping-list:show' },
  }
  assert.equal((await postLine(worker.url, [postback])).status, 200)
  assert.match(replyTexts(calls)[2], /・牛乳（おとうさん）/)

  // A family member whose first group message is 「買い物リスト」 is
  // auto-approved and answered, and can then use the LIFF API.
  const family = shoppingTextEvent('S4', '買い物リスト', {
    type: 'group',
    groupId: 'G1',
    userId: 'U3',
  })
  assert.equal((await postLine(worker.url, [family])).status, 200)
  assert.match(replyTexts(calls)[3], /・牛乳（おとうさん）/)
  const familyList = await fetch(new URL('/liff/api/items', worker.url), {
    headers: auth('family-token'),
  })
  assert.equal(familyList.status, 200)

  // A stranger in the 1:1 talk gets nothing.
  const stranger = shoppingTextEvent('S5', '買い物リスト', { type: 'user', userId: 'U9' })
  assert.equal((await postLine(worker.url, [stranger])).status, 200)
  assert.equal(replyTexts(calls).length, 4)

  // None of these reached Muse.
  assert.equal((await worker.storedEvents()).length, 0)
})

test('family memos and events: CRUD, author-or-owner delete, allowlist-only', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const json = (token: string) => ({ ...auth(token), 'Content-Type': 'application/json' })

  // The page now carries all three tabs.
  const page = await fetch(new URL('/liff/', worker.url))
  const html = await page.text()
  assert.match(html, /家族メモ/)
  assert.match(html, /家族の予定/)
  assert.match(html, /data-tab="memos"/)
  assert.match(html, /data-tab="events"/)

  // Strangers and missing tokens are refused on the new APIs too.
  for (const path of ['/liff/api/memos', '/liff/api/events']) {
    assert.equal((await fetch(new URL(path, worker.url))).status, 403)
    assert.equal(
      (await fetch(new URL(path, worker.url), { headers: auth('stranger-token') })).status,
      403,
    )
  }

  // Family member U3 is auto-approved by speaking in the allowed group.
  const familyHello = shoppingTextEvent('F1', '買い物リスト', {
    type: 'group',
    groupId: 'G1',
    userId: 'U3',
  })
  assert.equal((await postLine(worker.url, [familyHello])).status, 200)

  // Memos: family posts, owner posts, newest first, author names kept.
  const familyMemo = await fetch(new URL('/liff/api/memos', worker.url), {
    method: 'POST',
    headers: json('family-token'),
    body: JSON.stringify({ text: '今日は19時ごろ帰ります' }),
  })
  assert.equal(familyMemo.status, 201)
  const familyMemoBody = (await familyMemo.json()) as {
    memo: { id: string; authorId: string; authorName: string }
  }
  assert.equal(familyMemoBody.memo.authorId, 'U3')
  assert.equal(familyMemoBody.memo.authorName, 'かぞく')

  const ownerMemo = await fetch(new URL('/liff/api/memos', worker.url), {
    method: 'POST',
    headers: json('owner-token'),
    body: JSON.stringify({ text: '了解！' }),
  })
  assert.equal(ownerMemo.status, 201)
  const ownerMemoId = ((await ownerMemo.json()) as { memo: { id: string } }).memo.id

  const memoList = await fetch(new URL('/liff/api/memos', worker.url), {
    headers: auth('family-token'),
  })
  const memoListBody = (await memoList.json()) as {
    memos: { id: string; text: string }[]
    user: { userId: string; isOwner: boolean }
  }
  assert.deepEqual(
    memoListBody.memos.map((memo) => memo.text),
    ['了解！', '今日は19時ごろ帰ります'],
  )
  assert.equal(memoListBody.user.userId, 'U3')
  assert.equal(memoListBody.user.isOwner, false)

  // Validation: empty and over-long memos are refused.
  for (const text of ['  ', 'あ'.repeat(501)]) {
    const invalid = await fetch(new URL('/liff/api/memos', worker.url), {
      method: 'POST',
      headers: json('owner-token'),
      body: JSON.stringify({ text }),
    })
    assert.equal(invalid.status, 400)
  }

  // Family cannot delete the owner's memo; the owner can delete anyone's.
  const forbiddenMemo = await fetch(new URL(`/liff/api/memos/${ownerMemoId}`, worker.url), {
    method: 'DELETE',
    headers: auth('family-token'),
  })
  assert.equal(forbiddenMemo.status, 403)
  const ownerDeletesFamily = await fetch(
    new URL(`/liff/api/memos/${familyMemoBody.memo.id}`, worker.url),
    { method: 'DELETE', headers: auth('owner-token') },
  )
  assert.equal(ownerDeletesFamily.status, 200)
  const ownerDeletesOwn = await fetch(new URL(`/liff/api/memos/${ownerMemoId}`, worker.url), {
    method: 'DELETE',
    headers: auth('owner-token'),
  })
  assert.equal(ownerDeletesOwn.status, 200)
  const missingMemo = await fetch(new URL(`/liff/api/memos/${ownerMemoId}`, worker.url), {
    method: 'DELETE',
    headers: auth('owner-token'),
  })
  assert.equal(missingMemo.status, 404)

  // Events: date order, note optional, validation, delete permission.
  const addEvent = async (token: string, body: Record<string, unknown>) =>
    fetch(new URL('/liff/api/events', worker.url), {
      method: 'POST',
      headers: json(token),
      body: JSON.stringify(body),
    })
  const later = await addEvent('family-token', {
    date: '2027-01-03',
    title: '初詣',
    note: '午前中に出発',
  })
  assert.equal(later.status, 201)
  const laterId = ((await later.json()) as { event: { id: string } }).event.id
  const sooner = await addEvent('owner-token', { date: '2026-12-25', title: '家族で外食' })
  assert.equal(sooner.status, 201)
  const soonerBody = (await sooner.json()) as { event: { id: string; note: string | null } }
  assert.equal(soonerBody.event.note, null)

  const eventList = await fetch(new URL('/liff/api/events', worker.url), {
    headers: auth('owner-token'),
  })
  const eventListBody = (await eventList.json()) as {
    events: { title: string; authorName: string }[]
    user: { isOwner: boolean }
  }
  assert.deepEqual(
    eventListBody.events.map((event) => event.title),
    ['家族で外食', '初詣'],
  )
  assert.equal(eventListBody.events[1].authorName, 'かぞく')
  assert.equal(eventListBody.user.isOwner, true)

  for (const body of [
    { date: '2026-02-30', title: '存在しない日' },
    { date: '12/25', title: '形式違い' },
    { date: '2026-12-25', title: '  ' },
    { date: '2026-12-25', title: 'あ'.repeat(101) },
    { date: '2026-12-25', title: 'メモ長すぎ', note: 'あ'.repeat(501) },
  ]) {
    assert.equal((await addEvent('owner-token', body)).status, 400)
  }

  // Family cannot delete the owner's event, but can delete their own.
  const forbiddenEvent = await fetch(new URL(`/liff/api/events/${soonerBody.event.id}`, worker.url), {
    method: 'DELETE',
    headers: auth('family-token'),
  })
  assert.equal(forbiddenEvent.status, 403)
  const familyDeletesOwn = await fetch(new URL(`/liff/api/events/${laterId}`, worker.url), {
    method: 'DELETE',
    headers: auth('family-token'),
  })
  assert.equal(familyDeletesOwn.status, 200)
})
