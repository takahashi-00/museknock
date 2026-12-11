# LINE rich features (fork additions)

This fork extends the LINE bridge beyond plain text. The allowlist stays
fail-closed, the 180/month Push cap stays shared between replies and
proactive sends, and the reply-only MCP role still exposes exactly one
tool (`reply_to_line`).

## Push charging and quota guard

LINE charges Push **per recipient, not per bubble**: a 1:1 push costs 1,
a group push costs the group member count (Group Member Count API,
cached 1 hour; stale cache, then a conservative fallback of 10, on fetch
failure). The guard's effective monthly count is the measured
consumption from `GET /v2/bot/message/quota/consumption` (cached 5
minutes) plus local increments since that measurement, falling back to
the local counter when the API is unreachable. The admin tool
`get_line_quota` reports local count, measured usage, effective count,
and the group recipient charge.

## Inbound

- **Typing indicator**: allowed 1:1 messages start the LINE Loading
  Animation (60s); it clears when the reply lands. LINE does not offer
  it in group chats.
- **Images (1:1)**: image messages are fetched via the Content API
  (max 2MiB, JPEG/PNG/GIF/WebP) and attached to the Muse turn as an
  image item. Oversized or unfetchable images are forwarded as a text
  event with `imageForwarded: false` and an `imageNote`.
- **Voice messages (1:1 and group)**: audio is fetched via the Content
  API (max 10MiB) and transcribed with Cloudflare Workers AI Whisper
  (`@cf/openai/whisper-large-v3-turbo`, plain `@cf/openai/whisper`
  fallback; requires the `AI` binding in `wrangler.jsonc`). The event
  carries `transcript` and `audioForwarded: true`; failures forward
  with `audioForwarded: false` and an `audioNote` instead of dropping
  the message.
- **Location messages (1:1 and group)**: latitude/longitude/address are
  forwarded as-is.
- **Postbacks**: postback events (including datetimepicker results in
  `postback.params`) forward like messages, with the same allowlist and
  reply-token handling. Tapping a postback/datetimepicker quick reply
  stays silent in the talk. Exception: postback data
  `shopping-list:show` is answered by the Worker itself (see
  "Shopping list in the talk" below) and never forwarded.
- **Group sender names**: group events carry `senderName` from the Group
  Member Profile API (shortened ID fallback).
- **Group reaction mode**: by default every post from an allowlisted
  sender in an allowlisted group is forwarded. Set
  `LINE_GROUP_MENTION_ONLY=1` to require an @mention of the bot instead.
- **Dynamic group allowlist**: the owner's `/allow-group` and
  `/disallow-group` commands store a per-group decision in the Worker
  that overrides `LINE_ALLOWED_GROUP_IDS`.
- **Family member detection and auto-approval**: speaking in an
  allowed group auto-approves a non-allowlisted member on the spot —
  group membership is the credential, so family members need no
  approval step. Auto-approval adds them to the dynamic user allowlist
  (overriding `LINE_ALLOWED_USER_IDS`, display name from the Group
  Member Profile API), links the family rich menu, and that very
  message is forwarded like any approved member's; the LIFF mini app
  opens for them too, since it uses the same allowlist. `follow` and
  `memberJoined` events still only record the user in a pending list
  for the owner's `/approve-user` (anyone can add the official account
  as a friend, so follow alone proves nothing). `/disallow-user` stops
  a member and unlinks the menu; a stopped member speaking in the
  group again is never auto-approved back.

## Replies

- **Reply/Push auto-switch**: replies within ~50 seconds of receipt use
  the free Reply API; later replies (or a rejected reply token) use
  Push, charged per recipient as above.
- **Quote replies**: on by default when the incoming message carried a
  `quoteToken` (attached to the first text bubble). Suppress with
  `quote: false` on `reply_to_line` or `"quote": false` in the line-ui
  block.
- **Mentions**: group replies can @mention the sender via
  `mention: true` on `reply_to_line` or `"mention": true` in the
  line-ui block; the first bubble becomes textV2 with a `{sender}`
  placeholder.
- **Long text** is split into up to 5 bubbles of 5000 chars
  (`reply_to_line` / `send_line_message` accept up to 24500 chars).
- **Quick replies**: `quickReplies` on `reply_to_line` and the
  proactive send tools. Items are label strings (message action) or
  action objects: `{"label":"日時","type":"datetimepicker","data":"remind","mode":"datetime"}`,
  `{"label":"現在地","type":"location"}`, `camera`, `cameraRoll`, and
  silent `postback`.
