import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { sideChatId } from './muse-device.ts'
import type { Inbox } from './inbox.ts'

export type McpRole = 'read' | 'admin' | 'recovery' | 'reply'

type DeliveryControls = Pick<
  DurableObjectStub<Inbox>,
  | 'status'
  | 'breakerStatus'
  | 'rearmBreaker'
  | 'sources'
  | 'listSideChats'
  | 'getSetupStatus'
  | 'beginPairing'
  | 'createBrowserSetupLink'
  | 'createSettingsLink'
  | 'sendTestNotification'
  | 'replyToLine'
  | 'sendLineMessage'
  | 'sendLineCards'
  | 'sendLineLocation'
  | 'sendLineImage'
  | 'sendLineVideo'
  | 'getLineQuota'
  | 'setupLineRichMenu'
>

const quickRepliesSchema = z
  .array(
    z.union([
      z.string().min(1).max(300),
      z.object({
        label: z.string().min(1).max(20),
        type: z
          .enum(['message', 'postback', 'datetimepicker', 'camera', 'cameraRoll', 'location'])
          .optional()
          .describe('Action type; defaults to message. postback/datetimepicker taps stay silent in the talk and arrive as postback events.'),
        text: z.string().max(300).optional().describe('Message text for type=message; defaults to the label.'),
        data: z.string().max(300).optional().describe('Postback data for type=postback/datetimepicker (required there).'),
        displayText: z.string().max(300).optional(),
        mode: z.enum(['date', 'time', 'datetime']).optional().describe('Picker mode for type=datetimepicker.'),
        initial: z.string().max(30).optional(),
        min: z.string().max(30).optional(),
        max: z.string().max(30).optional(),
      }),
    ]),
  )
  .max(13)
  .optional()
  .describe('Optional quick-reply buttons (max 13). A string sends that text as a message; an object selects a LINE action (postback, datetimepicker, camera, cameraRoll, location).')

const lineSendAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}

const readOnly = { readOnlyHint: true, openWorldHint: false }
const changeRule = { readOnlyHint: false, idempotentHint: true, openWorldHint: false }

