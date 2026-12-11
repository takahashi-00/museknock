import type { BreakerStatus, CircuitBreaker, SuppressionReason } from './circuit-breaker.ts'
import type { Claim, Delivery, Outcome } from './delivery.ts'

export type HookEvent = Omit<Delivery, 'id'> & {
  key: string
  parentId?: string
  messageId?: string
  coalesceKey?: string
  // Registered side chat name to deliver to instead of the active one
  // (LINE /chat routing); unknown names fall back to the active chat.
  sideChatName?: string
  // LINE reply token for the free Reply API. Kept out of the notification
  // text; stored only on the line_requests record.
  lineReplyToken?: string
  // LINE quote token of the incoming message, for quote replies.
  lineQuoteToken?: string
  // Image fetched from LINE (1:1 only), stored beside the queued event and
  // attached to the Muse turn at delivery time.
  lineImage?: { mimeType: string; filename: string; dataBase64: string }
}
type State = 'queued' | 'sending' | 'sent' | 'unknown' | 'suppressed' | 'expired'
type Receipt =
  | { id: string; state: State; duplicate: boolean }
  | { invalidBreaker: true }
  | { limited: true }
  | { noDestination: true }
type ReceiptReason = SuppressionReason | 'side_chat_missing' | 'message_retracted' | 'destination_changed'
type Status = Omit<Delivery, 'text'> & { state: State; createdAt: number; reason?: ReceiptReason }
type Rule = { source: string; paused: boolean; types: string[] }
type SideChat = { name: string; sessionId: string }
type SideChatTarget = SideChat & { vmId: string }
type SideChats = { active: string | null; chats: SideChat[] }
type RuleRow = { source: string; paused: number; types: string }
export type LineRequest = {
  id: string
  userId: string
  receivedAt: number
  state: 'pending' | 'sending' | 'replied' | 'failed'
  repliedAt: number | null
  latencyMs: number | null
  outcome: string | null
  replyToken: string | null
  quoteToken: string | null
  sourceType: string | null
  senderId: string | null
}
export type LineReplyClaim =
  | { state: 'claimed'; request: LineRequest }
  | { state: 'missing' }
  | { state: 'already_replied' }
  | { state: 'in_progress' }
  | { state: 'limit_reached'; month: string; count: number }

export type LineSendClaim =
  | { state: 'claimed'; destination: string }
  | { state: 'already_sent' }
  | { state: 'in_progress' }
  | { state: 'limit_reached'; month: string; count: number }

// One shared family shopping list, edited from the LIFF mini app.
export type ShoppingItem = {
  id: string
  name: string
  addedBy: string
  addedByName: string | null
  checked: number
  createdAt: number
  updatedAt: number
  checkedAt: number | null
}

// Family memos (連絡・伝言) in the same LIFF mini app.
export type FamilyMemo = {
  id: string
  text: string
  authorId: string
  authorName: string | null
  createdAt: number
}

// Family schedule entries in the same LIFF mini app. `date` is a
// local calendar date, YYYY-MM-DD.
export type FamilyEvent = {
  id: string
  date: string
  title: string
  note: string | null
  authorId: string
  authorName: string | null
  createdAt: number
}

const minute = 60_000
const ingressPerMinute = 10
const deliveriesPerMinute = 3
const pendingLifetime = 60 * minute
const deliveryTimeout = 2 * minute
const historyLifetime = 7 * 24 * 60 * minute

const typeFiltered = `json_array_length(types) > 0 AND
  NOT EXISTS (SELECT 1 FROM json_each(types) WHERE value = events.type)`

const blockedByRule = `EXISTS (
  SELECT 1 FROM rules WHERE rules.source = events.source AND (
    paused = 1 OR (${typeFiltered})
  )
)`

const chatRetry = `LEFT JOIN delivery_retries r ON r.destination = events.destination
  AND r.vmId = events.vmId AND r.sessionId = events.sessionId`

function decodeRule(row: RuleRow): Rule {
  return { source: row.source, paused: row.paused === 1, types: JSON.parse(row.types) }
}