- **Rich block**: one fenced block in the reply text renders as rich UI
  and is removed from the plain text. Malformed blocks fall back to
  plain text, so a reply is never lost.

  ````markdown
  ```line-ui
  {"type":"cards","cards":[{"title":"候補A","text":"説明","imageUrl":"https://example.com/a.jpg","buttons":[{"label":"選ぶ","text":"Aを選ぶ"},{"label":"開く","url":"https://example.com"}]}],"quickReplies":["やめる"]}
  ```
  ````

  Other shapes:

  - `{"type":"location","title":"駅","address":"住所","latitude":35.68,"longitude":139.76}`
  - `{"type":"sticker","packageId":"446","stickerId":"1988"}`
  - `{"type":"quickReplies","items":["はい","いいえ"]}`
  - `cards` / `location` / `sticker` blocks may also carry
    `"quickReplies": [...]`, `"mention": true`, `"quote": false`.

## Proactive sends (admin role)

- `send_line_message` — text (with optional line-ui block / quick replies)
- `send_line_cards` — Flex Message carousel
- `send_line_location` — location card
- `send_line_image` — image message at full aspect ratio
  (`imageUrl` https JPEG/PNG ≤10MB, optional `previewUrl` ≤1MB;
  without a preview the original doubles as preview and must fit 1MB).
  Use this instead of a Flex hero image for tall artwork — heroes are
  cropped to 20:13.
- `get_line_quota` — monthly Push usage snapshot
- `setup_line_rich_menu` — create/replace the family rich menu (below)

All sends share the same discipline: per-destination toggle
(`LINE_PROACTIVE_GROUP` / `LINE_PROACTIVE_USER`, exactly `1` enables),
destination resolved only from the allowlists, UUID idempotency key,
180/month cap charged per recipient.

## Family rich menu

`setup_line_rich_menu` creates the 3x2 family menu (買い物リスト /
今日の予定 / 天気 / 調べもの / 家族へ連絡 / ヘルプ, message actions;
2500x1686 JPEG embedded in `src/line-rich-menu-image.ts`) and uploads
its image. It is **never set as the default menu**; it is linked per
user to the owner (on setup) and to approved family members (on
`/approve-user` or auto-approval from group speech, and re-linked on
setup). `/disallow-user` unlinks.
Superseded menus with the same name are deleted after re-linking.

## LIFF mini app: Muse 家族アプリ (family app)

`GET /liff/` serves a single-page LIFF app with a bottom tab bar;
family features are added as tabs in this one app (no new LIFF apps).
The endpoint URL registered in the LINE console is
`https://museknock.yusaku07240.workers.dev/liff/`. The design follows
the rich-menu artwork: cream background, pastel cards (pink / mint /
blue), rounded chunky buttons with a slight 3D shadow, inline SVG
icons, sticky add forms, and large tap targets. Tabs:

- **買い物リスト** (pink): list, add, check off, delete, and
  clear-checked, on one shared list stored in the Durable Object
  (`line_shopping_items`, max 500 items).
- **家族メモ** (mint): family contact/伝言 memos (`line_family_memos`,
  max 200, text up to 500 chars), newest first with author name and
  time. Only the author or the owner can delete a memo.
- **家族の予定** (blue): family schedule (`line_family_events`, max
  200): date + title (up to 100 chars) + optional note (up to 500
  chars) + author. Upcoming entries first in date order, past entries
  dimmed at the bottom. Only the author or the owner can delete.

Auth: the client sends the LIFF ID token as a Bearer token to the API
(`/liff/api/items` GET/POST, `PATCH`/`DELETE /liff/api/items/:id`,
`POST /liff/api/items/clear-checked`; `/liff/api/memos` and
`/liff/api/events` GET/POST, `DELETE .../:id`). The Worker verifies it
via `POST https://api.line.me/oauth2/v2.1/verify` with
`client_id = LIFF_CHANNEL_ID`, then applies the same allowlist as
inbound messages (owner + approved/auto-approved family members;
dynamic row decides, env list otherwise). Everyone else gets 403.
Deleting someone else's memo/event returns 403; a missing one 404.
GET responses include `user: { userId, displayName, isOwner }` so the
client only shows delete buttons where they will work.

Configuration (plain vars in `wrangler.jsonc`, not secrets):

- `LIFF_ID` — the LIFF app ID (`2013120410-gE8ARJg0`). Used to init
  the LIFF SDK on the page and, when set, to make the rich menu's
  買い物リスト area a URI action to `https://liff.line.me/<LIFF_ID>`
  (re-run `setup_line_rich_menu` after changing it; unset keeps the
  message action).
- `LIFF_CHANNEL_ID` — the LINE Login channel ID (`2013120410`,
  channel 「Museミニアプリ」, same provider as the Messaging API
  channel, scopes `openid` + `profile`). Unset closes the API
  (fail-closed) while the page still renders a 準備中 notice.

The LINE Login channel must live under the same provider as the
Messaging API channel, or user IDs will not match the allowlist.

