import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { cardMessages, composeLineMessages, splitLineText } from '../src/line-messages.ts'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

const secrets = {
  LINE_CHANNEL_SECRET: 'line-secret-test',
  LINE_CHANNEL_ACCESS_TOKEN: 'line-access-test',
  LINE_ALLOWED_USER_IDS: 'U1',
  LINE_ALLOWED_GROUP_IDS: 'G1',
  MCP_REPLY_TOKEN: 'MCP_REPLY_TOKEN-test',
}

type LineCall = { url: string; method: string; body: Record<string, unknown> }

function lineOutbound(calls: LineCall[], overrides: Record<string, () => Response> = {}) {
  return async (request: Request) => {
    const url = new URL(request.url)
    if (url.hostname === 'api.line.me' || url.hostname === 'api-data.line.me') {
      const override = overrides[url.pathname]
      if (override) return override()
      if (url.pathname.endsWith('/content') && request.method === 'GET') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), {
          headers: { 'Content-Type': 'image/jpeg' },
        })
      }
      if (url.pathname.includes('/member/')) {
        return Response.json({ displayName: 'たろう', userId: 'U1' })
      }
      if (url.pathname.endsWith('/members/count')) {
        return Response.json({ count: 4 })
      }
      if (url.pathname === '/v2/bot/message/quota/consumption') {
        return Response.json({ totalUsage: 0 })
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
    return new Response(null, { status: 503 })
  }
}

function lineHeaders(body: string) {
  const digest = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
  return { 'X-Line-Signature': digest }
}

function postLine(url: URL, events: unknown[]) {
  const body = JSON.stringify({ events })
  return fetch(new URL('/v1/hooks/line', url), {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json', ...lineHeaders(body) },
  })
}

function textEvent(
  key: string,
  text: string,
  source: Record<string, unknown> = { type: 'user', userId: 'U1' },
  extra: Record<string, unknown> = {},
) {
  return {
    type: 'message',
    webhookEventId: key,
    timestamp: Date.now(),
    replyToken: `token-${key}`,
    source,
    message: { id: `m-${key}`, type: 'text', text },
    ...extra,
  }
}

test('line message composition splits, renders line-ui, and survives bad blocks', () => {
  const long = 'あ'.repeat(12000)
  const bubbles = splitLineText(long)
  assert.equal(bubbles.length, 3)
  assert.ok(bubbles.every((bubble) => bubble.length <= 5000))

  const rich = composeLineMessages(
    '候補です\n```line-ui\n{"type":"cards","cards":[{"title":"A","buttons":[{"label":"選ぶ","text":"Aを選ぶ"}]}],"quickReplies":["やめる"]}\n```',
  )
  assert.equal(rich.messages.length, 2)
  assert.equal(rich.messages[0].type, 'text')
  assert.equal(rich.messages[1].type, 'flex')
  assert.ok(rich.messages[1].quickReply)

  const broken = composeLineMessages('```line-ui\n{not json}\n```')
  assert.equal(broken.messages.length, 1)
  assert.match(String(broken.messages[0].text), /not json/)

  // Card buttons: data becomes a silent postback action, url wins over it.
  const cards = cardMessages([
    {
      title: '買い物リストの使い方',
      buttons: [
        { label: 'リストを見る', data: 'shopping-list:show' },
        { label: 'アプリを開く', url: 'https://liff.line.me/1234567890-AbCdEfGh' },
      ],
    },
  ])
  const footer = (cards[0].contents as { footer: { contents: { action: Record<string, unknown> }[] } })
    .footer
  assert.deepEqual(footer.contents[0].action, {
    type: 'postback',
    label: 'リストを見る',
    data: 'shopping-list:show',
  })
  assert.equal(footer.contents[1].action.type, 'uri')
})

