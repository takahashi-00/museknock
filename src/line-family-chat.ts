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
  if (!items.length || items.length > 10) return null
  if (items.some((item) => item.length > 30 || /[はがをにへも]$/.test(item))) return null
  return items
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
  const buy = trimmed.match(/^(.+?)買って(?:きて)?[。！!]?$/s)
  if (buy) {
    const items = parseShoppingItems(buy[1])
    return items ? { kind: 'shopping', items } : null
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

