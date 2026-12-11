// LINE message composition helpers: text splitting, quick replies, Flex
// cards, location cards, and the ```line-ui rich block embedded in reply
// text. Pure functions only; the actual API calls live in inbox.ts.

export type LineMessage = Record<string, unknown>

// LIFF app IDs look like "1234567890-AbCdEfGh". Anything else is treated
// as unconfigured so a stray env value can never break the page or the
// rich menu.
const liffIdPattern = /^[0-9]+-[A-Za-z0-9_-]+$/

export function validLiffId(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && liffIdPattern.test(trimmed) ? trimmed : undefined
}

// Card button: url opens a link, data sends a silent postback event,
// otherwise text is sent back as a user message. Precedence in that order.
export type LineCardButton = {
  label: string
  text?: string
  url?: string
  data?: string
  displayText?: string
}
export type LineCard = {
  title: string
  text?: string
  imageUrl?: string
  buttons?: LineCardButton[]
}
export type LineLocation = {
  title: string
  address: string
  latitude: number
  longitude: number
}

// Quick-reply button: a plain string sends that text as a message; the
// object form selects a LINE action (postback stays silent in the talk,
// datetimepicker/camera/location open the native pickers).
export type LineQuickReply =
  | string
  | {
      label: string
      type?: 'message' | 'postback' | 'datetimepicker' | 'camera' | 'cameraRoll' | 'location'
      text?: string
      data?: string
      displayText?: string
      mode?: 'date' | 'time' | 'datetime'
      initial?: string
      min?: string
      max?: string
    }

export const lineMaxBubbles = 5
export const lineMaxTextChars = 5000

// Split long text into at most maxBubbles bubbles of at most maxChars each,
// preferring newline, then space, boundaries. Text beyond the total capacity
// is truncated with an ellipsis in the last bubble.
export function splitLineText(
  text: string,
  maxBubbles = lineMaxBubbles,
  maxChars = lineMaxTextChars,
): string[] {
  if (text.length <= maxChars) return [text]
  const bubbles: string[] = []
  let rest = text
  while (rest.length > maxChars && bubbles.length < maxBubbles - 1) {
    let cut = rest.lastIndexOf('\n', maxChars)
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf(' ', maxChars)
    if (cut < maxChars * 0.5) cut = maxChars
    bubbles.push(rest.slice(0, cut).replace(/\s+$/, ''))
    rest = rest.slice(cut).replace(/^\s+/, '')
  }
  if (rest.length > maxChars) rest = rest.slice(0, maxChars - 1) + '…'
  if (rest) bubbles.push(rest)
  return bubbles
}

function quickReplyAction(item: LineQuickReply): LineMessage | null {
  if (typeof item === 'string') {
    const label = item.trim()
    if (!label) return null
    return { type: 'message', label: label.slice(0, 20), text: label.slice(0, 300) }
  }
  const label = item.label?.trim()
  if (!label) return null
  const clipped = label.slice(0, 20)
  switch (item.type ?? 'message') {
    case 'postback':
      if (!item.data) return null
      return {
        type: 'postback',
        label: clipped,
        data: item.data.slice(0, 300),
        ...(item.displayText ? { displayText: item.displayText.slice(0, 300) } : {}),
      }
    case 'datetimepicker':
      if (!item.data) return null
      return {
        type: 'datetimepicker',
        label: clipped,
        data: item.data.slice(0, 300),
        mode: item.mode ?? 'datetime',
        ...(item.initial ? { initial: item.initial } : {}),
        ...(item.min ? { min: item.min } : {}),
        ...(item.max ? { max: item.max } : {}),
      }
    case 'camera':
      return { type: 'camera', label: clipped }
    case 'cameraRoll':
      return { type: 'cameraRoll', label: clipped }
    case 'location':
      return { type: 'location', label: clipped }
    default:
      return {
        type: 'message',
        label: clipped,
        text: (item.text ?? label).slice(0, 300),
      }
  }
}