test('1:1 message starts loading and a fast reply uses the free Reply API', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  assert.equal((await postLine(worker.url, [textEvent('K1', 'こんにちは')])).status, 200)
  assert.deepEqual(calls.map((call) => call.url), ['/v2/bot/chat/loading/start'])
  assert.equal(calls[0].body.chatId, 'U1')

  const rows = await worker.storedEvents()
  assert.equal(rows.length, 1)
  assert.doesNotMatch(rows[0].text, /token-K1/)

  const reply = await connect(new URL('/mcp', worker.url), 'MCP_REPLY_TOKEN-test')
  t.after(() => reply.close())
  assert.deepEqual((await reply.listTools()).tools.map((tool) => tool.name), ['reply_to_line'])
  const id = await fixtureDeliveryId(worker, 'K1')
  const outcome = await reply.callTool({
    name: 'reply_to_line',
    arguments: { id, text: 'やあ', quickReplies: ['ありがとう'] },
  })
  assert.equal(outcome.isError, undefined)
  assert.equal((outcome.structuredContent as { via: string }).via, 'reply')
  assert.equal((outcome.structuredContent as { monthCount: number }).monthCount, 0)
  const replyCall = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(replyCall)
  assert.equal(replyCall.body.replyToken, 'token-K1')
  const messages = replyCall.body.messages as Record<string, unknown>[]
  assert.equal(messages[0].text, 'やあ')
  assert.ok(messages[0].quickReply)
})

test('stale reply token falls back to Push charged per recipient', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const old = textEvent('K2', '古いメッセージ')
  old.timestamp = Date.now() - 120_000
  assert.equal((await postLine(worker.url, [old])).status, 200)

  const reply = await connect(new URL('/mcp', worker.url), 'MCP_REPLY_TOKEN-test')
  t.after(() => reply.close())
  const id = await fixtureDeliveryId(worker, 'K2')
  const outcome = await reply.callTool({
    name: 'reply_to_line',
    arguments: { id, text: 'あ'.repeat(6000) },
  })
  assert.equal((outcome.structuredContent as { via: string }).via, 'push')
  assert.equal((outcome.structuredContent as { monthCount: number }).monthCount, 1)
  const push = calls.find((call) => call.url === '/v2/bot/message/push')
  assert.ok(push)
  const messages = push.body.messages as Record<string, unknown>[]
  assert.equal(messages.length, 2)
  assert.equal(messages[1].text, 'あ'.repeat(1000))
})

test('group messages carry the sender display name', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const event = textEvent('K3', 'グループ投稿', { type: 'group', groupId: 'G1', userId: 'U1' })
  assert.equal((await postLine(worker.url, [event])).status, 200)
  const rows = await worker.storedEvents()
  assert.equal(JSON.parse(rows[0].text).senderName, 'たろう')
  // No loading animation in groups.
  assert.equal(calls.length, 0)
})

test('1:1 image is fetched and stored for delivery', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const event = {
    type: 'message',
    webhookEventId: 'K4',
    timestamp: Date.now(),
    replyToken: 'token-K4',
    source: { type: 'user', userId: 'U1' },
    message: { id: 'img1', type: 'image', contentProvider: { type: 'line' } },
  }
  assert.equal((await postLine(worker.url, [event])).status, 200)
  const rows = await worker.storedEvents()
  assert.equal(JSON.parse(rows[0].text).imageForwarded, true)
  const images = await worker.storedLineImages()
  assert.equal(images.length, 1)
  assert.equal(images[0].mimeType, 'image/jpeg')
})

