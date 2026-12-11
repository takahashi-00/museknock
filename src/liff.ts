import { Hono, type Handler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { validLiffId } from './line-messages.ts'
import { inbox, type WorkerEnv } from './webhook.ts'

// LIFF mini app: the family shopping list.
//
// The page is served at /liff/ (the LIFF endpoint URL). The client gets
// an ID token from the LIFF SDK and sends it as a Bearer token to the
// JSON API under /liff/api/. The Worker verifies the token with LINE
// (POST https://api.line.me/oauth2/v2.1/verify, client_id =
// LIFF_CHANNEL_ID) and only lets the owner / approved family members
// through (Inbox.liffUserAllowed). Without LIFF_CHANNEL_ID the API is
// closed (403) while the page itself still renders, so the endpoint can
// be registered in the LINE console before the channel exists.

type LiffUser = { userId: string; displayName: string | null }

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
  const { allowed, displayName } = await inbox(env).liffUserAllowed(verified.sub)
  if (!allowed) return null
  return {
    userId: verified.sub,
    displayName:
      displayName ?? (typeof verified.name === 'string' && verified.name ? verified.name : null),
  }
}

const itemName = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const name = value.trim()
  return name && name.length <= 100 ? name : undefined
}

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

  app.get('/liff/api/items', async (c) => {
    const user = await authorize(c.env, c.req.header('Authorization'))
    if (!user) return c.json({ error: 'forbidden' }, 403)
    const items = await inbox(c.env).listShoppingItems()
    return c.json({ items, user: { displayName: user.displayName } })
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

  return app
}

export function liffPage(liffId: string | undefined): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>家族買い物リスト</title>
<script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 16px 14px 40px;
    font-family: -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
    background: #fdf6ec; color: #4a3826;
  }
  h1 { font-size: 20px; margin: 4px 2px 2px; }
  .sub { font-size: 12px; color: #a08a6d; margin: 0 2px 14px; }
  .add { display: flex; gap: 8px; margin-bottom: 14px; }
  .add input {
    flex: 1; min-width: 0; padding: 12px 14px; font-size: 16px;
    border: 2px solid #ecd9bd; border-radius: 14px; background: #fffdf8; color: inherit;
  }
  .add button, .clear {
    border: none; border-radius: 14px; padding: 12px 18px; font-size: 15px;
    font-weight: 700; cursor: pointer;
  }
  .add button { background: #f2a65a; color: #fff; }
  .add button:disabled { opacity: .5; }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  li {
    display: flex; align-items: center; gap: 10px;
    background: #fffdf8; border: 1px solid #f0e2cb; border-radius: 14px;
    padding: 10px 12px;
  }
  li.checked { opacity: .55; }
  li.checked .name { text-decoration: line-through; }
  .check {
    width: 28px; height: 28px; flex: none; border-radius: 50%;
    border: 2px solid #e3c491; background: #fff; color: #fff;
    font-size: 16px; line-height: 1; cursor: pointer; padding: 0;
  }
  li.checked .check { background: #8fce7e; border-color: #8fce7e; }
  .main { flex: 1; min-width: 0; }
  .name { font-size: 16px; word-break: break-word; }
  .meta { font-size: 11px; color: #b39a78; margin-top: 2px; }
  .del {
    flex: none; border: none; background: none; color: #c9a87c;
    font-size: 18px; cursor: pointer; padding: 4px 6px;
  }
  .empty, .status { text-align: center; color: #a08a6d; font-size: 14px; padding: 28px 8px; }
  .clear {
    display: block; margin: 18px auto 0; background: #f6e8d2; color: #8a6d45;
    font-weight: 600; font-size: 13px; padding: 10px 16px;
  }
</style>
</head>
<body>
<h1>🛒 家族買い物リスト</h1>
<p class="sub" id="sub">家族みんなで共有中</p>
<form class="add" id="addForm">
  <input id="addInput" type="text" maxlength="100" placeholder="買うものを入力（例：牛乳）" autocomplete="off">
  <button id="addButton" type="submit" disabled>追加</button>
</form>
<div class="status" id="status">読み込み中…</div>
<ul id="list"></ul>
<button class="clear" id="clearButton" type="button" hidden>購入済みをまとめて消す</button>
<script>
const LIFF_ID = ${liffId ? JSON.stringify(liffId) : 'null'};
let idToken = null;
const statusEl = document.getElementById('status');
const listEl = document.getElementById('list');
const addInput = document.getElementById('addInput');
const addButton = document.getElementById('addButton');
const clearButton = document.getElementById('clearButton');

function showStatus(text) {
  statusEl.textContent = text;
  statusEl.hidden = !text;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      'Authorization': 'Bearer ' + idToken,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!response.ok) throw new Error('api_' + response.status);
  return response.json();
}

function render(items) {
  listEl.innerHTML = '';
  if (!items.length) {
    showStatus('まだ何もないよ。上の欄から追加してね。');
  } else {
    showStatus('');
  }
  clearButton.hidden = !items.some((item) => item.checked);
  for (const item of items) {
    const li = document.createElement('li');
    if (item.checked) li.className = 'checked';
    const check = document.createElement('button');
    check.className = 'check';
    check.type = 'button';
    check.textContent = item.checked ? '✓' : '';
    check.setAttribute('aria-label', item.checked ? '未購入に戻す' : '購入済みにする');
    check.addEventListener('click', async () => {
      check.disabled = true;
      try {
        await api('/liff/api/items/' + encodeURIComponent(item.id), {
          method: 'PATCH',
          body: JSON.stringify({ checked: !item.checked }),
        });
        await load();
      } catch { showStatus('更新できなかった。もう一度試してね。'); check.disabled = false; }
    });
    const main = document.createElement('div');
    main.className = 'main';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.name;
    main.appendChild(name);
    if (item.addedByName) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = item.addedByName + ' が追加';
      main.appendChild(meta);
    }
    const del = document.createElement('button');
    del.className = 'del';
    del.type = 'button';
    del.textContent = '×';
    del.setAttribute('aria-label', '削除');
    del.addEventListener('click', async () => {
      del.disabled = true;
      try {
        await api('/liff/api/items/' + encodeURIComponent(item.id), { method: 'DELETE' });
        await load();
      } catch { showStatus('削除できなかった。もう一度試してね。'); del.disabled = false; }
    });
    li.append(check, main, del);
    listEl.appendChild(li);
  }
}

async function load() {
  const data = await api('/liff/api/items');
  if (data.user && data.user.displayName) {
    document.getElementById('sub').textContent = data.user.displayName + ' さん、家族みんなで共有中';
  }
  render(data.items);
}

document.getElementById('addForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = addInput.value.trim();
  if (!name) return;
  addButton.disabled = true;
  try {
    await api('/liff/api/items', { method: 'POST', body: JSON.stringify({ name }) });
    addInput.value = '';
    await load();
  } catch { showStatus('追加できなかった。もう一度試してね。'); }
  addButton.disabled = false;
  addInput.focus();
});

clearButton.addEventListener('click', async () => {
  clearButton.disabled = true;
  try {
    await api('/liff/api/items/clear-checked', { method: 'POST' });
    await load();
  } catch { showStatus('消せなかった。もう一度試してね。'); }
  clearButton.disabled = false;
});

(async () => {
  if (!LIFF_ID) {
    showStatus('ミニアプリは準備中です。設定が終わると使えるようになります。');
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
    await load();
    addButton.disabled = false;
  } catch {
    showStatus('開けなかった。LINEのトークから開き直してね。');
  }
})();
</script>
</body>
</html>`
}
