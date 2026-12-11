import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import type { HookEvent } from '../store.ts'
import type { WorkerEnv } from '../webhook.ts'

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
      postback: z.object({ data: z.string() }).optional(),
      unsend: z.object({ messageId: z.string().min(1).max(128) }).optional(),
    }),
  ),
})

type LineEvent = z.infer<typeof webhook>['events'][number]

const maxImageBytes = 2 * 1024 * 1024
const imageMimeTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const lineCommands = ['/help', '/allow-group', '/disallow-group', '/chat']

export function isLineCommand(text: string | undefined): boolean {
  if (!text) return false
  const head = text.trim().split(/\s+/, 1)[0]
  return lineCommands.includes(head)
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
// or after loadingSeconds, whichever comes first.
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

async function groupDisplayName(
  token: string,
  groupId: string,
  userId: string,
): Promise<string> {
  try {
    const response = await lineApi(
      token,
      `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`,
    )
    if (response.ok) {
      const profile = (await response.json()) as { displayName?: string }
      if (profile.displayName) return profile.displayName
    }
  } catch {
    // Fall through to the shortened ID label.
  }
  return `…${userId.slice(-6)}`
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
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1]
  return {
    ok: true,
    image: { mimeType, filename: `line-image.${extension}`, dataBase64: btoa(binary) },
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
  // Allowlist: 1:1 text/image messages from listed userIds, and group text
  // messages from listed groups sent by listed users. Fail closed: with no
  // list configured, nothing is forwarded. Everything dropped (rooms,
  // non-text, unsend, unlisted users/groups) still gets the 200 below, so
  // LINE never retries or disables the webhook. Capture mode
  // (LINE_CAPTURE_GROUPS=1) forwards group text from any group, marked with
  // capture:true, purely so the group and sender IDs can be learned.
  // Group allowlisting can also be managed at runtime by the owner's
  // /allow-group and /disallow-group commands (stored in the Inbox DO);
  // a stored decision overrides the environment list. The owner's command
  // messages are forwarded from any group so an unlisted group can be
  // allowed from inside it; the Inbox intercepts them before delivery.
  const allowed = idList(env.LINE_ALLOWED_USER_IDS)
  const allowedGroups = idList(env.LINE_ALLOWED_GROUP_IDS)
  const captureGroups = (env.LINE_CAPTURE_GROUPS ?? '') === '1'
  const mentionOnly = (env.LINE_GROUP_MENTION_ONLY ?? '') === '1'
  const owner = lineOwnerId(env)
  const token = env.LINE_CHANNEL_ACCESS_TOKEN

  const groupAllowed = async (groupId: string): Promise<boolean> => {
    try {
      const dynamic = await env.INBOX.getByName('personal').lineGroupDynamic(groupId)
      if (dynamic !== undefined) return dynamic
    } catch {
      // Fail closed to the environment list below.
    }
    return allowedGroups.has(groupId)
  }

  const events: Omit<HookEvent, 'source'>[] = []
  for (const event of parsed.data.events) {
    if (event.type !== 'message' || !event.message) continue
    const { source, message } = event
    const senderAllowed = !!source?.userId && allowed.size > 0 && allowed.has(source.userId)
    const command =
      message.type === 'text' && source?.userId !== undefined && source.userId === owner &&
      isLineCommand(message.text)

    let forward = false
    if (source?.type === 'user') {
      forward =
        (senderAllowed && (message.type === 'text' || message.type === 'image')) ||
        (command && message.type === 'text')
    } else if (source?.type === 'group' && source.groupId && message.type === 'text') {
      if (command) forward = true
      else if (captureGroups) forward = true
      else if (senderAllowed && (await groupAllowed(source.groupId))) {
        forward =
          !mentionOnly ||
          (message.mention?.mentionees ?? []).some((mentionee) => mentionee.isSelf === true)
      }
    }
    if (!forward) continue

    const { webhookEventId, replyToken, ...rest } = event
    const forwarded: Record<string, unknown> = { ...rest }
    if (source?.type === 'group' && captureGroups) forwarded.capture = true

    let lineImage: HookEvent['lineImage']
    if (source?.type === 'user' && token && !command) {
      await startLoading(token, source.userId!)
    }
    if (source?.type === 'group' && source.groupId && source.userId && token && !command) {
      forwarded.senderName = await groupDisplayName(token, source.groupId, source.userId)
    }
    if (message.type === 'image') {
      if (!token) {
        forwarded.imageForwarded = false
        forwarded.imageNote = 'LINE_CHANNEL_ACCESS_TOKEN is not configured; image not fetched.'
      } else if (message.contentProvider?.type === 'external') {
        forwarded.imageForwarded = false
        forwarded.imageNote = 'Externally hosted image; not fetched.'
      } else {
        const fetched = await fetchLineImage(token, message.id)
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

    events.push({
      key: webhookEventId,
      messageId: message.id,
      type: event.type.toLowerCase(),
      text: JSON.stringify(forwarded),
      ...(replyToken ? { lineReplyToken: replyToken } : {}),
      ...(lineImage ? { lineImage } : {}),
    })
  }
  return { events, response: new Response(null) }
}