test('owner commands answer via Reply and toggle group forwarding', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())

  // /help in 1:1 is answered, not forwarded.
  assert.equal((await postLine(worker.url, [textEvent('C1', '/help')])).status, 200)
  assert.equal((await worker.storedEvents()).length, 0)
  const help = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(help)
  assert.match(
    String((help.body.messages as Record<string, unknown>[])[0].text),
    /\/allow-group/,
  )

  // Unlisted group: normal post dropped, /allow-group works, then posts flow.
  const group = { type: 'group', groupId: 'G9', userId: 'U1' }
  assert.equal((await postLine(worker.url, [textEvent('C2', '通常投稿', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 0)
  assert.equal((await postLine(worker.url, [textEvent('C3', '/allow-group', group)])).status, 200)
  assert.equal((await postLine(worker.url, [textEvent('C4', '許可後の投稿', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 1)
  assert.equal((await postLine(worker.url, [textEvent('C5', '/disallow-group', group)])).status, 200)
  assert.equal((await postLine(worker.url, [textEvent('C6', '停止後の投稿', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 1)
})

test('mention-only mode is opt-in via environment', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), {
    ...secrets,
    LINE_GROUP_MENTION_ONLY: '1',
  })
  t.after(() => worker.close())
  const group = { type: 'group', groupId: 'G1', userId: 'U1' }
  assert.equal((await postLine(worker.url, [textEvent('M1', 'メンションなし', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 0)
  const mentioned = textEvent('M2', '@Muse メンションあり', group)
  ;(mentioned.message as Record<string, unknown>).mention = {
    mentionees: [{ index: 0, length: 5, userId: 'Ubot', isSelf: true }],
  }
  assert.equal((await postLine(worker.url, [mentioned])).status, 200)
  assert.equal((await worker.storedEvents()).length, 1)
})

test('proactive cards and location respect the destination toggle', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), {
    ...secrets,
    LINE_PROACTIVE_GROUP: '1',
  })
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  const cards = await admin.callTool({
    name: 'send_line_cards',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174001',
      destination: 'group',
      cards: [{ title: '候補A', text: '説明', buttons: [{ label: '選ぶ' }] }],
      quickReplies: ['やめる'],
    },
  })
  assert.equal(cards.isError, undefined)
  const push = calls.find((call) => call.url === '/v2/bot/message/push')
  assert.ok(push)
  assert.equal(push.body.to, 'G1')
  assert.equal((push.body.messages as Record<string, unknown>[])[0].type, 'flex')

  const location = await admin.callTool({
    name: 'send_line_location',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174002',
      destination: 'user',
      title: '駅',
      address: '住所',
      latitude: 35.68,
      longitude: 139.76,
    },
  })
  // 1:1 proactive toggle is off, so this refuses without any LINE call.
  assert.equal(location.isError, true)
  assert.equal(calls.filter((call) => call.url === '/v2/bot/message/push').length, 1)
})

test('proactive image sends full-size, is idempotent, and respects the toggle', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), {
    ...secrets,
    LINE_PROACTIVE_GROUP: '1',
  })
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  const image = await admin.callTool({
    name: 'send_line_image',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174020',
      destination: 'group',
      imageUrl: 'https://example.com/guide.jpg',
      previewUrl: 'https://example.com/guide-preview.jpg',
    },
  })
  assert.equal(image.isError, undefined)
  const pushes = () => calls.filter((call) => call.url === '/v2/bot/message/push')
  assert.equal(pushes().length, 1)
  assert.equal(pushes()[0].body.to, 'G1')
  assert.deepEqual((pushes()[0].body.messages as Record<string, unknown>[])[0], {
    type: 'image',
    originalContentUrl: 'https://example.com/guide.jpg',
    previewImageUrl: 'https://example.com/guide-preview.jpg',
  })

  // Same send ID again: already delivered, no second push.
  const again = await admin.callTool({
    name: 'send_line_image',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174020',
      destination: 'group',
      imageUrl: 'https://example.com/guide.jpg',
      previewUrl: 'https://example.com/guide-preview.jpg',
    },
  })
  assert.equal(again.isError, true)
  assert.equal(pushes().length, 1)

  // 1:1 proactive toggle is off: refuses without any LINE call.
  const userImage = await admin.callTool({
    name: 'send_line_image',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174021',
      destination: 'user',
      imageUrl: 'https://example.com/guide.jpg',
    },
  })
  assert.equal(userImage.isError, true)
  assert.equal(pushes().length, 1)

  // The reply role cannot see or call the image tool.
  const reply = await connect(new URL('/mcp', worker.url), 'MCP_REPLY_TOKEN-test')
  t.after(() => reply.close())
  assert.deepEqual((await reply.listTools()).tools.map((tool) => tool.name), ['reply_to_line'])
  const replyImage = await reply.callTool({
    name: 'send_line_image',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174022',
      destination: 'group',
      imageUrl: 'https://example.com/guide.jpg',
    },
  })
  assert.equal(replyImage.isError, true)
  assert.equal(pushes().length, 1)
})

test('/chat lists, switches, and routes later LINE messages', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  await worker.addFixtureChat('Second', 'second-chat')

  assert.equal((await postLine(worker.url, [textEvent('S1', '/chat')])).status, 200)
  const list = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(list)
  assert.match(
    String((list.body.messages as Record<string, unknown>[])[0].text),
    /Notifications/,
  )
  assert.equal((await postLine(worker.url, [textEvent('S2', '/chat Second')])).status, 200)
  assert.equal((await postLine(worker.url, [textEvent('S3', '切替後の投稿')])).status, 200)
  const rows = await worker.storedEvents()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sessionId, 'second-chat')
  assert.equal((await postLine(worker.url, [textEvent('S4', '/chat reset')])).status, 200)
  assert.equal((await postLine(worker.url, [textEvent('S5', '既定に戻した投稿')])).status, 200)
  const after = await worker.storedEvents()
  assert.equal(after[1].sessionId, 'same-chat')
})