export function quickReplyObject(items: LineQuickReply[] | undefined) {
  const seen = new Set<string>()
  const actions: LineMessage[] = []
  for (const item of items ?? []) {
    const action = quickReplyAction(item)
    if (!action) continue
    const key = JSON.stringify(action)
    if (seen.has(key)) continue
    seen.add(key)
    actions.push({ type: 'action', action })
    if (actions.length >= 13) break
  }
  return actions.length ? { items: actions } : undefined
}

function withQuickReply(messages: LineMessage[], labels: LineQuickReply[] | undefined): LineMessage[] {
  const quickReply = quickReplyObject(labels)
  if (!quickReply || !messages.length) return messages
  const copy = messages.map((message) => ({ ...message }))
  copy[copy.length - 1] = { ...copy[copy.length - 1], quickReply }
  return copy
}

export function textMessages(text: string, quickReplies?: LineQuickReply[]): LineMessage[] {
  const bubbles = splitLineText(text).map((bubble) => ({ type: 'text', text: bubble }))
  return withQuickReply(bubbles, quickReplies)
}

function flexBubble(card: LineCard): LineMessage {
  const body: LineMessage[] = [
    { type: 'text', text: card.title.slice(0, 200), weight: 'bold', size: 'md', wrap: true },
  ]
  if (card.text) {
    body.push({ type: 'text', text: card.text.slice(0, 1000), size: 'sm', wrap: true, color: '#555555' })
  }
  const bubble: LineMessage = {
    type: 'bubble',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: body },
  }
  if (card.imageUrl) {
    bubble.hero = {
      type: 'image',
      url: card.imageUrl,
      size: 'full',
      aspectRatio: '20:13',
      aspectMode: 'cover',
    }
  }
  const buttons = (card.buttons ?? []).slice(0, 4)
  if (buttons.length) {
    bubble.footer = {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      contents: buttons.map((button) => ({
        type: 'button',
        style: 'primary',
        height: 'sm',
        action: button.url
          ? { type: 'uri', label: button.label.slice(0, 40), uri: button.url }
          : button.data
            ? {
                type: 'postback',
                label: button.label.slice(0, 40),
                data: button.data.slice(0, 300),
                ...(button.displayText
                  ? { displayText: button.displayText.slice(0, 300) }
                  : {}),
              }
            : {
                type: 'message',
                label: button.label.slice(0, 40),
                text: (button.text ?? button.label).slice(0, 300),
              },
      })),
    }
  }
  return bubble
}

export function cardMessages(cards: LineCard[], quickReplies?: LineQuickReply[]): LineMessage[] {
  const bubbles = cards.slice(0, 12).map(flexBubble)
  const message: LineMessage = {
    type: 'flex',
    altText: (cards[0]?.title ?? 'カード').slice(0, 400),
    contents:
      bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles },
  }
  return withQuickReply([message], quickReplies)
}

// Image message: shown at full aspect ratio in the talk (unlike a Flex
// hero image, which is cropped to 20:13). LINE limits: original JPEG/PNG
// up to 10MB, preview JPEG/PNG up to 1MB; both must be https URLs. When
// no preview is given the original doubles as the preview, so it must
// then also fit the 1MB preview limit.
export function imageMessages(
  imageUrl: string,
  previewUrl?: string,
  quickReplies?: LineQuickReply[],
): LineMessage[] {
  return withQuickReply(
    [
      {
        type: 'image',
        originalContentUrl: imageUrl,
        previewImageUrl: previewUrl ?? imageUrl,
      },
    ],
    quickReplies,
  )
}

// LINE video message: originalContentUrl is an https MP4 (max 200MB),
// previewImageUrl an https JPEG/PNG (max 1MB) shown before playback.
export function videoMessages(
  videoUrl: string,
  previewUrl: string,
  quickReplies?: LineQuickReply[],
): LineMessage[] {
  return withQuickReply(
    [
      {
        type: 'video',
        originalContentUrl: videoUrl,
        previewImageUrl: previewUrl,
      },
    ],
    quickReplies,
  )
}