function result(data: object): CallToolResult {
  return { structuredContent: { ...data }, content: [{ type: 'text', text: JSON.stringify(data) }] }
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

export async function handleMcp(
  request: Request,
  inbox: DeliveryControls,
  role: McpRole,
): Promise<Response> {
  const origin = request.headers.get('Origin')
  if (origin !== null && origin !== new URL(request.url).origin) {
    return new Response('Forbidden origin', { status: 403 })
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  }

  const server = new McpServer({ name: 'museknock', version: '0.1.0' })
  if (role !== 'reply') {
  server.registerTool(
    'get_setup_status',
    {
      description:
        'Check local webhook readiness, including device credentials, encrypted storage, the active destination and circuit breaker configuration. Use get_delivery_breaker to inspect remaining delivery attempts. This check makes no request to Muse.',
      annotations: readOnly,
    },
    async () => result(await inbox.getSetupStatus()),
  )

  server.registerTool(
    'list_sources',
    {
      description:
        'List webhook sources, their pause settings, and allowed event types. An empty list of types allows all types.',
      annotations: readOnly,
    },
    async () => result({ sources: await inbox.sources() }),
  )

  server.registerTool(
    'list_side_chats',
    {
      description:
        'List side chats registered with this Worker, their session IDs and the active webhook destination.',
      annotations: readOnly,
    },
    async () => result(await inbox.listSideChats()),
  )

  server.registerTool(
    'get_delivery_status',
    {
      description:
        'Look up a webhook delivery by its receipt ID. Sent means Muse acknowledged the chat post.',
      inputSchema: { id: z.uuid() },
      annotations: readOnly,
    },
    async ({ id }) => {
      const delivery = await inbox.status(id.toLowerCase())
      if (!delivery) return failure('No delivery found for this receipt ID.')
      return result(delivery)
    },
  )

  server.registerTool(
    'get_delivery_breaker',
    {
      description: 'Read the global delivery budget and the attempts used by each source.',
      annotations: readOnly,
    },
    async () => result(await inbox.breakerStatus()),
  )
  }

  if (role === 'recovery') {
    server.registerTool(
      'rearm_delivery_breaker',
      {
        description:
          'When a source or the global budget reaches its limit, fix the loop and wait for in-flight sends to finish. Use the current generation to reset all delivery budgets.',
        inputSchema: { expectedGeneration: z.number().int().positive() },
        annotations: changeRule,
      },
      async ({ expectedGeneration }) => {
        const outcome = await inbox.rearmBreaker(expectedGeneration)
        return { ...result(outcome), isError: !outcome.ok }
      },
    )
  }

  if (role === 'admin') {
    server.registerTool(
      'create_settings_link',
      {
        description: 'Issue a ten-minute, one-use link to manage side chats, source pauses and event filters in a browser. Show the link only to the account owner. The user must open the link and submit changes on the page; this tool does not change settings.',
        annotations: { readOnlyHint: false, openWorldHint: false },
      },
      async () => {
        const issued = await inbox.createSettingsLink()
        return result({
          url: new URL('/v1/setup/settings/' + issued.token, request.url).toString(),
          expiresAt: new Date(issued.expiresAt).toISOString(),
        })
      },
    )

    server.registerTool(
      'create_browser_setup_link',
      {
        description: 'Issue a one-use, ten-minute browser link to authorize this Worker as a Muse Gadget. Pass the session ID of the side chat where the user requested setup. Muse does not send the chat ID in MCP request metadata; include it as sessionId. Successful setup registers that chat and sends a completion notification there. If the ID is unknown, ask the user for the side chat URL. The Worker must have MUSE_SDK_TOKEN configured. A paired Worker must be reset before another link can be issued. Show the link only to the account owner.',
        inputSchema: { sessionId: z.string().regex(sideChatId).describe('Session ID of the requesting Muse side chat.') },
        annotations: { readOnlyHint: false, openWorldHint: false },
      },
      async ({ sessionId }) => {
        const issued = await inbox.createBrowserSetupLink(sessionId)
        if (issued.state !== 'issued') return failure(
          issued.state === 'missing_sdk_token' ? 'Set MUSE_SDK_TOKEN in the Worker secrets.' :
          issued.state === 'configured' ? 'This Worker is already paired. Reset the setup before requesting another browser link.' :
          'Browser setup is unavailable. Check the Worker credential encryption key and pairing settings.',
        )
        return result({
          url: new URL('/v1/setup/browser/' + issued.token, request.url).toString(),
          expiresAt: new Date(issued.expiresAt).toISOString(),
          nodeId: issued.nodeId,
          sessionId,
        })
      },
    )

    server.registerTool(
      'begin_muse_pairing',
      {
        description: 'Get setup instructions or the existing pairing and its last verification result. Set replace only when the operator requests reauthorization. Takes no credentials.',
        inputSchema: { replace: z.boolean().optional() },
        annotations: readOnly,
      },
      async ({ replace }) => {
        const pairing = await inbox.beginPairing(replace)
        if (pairing.state === 'managed_by_secrets') return {
          ...failure('Correct the three Muse bootstrap secrets in Cloudflare, or remove all three together before replacing this stored pairing.'),
          structuredContent: { state: pairing.state },
        }
        if (pairing.state === 'unavailable') return failure('Check the Worker encryption key and Muse credential configuration.')
        if (pairing.state === 'configured') return result(pairing)
        return result({
          ...pairing,
          instructions: [
            'On a Bluetooth-enabled Mac with Node.js and uv, open the MuseKnock repository in Finder and double-click Pair MuseKnock.command.',
            pairing.replaces ? 'Select Replace existing pairing on the local page.' : 'Select Start pairing on the local page after entering the credentials.',
            'For the terminal alternative, install dependencies with npm ci first.',
            pairing.replaces ? 'Run npm run pair -- --replace.' : 'Run npm run pair.',
            'Enter the Worker URL, admin token and Gadget SDK token in the local pairing interface.',
            'On your phone, use a Bluetooth LE tool to write the one-time code shown on the Mac.',
            'When the Mac confirms the phone, disconnect the tool and select the printed gadget name in the Muse app on that phone.',
            'Then ask Muse for a settings link and register your existing side chat in the browser.',
          ].join(' '),
        })
      },
    )

    server.registerTool(
      'send_test_notification',
      {
        description:
          'When the user asks for a test, queue a fixed test notification to the active side chat. Use get_delivery_status with the returned receipt ID to check delivery.',
        inputSchema: {
          requestId: z
            .uuid()
            .describe('Generate a UUID for each new test and reuse it when retrying that test.'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ requestId }) => {
        const receipt = await inbox.sendTestNotification(requestId)
        if ('invalidBreaker' in receipt) return failure('Correct CIRCUIT_BREAKER and retry with the same request ID.')
        if ('credentialStorageUnavailable' in receipt)
          return failure('Check CREDENTIAL_ENCRYPTION_KEY and saved credentials in the Worker deployment.')
        if ('missingDevice' in receipt)
          return failure('Configure valid Muse device credentials in the Worker secrets first.')
        if ('noDestination' in receipt)
          return failure('Register a destination side chat on the settings page first, using an existing side chat ID.')
        if ('limited' in receipt)
          return failure(
            'Test notification rate limit reached. Retry in 60 seconds with the same request ID.',
          )
        return result(receipt)
      },
    )

    const lineSendOutcome = (
      outcome: Awaited<ReturnType<DeliveryControls['sendLineMessage']>>,
    ): CallToolResult => {
      switch (outcome.state) {
        case 'sent':
          return result(outcome)
        case 'already_sent':
          return failure('This send ID was already delivered.')
        case 'in_progress':
          return failure('This message is already being sent. Retry shortly.')
        case 'limit_reached':
          return failure(`Monthly LINE push limit reached (${outcome.count} sent this month).`)
        case 'unconfigured':
          return failure('Set LINE_CHANNEL_ACCESS_TOKEN in the Worker secrets first.')
        case 'disabled':
          return failure('Proactive sends to this destination are disabled in the Worker secrets.')
        case 'no_destination':
          return failure('No destination is configured in the Worker allowlists for this send.')
        case 'send_failed':
          return failure(
            `LINE did not accept the message (${outcome.outcome}). Retry with the same send ID.`,
          )
      }
    }
    const sendIdSchema = z
      .uuid()
      .describe('UUID for this message; reuse the same ID when retrying the same message.')
    const destinationSchema = z
      .enum(['group', 'user'])
      .describe("'group' for the family group, 'user' for the owner 1:1.")
    const proactiveNote =
      'Each destination is enabled separately in the Worker secrets (LINE_PROACTIVE_GROUP / LINE_PROACTIVE_USER); a disabled destination refuses. The destination ID comes from the Worker allowlists, never from the caller. Sends share the 180/month LINE push cap with replies, charged per recipient (a group push costs the member count). Generate a UUID sendId for each new message and reuse it when retrying that message.'

    server.registerTool(
      'send_line_message',
      {
        description:
          'Send a proactive LINE text message to a pre-configured destination: the allowlisted family group or the owner (1:1). Long text is split into up to 5 bubbles. A ```line-ui JSON block in the text renders as cards, a location, a sticker, or quick replies. ' +
          proactiveNote,
        inputSchema: {
          sendId: sendIdSchema,
          destination: destinationSchema,
          text: z.string().min(1).max(24500).describe('Message text to send.'),
          quickReplies: quickRepliesSchema,
        },
        annotations: lineSendAnnotations,
      },
      async ({ sendId, destination, text, quickReplies }) =>
        lineSendOutcome(await inbox.sendLineMessage(sendId, destination, text, quickReplies)),
    )

    server.registerTool(
      'send_line_cards',
      {
        description:
          'Send proactive LINE Flex Message cards (carousel when more than one) to a pre-configured destination: the allowlisted family group or the owner (1:1). Each card has a title, optional text lines, an optional https image, and up to 4 buttons (message buttons send their text back as a user message; url buttons open an https link; data buttons send a silent postback — data "shopping-list:show" makes the Worker reply with the current shopping list in the talk). ' +
          proactiveNote,
        inputSchema: {
          sendId: sendIdSchema,
          destination: destinationSchema,
          cards: z
            .array(
              z.object({
                title: z.string().min(1).max(200),
                text: z.string().max(1000).optional(),
                imageUrl: z.string().url().startsWith('https://').optional(),
                buttons: z
                  .array(
                    z.object({
                      label: z.string().min(1).max(40),
                      text: z.string().max(300).optional()
                        .describe('Text sent as a user message when tapped. Defaults to the label.'),
                      url: z.string().url().startsWith('https://').optional()
                        .describe('https link opened when tapped; takes precedence over data and text.'),
                      data: z.string().min(1).max(300).optional()
                        .describe('Postback data sent silently when tapped; takes precedence over text. "shopping-list:show" replies with the shopping list.'),
                      displayText: z.string().max(300).optional()
                        .describe('Text shown in the talk for a data (postback) button tap.'),
                    }),
                  )
                  .max(4)
                  .optional(),
              }),
            )
            .min(1)
            .max(12),
          quickReplies: quickRepliesSchema,
        },
        annotations: lineSendAnnotations,
      },
      async ({ sendId, destination, cards, quickReplies }) =>
        lineSendOutcome(await inbox.sendLineCards(sendId, destination, cards, quickReplies)),
    )

    server.registerTool(
      'send_line_location',
      {
        description:
          'Send a proactive LINE location card (map pin) to a pre-configured destination: the allowlisted family group or the owner (1:1). ' +
          proactiveNote,
        inputSchema: {
          sendId: sendIdSchema,
          destination: destinationSchema,
          title: z.string().min(1).max(100),
          address: z.string().min(1).max(100),
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
          quickReplies: quickRepliesSchema,
        },
        annotations: lineSendAnnotations,
      },
      async ({ sendId, destination, title, address, latitude, longitude, quickReplies }) =>
        lineSendOutcome(
          await inbox.sendLineLocation(
            sendId, destination, { title, address, latitude, longitude }, quickReplies,
          ),
        ),
    )

    server.registerTool(
      'send_line_image',
      {
        description:
          'Send a proactive LINE image message to a pre-configured destination: the allowlisted family group or the owner (1:1). The image is shown at full aspect ratio in the talk (unlike a Flex card hero image, which is cropped). imageUrl must be an https JPEG/PNG up to 10MB; previewUrl an https JPEG/PNG up to 1MB. When previewUrl is omitted the original doubles as the preview, so it must then also be at most 1MB. ' +
          proactiveNote,
        inputSchema: {
          sendId: sendIdSchema,
          destination: destinationSchema,
          imageUrl: z.string().url().startsWith('https://')
            .describe('https URL of the original image (JPEG/PNG, max 10MB).'),
          previewUrl: z.string().url().startsWith('https://').optional()
            .describe('https URL of the preview image (JPEG/PNG, max 1MB). Defaults to imageUrl.'),
          quickReplies: quickRepliesSchema,
        },
        annotations: lineSendAnnotations,
      },
      async ({ sendId, destination, imageUrl, previewUrl, quickReplies }) =>
        lineSendOutcome(
          await inbox.sendLineImage(sendId, destination, imageUrl, previewUrl, quickReplies),
        ),
    )

    server.registerTool(
      'send_line_video',
      {
        description:
          'Send a proactive LINE video message to a pre-configured destination: the allowlisted family group or the owner (1:1). videoUrl must be an https MP4 up to 200MB; previewUrl an https JPEG/PNG up to 1MB shown before playback. ' +
          proactiveNote,
        inputSchema: {
          sendId: sendIdSchema,
          destination: destinationSchema,
          videoUrl: z.string().url().startsWith('https://')
            .describe('https URL of the MP4 video (max 200MB).'),
          previewUrl: z.string().url().startsWith('https://')
            .describe('https URL of the preview image (JPEG/PNG, max 1MB).'),
          quickReplies: quickRepliesSchema,
        },
        annotations: lineSendAnnotations,
      },
      async ({ sendId, destination, videoUrl, previewUrl, quickReplies }) =>
        lineSendOutcome(
          await inbox.sendLineVideo(sendId, destination, videoUrl, previewUrl, quickReplies),
        ),
    )

    server.registerTool(
      'get_line_quota',
      {
        description:
          'Read the monthly LINE Push usage: the local counter, the measured consumption from the LINE quota API, the effective count the 180/month guard uses, and the family group recipient charge.',
        annotations: readOnly,
      },
      async () => {
        const outcome = await inbox.getLineQuota()
        if (outcome.state === 'unconfigured') {
          return failure('Set LINE_CHANNEL_ACCESS_TOKEN in the Worker secrets first.')
        }
        return result(outcome)
      },
    )

    server.registerTool(
      'setup_line_rich_menu',
      {
        description:
          'Create (or replace) the family rich menu with the embedded Muse artwork and link it to the owner and already-approved family members. It is never set as the default menu; newly approved members are linked automatically by the /approve-user LINE command.',
        annotations: lineSendAnnotations,
      },
      async () => {
        const outcome = await inbox.setupLineRichMenu()
        if (outcome.state === 'unconfigured') {
          return failure('Set LINE_CHANNEL_ACCESS_TOKEN in the Worker secrets first.')
        }
        if (outcome.state === 'send_failed') {
          return failure(`LINE did not accept the rich menu (${outcome.outcome}).`)
        }
        return result(outcome)
      },
    )
  }

  if (role === 'reply') {
    server.registerTool(
      'reply_to_line',
      {
        description:
          'Reply once to a LINE user whose message arrived through this Worker. Pass the delivery ID from the LINE notification and the reply text; the Worker resolves the destination from that delivery. A delivery can be answered only once. Replies within about 50 seconds use the free Reply API; later replies use Push and count toward the 180/month cap per recipient (a group reply costs the member count). Long text is split into up to 5 bubbles. The reply quotes the incoming message by default when it carried a quoteToken (pass quote:false to suppress). In a group, pass mention:true (or "mention":true in the line-ui block) to @mention the sender. The text may contain one ```line-ui JSON block rendered as rich UI: {"type":"cards","cards":[{"title":"...","text":"...","imageUrl":"https://...","buttons":[{"label":"...","text":"..."}]}]}, {"type":"location","title":"...","address":"...","latitude":35.0,"longitude":139.0}, {"type":"sticker","packageId":"446","stickerId":"1988"}, or {"type":"quickReplies","items":["はい","いいえ"]}; cards/location/sticker blocks may also carry "quickReplies":[...], whose items may be action objects such as {"label":"日時","type":"datetimepicker","data":"remind","mode":"datetime"} or {"label":"現在地","type":"location"}.',
        inputSchema: {
          id: z.uuid().describe('Delivery ID of the LINE notification being answered.'),
          text: z
            .string()
            .min(1)
            .max(24500)
            .describe('Reply text to send to the LINE user.'),
          quickReplies: quickRepliesSchema,
          quote: z
            .boolean()
            .optional()
            .describe('Quote the incoming message (default true when it carried a quoteToken).'),
          mention: z
            .boolean()
            .optional()
            .describe('Group replies only: @mention the sender at the head of the reply.'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ id, text, quickReplies, quote, mention }) => {
        const outcome = await inbox.replyToLine(id, text, quickReplies, { quote, mention })
        switch (outcome.state) {
          case 'replied':
            return result(outcome)
          case 'missing':
            return failure('No LINE request found for this delivery ID.')
          case 'already_replied':
            return failure('This LINE message already has a reply.')
          case 'in_progress':
            return failure('A reply to this LINE message is already being sent. Retry shortly.')
          case 'limit_reached':
            return failure(`Monthly LINE push limit reached (${outcome.count} sent this month).`)
          case 'unconfigured':
            return failure('Set LINE_CHANNEL_ACCESS_TOKEN in the Worker secrets first.')
          case 'send_failed':
            return failure(
              `LINE did not accept the reply (${outcome.outcome}). Retry with the same delivery ID.`,
            )
        }
      },
    )
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    // Long LINE replies (24500 chars, mostly multibyte) need the headroom.
    maxRequestBodySize: 160 * 1024,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await server.close()
  }
}
