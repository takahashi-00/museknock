import { Hono, type Handler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validLiffId } from './line-messages.ts'
import { inbox, type WorkerEnv } from './webhook.ts'

// LIFF mini app: one family app with three tabs — 買い物リスト
// (shopping list), 家族メモ (family memos), 家族の予定 (family
// schedule). New family features are added as tabs in this single app.
//
// The page is served at /liff/ (the LIFF endpoint URL). The client gets
// an ID token from the LIFF SDK and sends it as a Bearer token to the
// JSON API under /liff/api/. The Worker verifies the token with LINE
// (POST https://api.line.me/oauth2/v2.1/verify, client_id =
// LIFF_CHANNEL_ID) and only lets the owner / approved family members
// through (Inbox.liffUserAllowed). Without LIFF_CHANNEL_ID the API is
// closed (403) while the page itself still renders, so the endpoint can
// be registered in the LINE console before the channel exists.

type LiffUser = { userId: string; displayName: string | null; isOwner: boolean }

// Verify a LIFF ID token with LINE and resolve it to an allowlisted
// user. Returns null for anything unverifiable or not allowlisted.
async function authorize(
  env: WorkerEnv['Bindings'],
  authorization: string | undefined,
): Promise<LiffUser | null> {
  const channelId = env.LIFF_CHANNEL_ID?.trim()
  if (!channelId) return null
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
  if (!token || token.length > 4096) return null
  let verified: { sub?: unknown; name?: unknown }
  try {
    const response = await fetch('https://api.line.me/oauth2/v2.1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id_token: token, client_id: channelId }),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return null
    verified = (await response.json()) as { sub?: unknown; name?: unknown }
  } catch {
    return null
  }
  if (typeof verified.sub !== 'string' || !verified.sub) return null
  const { allowed, displayName, isOwner } = await inbox(env).liffUserAllowed(verified.sub)
  if (!allowed) return null
  return {
    userId: verified.sub,
    displayName:
      displayName ?? (typeof verified.name === 'string' && verified.name ? verified.name : null),
    isOwner,
  }
}

const boundedText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text && text.length <= max ? text : undefined
}

const itemName = (value: unknown): string | undefined => boundedText(value, 100)

// A real calendar date in YYYY-MM-DD form (rejects 2026-02-30 etc.).
const eventDate = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
    ? value
    : undefined
}

const publicUser = (user: LiffUser) => ({
  userId: user.userId,
  displayName: user.displayName,
  isOwner: user.isOwner,
})