test('group push charges the member count and quota guard uses measured usage', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(
    lineOutbound(calls, {
      '/v2/bot/message/quota/consumption': () => Response.json({ totalUsage: 179 }),
    }),
    { ...secrets, LINE_PROACTIVE_GROUP: '1' },
  )
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())
  // Measured usage 179 + group charge 4 exceeds the 180 cap.
  const blocked = await admin.callTool({
    name: 'send_line_message',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174010',
      destination: 'group',
      text: 'お知らせ',
    },
  })
  assert.equal(blocked.isError, true)
  assert.equal(calls.filter((call) => call.url === '/v2/bot/message/push').length, 0)

  // Image sends share the same cap.
  const blockedImage = await admin.callTool({
    name: 'send_line_image',
    arguments: {
      sendId: '123e4567-e89b-42d3-a456-426614174011',
      destination: 'group',
      imageUrl: 'https://example.com/guide.jpg',
    },
  })
  assert.equal(blockedImage.isError, true)
  assert.equal(calls.filter((call) => call.url === '/v2/bot/message/push').length, 0)

  const quota = await admin.callTool({ name: 'get_line_quota', arguments: {} })
  const quotaBody = quota.structuredContent as {
    measuredUsage: number
    effectiveCount: number
    groupRecipients: number
  }
  assert.equal(quotaBody.measuredUsage, 179)
  assert.equal(quotaBody.effectiveCount, 179)
  assert.equal(quotaBody.groupRecipients, 4)
})

test('quote reply and group mention ride the first text bubble', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const event = textEvent('Q1', '質問です', { type: 'group', groupId: 'G1', userId: 'U1' })
  ;(event.message as Record<string, unknown>).quoteToken = 'quote-Q1'
  assert.equal((await postLine(worker.url, [event])).status, 200)

  const reply = await connect(new URL('/mcp', worker.url), 'MCP_REPLY_TOKEN-test')
  t.after(() => reply.close())
  const id = await fixtureDeliveryId(worker, 'Q1')
  const outcome = await reply.callTool({
    name: 'reply_to_line',
    arguments: { id, text: '答えは {これ} です', mention: true },
  })
  assert.equal(outcome.isError, undefined)
  const replyCall = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(replyCall)
  const messages = replyCall.body.messages as Record<string, unknown>[]
  assert.equal(messages[0].type, 'textV2')
  assert.equal(messages[0].quoteToken, 'quote-Q1')
  assert.match(String(messages[0].text), /^\{sender\}/)
  assert.match(String(messages[0].text), /\{\{これ\}\}/)
  const substitution = messages[0].substitution as Record<string, Record<string, unknown>>
  assert.deepEqual(substitution.sender, {
    type: 'mention',
    mentionee: { type: 'user', userId: 'U1' },
  })
})

test('sticker line-ui and special quick replies compose', async (t) => {
  const composed = composeLineMessages(
    '了解\n```line-ui\n{"type":"sticker","packageId":"446","stickerId":1988,"quickReplies":[{"label":"日時","type":"datetimepicker","data":"remind","mode":"datetime"},{"label":"現在地","type":"location"},{"label":"静かに","type":"postback","data":"quiet"}]}\n```',
  )
  assert.equal(composed.messages.length, 2)
  assert.deepEqual(composed.messages[1].type, 'sticker')
  assert.equal(composed.messages[1].packageId, '446')
  assert.equal(composed.messages[1].stickerId, '1988')
  const quickReply = composed.messages[1].quickReply as {
    items: { action: Record<string, unknown> }[]
  }
  assert.deepEqual(
    quickReply.items.map((item) => item.action.type),
    ['datetimepicker', 'location', 'postback'],
  )
})

