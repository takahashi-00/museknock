import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import type { HookEvent } from '../store.ts'
import type { WorkerEnv } from '../webhook.ts'
import { isFamilyRelayStart, parseFamilyChatAdd } from '../line-family-chat.ts'

const webhook = z.object({
  events: z.array(
    z.object({
      webhookEventId: z.string().regex(/^[!-~]{1,128}$/),
      type: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
      timestamp: z.number().optional(),
      replyToken: z.string().optional(),
      source: z
        .object({
          type: z.string(),
          userId: z.string().optional(),
          groupId: z.string().optional(),
          roomId: z.string().optional(),
        })
        .optional(),
      message: z
        .object({
          id: z.string(),
          type: z.string(),
          text: z.string().optional(),
          quoteToken: z.string().optional(),
          duration: z.number().optional(),
          title: z.string().optional(),
          address: z.string().optional(),
          latitude: z.number().optional(),
          longitude: z.number().optional(),
          packageId: z.string().optional(),
          stickerId: z.string().optional(),
          mention: z
            .object({
              mentionees: z
                .array(z.object({ isSelf: z.boolean().optional() }).passthrough())
                .optional(),
            })
            .optional(),
          contentProvider: z.object({ type: z.string().optional() }).optional(),
        })
        .optional(),
      postback: z
        .object({
          data: z.string(),
          params: z
            .object({
              datetime: z.string().optional(),
              date: z.string().optional(),
              time: z.string().optional(),
            })
            .optional(),
        })
        .optional(),
      joined: z
        .object({
          members: z.array(
            z.object({ type: z.string(), userId: z.string().optional() }),
          ),
        })
        .optional(),
      unsend: z.object({ messageId: z.string().min(1).max(128) }).optional(),
    }),
  ),
})

const maxImageBytes = 2 * 1024 * 1024
const maxAudioBytes = 10 * 1024 * 1024
const imageMimeTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const lineCommands = [
  '/help',
  '/allow-group',
  '/disallow-group',
  '/chat',
  '/pending-users',
  '/approve-user',
  '/disallow-user',
  '/garbage',
]

export function isLineCommand(text: string | undefined): boolean {
  if (!text) return false
  const head = text.trim().split(/\s+/, 1)[0]
  return lineCommands.includes(head)
}

// Shopping-list display without opening the LIFF mini app: an allowlisted
// user sending exactly 「買い物リスト」 (or /list) in the 1:1 talk or an
// allowed group, or tapping a card button with this postback data, gets
// the current list back through the free Reply API. The Inbox intercepts
// these before delivery, so they never reach Muse.
export const shoppingListPostbackData = 'shopping-list:show'

export function isShoppingListRequest(text: string | undefined): boolean {
  if (!text) return false
  const trimmed = text.trim()
  return trimmed === '買い物リスト' || trimmed === '買い物リストを見せて' || trimmed === '/list'
}

function idList(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  )
}

export function lineOwnerId(env: {
  LINE_OWNER_USER_ID?: string
  LINE_ALLOWED_USER_IDS?: string
}): string | undefined {
  return env.LINE_OWNER_USER_ID?.trim() || [...idList(env.LINE_ALLOWED_USER_IDS)][0]
}

async function lineApi(
  token: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(5000),
  })
}

// Typing indicator for the 1:1 talk; LINE clears it when the reply lands
// or after loadingSeconds, whichever comes first. 1:1 only per LINE spec.
async function startLoading(token: string, userId: string) {
  try {
    await lineApi(token, 'https://api.line.me/v2/bot/chat/loading/start', {
      method: 'POST',
      body: JSON.stringify({ chatId: userId, loadingSeconds: 60 }),
    })
  } catch {
    // Cosmetic only; never block forwarding on it.
  }
}

async function profileDisplayName(
  token: string,
  url: string,
): Promise<string | undefined> {
  try {
    const response = await lineApi(token, url)
    if (response.ok) {
      const profile = (await response.json()) as { displayName?: string }
      if (profile.displayName) return profile.displayName
    }
  } catch {
    // Display names are best-effort.
  }
  return undefined
}

async function groupDisplayName(
  token: string,
  groupId: string,
  userId: string,
): Promise<string> {
  const name = await profileDisplayName(
    token,
    `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`,
  )
  return name ?? `…${userId.slice(-6)}`
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

type FetchedImage =
  | { ok: true; image: { mimeType: string; filename: string; dataBase64: string } }
  | { ok: false; reason: string }

async function fetchLineImage(token: string, messageId: string): Promise<FetchedImage> {
  let response: Response
  try {
    response = await lineApi(
      token,
      `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`,
    )
  } catch {
    return { ok: false, reason: 'download_failed' }
  }
  if (!response.ok) return { ok: false, reason: `download_http_${response.status}` }
  const mimeType = (response.headers.get('content-type') ?? '').split(';')[0].trim()
  if (!imageMimeTypes.has(mimeType)) return { ok: false, reason: 'unsupported_format' }
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > maxImageBytes) return { ok: false, reason: 'too_large' }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!bytes.length) return { ok: false, reason: 'empty' }
  if (bytes.length > maxImageBytes) return { ok: false, reason: 'too_large' }
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1]
  return {
    ok: true,
    image: { mimeType, filename: `line-image.${extension}`, dataBase64: toBase64(bytes) },
  }
}