export function liffRoutes() {
  const app = new Hono<WorkerEnv>()

  const headers = async (
    c: { header: (name: string, value: string) => void },
    next: () => Promise<void>,
  ) => {
    await next()
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
  }
  app.use('/liff', headers)
  app.use('/liff/*', headers)

  const page: Handler<WorkerEnv> = async (c) => {
    const response = await c.html(liffPage(validLiffId(c.env.LIFF_ID)))
    response.headers.set(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "script-src 'unsafe-inline' https://static.line-scdn.net",
        "style-src 'unsafe-inline'",
        "connect-src 'self' https:",
        'img-src data:',
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; '),
    )
    return response
  }
  app.get('/liff', page)
  app.get('/liff/', page)

  app.use('/liff/api/*', bodyLimit({ maxSize: 16 * 1024 }))

  // --- 買い物リスト (shopping list) ---
  app.get('/liff/api/items', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const items = await inbox(c.env).listShoppingItems()
    return c.json({ items, user: publicUser(user) })
  })

  app.post('/liff/api/items', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null
    const name = itemName(body?.name)
    if (!name) return c.json({ error: 'invalid_name' }, 400)
    const item = await inbox(c.env).addShoppingItem(name, user.userId, user.displayName)
    if (!item) return c.json({ error: 'list_full' }, 409)
    return c.json({ item }, 201)
  })

  app.post('/liff/api/items/clear-checked', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const cleared = await inbox(c.env).clearCheckedShoppingItems()
    return c.json({ cleared })
  })

  app.patch('/liff/api/items/:id', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const body = (await c.req.json().catch(() => null)) as
      | { name?: unknown; checked?: unknown }
      | null
    if (!body || (body.name === undefined && body.checked === undefined))
      return c.json({ error: 'invalid_patch' }, 400)
    const patch: { name?: string; checked?: boolean } = {}
    if (body.name !== undefined) {
      const name = itemName(body.name)
      if (!name) return c.json({ error: 'invalid_name' }, 400)
      patch.name = name
    }
    if (body.checked !== undefined) {
      if (typeof body.checked !== 'boolean') return c.json({ error: 'invalid_checked' }, 400)
      patch.checked = body.checked
    }
    const item = await inbox(c.env).updateShoppingItem(c.req.param('id'), patch)
    if (!item) return c.json({ error: 'not_found' }, 404)
    return c.json({ item })
  })

  app.delete('/liff/api/items/:id', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const deleted = await inbox(c.env).deleteShoppingItem(c.req.param('id'))
    if (!deleted) return c.json({ error: 'not_found' }, 404)
    return c.json({ deleted: true })
  })

  // --- 家族メモ (family memos) ---
  app.get('/liff/api/memos', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const memos = await inbox(c.env).listFamilyMemos()
    return c.json({ memos, user: publicUser(user) })
  })

  app.post('/liff/api/memos', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null
    const text = boundedText(body?.text, 500)
    if (!text) return c.json({ error: 'invalid_text' }, 400)
    const memo = await inbox(c.env).addFamilyMemo(text, user.userId, user.displayName)
    if (!memo) return c.json({ error: 'list_full' }, 409)
    return c.json({ memo }, 201)
  })

  app.delete('/liff/api/memos/:id', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const result = await inbox(c.env).deleteFamilyMemo(
      c.req.param('id'),
      user.userId,
      user.isOwner,
    )
    if (result === 'not_found') return c.json({ error: 'not_found' }, 404)
    if (result === 'forbidden') return c.json({ error: 'forbidden' }, 403)
    return c.json({ deleted: true })
  })

  // --- 家族の予定 (family schedule) ---
  app.get('/liff/api/events', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const events = await inbox(c.env).listFamilyEvents()
    return c.json({ events, user: publicUser(user) })
  })

  app.post('/liff/api/events', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const body = (await c.req.json().catch(() => null)) as {
      date?: unknown
      title?: unknown
      note?: unknown
    } | null
    const date = eventDate(body?.date)
    if (!date) return c.json({ error: 'invalid_date' }, 400)
    const title = boundedText(body?.title, 100)
    if (!title) return c.json({ error: 'invalid_title' }, 400)
    let note: string | null = null
    if (body?.note !== undefined && body.note !== null && body.note !== '') {
      const parsed = boundedText(body.note, 500)
      if (!parsed) return c.json({ error: 'invalid_note' }, 400)
      note = parsed
    }
    const event = await inbox(c.env).addFamilyEvent(
      date,
      title,
      note,
      user.userId,
      user.displayName,
    )
    if (!event) return c.json({ error: 'list_full' }, 409)
    return c.json({ event }, 201)
  })

  app.delete('/liff/api/events/:id', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const result = await inbox(c.env).deleteFamilyEvent(
      c.req.param('id'),
      user.userId,
      user.isOwner,
    )
    if (result === 'not_found') return c.json({ error: 'not_found' }, 404)
    if (result === 'forbidden') return c.json({ error: 'forbidden' }, 403)
    return c.json({ deleted: true })
  })

  return app
}