test('postback and location events forward for allowlisted senders only', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const postback = {
    type: 'postback',
    webhookEventId: 'P1',
    timestamp: Date.now(),
    replyToken: 'token-P1',
    source: { type: 'user', userId: 'U1' },
    postback: { data: 'remind', params: { datetime: '2026-12-12T09:00' } },
  }
  const location = {
    type: 'message',
    webhookEventId: 'P2',
    timestamp: Date.now(),
    replyToken: 'token-P2',
    source: { type: 'user', userId: 'U1' },
    message: {
      id: 'loc1',
      type: 'location',
      title: '自宅',
      address: '住所',
      latitude: 35.68,
      longitude: 139.76,
    },
  }
  const stranger = { ...postback, webhookEventId: 'P3', source: { type: 'user', userId: 'U9' } }
  assert.equal((await postLine(worker.url, [postback, location, stranger])).status, 200)
  const rows = await worker.storedEvents()
  assert.equal(rows.length, 2)
  assert.equal(JSON.parse(rows[0].text).postback.params.datetime, '2026-12-12T09:00')
  assert.equal(JSON.parse(rows[1].text).message.latitude, 35.68)
})

test('audio without the AI binding forwards with a note', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const event = {
    type: 'message',
    webhookEventId: 'A1',
    timestamp: Date.now(),
    replyToken: 'token-A1',
    source: { type: 'user', userId: 'U1' },
    message: { id: 'aud1', type: 'audio', duration: 3000, contentProvider: { type: 'line' } },
  }
  assert.equal((await postLine(worker.url, [event])).status, 200)
  const rows = await worker.storedEvents()
  assert.equal(rows.length, 1)
  assert.equal(JSON.parse(rows[0].text).audioForwarded, false)
})

test('follow detection, owner approval, and per-user rich menu link', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  // Rich menu setup creates + uploads, never sets a default, and links
  // the owner (U1) right away; family members link on approval.
  const setup = await admin.callTool({ name: 'setup_line_rich_menu', arguments: {} })
  assert.equal(setup.isError, undefined)
  const setupBody = setup.structuredContent as {
    richMenuId: string
    linkedUsers: number
    ownerLinked: boolean
    defaultMenu: boolean
  }
  assert.equal(setupBody.richMenuId, 'menu-1')
  assert.equal(setupBody.linkedUsers, 1)
  assert.equal(setupBody.ownerLinked, true)
  assert.equal(setupBody.defaultMenu, false)
  assert.ok(
    calls.some((call) => call.url === '/v2/bot/user/U1/richmenu/menu-1'),
    'menu linked to owner at setup',
  )
  assert.ok(calls.some((call) => call.url === '/v2/bot/richmenu' && call.method === 'POST'))
  assert.ok(
    calls.some((call) => call.url === '/v2/bot/richmenu/menu-1/content'),
    'image uploaded',
  )
  assert.ok(
    !calls.some((call) => call.url.includes('/richmenu/all')),
    'default menu untouched',
  )

  // A family member follows: pending only, their messages are dropped.
  const follow = {
    type: 'follow',
    webhookEventId: 'F1',
    timestamp: Date.now(),
    replyToken: 'token-F1',
    source: { type: 'user', userId: 'U2' },
  }
  assert.equal((await postLine(worker.url, [follow])).status, 200)
  assert.equal(
    (await postLine(worker.url, [textEvent('F2', '承認前の投稿', { type: 'user', userId: 'U2' })]))
      .status,
    200,
  )
  assert.equal((await worker.storedEvents()).length, 0)

  // Owner lists and approves; approval links the family menu to U2 only.
  assert.equal((await postLine(worker.url, [textEvent('F3', '/pending-users')])).status, 200)
  assert.equal((await postLine(worker.url, [textEvent('F4', '/approve-user 1')])).status, 200)
  assert.ok(
    calls.some((call) => call.url === '/v2/bot/user/U2/richmenu/menu-1'),
    'menu linked to approved member',
  )

  // Now U2 can talk; disallow stops them again and unlinks the menu.
  assert.equal(
    (await postLine(worker.url, [textEvent('F5', '承認後の投稿', { type: 'user', userId: 'U2' })]))
      .status,
    200,
  )
  assert.equal((await worker.storedEvents()).length, 1)
  assert.equal((await postLine(worker.url, [textEvent('F6', '/disallow-user 1')])).status, 200)
  assert.ok(
    calls.some(
      (call) => call.url === '/v2/bot/user/U2/richmenu' && call.method === 'DELETE',
    ),
    'menu unlinked on disallow',
  )
  assert.equal(
    (await postLine(worker.url, [textEvent('F7', '停止後の投稿', { type: 'user', userId: 'U2' })]))
      .status,
    200,
  )
  assert.equal((await worker.storedEvents()).length, 1)
})