type Transcription = { ok: true; text: string } | { ok: false; reason: string }

// Voice message -> text via Cloudflare Workers AI Whisper. The turbo
// model takes base64 audio; the plain model takes a byte array and is
// the fallback. Any failure forwards the event with a note instead, so
// the conversation never silently drops a voice message.
async function transcribeLineAudio(
  token: string,
  ai: WorkerEnv['Bindings']['AI'],
  messageId: string,
): Promise<Transcription> {
  if (!ai) return { ok: false, reason: 'ai_binding_missing' }
  let response: Response
  try {
    response = await lineApi(
      token,
      `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`,
    )
  } catch {
    return { ok: false, reason: 'download_failed' }
  }
  if (!response.ok) return { ok: false, reason: `download_http_${response.status}` }
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > maxAudioBytes) return { ok: false, reason: 'too_large' }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!bytes.length) return { ok: false, reason: 'empty' }
  if (bytes.length > maxAudioBytes) return { ok: false, reason: 'too_large' }
  try {
    const result = (await ai.run('@cf/openai/whisper-large-v3-turbo', {
      audio: toBase64(bytes),
      task: 'transcribe',
      language: 'ja',
    })) as { text?: string }
    if (result.text?.trim()) return { ok: true, text: result.text.trim() }
    return { ok: false, reason: 'empty_transcript' }
  } catch {
    // Fall through to the plain Whisper model.
  }
  try {
    const result = (await ai.run('@cf/openai/whisper', {
      audio: [...bytes],
    })) as { text?: string }
    if (result.text?.trim()) return { ok: true, text: result.text.trim() }
    return { ok: false, reason: 'empty_transcript' }
  } catch {
    return { ok: false, reason: 'transcription_failed' }
  }
}