export function locationMessages(location: LineLocation, quickReplies?: LineQuickReply[]): LineMessage[] {
  return withQuickReply(
    [
      {
        type: 'location',
        title: location.title.slice(0, 100),
        address: location.address.slice(0, 100),
        latitude: location.latitude,
        longitude: location.longitude,
      },
    ],
    quickReplies,
  )
}

const lineUiBlock = /```line-ui[ \t]*\r?\n([\s\S]*?)\r?\n```/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseCards(value: unknown): LineCard[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 12) return null
  const cards: LineCard[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.title !== 'string' || !item.title.trim()) return null
    const card: LineCard = { title: item.title }
    if (typeof item.text === 'string') card.text = item.text
    if (typeof item.imageUrl === 'string' && item.imageUrl.startsWith('https://')) {
      card.imageUrl = item.imageUrl
    }
    if (Array.isArray(item.buttons)) {
      const buttons: LineCardButton[] = []
      for (const raw of item.buttons.slice(0, 4)) {
        if (!isRecord(raw) || typeof raw.label !== 'string' || !raw.label.trim()) return null
        const button: LineCardButton = { label: raw.label }
        if (typeof raw.url === 'string' && raw.url.startsWith('https://')) button.url = raw.url
        else if (typeof raw.data === 'string' && raw.data) {
          button.data = raw.data
          if (typeof raw.displayText === 'string') button.displayText = raw.displayText
        } else if (typeof raw.text === 'string') button.text = raw.text
        buttons.push(button)
      }
      if (buttons.length) card.buttons = buttons
    }
    cards.push(card)
  }
  return cards
}

function parseLocation(value: Record<string, unknown>): LineLocation | null {
  if (
    typeof value.title !== 'string' ||
    typeof value.address !== 'string' ||
    typeof value.latitude !== 'number' ||
    typeof value.longitude !== 'number' ||
    value.latitude < -90 ||
    value.latitude > 90 ||
    value.longitude < -180 ||
    value.longitude > 180
  ) {
    return null
  }
  return {
    title: value.title,
    address: value.address,
    latitude: value.latitude,
    longitude: value.longitude,
  }
}

const quickReplyTypes = ['message', 'postback', 'datetimepicker', 'camera', 'cameraRoll', 'location']

function parseQuickReplies(value: unknown): LineQuickReply[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: LineQuickReply[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim()) items.push(item)
    } else if (isRecord(item) && typeof item.label === 'string' && item.label.trim()) {
      const type = typeof item.type === 'string' && quickReplyTypes.includes(item.type)
        ? (item.type as Exclude<LineQuickReply, string>['type'])
        : undefined
      const entry: Exclude<LineQuickReply, string> = { label: item.label, ...(type ? { type } : {}) }
      for (const field of ['text', 'data', 'displayText', 'initial', 'min', 'max'] as const) {
        if (typeof item[field] === 'string') entry[field] = item[field] as string
      }
      if (item.mode === 'date' || item.mode === 'time' || item.mode === 'datetime') {
        entry.mode = item.mode
      }
      items.push(entry)
    }
  }
  return items.length ? items : undefined
}

function parseSticker(value: Record<string, unknown>): LineMessage | null {
  const id = (raw: unknown) =>
    typeof raw === 'number' && Number.isInteger(raw) && raw >= 0
      ? String(raw)
      : typeof raw === 'string' && /^\d{1,20}$/.test(raw)
        ? raw
        : null
  const packageId = id(value.packageId)
  const stickerId = id(value.stickerId)
  if (!packageId || !stickerId) return null
  return { type: 'sticker', packageId, stickerId }
}

export type ComposeOptions = {
  // Quote the message being answered (first text bubble only; LINE accepts
  // quoteToken on text/textV2 messages).
  quoteToken?: string
  // @mention this user at the head of the first text bubble (group replies).
  mentionUserId?: string
}

export type ComposedReply = {
  messages: LineMessage[]
  bubbles: number
}

