// LINE message composition helpers: text splitting, quick replies, Flex
// cards, location cards, and the ```line-ui rich block embedded in reply
// text. Pure functions only; the actual API calls live in inbox.ts.

export type LineMessage = Record<string, unknown>

export type LineCardButton = { label: string; text?: string; url?: string }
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

export function quickReplyObject(labels: string[] | undefined) {
  const items = [...new Set((labels ?? []).map((label) => label.trim()).filter(Boolean))]
    .slice(0, 13)
    .map((label) => {
      const clipped = label.slice(0, 20)
      return {
        type: 'action',
        action: { type: 'message', label: clipped, text: label.slice(0, 300) },
      }
    })
  return items.length ? { items } : undefined
}

function withQuickReply(messages: LineMessage[], labels: string[] | undefined): LineMessage[] {
  const quickReply = quickReplyObject(labels)
  if (!quickReply || !messages.length) return messages
  const copy = messages.map((message) => ({ ...message }))
  copy[copy.length - 1] = { ...copy[copy.length - 1], quickReply }
  return copy
}

export function textMessages(text: string, quickReplies?: string[]): LineMessage[] {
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

export function cardMessages(cards: LineCard[], quickReplies?: string[]): LineMessage[] {
  const bubbles = cards.slice(0, 12).map(flexBubble)
  const message: LineMessage = {
    type: 'flex',
    altText: (cards[0]?.title ?? 'カード').slice(0, 400),
    contents:
      bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles },
  }
  return withQuickReply([message], quickReplies)
}

export function locationMessages(location: LineLocation, quickReplies?: string[]): LineMessage[] {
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

// Append a delivery tag ([Reply] / [Push N/180]) to the last text bubble,
// adding a tag-only bubble when there is none and room remains.
export function withDeliveryTag(messages: LineMessage[], tag: string): LineMessage[] {
  const copy = messages.map((message) => ({ ...message }))
  for (let i = copy.length - 1; i >= 0; i--) {
    if (copy[i].type === 'text' && typeof copy[i].text === 'string') {
      const text = copy[i].text as string
      const tagged = text ? `${text}\n${tag}` : tag
      copy[i] = {
        ...copy[i],
        text: tagged.length <= lineMaxTextChars ? tagged : text.slice(0, lineMaxTextChars - tag.length - 2) + '…\n' + tag,
      }
      return copy
    }
  }
  if (copy.length < lineMaxBubbles) {
    // Keep any quick reply on the final bubble.
    const quickReply = copy[copy.length - 1]?.quickReply
    if (quickReply) delete copy[copy.length - 1].quickReply
    copy.push({ type: 'text', text: tag, ...(quickReply ? { quickReply } : {}) })
  }
  return copy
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
        else if (typeof raw.text === 'string') button.text = raw.text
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

function parseQuickReplies(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const labels = value.filter((item): item is string => typeof item === 'string')
  return labels.length ? labels : undefined
}

export type ComposedReply = {
  messages: LineMessage[]
  // Bubble count charged against the push quota when sent via Push API.
  bubbles: number
}

// Compose the LINE messages for a reply/proactive text. A single
// ```line-ui fenced JSON block in the text is rendered as rich messages
// (cards / location / quick replies) and removed from the plain text.
// Any parse or validation failure leaves the original text untouched so a
// reply is never lost to a malformed block.
export function composeLineMessages(
  text: string,
  quickReplies?: string[],
): ComposedReply {
  const match = text.match(lineUiBlock)
  if (!match) {
    const messages = textMessages(text, quickReplies)
    return { messages, bubbles: messages.length }
  }
  let rich: LineMessage[] | null = null
  let blockQuickReplies: string[] | undefined
  try {
    const parsed: unknown = JSON.parse(match[1])
    if (isRecord(parsed)) {
      blockQuickReplies = parseQuickReplies(parsed.quickReplies ?? parsed.items)
      if (parsed.type === 'cards') {
        const cards = parseCards(parsed.cards)
        if (cards) rich = cardMessages(cards)
      } else if (parsed.type === 'location') {
        const location = parseLocation(parsed)
        if (location) rich = locationMessages(location)
      } else if (parsed.type === 'quickReplies') {
        rich = []
      }
    }
  } catch {
    rich = null
  }
  if (rich === null) {
    const messages = textMessages(text, quickReplies)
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
  const messages = withQuickReply([...textBubbles, ...rich].slice(0, lineMaxBubbles), labels)
  return { messages, bubbles: messages.length }
}
