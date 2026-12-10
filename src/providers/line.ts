import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import type { WorkerEnv } from '../webhook.ts'

const webhook = z.object({
  events: z.array(
    z.object({
      webhookEventId: z.string().regex(/^[!-~]{1,128}$/),
      type: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
      timestamp: z.number().optional(),
      source: z
        .object({
          type: z.string(),
          userId: z.string().optional(),
          groupId: z.string().optional(),
          roomId: z.string().optional(),
        })
        .optional(),
      message: z
        .object({ id: z.string(), type: z.string(), text: z.string().optional() })
        .optional(),
      postback: z.object({ data: z.string() }).optional(),
      unsend: z.object({ messageId: z.string().min(1).max(128) }).optional(),
    }),
  ),
})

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
  // Allowlist: 1:1 text messages from listed userIds, and group text
  // messages from listed groups sent by listed users. Fail closed: with no
  // list configured, nothing is forwarded. Everything dropped (rooms,
  // non-text, unsend, unlisted users/groups) still gets the 200 below, so
  // LINE never retries or disables the webhook. Capture mode
  // (LINE_CAPTURE_GROUPS=1) forwards group text from any group, marked with
  // capture:true, purely so the group and sender IDs can be learned.
  const allowed = new Set(
    (env.LINE_ALLOWED_USER_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  )
  const allowedGroups = new Set(
    (env.LINE_ALLOWED_GROUP_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  )
  const captureGroups = (env.LINE_CAPTURE_GROUPS ?? '') === '1'
  const forwardable = parsed.data.events.filter((event) => {
    if (event.type !== 'message' || event.message?.type !== 'text') return false
    if (event.source?.type === 'user') {
      return allowed.size > 0 && !!event.source.userId && allowed.has(event.source.userId)
    }
    if (event.source?.type === 'group' && !!event.source.groupId) {
      if (captureGroups) return true
      return (
        allowedGroups.has(event.source.groupId) &&
        !!event.source.userId &&
        allowed.has(event.source.userId)
      )
    }
    return false
  })
  return {
    events: forwardable.map(({ webhookEventId, ...event }) => ({
      key: webhookEventId,
      messageId: event.message?.id,
      type: event.type.toLowerCase(),
      text: JSON.stringify(
        event.source?.type === 'group' && captureGroups ? { ...event, capture: true } : event,
      ),
    })),
    response: new Response(null),
  }
}