// Attach quote/mention to the first text bubble. Mention converts it to
// textV2 with a {sender} placeholder; braces in the body are escaped so
// they cannot be mistaken for placeholders.
function applyQuoteMention(messages: LineMessage[], options: ComposeOptions): LineMessage[] {
  if (!options.quoteToken && !options.mentionUserId) return messages
  const copy = messages.map((message) => ({ ...message }))
  let index = copy.findIndex((message) => message.type === 'text')
  if (index === -1) {
    if (!options.mentionUserId || copy.length >= lineMaxBubbles) return copy
    copy.unshift({ type: 'text', text: '' })
    index = 0
  }
  const first = copy[index]
  if (options.mentionUserId) {
    const body = String(first.text ?? '')
      .replace(/\{/g, '{{')
      .replace(/\}/g, '}}')
      .slice(0, lineMaxTextChars - 16)
    first.type = 'textV2'
    first.text = body ? `{sender}\n${body}` : '{sender}'
    first.substitution = {
      sender: { type: 'mention', mentionee: { type: 'user', userId: options.mentionUserId } },
    }
  }
  if (options.quoteToken) first.quoteToken = options.quoteToken
  return copy
}

// Compose the LINE messages for a reply/proactive text. A single
// ```line-ui fenced JSON block in the text is rendered as rich messages
// (cards / location / sticker / quick replies) and removed from the plain
// text. The block may also carry "mention": true (mention the sender,
// group replies) and "quote": false (suppress the default quote).
// Any parse or validation failure leaves the original text untouched so a
// reply is never lost to a malformed block.
export function composeLineMessages(
  text: string,
  quickReplies?: LineQuickReply[],
  options: ComposeOptions & { mention?: boolean } = {},
): ComposedReply {
  const match = text.match(lineUiBlock)
  let rich: LineMessage[] | null = null
  let blockQuickReplies: LineQuickReply[] | undefined
  let blockMention = false
  let blockQuote: boolean | undefined
  if (match) {
    try {
      const parsed: unknown = JSON.parse(match[1])
      if (isRecord(parsed)) {
        blockQuickReplies = parseQuickReplies(parsed.quickReplies ?? parsed.items)
        blockMention = parsed.mention === true
        if (typeof parsed.quote === 'boolean') blockQuote = parsed.quote
        if (parsed.type === 'cards') {
          const cards = parseCards(parsed.cards)
          if (cards) rich = cardMessages(cards)
        } else if (parsed.type === 'location') {
          const location = parseLocation(parsed)
          if (location) rich = locationMessages(location)
        } else if (parsed.type === 'sticker') {
          const sticker = parseSticker(parsed)
          if (sticker) rich = [sticker]
        } else if (parsed.type === 'quickReplies') {
          rich = []
        }
      }
    } catch {
      rich = null
    }
  }
  const composeOptions: ComposeOptions = {
    ...(options.quoteToken && blockQuote !== false ? { quoteToken: options.quoteToken } : {}),
    ...((options.mention || blockMention) && options.mentionUserId
      ? { mentionUserId: options.mentionUserId }
      : {}),
  }
  if (!match || rich === null) {
    const messages = applyQuoteMention(textMessages(text, quickReplies), composeOptions)
    return { messages, bubbles: messages.length }
  }
  const plain = text.replace(match[0], '').replace(/\n{3,}/g, '\n\n').trim()
  const labels = quickReplies?.length ? quickReplies : blockQuickReplies
  // Rich messages take bubble slots; keep the total within the API limit.
  const textBudget = lineMaxBubbles - rich.length
  const textBubbles = plain
    ? splitLineText(plain, Math.max(1, textBudget)).map((bubble) => ({
        type: 'text',
        text: bubble,
      }))
    : []
  const messages = applyQuoteMention(
    withQuickReply([...textBubbles, ...rich].slice(0, lineMaxBubbles), labels),
    composeOptions,
  )
  return { messages, bubbles: messages.length }
}
