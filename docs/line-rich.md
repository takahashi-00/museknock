# LINE rich features (fork additions)

This fork extends the LINE bridge beyond plain text. The allowlist stays
fail-closed, the 180/month Push cap stays shared between replies and
proactive sends, and the reply-only MCP role still exposes exactly one
tool (`reply_to_line`).

## Inbound

- **Typing indicator**: allowed 1:1 messages start the LINE Loading
  Animation (60s); it clears when the reply lands.
- **Images (1:1)**: image messages are fetched via the Content API
  (max 2MiB, JPEG/PNG/GIF/WebP) and attached to the Muse turn as an
  image item. Oversized or unfetchable images are forwarded as a text
  event with `imageForwarded: false` and an `imageNote`.
- **Group sender names**: group events carry `senderName` from the Group
  Member Profile API (shortened ID fallback).
- **Group reaction mode**: by default every post from an allowlisted
  sender in an allowlisted group is forwarded. Set
  `LINE_GROUP_MENTION_ONLY=1` to require an @mention of the bot instead.
- **Dynamic group allowlist**: the owner's `/allow-group` and
  `/disallow-group` commands store a per-group decision in the Worker
  that overrides `LINE_ALLOWED_GROUP_IDS`.

## Replies

- **Reply/Push auto-switch**: replies within ~50 seconds of receipt use
  the free Reply API; later replies (or a rejected reply token) use Push.
  The last bubble is tagged `[Reply]` or `[Push N/180]`. Only Push
  bubbles count against the monthly cap.
- **Long text** is split into up to 5 bubbles of 5000 chars
  (`reply_to_line` / `send_line_message` accept up to 24500 chars).
- **Quick replies**: pass `quickReplies: ["はい", "いいえ"]` to
  `reply_to_line` or the proactive send tools.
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
  - `{"type":"quickReplies","items":["はい","いいえ"]}`
  - `cards` (max 12) and `location` blocks may also carry
    `"quickReplies": [...]`.

## Proactive sends (admin role)

- `send_line_message` — text (with optional line-ui block / quick replies)
- `send_line_cards` — Flex Message carousel
- `send_line_location` — location card

All three share the same discipline: per-destination toggle
(`LINE_PROACTIVE_GROUP` / `LINE_PROACTIVE_USER`, exactly `1` enables),
destination resolved only from the allowlists, UUID idempotency key,
180/month cap charged per bubble.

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
