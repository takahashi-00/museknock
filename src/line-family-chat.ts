// Chat-to-family-app adds: an allowlisted user can add to the shopping
// list / family memos / family schedule straight from the talk, with no
// app and no Muse round-trip. Only unambiguous patterns match, so
// ordinary conversation (「明日買い物行くから牛乳買っておいて」) is
// never swallowed. The Inbox intercepts these before delivery and
// answers through the free Reply API.
export type FamilyChatAdd =
  | { kind: 'shopping'; items: string[] }
  | { kind: 'memo'; text: string }
  | { kind: 'event'; date: string; title: string }

// Today's date in Japan time as YYYY-MM-DD (LINE quotas and the family
// schedule both run on JST).
export function jstDateString(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now)
  const get = (type: string) => parts.find((part) => part.type === type)!.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const shifted = new Date(Date.UTC(year, month - 1, day + days))
  return shifted.toISOString().slice(0, 10)
}

function validDate(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined
  }
  return date.toISOString().slice(0, 10)
}

// 「予定：12/25 クリスマス」 — the date comes first, the rest is the
// title. M/D rolls to next year once it has passed (family schedules
// point at the future); explicit YYYY-MM-DD is taken as written.
function parseFamilyEvent(rest: string, now: Date): FamilyChatAdd | null {
  const today = jstDateString(now)
  let date: string | undefined
  let title = ''
  const relative = rest.match(/^(今日|明日|明後日)[\s　]+(.+)$/s)
  const iso = rest.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[\s　]+(.+)$/s)
  const slash = rest.match(/^(\d{1,2})\/(\d{1,2})[\s　]+(.+)$/s)
  if (relative) {
    date = shiftDate(today, relative[1] === '今日' ? 0 : relative[1] === '明日' ? 1 : 2)
    title = relative[2].trim()
  } else if (iso) {
    date = validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    title = iso[4].trim()
  } else if (slash) {
    const year = Number(today.slice(0, 4))
    date = validDate(year, Number(slash[1]), Number(slash[2]))
    if (date && date < today) date = validDate(year + 1, Number(slash[1]), Number(slash[2]))
    title = slash[3].trim()
  }
  if (!date || !title || title.length > 100) return null
  return { kind: 'event', date, title }
}

const shoppingReject = /[？?。\n]|から|けど|ので|たら|れば|くれる|ほしい|欲しい|何か|なにか|これ|それ|あれ|明日|今日|昨日|今度|ついで/

// A trailing quantity: 「2本」「3個」「500ml」「二本」. Digits may be
// fullwidth; the item keeps the quantity in its name (「コーヒー 2本」).
const quantityPattern =
  '(?:[0-9０-９]+(?:\\.[0-9０-９]+)?|[一二三四五六七八九十]+)(?:本|個|枚|袋|箱|パック|セット|缶|瓶|玉|束|株|尾|切れ|kg|g|ml|mL|L|リットル|グラム|キロ)'
const trailingQuantity = new RegExp(`^(.+?)(?:を)?\\s*(${quantityPattern})$`)

function normalizeQuantity(quantity: string): string {
  return quantity.replace(/[０-９]/g, (digit) =>
    String.fromCharCode(digit.charCodeAt(0) - '０'.charCodeAt(0) + '0'.charCodeAt(0)),
  )
}

// 「コーヒーを2本」「コーヒー2本」 → 「コーヒー 2本」. A bare quantity
// with no item name is not an item.
function normalizeItem(item: string): string | null {
  if (new RegExp(`^${quantityPattern}$`).test(item)) return null
  const quantity = item.match(trailingQuantity)
  if (!quantity) return item
  const name = quantity[1].trim().replace(/を$/, '')
  if (!name) return null
  return `${name} ${normalizeQuantity(quantity[2])}`
}

function parseShoppingItems(raw: string): string[] | null {
  const cleaned = raw
    .trim()
    .replace(/(を)?(追加して|入れて|お願い|よろしく)[。！!]?$/, '')
    .trim()
  if (!cleaned || cleaned.length > 60 || shoppingReject.test(cleaned)) return null
  const items = cleaned
    .split(/[、・と]/)
    .map((item) => item.trim().replace(/を$/, ''))
    .filter(Boolean)
    .map(normalizeItem)
  if (!items.length || items.length > 10 || items.some((item) => item === null)) return null
  const names = items as string[]
  if (names.some((item) => item.length > 30 || /[はがをにへも]$/.test(item))) return null
  return names
}

export function parseFamilyChatAdd(
  text: string | undefined,
  now: Date = new Date(),
): FamilyChatAdd | null {
  if (!text) return null
  const trimmed = text.trim()
  if (!trimmed || trimmed === '買い物リスト' || trimmed === '買い物リストを見せて' || trimmed === '/list') return null

  const memo = trimmed.match(/^メモ[:：]\s*(.+)$/s) ?? trimmed.match(/^メモして[、\s　]*(.+)$/s)
  if (memo) {
    const body = memo[1].trim()
    return body && body.length <= 500 ? { kind: 'memo', text: body } : null
  }

  const event = trimmed.match(/^予定[:：]\s*(.+)$/s)
  if (event) return parseFamilyEvent(event[1].trim(), now)

  const listed = trimmed.match(/^買い物リストに(.+)$/s)
  if (listed) {
    const items = parseShoppingItems(listed[1])
    return items ? { kind: 'shopping', items } : null
  }
  // 「コーヒー買って2本」 — a quantity after the verb belongs to the
  // last item. Anything else after 買って (おいて, くれる？, くらい)
  // keeps the message conversation, forwarded to Muse as usual.
  const buy = trimmed.match(
    new RegExp(`^(.+?)買って(?:きて)?\\s*(${quantityPattern})?(?:お願い|よろしく)?[。！!]?$`, 's'),
  )
  if (buy) {
    const items = parseShoppingItems(buy[1])
    if (!items) return null
    if (buy[2] && !trailingQuantity.test(items[items.length - 1])) {
      items[items.length - 1] += ` ${normalizeQuantity(buy[2])}`
    }
    return { kind: 'shopping', items }
  }
  const add = trimmed.match(/^(.+?)追加して[。！!]?$/s)
  if (add) {
    const items = parseShoppingItems(add[1])
    return items ? { kind: 'shopping', items } : null
  }
  return null
}

// Rich-menu 「家族へ連絡」 sends this exact message in the 1:1 talk;
// the Worker then relays the sender's next message to the family group.
export function isFamilyRelayStart(text: string | undefined): boolean {
  if (!text) return false
  const trimmed = text.trim()
  return trimmed === '家族へ連絡したい' || trimmed === '家族へ連絡'
}