export function liffPage(liffId: string | undefined): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Muse 家族アプリ</title>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<style>
  :root {
    color-scheme: light;
    --ink: #4a3826; --sub: #a08a6d;
    --pink: #f6a8c1; --pink-deep: #e56b96; --pink-bg: #fff0f5;
    --mint: #8fd8b8; --mint-deep: #2f9e6e; --mint-bg: #ecfaf2;
    --blue: #93c5f5; --blue-deep: #3f83d6; --blue-bg: #eef6ff;
    --yellow: #ffd97a; --purple: #c4aef2; --orange: #ffb37a;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0; padding: 0 14px calc(96px + env(safe-area-inset-bottom));
    font-family: -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
    color: var(--ink);
    background:
      radial-gradient(circle at 8% 4%, #ffe3ee 0 70px, transparent 71px),
      radial-gradient(circle at 94% 12%, #dff1ff 0 80px, transparent 81px),
      radial-gradient(circle at 88% 70%, #fff3cf 0 60px, transparent 61px),
      #fdf6ec;
    min-height: 100dvh;
  }
  header {
    display: flex; align-items: center; gap: 12px;
    padding: calc(14px + env(safe-area-inset-top)) 2px 10px;
  }
  .mascot {
    width: 54px; height: 54px; flex: none; border-radius: 18px;
    background: linear-gradient(145deg, #fff7e8, #ffe9c9);
    box-shadow: 0 4px 0 #ecd3ac, 0 8px 16px rgba(190,150,90,.25);
    display: grid; place-items: center;
  }
  h1 { font-size: 21px; margin: 0; letter-spacing: .02em; }
  .sub { font-size: 12px; color: var(--sub); margin: 2px 0 0; }
  .panel[hidden] { display: none; }
  .panel-head { display: flex; align-items: baseline; gap: 8px; margin: 8px 2px 10px; }
  .panel-head h2 { font-size: 17px; margin: 0; }
  .panel-head .count { font-size: 12px; color: var(--sub); }
  .addbar {
    position: sticky; top: 8px; z-index: 5;
    background: rgba(255,253,248,.94); backdrop-filter: blur(6px);
    border: 2px solid #f0e2cb; border-radius: 20px; padding: 10px;
    box-shadow: 0 4px 0 #ecdcc0, 0 10px 20px rgba(190,150,90,.18);
    margin-bottom: 14px;
  }
  .addbar .row { display: flex; gap: 8px; }
  .addbar .row + .row { margin-top: 8px; }
  input[type="text"], input[type="date"], textarea {
    flex: 1; min-width: 0; width: 100%;
    padding: 13px 14px; font-size: 16px; font-family: inherit;
    border: 2px solid #ecd9bd; border-radius: 14px;
    background: #fff; color: inherit; outline: none;
  }
  textarea { resize: none; line-height: 1.45; }
  input:focus, textarea:focus { border-color: var(--orange); }
  .addbtn {
    flex: none; border: none; border-radius: 14px; padding: 0 20px;
    min-height: 50px; font-size: 15px; font-weight: 800; color: #fff;
    cursor: pointer; box-shadow: 0 4px 0 rgba(0,0,0,.18);
  }
  .addbtn:active { transform: translateY(3px); box-shadow: 0 1px 0 rgba(0,0,0,.18); }
  .addbtn:disabled { opacity: .45; }
  .pink .addbtn { background: var(--pink-deep); }
  .mint .addbtn { background: var(--mint-deep); }
  .blue .addbtn { background: var(--blue-deep); }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  li.card {
    display: flex; align-items: center; gap: 12px;
    background: #fffdf8; border: 2px solid #f0e2cb; border-radius: 18px;
    padding: 13px 14px; box-shadow: 0 3px 0 #ecdcc0;
  }
  .pink li.card { border-color: #f8d3e0; box-shadow: 0 3px 0 #f3bfd2; background: var(--pink-bg); }
  .mint li.card { border-color: #c2ead6; box-shadow: 0 3px 0 #a9dec4; background: var(--mint-bg); }
  .blue li.card { border-color: #c8e0fa; box-shadow: 0 3px 0 #aecdf2; background: var(--blue-bg); }
  li.card.dim { opacity: .5; }
  .main { flex: 1; min-width: 0; }
  .title { font-size: 16px; font-weight: 700; word-break: break-word; white-space: pre-wrap; }
  .note { font-size: 14px; color: #6d5942; word-break: break-word; white-space: pre-wrap; margin-top: 3px; }
  .meta { font-size: 11px; color: var(--sub); margin-top: 4px; }
  .check {
    width: 34px; height: 34px; flex: none; border-radius: 50%;
    border: 3px solid var(--pink); background: #fff; color: #fff;
    font-size: 18px; font-weight: 900; line-height: 1; cursor: pointer; padding: 0;
    box-shadow: 0 3px 0 #eec3d2;
  }
  li.checked .check { background: var(--mint-deep); border-color: var(--mint-deep); }
  li.checked .title { text-decoration: line-through; }
  li.checked { opacity: .6; }
  .datebadge {
    flex: none; width: 58px; text-align: center; border-radius: 14px;
    background: #fff; border: 2px solid #c8e0fa; padding: 6px 2px;
    box-shadow: 0 3px 0 #aecdf2;
  }
  .datebadge .d { font-size: 17px; font-weight: 900; color: var(--blue-deep); line-height: 1.1; }
  .datebadge .w { font-size: 11px; color: var(--sub); }
  .datebadge.today { background: var(--yellow); border-color: #f2c94c; box-shadow: 0 3px 0 #e0b73e; }
  .datebadge.today .d { color: #7a5b00; }
  .del {
    flex: none; border: none; background: rgba(255,255,255,.7); color: #c09a72;
    min-width: 40px; min-height: 40px; border-radius: 12px;
    font-size: 15px; font-weight: 700; cursor: pointer; padding: 4px 8px;
  }
  .del.confirm { background: #e5534b; color: #fff; font-size: 13px; }
  .empty {
    text-align: center; color: var(--sub); font-size: 14px; line-height: 1.7;
    padding: 36px 16px; background: rgba(255,253,248,.7);
    border: 2px dashed #ecd9bd; border-radius: 20px;
  }
  .empty .big { display: block; margin: 0 auto 8px; opacity: .75; }
  .section-label { font-size: 12px; font-weight: 800; color: var(--sub); margin: 18px 2px 8px; }
  .clear {
    display: block; margin: 18px auto 0; border: none; cursor: pointer;
    background: #f6e8d2; color: #8a6d45; font-weight: 700; font-size: 13px;
    padding: 12px 18px; border-radius: 999px; box-shadow: 0 3px 0 #e3cfa8;
  }
  .spinner {
    width: 34px; height: 34px; margin: 44px auto; border-radius: 50%;
    border: 5px solid #f3e3c8; border-top-color: var(--orange);
    animation: spin .8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  #toast {
    position: fixed; left: 50%; transform: translateX(-50%);
    bottom: calc(92px + env(safe-area-inset-bottom)); z-index: 20;
    max-width: calc(100vw - 32px); text-align: center;
    background: #4a3826; color: #fff7ea; font-size: 14px; font-weight: 700;
    padding: 12px 18px; border-radius: 999px; box-shadow: 0 8px 20px rgba(74,56,38,.35);
  }
  #toast[hidden] { display: none; }
  nav.tabs {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 10;
    display: flex; gap: 6px;
    padding: 8px 12px calc(8px + env(safe-area-inset-bottom));
    background: rgba(255,250,240,.96); backdrop-filter: blur(8px);
    border-top: 2px solid #f0e2cb;
  }
  nav.tabs button {
    flex: 1; border: none; background: transparent; cursor: pointer;
    border-radius: 16px; padding: 7px 2px 5px; color: var(--sub);
    font-size: 12px; font-weight: 800; font-family: inherit;
    display: flex; flex-direction: column; align-items: center; gap: 2px;
    min-height: 56px;
  }
  nav.tabs button svg { width: 26px; height: 26px; }
  nav.tabs button[aria-selected="true"] { color: var(--ink); box-shadow: 0 3px 0 rgba(0,0,0,.12) inset; }
  nav.tabs button[data-tab="shopping"][aria-selected="true"] { background: #ffd9e6; }
  nav.tabs button[data-tab="memos"][aria-selected="true"] { background: #c9f0dc; }
  nav.tabs button[data-tab="events"][aria-selected="true"] { background: #d3e7fd; }
</style>
</head>
<body>
<header>
  <div class="mascot" aria-hidden="true">
    <svg width="42" height="42" viewBox="0 0 48 48" fill="none">
      <path d="M10 16 L8 6 L18 11 Z" fill="#ffe9c9" stroke="#e8c491" stroke-width="2" stroke-linejoin="round"/>
      <path d="M38 16 L40 6 L30 11 Z" fill="#ffe9c9" stroke="#e8c491" stroke-width="2" stroke-linejoin="round"/>
      <circle cx="24" cy="26" r="16" fill="#fff7e8" stroke="#e8c491" stroke-width="2"/>
      <circle cx="18" cy="25" r="2" fill="#4a3826"/>
      <circle cx="30" cy="25" r="2" fill="#4a3826"/>
      <path d="M21 30 Q24 33 27 30" stroke="#4a3826" stroke-width="2" fill="none" stroke-linecap="round"/>
      <circle cx="14" cy="30" r="3" fill="#ffc7d9"/>
      <circle cx="34" cy="30" r="3" fill="#ffc7d9"/>
    </svg>
  </div>
  <div>
    <h1>Muse 家族アプリ</h1>
    <p class="sub" id="sub">家族みんなで共有中</p>
  </div>
</header>

<section class="panel pink" id="panel-shopping">
  <div class="panel-head"><h2>家族買い物リスト</h2><span class="count" id="shoppingCount"></span></div>
  <form class="addbar" id="addItemForm">
    <div class="row">
      <input id="addItemInput" type="text" maxlength="100" placeholder="買うものを入力（例：牛乳）" autocomplete="off">
      <button class="addbtn" id="addItemButton" type="submit" disabled>追加</button>
    </div>
  </form>
  <div id="shoppingBody"><div class="spinner"></div></div>
  <button class="clear" id="clearButton" type="button" hidden>購入済みをまとめて消す</button>
</section>

<section class="panel mint" id="panel-memos" hidden>
  <div class="panel-head"><h2>家族メモ</h2><span class="count" id="memoCount"></span></div>
  <form class="addbar" id="addMemoForm">
    <div class="row">
      <textarea id="addMemoInput" maxlength="500" rows="2" placeholder="連絡・伝言を書いてね（例：今日は19時ごろ帰ります）"></textarea>
    </div>
    <div class="row">
      <button class="addbtn" id="addMemoButton" type="submit" disabled style="flex:1">メモを投稿</button>
    </div>
  </form>
  <div id="memoBody"></div>
</section>

<section class="panel blue" id="panel-events" hidden>
  <div class="panel-head"><h2>家族の予定</h2><span class="count" id="eventCount"></span></div>
  <form class="addbar" id="addEventForm">
    <div class="row">
      <input id="addEventDate" type="date" aria-label="日付">
      <input id="addEventTitle" type="text" maxlength="100" placeholder="予定（例：家族で外食）" autocomplete="off">
    </div>
    <div class="row">
      <input id="addEventNote" type="text" maxlength="500" placeholder="メモ（任意）" autocomplete="off">
      <button class="addbtn" id="addEventButton" type="submit" disabled>追加</button>
    </div>
  </form>
  <div id="eventBody"></div>
</section>

<div id="toast" hidden></div>

<nav class="tabs" role="tablist">
  <button type="button" role="tab" data-tab="shopping" aria-selected="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="#e56b96" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 9 L7 20 a2 2 0 0 0 2 2 h6 a2 2 0 0 0 2-2 L19 9 Z" fill="#ffd9e6"/><path d="M8.5 9 L12 3 L15.5 9"/><path d="M9.5 13 v4 M12 13 v4 M14.5 13 v4"/></svg>
    買い物
  </button>
  <button type="button" role="tab" data-tab="memos" aria-selected="false">
    <svg viewBox="0 0 24 24" fill="none" stroke="#2f9e6e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="3" fill="#c9f0dc"/><path d="M8 9 h8 M8 13 h8 M8 17 h5"/></svg>
    メモ
  </button>
  <button type="button" role="tab" data-tab="events" aria-selected="false">
    <svg viewBox="0 0 24 24" fill="none" stroke="#3f83d6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="3" fill="#d3e7fd"/><path d="M3 10 h18 M8 3 v4 M16 3 v4"/><circle cx="8.5" cy="14.5" r="1.4" fill="#3f83d6" stroke="none"/><circle cx="12" cy="14.5" r="1.4" fill="#3f83d6" stroke="none"/><circle cx="15.5" cy="14.5" r="1.4" fill="#3f83d6" stroke="none"/></svg>
    予定
  </button>
</nav>

<script>
const LIFF_ID = ${liffId ? JSON.stringify(liffId) : 'null'};
let idToken = null;
let me = null;
let ready = false;
const loaded = { shopping: false, memos: false, events: false };
let toastTimer = null;

function toast(text) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

async function api(path, options) {
  options = options || {};
  const response = await fetch(path, {
    method: options.method || 'GET',
    headers: {
      'Authorization': 'Bearer ' + idToken,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body,
  });
  if (!response.ok) throw new Error('api_' + response.status);
  return response.json();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function emptyState(body, message) {
  body.innerHTML = '';
  const box = el('div', 'empty');
  box.appendChild(el('span', 'big', '✿'));
  box.appendChild(document.createTextNode(message));
  body.appendChild(box);
}

function canDelete(authorId) {
  return me && (me.isOwner || me.userId === authorId);
}

function deleteButton(onDelete) {
  const button = el('button', 'del', '×');
  button.type = 'button';
  button.setAttribute('aria-label', '削除');
  let armed = false;
  let timer = null;
  button.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      button.textContent = '消す？';
      button.classList.add('confirm');
      timer = setTimeout(() => {
        armed = false;
        button.textContent = '×';
        button.classList.remove('confirm');
      }, 3000);
      return;
    }
    clearTimeout(timer);
    button.disabled = true;
    try { await onDelete(); }
    catch { toast('削除できなかった。もう一度試してね。'); button.disabled = false; }
  });
  return button;
}

function fmtDateTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function rememberUser(user) {
  if (!user) return;
  me = user;
  if (user.displayName) {
    document.getElementById('sub').textContent = user.displayName + ' さん、家族みんなで共有中';
  }
}

// --- 買い物リスト ---
async function loadShopping() {
  const body = document.getElementById('shoppingBody');
  const data = await api('/liff/api/items');
  rememberUser(data.user);
  loaded.shopping = true;
  const items = data.items;
  const rest = items.filter((item) => !item.checked).length;
  document.getElementById('shoppingCount').textContent = items.length ? '未購入 ' + rest + '件' : '';
  document.getElementById('clearButton').hidden = !items.some((item) => item.checked);
  if (!items.length) {
    emptyState(body, 'まだ何もないよ。上の欄から追加してね。');
    return;
  }
  const list = el('ul');
  for (const item of items) {
    const li = el('li', 'card' + (item.checked ? ' checked' : ''));
    const check = el('button', 'check', item.checked ? '✓' : '');
    check.type = 'button';
    check.setAttribute('aria-label', item.checked ? '未購入に戻す' : '購入済みにする');
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        await api('/liff/api/items/' + encodeURIComponent(item.id), {
          method: 'PATCH',
          body: JSON.stringify({ checked: !item.checked }),
        });
        await loadShopping();
      } catch { toast('更新できなかった。もう一度試してね。'); check.disabled = false; }
    });
    const main = el('div', 'main');
    main.appendChild(el('div', 'title', item.name));
    if (item.addedByName) main.appendChild(el('div', 'meta', item.addedByName + ' が追加'));
    li.append(check, main, deleteButton(async () => {
      await api('/liff/api/items/' + encodeURIComponent(item.id), { method: 'DELETE' });
      await loadShopping();
    }));
    list.appendChild(li);
  }
  body.innerHTML = '';
  body.appendChild(list);
}

// --- 家族メモ ---
async function loadMemos() {
  const body = document.getElementById('memoBody');
  const data = await api('/liff/api/memos');
  rememberUser(data.user);
  loaded.memos = true;
  const memos = data.memos;
  document.getElementById('memoCount').textContent = memos.length ? memos.length + '件' : '';
  if (!memos.length) {
    emptyState(body, 'メモはまだないよ。連絡や伝言を書いてみてね。');
    return;
  }
  const list = el('ul');
  for (const memo of memos) {
    const li = el('li', 'card');
    const main = el('div', 'main');
    main.appendChild(el('div', 'title', memo.text));
    main.appendChild(el('div', 'meta',
      (memo.authorName ? memo.authorName + ' ・ ' : '') + fmtDateTime(memo.createdAt)));
    li.appendChild(main);
    if (canDelete(memo.authorId)) {
      li.appendChild(deleteButton(async () => {
        await api('/liff/api/memos/' + encodeURIComponent(memo.id), { method: 'DELETE' });
        await loadMemos();
      }));
    }
    list.appendChild(li);
  }
  body.innerHTML = '';
  body.appendChild(list);
}

// --- 家族の予定 ---
function todayKey() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function eventCard(event, today) {
  const li = el('li', 'card' + (event.date < today ? ' dim' : ''));
  const parts = event.date.split('-').map(Number);
  const weekday = '日月火水木金土'[new Date(parts[0], parts[1] - 1, parts[2]).getDay()];
  const badge = el('div', 'datebadge' + (event.date === today ? ' today' : ''));
  badge.appendChild(el('div', 'd', parts[1] + '/' + parts[2]));
  badge.appendChild(el('div', 'w', event.date === today ? '今日' : weekday + '曜'));
  const main = el('div', 'main');
  main.appendChild(el('div', 'title', event.title));
  if (event.note) main.appendChild(el('div', 'note', event.note));
  main.appendChild(el('div', 'meta',
    parts[0] + '年' + parts[1] + '月' + parts[2] + '日（' + weekday + '）' +
    (event.authorName ? ' ・ ' + event.authorName + ' が登録' : '')));
  li.append(badge, main);
  if (canDelete(event.authorId)) {
    li.appendChild(deleteButton(async () => {
      await api('/liff/api/events/' + encodeURIComponent(event.id), { method: 'DELETE' });
      await loadEvents();
    }));
  }
  return li;
}

async function loadEvents() {
  const body = document.getElementById('eventBody');
  const data = await api('/liff/api/events');
  rememberUser(data.user);
  loaded.events = true;
  const events = data.events;
  const today = todayKey();
  const upcoming = events.filter((event) => event.date >= today);
  const past = events.filter((event) => event.date < today).reverse();
  document.getElementById('eventCount').textContent = upcoming.length ? 'これから ' + upcoming.length + '件' : '';
  if (!events.length) {
    emptyState(body, '予定はまだないよ。家族の予定を入れてみてね。');
    return;
  }
  body.innerHTML = '';
  if (upcoming.length) {
    const list = el('ul');
    for (const event of upcoming) list.appendChild(eventCard(event, today));
    body.appendChild(list);
  } else {
    const box = el('div', 'empty');
    box.appendChild(document.createTextNode('これからの予定はないよ。'));
    body.appendChild(box);
  }
  if (past.length) {
    body.appendChild(el('div', 'section-label', '終わった予定'));
    const list = el('ul');
    for (const event of past) list.appendChild(eventCard(event, today));
    body.appendChild(list);
  }
}

const loaders = { shopping: loadShopping, memos: loadMemos, events: loadEvents };
const bodies = { shopping: 'shoppingBody', memos: 'memoBody', events: 'eventBody' };

async function showTab(name) {
  for (const button of document.querySelectorAll('nav.tabs button')) {
    button.setAttribute('aria-selected', button.dataset.tab === name ? 'true' : 'false');
  }
  for (const key of Object.keys(loaders)) {
    document.getElementById('panel-' + key).hidden = key !== name;
  }
  if (!ready) return;
  const body = document.getElementById(bodies[name]);
  if (!loaded[name]) body.innerHTML = '<div class="spinner"></div>';
  try { await loaders[name](); }
  catch { toast('読み込めなかった。開き直してね。'); }
}

for (const button of document.querySelectorAll('nav.tabs button')) {
  button.addEventListener('click', () => showTab(button.dataset.tab));
}

document.getElementById('addItemForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('addItemInput');
  const button = document.getElementById('addItemButton');
  const name = input.value.trim();
  if (!name) return;
  button.disabled = true;
  try {
    await api('/liff/api/items', { method: 'POST', body: JSON.stringify({ name }) });
    input.value = '';
    await loadShopping();
  } catch { toast('追加できなかった。もう一度試してね。'); }
  button.disabled = false;
  input.focus();
});

document.getElementById('clearButton').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('/liff/api/items/clear-checked', { method: 'POST' });
    await loadShopping();
  } catch { toast('消せなかった。もう一度試してね。'); }
  button.disabled = false;
});

document.getElementById('addMemoForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('addMemoInput');
  const button = document.getElementById('addMemoButton');
  const text = input.value.trim();
  if (!text) return;
  button.disabled = true;
  try {
    await api('/liff/api/memos', { method: 'POST', body: JSON.stringify({ text }) });
    input.value = '';
    await loadMemos();
    toast('メモを投稿したよ');
  } catch { toast('投稿できなかった。もう一度試してね。'); }
  button.disabled = false;
});

document.getElementById('addEventForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const dateInput = document.getElementById('addEventDate');
  const titleInput = document.getElementById('addEventTitle');
  const noteInput = document.getElementById('addEventNote');
  const button = document.getElementById('addEventButton');
  if (!dateInput.value) { toast('日付を選んでね'); return; }
  if (!titleInput.value.trim()) { toast('予定を入力してね'); return; }
  button.disabled = true;
  try {
    await api('/liff/api/events', {
      method: 'POST',
      body: JSON.stringify({
        date: dateInput.value,
        title: titleInput.value.trim(),
        note: noteInput.value.trim() || undefined,
      }),
    });
    titleInput.value = '';
    noteInput.value = '';
    await loadEvents();
    toast('予定を追加したよ');
  } catch { toast('追加できなかった。もう一度試してね。'); }
  button.disabled = false;
});

(async () => {
  document.getElementById('addEventDate').value = todayKey();
  if (!LIFF_ID) {
    document.getElementById('shoppingBody').innerHTML = '';
    emptyState(document.getElementById('shoppingBody'),
      'ミニアプリは準備中です。設定が終わると使えるようになります。');
    return;
  }
  try {
    await liff.init({ liffId: LIFF_ID });
    if (!liff.isLoggedIn()) {
      liff.login();
      return;
    }
    idToken = liff.getIDToken();
    if (!idToken) throw new Error('no_id_token');
    ready = true;
    await loadShopping();
    for (const id of ['addItemButton', 'addMemoButton', 'addEventButton']) {
      document.getElementById(id).disabled = false;
    }
  } catch {
    document.getElementById('shoppingBody').innerHTML = '';
    emptyState(document.getElementById('shoppingBody'),
      '開けなかった。LINEのトークから開き直してね。');
  }
})();
</script>
</body>
</html>`
}