export class DeliveryQueue {
  private readonly sql: SqlStorage
  private readonly holdSince: number | undefined

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly destination: string | null,
    private readonly breaker?: CircuitBreaker,
  ) {
    this.sql = storage.sql
    this.holdSince = storage.transactionSync(() => {
      this.initialize()
      this.breaker?.initialize()
      const key = 'invalid-breaker-since'
      const since = storage.kv.get<number>(key)
      if (this.breaker?.invalid) {
        if (since !== undefined) return since
        const now = Date.now()
        storage.kv.put(key, now)
        return now
      }
      if (since !== undefined) {
        this.sql.exec(
          "UPDATE events SET heldMs = heldMs + ? WHERE state = 'queued' AND createdAt + heldMs > ?",
          Math.max(0, Date.now() - since),
          since - pendingLifetime,
        )
        storage.kv.delete(key)
      }
    })
  }

  get invalidBreaker() {
    return this.holdSince !== undefined
  }

  private initialize() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT NOT NULL PRIMARY KEY,
        source TEXT NOT NULL,
        key TEXT NOT NULL,
        type TEXT NOT NULL,
        text TEXT NOT NULL,
        state TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        heldMs INTEGER NOT NULL DEFAULT 0,
        startedAt INTEGER,
        attempt TEXT,
        outcome TEXT,
        reason TEXT,
        sessionId TEXT NOT NULL,
        destination TEXT NOT NULL,
        vmId TEXT NOT NULL,
        messageId TEXT,
        UNIQUE (source, key)
      );
      CREATE INDEX IF NOT EXISTS arrivals ON events(source, createdAt);
      CREATE INDEX IF NOT EXISTS source_message ON events(source, messageId) WHERE messageId IS NOT NULL;
      CREATE INDEX IF NOT EXISTS history ON events(createdAt);
      CREATE INDEX IF NOT EXISTS pending ON events(state, createdAt);
      CREATE TABLE IF NOT EXISTS event_groups (
        source TEXT NOT NULL, groupKey TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE,
        PRIMARY KEY (source, groupKey)
      );
      CREATE TABLE IF NOT EXISTS retractions (
        source TEXT NOT NULL, messageId TEXT NOT NULL, receivedAt INTEGER NOT NULL,
        PRIMARY KEY (source, messageId)
      );
      CREATE INDEX IF NOT EXISTS retraction_age ON retractions(receivedAt);
      CREATE TABLE IF NOT EXISTS delivery_retries (
        destination TEXT NOT NULL, vmId TEXT NOT NULL, sessionId TEXT NOT NULL, retryAt INTEGER NOT NULL,
        PRIMARY KEY (destination, vmId, sessionId)
      );
      CREATE TABLE IF NOT EXISTS lease_snapshots (
        destination TEXT NOT NULL PRIMARY KEY, vmIds TEXT NOT NULL, retryAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS authorizations (startedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rules (
        source TEXT NOT NULL PRIMARY KEY,
        paused INTEGER NOT NULL DEFAULT 0,
        types TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS side_chats (
        destination TEXT NOT NULL,
        name TEXT NOT NULL,
        sessionId TEXT NOT NULL,
        vmId TEXT NOT NULL,
        active INTEGER NOT NULL,
        PRIMARY KEY (destination, name)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_side_chat ON side_chats(destination) WHERE active = 1;
      CREATE TABLE IF NOT EXISTS line_requests (
        id TEXT NOT NULL PRIMARY KEY,
        userId TEXT NOT NULL,
        receivedAt INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        repliedAt INTEGER,
        latencyMs INTEGER,
        outcome TEXT
      );
      CREATE TABLE IF NOT EXISTS line_push_months (
        month TEXT NOT NULL PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS line_images (
        id TEXT NOT NULL PRIMARY KEY,
        mimeType TEXT NOT NULL,
        filename TEXT NOT NULL,
        dataBase64 TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_dynamic_groups (
        groupId TEXT NOT NULL PRIMARY KEY,
        allowed INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_chat_routes (
        scope TEXT NOT NULL PRIMARY KEY,
        chatName TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_commands (
        key TEXT NOT NULL PRIMARY KEY,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_pending_users (
        userId TEXT NOT NULL PRIMARY KEY,
        displayName TEXT,
        source TEXT NOT NULL,
        groupId TEXT,
        firstSeenAt INTEGER NOT NULL,
        lastSeenAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_dynamic_users (
        userId TEXT NOT NULL PRIMARY KEY,
        displayName TEXT,
        allowed INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_group_members (
        groupId TEXT NOT NULL PRIMARY KEY,
        count INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_quota (
        month TEXT NOT NULL PRIMARY KEY,
        usage INTEGER NOT NULL,
        selfAtFetch INTEGER NOT NULL,
        fetchedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_rich_menu (
        id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
        richMenuId TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_shopping_items (
        id TEXT NOT NULL PRIMARY KEY,
        name TEXT NOT NULL,
        addedBy TEXT NOT NULL,
        addedByName TEXT,
        checked INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        checkedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS line_family_memos (
        id TEXT NOT NULL PRIMARY KEY,
        text TEXT NOT NULL,
        authorId TEXT NOT NULL,
        authorName TEXT,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_family_events (
        id TEXT NOT NULL PRIMARY KEY,
        date TEXT NOT NULL,
        title TEXT NOT NULL,
        note TEXT,
        authorId TEXT NOT NULL,
        authorName TEXT,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_garbage_days (
        weekday INTEGER NOT NULL,
        label TEXT NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (weekday, label)
      );
      CREATE TABLE IF NOT EXISTS line_relay_state (
        userId TEXT NOT NULL PRIMARY KEY,
        expiresAt INTEGER NOT NULL
      );
    `)
    // Columns added after the first deployment; ignore "already exists".
    for (const column of ['replyToken TEXT', 'sourceType TEXT', 'senderId TEXT', 'quoteToken TEXT']) {
      try {
        this.sql.exec(`ALTER TABLE line_requests ADD COLUMN ${column}`)
      } catch {
        // Column already present.
      }
    }
  }

  getActiveSideChat(): SideChatTarget | undefined {
    return this.sql.exec<SideChatTarget>(
      'SELECT name, sessionId, vmId FROM side_chats WHERE destination = ? AND active = 1',
      this.destination,
    ).toArray()[0]
  }

  getSideChat(name: string) {
    return this.sql.exec<SideChatTarget>(
      'SELECT name, sessionId, vmId FROM side_chats WHERE destination = ? AND name = ?',
      this.destination, name,
    ).toArray()[0]
  }

  listSideChats(): SideChats {
    const chats = this.sql.exec<SideChat>(
      'SELECT name, sessionId FROM side_chats WHERE destination = ? ORDER BY name', this.destination,
    ).toArray()
    return { active: this.getActiveSideChat()?.name ?? null, chats }
  }

  registerSideChat(name: string, sessionId: string, vmId: string): SideChats {
    return this.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO side_chats (destination, name, sessionId, vmId, active)
         VALUES (?, ?, ?, ?, NOT EXISTS (SELECT 1 FROM side_chats WHERE destination = ? AND active = 1))
         ON CONFLICT(destination, name) DO UPDATE SET sessionId = excluded.sessionId, vmId = excluded.vmId,
           active = MAX(side_chats.active, excluded.active)`,
        this.destination, name, sessionId, vmId, this.destination,
      )
      return this.listSideChats()
    })
  }

  setActiveSideChat(chat: SideChatTarget): SideChats | null {
    return this.storage.transactionSync(() => {
      const current = this.getSideChat(chat.name)
      if (!current || current.sessionId !== chat.sessionId || current.vmId !== chat.vmId) return null
      this.sql.exec('UPDATE side_chats SET active = 0 WHERE destination = ? AND active = 1', this.destination)
      this.sql.exec('UPDATE side_chats SET active = 1 WHERE destination = ? AND name = ?', this.destination, chat.name)
      return this.listSideChats()
    })
  }

  retractMessages(source: string, ids: string[]) {
    this.storage.transactionSync(() => {
      const now = Date.now()
      const messages = JSON.stringify(ids)
      this.sql.exec('DELETE FROM retractions WHERE receivedAt <= ?', now - historyLifetime)
      this.sql.exec(
        'INSERT OR REPLACE INTO retractions SELECT ?, value, ? FROM json_each(?)',
        source, now, messages,
      )
      this.sql.exec(
        `UPDATE events SET text = '', reason = 'message_retracted',
          state = CASE WHEN state = 'queued' THEN 'suppressed' ELSE state END
         WHERE source = ? AND messageId IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'sending')`,
        source, messages,
      )
    })
  }

  abandonPending() {
    this.sql.exec(
      "UPDATE events SET state = 'suppressed', text = '', reason = 'destination_changed' WHERE state = 'queued' AND destination = ?",
      this.destination,
    )
  }

  enqueue(event: HookEvent): Receipt {
    if (this.invalidBreaker) return { invalidBreaker: true }
    return this.storage.transactionSync(() => {
      const now = Date.now()
      this.prune(now)
      const existing = this.sql
        .exec<{
          id: string
          state: State
        }>('SELECT id, state FROM events WHERE source = ? AND key = ?', event.source, event.key)
        .toArray()[0]
      if (existing) return { ...existing, duplicate: true }
      if (event.coalesceKey) {
        const grouped = this.sql.exec<{ id: string; state: State }>(
          'SELECT events.id, state FROM event_groups JOIN events USING (id) WHERE event_groups.source = ? AND groupKey = ?',
          event.source, event.coalesceKey,
        ).toArray()[0]
        if (grouped) return { ...grouped, duplicate: true }
      }

      const target =
        (event.sideChatName ? this.getSideChat(event.sideChatName) : undefined) ??
        this.getActiveSideChat()
      if (!target) return { noDestination: true }

      const { count } = this.sql
        .exec<{
          count: number
        }>(
          'SELECT COUNT(*) AS count FROM events WHERE source = ? AND createdAt > ?',
          event.source,
          now - minute,
        )
        .one()
      if (count >= ingressPerMinute) return { limited: true }

      const id = crypto.randomUUID()
      this.sql.exec(
        "INSERT INTO events(id, source, key, type, text, state, createdAt, sessionId, destination, vmId, messageId) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)",
        id,
        event.source,
        event.key,
        event.type,
        event.text,
        now,
        target.sessionId,
        this.destination,
        target.vmId,
        event.messageId ?? null,
      )
      if (event.coalesceKey) {
        // A filtered callback cannot reserve the message for its other subscribed event types.
        this.sql.exec(
          `INSERT INTO event_groups SELECT source, ?, id FROM events WHERE id = ? AND NOT EXISTS
           (SELECT 1 FROM rules WHERE rules.source = events.source AND ${typeFiltered})`,
          event.coalesceKey, id,
        )
      }
      if (event.messageId) {
        this.sql.exec(
          `UPDATE events SET state = 'suppressed', text = '', reason = 'message_retracted'
           WHERE id = ? AND EXISTS (SELECT 1 FROM retractions WHERE source = ? AND messageId = ? AND receivedAt > ?)`,
          id, event.source, event.messageId, now - historyLifetime,
        )
      }
      this.breaker?.screenQueued(id, event.source, event.parentId)
      this.suppressBlocked(event.source)
      const { state } = this.sql
        .exec<{ state: State }>('SELECT state FROM events WHERE id = ?', id)
        .one()
      return { id, state, duplicate: false }
    })
  }

  recordLeases(vmIds: string[]) {
    this.sql.exec(
      'INSERT OR REPLACE INTO lease_snapshots (destination, vmIds, retryAt) VALUES (?, ?, ?)',
      this.destination, JSON.stringify(vmIds), Date.now() + minute,
    )
  }

  nextWakeAt(): number | null {
    if (this.invalidBreaker) return null
    const now = Date.now()
    this.prune(now)
    const active = this.sql
      .exec<{ startedAt: number }>("SELECT startedAt FROM events WHERE state = 'sending' LIMIT 1")
      .toArray()[0]
    if (active) return active.startedAt + deliveryTimeout
    const { readyAt } = this.sql.exec<{ readyAt: number | null }>(
      `SELECT MIN(MAX(COALESCE(r.retryAt, 0), CASE
          WHEN events.vmId IN (SELECT value FROM json_each(s.vmIds)) THEN 0 ELSE COALESCE(s.retryAt, 0) END)) AS readyAt
       FROM events ${chatRetry} LEFT JOIN lease_snapshots s ON s.destination = events.destination
       WHERE state = 'queued' AND events.destination = ?`,
      this.destination,
    ).one()
    if (readyAt === null) return null
    const { count, oldest } = this.sql
      .exec<{
        count: number
        oldest: number | null
      }>(
        'SELECT COUNT(*) AS count, MIN(startedAt) AS oldest FROM authorizations WHERE startedAt > ?',
        now - minute,
      )
      .one()
    return Math.max(readyAt, count >= deliveriesPerMinute && oldest !== null ? oldest + minute : now)
  }

  claim(leasedVmIds: string[]): Claim | null {
    if (!leasedVmIds.length || this.invalidBreaker) return null
    return this.storage.transactionSync(() => {
      const now = Date.now()
      this.prune(now)
      this.sql.exec('DELETE FROM authorizations WHERE startedAt <= ?', now - minute)
      const { busy, recent } = this.sql
        .exec<{ busy: number; recent: number }>(
          `
        SELECT EXISTS (SELECT 1 FROM events WHERE state = 'sending') AS busy,
          (SELECT COUNT(*) FROM authorizations) AS recent
      `,
        )
        .one()
      if (busy || recent >= deliveriesPerMinute) return null

      const event = this.sql
        .exec<Delivery & { sessionId: string; vmId: string }>(
          `
        SELECT id, source, type, text, events.sessionId, events.vmId
        FROM events ${chatRetry}
        WHERE state = 'queued' AND events.destination = ? AND COALESCE(r.retryAt, 0) <= ?
          AND events.vmId IN (SELECT value FROM json_each(?)) AND NOT ${blockedByRule}
        ORDER BY MAX(createdAt, COALESCE(r.retryAt, 0)), createdAt, events.rowid LIMIT 1
      `,
          this.destination, now, JSON.stringify(leasedVmIds),
        )
        .toArray()[0]
      if (!event) return null

      const attempt = crypto.randomUUID()
      const grant = () => {
        this.sql.exec('INSERT INTO authorizations(startedAt) VALUES (?)', now)
        this.sql.exec(
          "UPDATE events SET state = 'sending', startedAt = ?, attempt = ?, outcome = NULL WHERE id = ?",
          now,
          attempt,
          event.id,
        )
        return { ...event, attempt }
      }
      return this.breaker ? this.breaker.authorize(event.source, attempt, now, grant) : grant()
    })
  }

  finish(id: string, attempt: string, outcome: Outcome): boolean {
    return this.storage.transactionSync(() => {
      const now = Date.now()
      this.prune(now)
      const current = this.sql
        .exec<{ source: string; sessionId: string; vmId: string; destination: string; outcome: Outcome | null; retryState: State }>(
          `
        SELECT source, sessionId, vmId, destination, outcome, CASE
          WHEN reason = 'message_retracted' THEN 'suppressed'
          WHEN createdAt + heldMs <= ? THEN 'expired'
          WHEN ${blockedByRule} THEN 'suppressed'
          ELSE 'queued' END AS retryState
        FROM events WHERE id = ? AND attempt = ?
      `,
          (this.holdSince ?? now) - pendingLifetime,
          id,
          attempt,
        )
        .toArray()[0]
      if (!current) return false
      if (current.outcome !== null) return current.outcome === outcome

      if (outcome === 'side_chat_missing') {
        const { destination, sessionId, vmId } = current
        this.sql.exec(
          'UPDATE side_chats SET active = 0 WHERE destination = ? AND sessionId = ? AND vmId = ? AND active = 1',
          destination, sessionId, vmId,
        )
        this.sql.exec(
          `UPDATE events SET state = 'suppressed', reason = 'side_chat_missing', text = ''
           WHERE state = 'queued' AND destination = ? AND sessionId = ? AND vmId = ?`,
          destination, sessionId, vmId,
        )
        this.sql.exec(
          "UPDATE events SET state = 'suppressed', reason = COALESCE(reason, ?), outcome = ?, text = '' WHERE id = ?",
          outcome, outcome, id,
        )
        return true
      }

      const state = outcome === 'not_sent' ? current.retryState : outcome
      this.sql.exec(
        `
        UPDATE events SET state = ?, outcome = ?, text = CASE WHEN ? = 'queued' THEN text ELSE '' END
        WHERE id = ?
      `,
        state,
        outcome,
        state,
        id,
      )
      if (state === 'queued') {
        this.breaker?.screenQueued(id, current.source)
        this.sql.exec(
          `INSERT OR REPLACE INTO delivery_retries (destination, vmId, sessionId, retryAt)
           SELECT destination, vmId, sessionId, ? FROM events WHERE id = ? AND state = 'queued'`,
          now + minute, id,
        )
      }
      return true
    })
  }

  status(id: string): Status | null {
    this.prune(Date.now())
    const row = this.sql
      .exec<Omit<Status, 'reason'> & { reason: ReceiptReason | null }>(
        `SELECT id, source, type, state, createdAt, CASE
          WHEN state = 'queued' AND destination IS NOT ? THEN 'destination_changed'
          ELSE reason END AS reason FROM events WHERE id = ?`,
        this.destination,
        id,
      )
      .toArray()[0]
    if (!row) return null
    const { reason, ...status } = row
    return reason ? { ...status, reason } : status
  }

  recordLineRequest(
    id: string,
    userId: string,
    receivedAt: number,
    replyToken?: string,
    sourceType?: string,
    senderId?: string,
    quoteToken?: string,
  ) {
    this.sql.exec(
      'INSERT OR IGNORE INTO line_requests (id, userId, receivedAt, replyToken, sourceType, senderId, quoteToken) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, userId, receivedAt, replyToken ?? null, sourceType ?? null, senderId ?? null,
      quoteToken ?? null,
    )
  }

  lineRequest(id: string): LineRequest | undefined {
    return this.sql
      .exec<LineRequest>(
        'SELECT id, userId, receivedAt, state, repliedAt, latencyMs, outcome, replyToken, quoteToken, sourceType, senderId FROM line_requests WHERE id = ?',
        id,
      )
      .toArray()[0]
  }

  linePushCount(month: string): number {
    const row = this.sql
      .exec<{ count: number }>('SELECT count FROM line_push_months WHERE month = ?', month)
      .toArray()[0]
    return row?.count ?? 0
  }

  // Claim a reply. When replyEligible is true the free Reply API will be
  // tried first, so the push cap is not checked here; the caller re-checks
  // the cap before falling back to Push. LINE charges Push per recipient
  // (not per bubble), so `charge` is the recipient count of one request.
  // `countFloor` lets the caller raise the effective monthly count with
  // the measured quota consumption when it exceeds the local counter.
  claimLineReply(
    id: string,
    month: string,
    limit: number,
    charge: number,
    replyEligible: boolean,
    countFloor = 0,
  ): LineReplyClaim {
    return this.storage.transactionSync(() => {
      const row = this.sql
        .exec<LineRequest>(
          'SELECT id, userId, receivedAt, state, repliedAt, latencyMs, outcome, replyToken, quoteToken, sourceType, senderId FROM line_requests WHERE id = ?',
          id,
        )
        .toArray()[0]
      if (!row) return { state: 'missing' } as const
      if (row.state === 'replied') return { state: 'already_replied' } as const
      if (row.state === 'sending') return { state: 'in_progress' } as const
      const count = Math.max(this.linePushCount(month), countFloor)
      if (!replyEligible && count + charge > limit) {
        return { state: 'limit_reached', month, count } as const
      }
      this.sql.exec("UPDATE line_requests SET state = 'sending' WHERE id = ?", id)
      return { state: 'claimed', request: { ...row, state: 'sending' } } as const
    })
  }

  // Proactive sends share the line_requests table and the monthly push
  // counter with replies; the send ID is the caller's idempotency key and a
  // failed send may be retried under the same ID.
  claimLineSend(
    id: string,
    destination: string,
    month: string,
    limit: number,
    charge: number,
    countFloor = 0,
  ): LineSendClaim {
    return this.storage.transactionSync(() => {
      const existing = this.sql
        .exec<LineRequest>(
          'SELECT id, userId, receivedAt, state, repliedAt, latencyMs, outcome, replyToken, quoteToken, sourceType, senderId FROM line_requests WHERE id = ?',
          id,
        )
        .toArray()[0]
      const count = Math.max(this.linePushCount(month), countFloor)
      if (existing) {
        if (existing.state === 'replied') return { state: 'already_sent' } as const
        if (existing.state === 'sending') return { state: 'in_progress' } as const
        if (count + charge > limit) return { state: 'limit_reached', month, count } as const
        this.sql.exec(
          "UPDATE line_requests SET state = 'sending', userId = ? WHERE id = ?",
          destination,
          id,
        )
        return { state: 'claimed', destination } as const
      }
      if (count + charge > limit) return { state: 'limit_reached', month, count } as const
      this.sql.exec(
        "INSERT INTO line_requests (id, userId, receivedAt, state) VALUES (?, ?, ?, 'sending')",
        id,
        destination,
        Date.now(),
      )
      return { state: 'claimed', destination } as const
    })
  }

  // pushCharge is 0 for a free Reply API send; the monthly counter only
  // ever counts Push recipients.
  completeLineReply(id: string, month: string, latencyMs: number, pushCharge: number): number {
    return this.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE line_requests SET state = 'replied', repliedAt = ?, latencyMs = ?, outcome = 'sent' WHERE id = ? AND state = 'sending'",
        Date.now(), latencyMs, id,
      )
      if (pushCharge > 0) {
        this.sql.exec(
          'INSERT INTO line_push_months (month, count) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET count = count + ?',
          month, pushCharge, pushCharge,
        )
      }
      return this.linePushCount(month)
    })
  }

  failLineReply(id: string, outcome: string) {
    this.sql.exec(
      "UPDATE line_requests SET state = 'failed', outcome = ? WHERE id = ? AND state = 'sending'",
      outcome, id,
    )
  }

  // Dynamic group allowlist managed by the owner's /allow-group and
  // /disallow-group LINE commands. A stored row decides; groups without a
  // row fall back to the LINE_ALLOWED_GROUP_IDS environment list.
  lineGroupDynamic(groupId: string): boolean | undefined {
    const row = this.sql
      .exec<{ allowed: number }>(
        'SELECT allowed FROM line_dynamic_groups WHERE groupId = ?',
        groupId,
      )
      .toArray()[0]
    return row ? row.allowed === 1 : undefined
  }

  setLineGroupDynamic(groupId: string, allowed: boolean) {
    this.sql.exec(
      'INSERT INTO line_dynamic_groups (groupId, allowed, updatedAt) VALUES (?, ?, ?) ON CONFLICT(groupId) DO UPDATE SET allowed = excluded.allowed, updatedAt = excluded.updatedAt',
      groupId, allowed ? 1 : 0, Date.now(),
    )
  }

  // Dynamic user allowlist managed by the owner's /approve-user and
  // /disallow-user LINE commands. A stored row decides; users without a
  // row fall back to the LINE_ALLOWED_USER_IDS environment list. Family
  // members detected via follow/memberJoined events sit in
  // line_pending_users until the owner approves them; speaking in an
  // allowed group auto-approves instead (group membership is the
  // credential), unless a stored row already stopped them. Approval
  // also links the family rich menu (handled by the Inbox).
  lineUserDynamic(userId: string): boolean | undefined {
    const row = this.sql
      .exec<{ allowed: number }>(
        'SELECT allowed FROM line_dynamic_users WHERE userId = ?',
        userId,
      )
      .toArray()[0]
    return row ? row.allowed === 1 : undefined
  }

  noteLinePendingUser(
    userId: string,
    displayName: string | undefined,
    source: string,
    groupId: string | undefined,
  ) {
    if (this.lineUserDynamic(userId) !== undefined) return
    const now = Date.now()
    this.sql.exec(
      `INSERT INTO line_pending_users (userId, displayName, source, groupId, firstSeenAt, lastSeenAt)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(userId) DO UPDATE SET
         displayName = COALESCE(excluded.displayName, line_pending_users.displayName),
         source = excluded.source, groupId = excluded.groupId,
         lastSeenAt = excluded.lastSeenAt`,
      userId, displayName ?? null, source, groupId ?? null, now, now,
    )
  }

  linePendingUserKnown(userId: string): boolean {
    const row = this.sql
      .exec<{ userId: string }>(
        'SELECT userId FROM line_pending_users WHERE userId = ?',
        userId,
      )
      .toArray()[0]
    return row !== undefined
  }

  listLinePendingUsers(): {
    userId: string
    displayName: string | null
    source: string
    groupId: string | null
    firstSeenAt: number
  }[] {
    return this.sql
      .exec<{
        userId: string
        displayName: string | null
        source: string
        groupId: string | null
        firstSeenAt: number
      }>(
        'SELECT userId, displayName, source, groupId, firstSeenAt FROM line_pending_users ORDER BY firstSeenAt',
      )
      .toArray()
  }

  approveLineUser(userId: string): { displayName: string | null } | undefined {
    return this.storage.transactionSync(() => {
      const pending = this.sql
        .exec<{ displayName: string | null }>(
          'SELECT displayName FROM line_pending_users WHERE userId = ?',
          userId,
        )
        .toArray()[0]
      if (!pending) return undefined
      this.sql.exec('DELETE FROM line_pending_users WHERE userId = ?', userId)
      this.sql.exec(
        `INSERT INTO line_dynamic_users (userId, displayName, allowed, updatedAt)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(userId) DO UPDATE SET allowed = 1,
           displayName = COALESCE(excluded.displayName, line_dynamic_users.displayName),
           updatedAt = excluded.updatedAt`,
        userId, pending.displayName, Date.now(),
      )
      return pending
    })
  }

  // Auto-approval for a sender proven to be a member of an allowed
  // group. A stored dynamic row always wins: an already-approved member
  // is a no-op and a /disallow-user-stopped member stays stopped.
  // Returns true only when this call newly approved the user.
  autoApproveLineUser(userId: string, displayName: string | undefined): boolean {
    return this.storage.transactionSync(() => {
      if (this.lineUserDynamic(userId) !== undefined) return false
      const pending = this.sql
        .exec<{ displayName: string | null }>(
          'SELECT displayName FROM line_pending_users WHERE userId = ?',
          userId,
        )
        .toArray()[0]
      this.sql.exec('DELETE FROM line_pending_users WHERE userId = ?', userId)
      this.sql.exec(
        `INSERT INTO line_dynamic_users (userId, displayName, allowed, updatedAt)
         VALUES (?, ?, 1, ?)`,
        userId, displayName ?? pending?.displayName ?? null, Date.now(),
      )
      return true
    })
  }

  listLineDynamicUsers(): { userId: string; displayName: string | null; allowed: number }[] {
    return this.sql
      .exec<{ userId: string; displayName: string | null; allowed: number }>(
        'SELECT userId, displayName, allowed FROM line_dynamic_users ORDER BY updatedAt',
      )
      .toArray()
  }

  disallowLineUser(userId: string): boolean {
    const row = this.sql
      .exec<{ userId: string }>('SELECT userId FROM line_dynamic_users WHERE userId = ?', userId)
      .toArray()[0]
    if (!row) return false
    this.sql.exec(
      'UPDATE line_dynamic_users SET allowed = 0, updatedAt = ? WHERE userId = ?',
      Date.now(), userId,
    )
    return true
  }

  // Cached group member count for recipient-based Push charging.
  lineGroupMemberCount(groupId: string): { count: number; updatedAt: number } | undefined {
    return this.sql
      .exec<{ count: number; updatedAt: number }>(
        'SELECT count, updatedAt FROM line_group_members WHERE groupId = ?',
        groupId,
      )
      .toArray()[0]
  }

  setLineGroupMemberCount(groupId: string, count: number) {
    this.sql.exec(
      `INSERT INTO line_group_members (groupId, count, updatedAt) VALUES (?, ?, ?)
       ON CONFLICT(groupId) DO UPDATE SET count = excluded.count, updatedAt = excluded.updatedAt`,
      groupId, count, Date.now(),
    )
  }

  // Measured monthly Push consumption from the LINE quota API, cached with
  // the local counter value at fetch time so later local increments can be
  // added on top of the measured value.
  lineQuota(month: string): { usage: number; selfAtFetch: number; fetchedAt: number } | undefined {
    return this.sql
      .exec<{ usage: number; selfAtFetch: number; fetchedAt: number }>(
        'SELECT usage, selfAtFetch, fetchedAt FROM line_quota WHERE month = ?',
        month,
      )
      .toArray()[0]
  }

  setLineQuota(month: string, usage: number, selfAtFetch: number) {
    this.sql.exec(
      `INSERT INTO line_quota (month, usage, selfAtFetch, fetchedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(month) DO UPDATE SET usage = excluded.usage,
         selfAtFetch = excluded.selfAtFetch, fetchedAt = excluded.fetchedAt`,
      month, usage, selfAtFetch, Date.now(),
    )
  }

  lineRichMenuId(): string | undefined {
    const row = this.sql
      .exec<{ richMenuId: string }>('SELECT richMenuId FROM line_rich_menu WHERE id = 1')
      .toArray()[0]
    return row?.richMenuId
  }

  setLineRichMenuId(richMenuId: string) {
    this.sql.exec(
      `INSERT INTO line_rich_menu (id, richMenuId, updatedAt) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET richMenuId = excluded.richMenuId,
         updatedAt = excluded.updatedAt`,
      richMenuId, Date.now(),
    )
  }

  // Family shopping list (LIFF mini app). Unchecked items first, then
  // checked ones; each group in creation order.
  listShoppingItems(): ShoppingItem[] {
    return this.sql
      .exec<ShoppingItem>(
        `SELECT id, name, addedBy, addedByName, checked, createdAt, updatedAt, checkedAt
         FROM line_shopping_items ORDER BY checked, createdAt, id`,
      )
      .toArray()
  }

  addShoppingItem(
    id: string,
    name: string,
    addedBy: string,
    addedByName: string | null,
  ): ShoppingItem | undefined {
    return this.storage.transactionSync(() => {
      const count = this.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM line_shopping_items')
        .toArray()[0].n
      if (count >= 500) return undefined
      const now = Date.now()
      this.sql.exec(
        `INSERT INTO line_shopping_items
           (id, name, addedBy, addedByName, checked, createdAt, updatedAt, checkedAt)
         VALUES (?, ?, ?, ?, 0, ?, ?, NULL)`,
        id, name, addedBy, addedByName, now, now,
      )
      return this.sql
        .exec<ShoppingItem>(
          `SELECT id, name, addedBy, addedByName, checked, createdAt, updatedAt, checkedAt
           FROM line_shopping_items WHERE id = ?`,
          id,
        )
        .toArray()[0]
    })
  }

  updateShoppingItem(
    id: string,
    patch: { name?: string; checked?: boolean },
  ): ShoppingItem | undefined {
    return this.storage.transactionSync(() => {
      const existing = this.sql
        .exec<ShoppingItem>(
          `SELECT id, name, addedBy, addedByName, checked, createdAt, updatedAt, checkedAt
           FROM line_shopping_items WHERE id = ?`,
          id,
        )
        .toArray()[0]
      if (!existing) return undefined
      const now = Date.now()
      const checked = patch.checked === undefined ? existing.checked : patch.checked ? 1 : 0
      this.sql.exec(
        `UPDATE line_shopping_items
         SET name = ?, checked = ?, updatedAt = ?, checkedAt = ?
         WHERE id = ?`,
        patch.name ?? existing.name,
        checked,
        now,
        checked ? (existing.checked ? existing.checkedAt : now) : null,
        id,
      )
      return this.sql
        .exec<ShoppingItem>(
          `SELECT id, name, addedBy, addedByName, checked, createdAt, updatedAt, checkedAt
           FROM line_shopping_items WHERE id = ?`,
          id,
        )
        .toArray()[0]
    })
  }

  deleteShoppingItem(id: string): boolean {
    const existing = this.sql
      .exec<{ id: string }>('SELECT id FROM line_shopping_items WHERE id = ?', id)
      .toArray()[0]
    if (!existing) return false
    this.sql.exec('DELETE FROM line_shopping_items WHERE id = ?', id)
    return true
  }

  clearCheckedShoppingItems(): number {
    return this.storage.transactionSync(() => {
      const count = this.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM line_shopping_items WHERE checked = 1')
        .toArray()[0].n
      this.sql.exec('DELETE FROM line_shopping_items WHERE checked = 1')
      return count
    })
  }

  // Family memos (LIFF mini app), newest first, capped at 200.
  listFamilyMemos(): FamilyMemo[] {
    return this.sql
      .exec<FamilyMemo>(
        `SELECT id, text, authorId, authorName, createdAt
         FROM line_family_memos ORDER BY createdAt DESC, id DESC`,
      )
      .toArray()
  }

  addFamilyMemo(
    id: string,
    text: string,
    authorId: string,
    authorName: string | null,
  ): FamilyMemo | undefined {
    return this.storage.transactionSync(() => {
      const count = this.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM line_family_memos')
        .toArray()[0].n
      if (count >= 200) return undefined
      this.sql.exec(
        `INSERT INTO line_family_memos (id, text, authorId, authorName, createdAt)
         VALUES (?, ?, ?, ?, ?)`,
        id, text, authorId, authorName, Date.now(),
      )
      return this.sql
        .exec<FamilyMemo>(
          `SELECT id, text, authorId, authorName, createdAt
           FROM line_family_memos WHERE id = ?`,
          id,
        )
        .toArray()[0]
    })
  }

  // Only the author or the owner may delete. Returns 'deleted',
  // 'not_found', or 'forbidden' so the API can answer precisely.
  deleteFamilyMemo(
    id: string,
    requesterId: string,
    isOwner: boolean,
  ): 'deleted' | 'not_found' | 'forbidden' {
    const existing = this.sql
      .exec<{ authorId: string }>('SELECT authorId FROM line_family_memos WHERE id = ?', id)
      .toArray()[0]
    if (!existing) return 'not_found'
    if (!isOwner && existing.authorId !== requesterId) return 'forbidden'
    this.sql.exec('DELETE FROM line_family_memos WHERE id = ?', id)
    return 'deleted'
  }

  // Family schedule (LIFF mini app), date order, capped at 200. Past
  // entries are kept; the client renders them dimmed at the bottom.
  listFamilyEvents(): FamilyEvent[] {
    return this.sql
      .exec<FamilyEvent>(
        `SELECT id, date, title, note, authorId, authorName, createdAt
         FROM line_family_events ORDER BY date, createdAt, id`,
      )
      .toArray()
  }

  addFamilyEvent(
    id: string,
    date: string,
    title: string,
    note: string | null,
    authorId: string,
    authorName: string | null,
  ): FamilyEvent | undefined {
    return this.storage.transactionSync(() => {
      const count = this.sql
        .exec<{ n: number }>('SELECT COUNT(*) AS n FROM line_family_events')
        .toArray()[0].n
      if (count >= 200) return undefined
      this.sql.exec(
        `INSERT INTO line_family_events
           (id, date, title, note, authorId, authorName, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, date, title, note, authorId, authorName, Date.now(),
      )
      return this.sql
        .exec<FamilyEvent>(
          `SELECT id, date, title, note, authorId, authorName, createdAt
           FROM line_family_events WHERE id = ?`,
          id,
        )
        .toArray()[0]
    })
  }

  deleteFamilyEvent(
    id: string,
    requesterId: string,
    isOwner: boolean,
  ): 'deleted' | 'not_found' | 'forbidden' {
    const existing = this.sql
      .exec<{ authorId: string }>('SELECT authorId FROM line_family_events WHERE id = ?', id)
      .toArray()[0]
    if (!existing) return 'not_found'
    if (!isOwner && existing.authorId !== requesterId) return 'forbidden'
    this.sql.exec('DELETE FROM line_family_events WHERE id = ?', id)
    return 'deleted'
  }

  // Garbage-collection days for the morning notice, set by the owner's
  // /garbage command. Weekday is 0 (Sunday) to 6 (Saturday), JST.
  // Empty by default: no garbage line in the notice until configured.
  listGarbageDays(): { weekday: number; label: string }[] {
    return this.sql
      .exec<{ weekday: number; label: string }>(
        'SELECT weekday, label FROM line_garbage_days ORDER BY label, weekday',
      )
      .toArray()
  }

  setGarbageDays(label: string, weekdays: number[]) {
    this.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM line_garbage_days WHERE label = ?', label)
      for (const weekday of weekdays) {
        this.sql.exec(
          'INSERT INTO line_garbage_days (weekday, label, updatedAt) VALUES (?, ?, ?)',
          weekday, label, Date.now(),
        )
      }
    })
  }

  deleteGarbageDays(label: string): boolean {
    const existing = this.sql
      .exec<{ label: string }>(
        'SELECT label FROM line_garbage_days WHERE label = ? LIMIT 1', label,
      )
      .toArray()[0]
    if (!existing) return false
    this.sql.exec('DELETE FROM line_garbage_days WHERE label = ?', label)
    return true
  }

  // 「家族へ連絡」 relay state: after tapping the rich-menu button in
  // the 1:1 talk, the sender's next message is relayed to the family
  // group. One row per user, short-lived.
  setLineRelay(userId: string, expiresAt: number) {
    this.sql.exec(
      `INSERT INTO line_relay_state (userId, expiresAt) VALUES (?, ?)
       ON CONFLICT(userId) DO UPDATE SET expiresAt = excluded.expiresAt`,
      userId, expiresAt,
    )
  }

  lineRelayActive(userId: string, now: number = Date.now()): boolean {
    const row = this.sql
      .exec<{ expiresAt: number }>(
        'SELECT expiresAt FROM line_relay_state WHERE userId = ?', userId,
      )
      .toArray()[0]
    if (!row) return false
    if (row.expiresAt <= now) {
      this.sql.exec('DELETE FROM line_relay_state WHERE userId = ?', userId)
      return false
    }
    return true
  }

  clearLineRelay(userId: string) {
    this.sql.exec('DELETE FROM line_relay_state WHERE userId = ?', userId)
  }

  // Per-scope side chat routing set by the owner's /chat LINE command.
  // Scope is 'user' for the 1:1 talk or 'group:<groupId>' for a group.
  lineChatRoute(scope: string): string | undefined {
    const row = this.sql
      .exec<{ chatName: string }>('SELECT chatName FROM line_chat_routes WHERE scope = ?', scope)
      .toArray()[0]
    return row?.chatName
  }

  setLineChatRoute(scope: string, chatName: string | null) {
    if (chatName === null) {
      this.sql.exec('DELETE FROM line_chat_routes WHERE scope = ?', scope)
      return
    }
    this.sql.exec(
      'INSERT INTO line_chat_routes (scope, chatName, updatedAt) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET chatName = excluded.chatName, updatedAt = excluded.updatedAt',
      scope, chatName, Date.now(),
    )
  }

  // Returns false when this webhook event was already handled as a command
  // (LINE redelivery), so commands run at most once.
  claimLineCommand(key: string): boolean {
    return this.storage.transactionSync(() => {
      const existing = this.sql
        .exec<{ key: string }>('SELECT key FROM line_commands WHERE key = ?', key)
        .toArray()[0]
      if (existing) return false
      this.sql.exec('INSERT INTO line_commands (key, createdAt) VALUES (?, ?)', key, Date.now())
      return true
    })
  }

  storeLineImage(
    id: string,
    image: { mimeType: string; filename: string; dataBase64: string },
  ) {
    this.sql.exec(
      'INSERT OR IGNORE INTO line_images (id, mimeType, filename, dataBase64, createdAt) VALUES (?, ?, ?, ?, ?)',
      id, image.mimeType, image.filename, image.dataBase64, Date.now(),
    )
  }

  lineImage(id: string): { mimeType: string; filename: string; dataBase64: string } | undefined {
    return this.sql
      .exec<{ mimeType: string; filename: string; dataBase64: string }>(
        'SELECT mimeType, filename, dataBase64 FROM line_images WHERE id = ?',
        id,
      )
      .toArray()[0]
  }

  deleteLineImage(id: string) {
    this.sql.exec('DELETE FROM line_images WHERE id = ?', id)
  }

  breakerStatus(): BreakerStatus {
    return this.breaker?.status() ?? { state: 'disabled' }
  }

  rearmBreaker(expectedGeneration: number) {
    return this.storage.transactionSync(() => {
      this.prune(Date.now())
      const ok = this.breaker?.rearm(expectedGeneration) ?? false
      return { ok, status: this.breakerStatus() }
    })
  }

  sources(): Rule[] {
    this.prune(Date.now())
    const rows = this.sql.exec<RuleRow>(`
      SELECT source, COALESCE(paused, 0) AS paused, COALESCE(types, '[]') AS types
      FROM (SELECT source FROM events UNION SELECT source FROM rules)
      LEFT JOIN rules USING (source) ORDER BY source
    `)
    return rows.toArray().map(decodeRule)
  }

  setPaused(source: string, paused: boolean): Rule {
    return this.storage.transactionSync(() => {
      this.sql.exec(
        'INSERT INTO rules(source, paused) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET paused = excluded.paused',
        source,
        Number(paused),
      )
      return this.applyRule(source)
    })
  }

  setFilter(source: string, types: string[]): Rule {
    return this.storage.transactionSync(() => {
      this.sql.exec(
        'INSERT INTO rules(source, types) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET types = excluded.types',
        source,
        JSON.stringify([...new Set(types)]),
      )
      return this.applyRule(source)
    })
  }

  private applyRule(source: string): Rule {
    this.prune(Date.now())
    this.suppressBlocked(source)
    return decodeRule(
      this.sql
        .exec<RuleRow>('SELECT source, paused, types FROM rules WHERE source = ?', source)
        .one(),
    )
  }

  private suppressBlocked(source: string): void {
    this.sql.exec(
      `
      UPDATE events SET state = 'suppressed', text = ''
      WHERE source = ? AND state = 'queued' AND ${blockedByRule}
    `,
      source,
    )
  }

  private prune(now: number): void {
    this.sql.exec('DELETE FROM lease_snapshots WHERE retryAt <= ?', now)
    this.sql.exec('DELETE FROM delivery_retries WHERE retryAt <= ?', now - pendingLifetime)
    this.sql.exec('DELETE FROM retractions WHERE receivedAt <= ?', now - historyLifetime)
    this.sql.exec(
      "UPDATE events SET state = 'expired', text = '' WHERE state = 'queued' AND createdAt + heldMs <= ?",
      (this.holdSince ?? now) - pendingLifetime,
    )
    this.sql.exec(
      "UPDATE events SET state = 'unknown', outcome = 'unknown', text = '' WHERE state = 'sending' AND startedAt <= ?",
      now - deliveryTimeout,
    )
    this.sql.exec(
      "DELETE FROM line_requests WHERE receivedAt <= ? AND state != 'sending'",
      now - historyLifetime,
    )
    this.sql.exec('DELETE FROM line_images WHERE createdAt <= ?', now - historyLifetime)
    this.sql.exec('DELETE FROM line_commands WHERE createdAt <= ?', now - historyLifetime)
    this.sql.exec(
      "DELETE FROM events WHERE createdAt <= ? AND state NOT IN ('queued', 'sending') AND createdAt + heldMs <= ?",
      now - historyLifetime,
      now - historyLifetime,
    )
  }
}