### Shopping list in the talk (no app needed)

An allowlisted user can see the list without opening the mini app:
sending exactly 「買い物リスト」 (or 「買い物リストを見せて」 / `/list`)
in the 1:1 talk or an allowed group, or tapping a card button with
postback data `shopping-list:show`, makes the Worker reply directly
through the free Reply API — unchecked items with who added them,
checked ones as a count, and the LIFF URL for editing — without
forwarding anything to Muse. Card buttons support this via the
`data` field on `send_line_cards` buttons (silent postback; `url`
takes precedence). A family member whose first group message (or
first tap on the 「リストを見る」 button) is this request is
auto-approved first, then answered, same as any group speech.

## LINE commands (owner only)

Answered through the free Reply API, never forwarded to Muse. The owner
is `LINE_OWNER_USER_ID`, or the first entry of `LINE_ALLOWED_USER_IDS`.

- `/help` — command list
- `/allow-group` / `/disallow-group` — run inside a group to toggle
  forwarding for that group
- `/chat` — list registered side chats (quick-reply buttons included)
- `/chat <番号/名前>` — route this talk (1:1 or group) to that side chat
- `/chat add <名前> <URL>` — register a side chat and route to it
- `/chat reset` — back to the default active side chat
- `/pending-users` — family members awaiting approval
- `/approve-user <番号|all>` — approve (allowlist + rich menu link)
- `/disallow-user [番号]` — list approved members / stop one

### Chat adds, morning notice, garbage days, family relay

Family members can add to the mini app straight from the talk (1:1 or
allowed group, allowlisted/auto-approved senders only). The Worker
intercepts unambiguous patterns before delivery, writes to the same
DO tables the LIFF app uses, and confirms through the free Reply API;
nothing is forwarded to Muse:

- 「牛乳買って」「牛乳、卵とパン買ってきて」「買い物リストに洗剤」
  「トイレットペーパー追加して」 → shopping list (、・と separated).
  Quantities ride along in the item name wherever written:
  「コーヒー買って2本」「卵買ってきて3個」「コーヒーを2本買って」
  「コーヒー2本買って」 all add 「コーヒー 2本」
- 「メモ：…」「メモして …」 → family memo
- 「予定：12/25 クリスマス」「予定：明日 病院」
  「予定：2027-01-01 初詣」 → family schedule (M/D rolls to next
  year once passed)

Patterns are deliberately strict: sentences like
「明日買い物行くから牛乳買っておいて」 or 「牛乳買ってくれる？」 do
not match and forward to Muse as usual. Parsing lives in
`src/line-family-chat.ts`.

The confirmation reply carries a Flex card next to the text (same
free Reply call): shopping adds show 「買い物リスト」 with the added
items and the unchecked count, plus 「リストを見る」 (postback
`shopping-list:show`) and 「アプリを開く」 (LIFF URL from `LIFF_ID`)
buttons; memo and schedule adds show their own card with the
「アプリを開く」 button. Without `LIFF_ID` the app button is omitted
(memo/schedule then confirm by text only).

**Morning notice** (disabled 2026-12-11 at the owner's request —
「朝通知は不要」): the Cron Trigger (`30 22 * * *` UTC = 7:30 JST)
was removed from `wrangler.jsonc`, so nothing is sent. The handler
(`sendLineMorningNotice`) and its tests remain; re-adding
`30 22 * * *` to `triggers.crons` re-enables it. When enabled it
sends one short message to the family group — today's family
schedule, Kasukabe weather from Open-Meteo (35.98, 139.75, no API
key; the line is dropped if the fetch fails), garbage day, and the
unchecked shopping count. It rides the proactive discipline:
`LINE_PROACTIVE_GROUP` must be `1`, the shared 180/month cap applies
charged per recipient (group of 4 = 4/day, about 120/month), and a
per-date claim keeps it to once a day.

**Garbage days** are owner-configured (empty by default, so no line
until set): `/garbage 月,木 燃えるゴミ` sets, `/garbage` lists,
`/garbage 削除 燃えるゴミ` deletes. Stored in DO table
`line_garbage_days`; when the morning notice is enabled it adds
「今日は◯◯の日です」 (the notice is currently disabled, see above).

**Family relay**: the rich-menu 「家族へ連絡」 button sends
「家族へ連絡したい」 in the 1:1 talk; the Worker asks for the
message (quick reply 「やめる」 to cancel) and relays the sender's
next message within 10 minutes to the family group as
「【伝言】◯◯さんから …」, then confirms in the 1:1 talk. The relay
push respects the group toggle and the shared cap; state is per user
in DO table `line_relay_state`. A pending relay wins over the
chat-add patterns, so the relayed text goes out verbatim.