test('group speech in an allowed group auto-approves the sender', async (t) => {
  const calls: LineCall[] = []
  const worker = await startConfiguredWorker(lineOutbound(calls), secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())
  const setup = await admin.callTool({ name: 'setup_line_rich_menu', arguments: {} })
  assert.equal(setup.isError, undefined)
  calls.length = 0

  // U3 speaks in the allowed group G1: auto-approved with no owner
  // step, the message itself is forwarded, and the rich menu links.
  const group = { type: 'group', groupId: 'G1', userId: 'U3' }
  assert.equal((await postLine(worker.url, [textEvent('G1A', 'やっほー', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 1)
  assert.ok(
    calls.some((call) => call.url === '/v2/bot/user/U3/richmenu/menu-1'),
    'menu linked on auto-approval',
  )
  // A second message forwards as a normal approved member.
  assert.equal((await postLine(worker.url, [textEvent('G1B', 'もう一言', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 2)

  // U4 speaks in a group that is not allowed: not approved, not
  // recorded; their 1:1 message is still dropped.
  assert.equal(
    (
      await postLine(worker.url, [
        textEvent('G2A', 'よそのグループ', { type: 'group', groupId: 'G2', userId: 'U4' }),
      ])
    ).status,
    200,
  )
  assert.equal(
    (await postLine(worker.url, [textEvent('G2B', 'よそ者の投稿', { type: 'user', userId: 'U4' })]))
      .status,
    200,
  )
  assert.equal((await worker.storedEvents()).length, 2)

  // Auto-approved members never appear on the pending list.
  calls.length = 0
  assert.equal((await postLine(worker.url, [textEvent('G1C', '/pending-users')])).status, 200)
  const emptyReply = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(emptyReply)
  assert.match(
    (emptyReply.body.messages as Record<string, unknown>[])[0].text as string,
    /承認待ちのメンバーはいません/,
  )

  // After the owner stops U3, speaking in the group again neither
  // forwards nor re-approves nor re-adds them to the pending list.
  assert.equal((await postLine(worker.url, [textEvent('G1F', '/disallow-user 1')])).status, 200)
  assert.ok(
    calls.some((call) => call.url === '/v2/bot/user/U3/richmenu' && call.method === 'DELETE'),
    'menu unlinked on disallow',
  )
  assert.equal((await postLine(worker.url, [textEvent('G1G', '停止後の投稿', group)])).status, 200)
  assert.equal((await worker.storedEvents()).length, 2)
  calls.length = 0
  assert.equal((await postLine(worker.url, [textEvent('G1H', '/pending-users')])).status, 200)
  const stillEmpty = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(stillEmpty)
  assert.match(
    (stillEmpty.body.messages as Record<string, unknown>[])[0].text as string,
    /承認待ちのメンバーはいません/,
  )

  // follow alone stays pending: U5 follows and is listed for owner
  // approval, and their messages are dropped until then.
  const follow = {
    type: 'follow',
    webhookEventId: 'G3A',
    timestamp: Date.now(),
    replyToken: 'token-G3A',
    source: { type: 'user', userId: 'U5' },
  }
  assert.equal((await postLine(worker.url, [follow])).status, 200)
  assert.equal(
    (await postLine(worker.url, [textEvent('G3B', '承認前の投稿', { type: 'user', userId: 'U5' })]))
      .status,
    200,
  )
  assert.equal((await worker.storedEvents()).length, 2)
  calls.length = 0
  assert.equal((await postLine(worker.url, [textEvent('G3C', '/pending-users')])).status, 200)
  const pendingReply = calls.find((call) => call.url === '/v2/bot/message/reply')
  assert.ok(pendingReply)
  assert.match(
    (pendingReply.body.messages as Record<string, unknown>[])[0].text as string,
    /1\. .*（友だち追加）/,
  )
})

async function fixtureDeliveryId(
  worker: Awaited<ReturnType<typeof startConfiguredWorker>>,
  key: string,
): Promise<string> {
  const rows = await worker.storedEvents()
  const row = rows.find((candidate) => candidate.key === key) as
    | { id?: string }
    | undefined
  assert.ok(row?.id, 'fixture exposes delivery id')
  return row.id
}