export async function line(
  request: Request,
  env: WorkerEnv['Bindings'],
): Promise<ProviderDelivery> {
  const secret = env.LINE_CHANNEL_SECRET
  if (!secret) throw new HTTPException(503, { message: 'Configure LINE_CHANNEL_SECRET first' })
  const signature = request.headers.get('X-Line-Signature') ?? ''
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) {
    throw new HTTPException(401, { message: 'Invalid LINE signature' })
  }
  const body = await request.arrayBuffer()
  const digest = Uint8Array.from(atob(signature), (char) => char.charCodeAt(0))
  if (!(await verifyHmac('SHA-256', secret, body, digest))) {
    throw new HTTPException(401, { message: 'Invalid LINE signature' })
  }

  const parsed = webhook.safeParse(parseJson(body))
  if (!parsed.success) throw new HTTPException(400, { message: 'Invalid LINE event batch' })
  // Allowlist: 1:1 text/image/audio/location messages and postbacks from
  // listed userIds, and group text/audio/location/postbacks from listed
  // groups sent by listed users. "Listed" means the environment list or
  // a dynamic decision stored by the owner's commands (/allow-group,
  // /approve-user); a stored decision overrides the environment list.
  // Fail closed: with no list configured, nothing is forwarded.
  // Everything dropped still gets the 200 below, so LINE never retries
  // or disables the webhook. Capture mode (LINE_CAPTURE_GROUPS=1)
  // forwards group text from any group, marked with capture:true, purely
  // so the group and sender IDs can be learned. The owner's command
  // messages are forwarded from any group so an unlisted group can be
  // allowed from inside it; the Inbox intercepts them before delivery.
  // follow/memberJoined events never reach Muse: they only record the
  // user as pending until the owner approves them with /approve-user
  // (anyone can add the official account as a friend, so follow alone
  // proves nothing). Speaking in an allowed group is different: group
  // membership is the credential, so a non-allowlisted sender there is
  // auto-approved on the spot (dynamic allowlist + rich menu link, no
  // owner step) and that very message is forwarded like any approved
  // member's. A member stopped with /disallow-user is never
  // auto-approved again; the stored decision wins.
  const allowed = idList(env.LINE_ALLOWED_USER_IDS)
  const allowedGroups = idList(env.LINE_ALLOWED_GROUP_IDS)
  const captureGroups = (env.LINE_CAPTURE_GROUPS ?? '') === '1'
  const mentionOnly = (env.LINE_GROUP_MENTION_ONLY ?? '') === '1'
  const owner = lineOwnerId(env)
  const token = env.LINE_CHANNEL_ACCESS_TOKEN
  const inbox = env.INBOX.getByName('personal')

  const groupAllowed = async (groupId: string): Promise<boolean> => {
    try {
      const dynamic = await inbox.lineGroupDynamic(groupId)
      if (dynamic !== undefined) return dynamic
    } catch {
      // Fail closed to the environment list below.
    }
    return allowedGroups.has(groupId)
  }

  const userAllowed = async (userId: string | undefined): Promise<boolean> => {
    if (!userId) return false
    try {
      const dynamic = await inbox.lineUserDynamic(userId)
      if (dynamic !== undefined) return dynamic
    } catch {
      // Fail closed to the environment list below.
    }
    return allowed.has(userId)
  }

  const notePending = async (
    userId: string,
    source: string,
    groupId: string | undefined,
  ) => {
    if (userId === owner || allowed.has(userId)) return
    try {
      if ((await inbox.lineUserDynamic(userId)) !== undefined) return
    } catch {
      // Still record; approval is owner-gated either way.
    }
    let known = false
    try {
      known = await inbox.linePendingUserKnown(userId)
    } catch {
      // Fall through and fetch the display name again.
    }
    let displayName: string | undefined
    if (token && !known) {
      displayName = await profileDisplayName(
        token,
        groupId
          ? `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`
          : `https://api.line.me/v2/bot/profile/${encodeURIComponent(userId)}`,
      )
    }
    try {
      await inbox.noteLinePendingUser(userId, displayName, source, groupId)
    } catch {
      // Pending detection is best-effort; never fail the webhook.
    }
  }

  const events: Omit<HookEvent, 'source'>[] = []
  for (const event of parsed.data.events) {
    const { source } = event
    if (event.type === 'follow' && source?.type === 'user' && source.userId) {
      await notePending(source.userId, 'follow', undefined)
      continue
    }
    if (event.type === 'memberJoined' && source?.type === 'group' && source.groupId) {
      for (const member of event.joined?.members ?? []) {
        if (member.type === 'user' && member.userId) {
          await notePending(member.userId, 'memberJoined', source.groupId)
        }
      }
      continue
    }

    const isPostback = event.type === 'postback' && !!event.postback
    const message = event.message
    if (!isPostback && (event.type !== 'message' || !message)) continue
    let senderAllowed = await userAllowed(source?.userId)
    const command =
      !isPostback &&
      message!.type === 'text' && source?.userId !== undefined && source.userId === owner &&
      isLineCommand(message!.text)

    const shoppingRequest =
      (isPostback && event.postback!.data === shoppingListPostbackData) ||
      (!isPostback && message!.type === 'text' && isShoppingListRequest(message!.text))
    // Family-app chat adds and the 1:1 relay start are answered by the
    // Worker itself; in mention-only groups they still react (same as
    // the shopping-list display).
    const familyAdd =
      !isPostback && message!.type === 'text' && parseFamilyChatAdd(message!.text) !== null
    const relayStart =
      !isPostback && message!.type === 'text' && source?.type === 'user' &&
      isFamilyRelayStart(message!.text)

    // Auto-approval: a message from a non-allowlisted member of an
    // allowed group approves them immediately (unless the owner
    // stopped them before), so family members can use Muse and the
    // LIFF mini app with no approval step. The message itself then
    // flows through the normal forwarding rules below. The shopping
    // list card button counts too: tapping it in the allowed group is
    // the same group-membership proof, so a family member who taps
    // 「リストを見る」 before ever speaking is approved and answered.
    if (
      (!isPostback || shoppingRequest) &&
      !senderAllowed &&
      source?.type === 'group' &&
      source.groupId &&
      source.userId &&
      source.userId !== owner &&
      !allowed.has(source.userId) &&
      (await groupAllowed(source.groupId))
    ) {
      // A stored decision (approved or stopped) needs no action; in
      // particular a stopped member must not be re-approved.
      let decided = false
      try {
        decided = (await inbox.lineUserDynamic(source.userId)) !== undefined
      } catch {
        // Fall through; autoApproveLineUser re-checks atomically.
      }
      let displayName: string | undefined
      if (!decided && token) {
        displayName = await profileDisplayName(
          token,
          `https://api.line.me/v2/bot/group/${encodeURIComponent(source.groupId)}/member/${encodeURIComponent(source.userId)}`,
        )
      }
      try {
        if (
          !decided &&
          (await inbox.autoApproveLineGroupMember(source.userId, displayName))
        ) {
          senderAllowed = true
        }
      } catch {
        // Auto-approval is best-effort; never fail the webhook. The
        // message stays unforwarded and the next one retries.
      }
    }

    // Message types forwarded per surface. Images stay 1:1 (attached to
    // the Muse turn); audio is transcribed to text on both surfaces.
    const userTypes = ['text', 'image', 'audio', 'location']
    const groupTypes = ['text', 'audio', 'location']
    let forward = false
    if (source?.type === 'user') {
      forward =
        (senderAllowed && (isPostback || userTypes.includes(message!.type))) ||
        (command && message!.type === 'text')
    } else if (source?.type === 'group' && source.groupId) {
      if (command) forward = true
      else if (captureGroups && !isPostback && message!.type === 'text') forward = true
      else if (
        senderAllowed &&
        (isPostback || groupTypes.includes(message!.type)) &&
        (await groupAllowed(source.groupId))
      ) {
        forward =
          isPostback ||
          shoppingRequest ||
          familyAdd ||
          message!.type !== 'text' ||
          !mentionOnly ||
          (message!.mention?.mentionees ?? []).some((mentionee) => mentionee.isSelf === true)
      }
    }
    if (!forward) continue

    const { webhookEventId, replyToken, ...rest } = event
    const forwarded: Record<string, unknown> = { ...rest }
    // The quote token is a reply capability like the reply token: keep it
    // out of the notification text; it is stored on the request record.
    if (forwarded.message && typeof forwarded.message === 'object') {
      const { quoteToken: _quoteToken, ...messageRest } = forwarded.message as Record<
        string,
        unknown
      >
      forwarded.message = messageRest
    }
    if (source?.type === 'group' && captureGroups) forwarded.capture = true

    let lineImage: HookEvent['lineImage']
    // Shopping-list requests are answered by the Worker itself right
    // away: no loading animation and no sender-name lookup needed.
    // The same goes for family-app chat adds, the relay start, and a
    // relayed message (the Worker answers all of them directly).
    let relayPending = false
    if (source?.type === 'user' && source.userId && !isPostback && message!.type === 'text') {
      try {
        relayPending = await inbox.lineRelayActive(source.userId)
      } catch {
        // Cosmetic only; the Inbox re-checks the relay state anyway.
      }
    }
    if (
      source?.type === 'user' && token && !command && !shoppingRequest &&
      !familyAdd && !relayStart && !relayPending
    ) {
      await startLoading(token, source.userId!)
    }
    if (
      source?.type === 'group' && source.groupId && source.userId && token &&
      !command && !shoppingRequest
    ) {
      forwarded.senderName = await groupDisplayName(token, source.groupId, source.userId)
    }
    if (!isPostback && message!.type === 'image') {
      if (!token) {
        forwarded.imageForwarded = false
        forwarded.imageNote = 'LINE_CHANNEL_ACCESS_TOKEN is not configured; image not fetched.'
      } else if (message!.contentProvider?.type === 'external') {
        forwarded.imageForwarded = false
        forwarded.imageNote = 'Externally hosted image; not fetched.'
      } else {
        const fetched = await fetchLineImage(token, message!.id)
        if (fetched.ok) {
          lineImage = fetched.image
          forwarded.imageForwarded = true
        } else {
          forwarded.imageForwarded = false
          forwarded.imageNote =
            fetched.reason === 'too_large'
              ? 'Image exceeds 2MB and was not forwarded.'
              : `Image could not be fetched (${fetched.reason}).`
        }
      }
    }
    if (!isPostback && message!.type === 'audio') {
      if (!token) {
        forwarded.audioForwarded = false
        forwarded.audioNote = 'LINE_CHANNEL_ACCESS_TOKEN is not configured; audio not fetched.'
      } else if (message!.contentProvider?.type === 'external') {
        forwarded.audioForwarded = false
        forwarded.audioNote = 'Externally hosted audio; not fetched.'
      } else {
        const transcribed = await transcribeLineAudio(token, env.AI, message!.id)
        if (transcribed.ok) {
          forwarded.audioForwarded = true
          forwarded.transcript = transcribed.text
        } else {
          forwarded.audioForwarded = false
          forwarded.audioNote =
            transcribed.reason === 'too_large'
              ? 'Audio exceeds 10MB and was not transcribed.'
              : `Audio could not be transcribed (${transcribed.reason}).`
        }
      }
    }

    events.push({
      key: webhookEventId,
      ...(message ? { messageId: message.id } : {}),
      type: event.type.toLowerCase(),
      text: JSON.stringify(forwarded),
      ...(replyToken ? { lineReplyToken: replyToken } : {}),
      ...(message?.quoteToken ? { lineQuoteToken: message.quoteToken } : {}),
      ...(lineImage ? { lineImage } : {}),
    })
  }
  return { events, response: new Response(null) }
}
