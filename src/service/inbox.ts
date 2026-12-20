import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { withTransaction } from './db';

export type InboxEntryKind = 'trigger' | 'silent';
export type InboxEntryState = 'pending' | 'delivered' | 'acknowledged';

export interface InboxEntry {
  id: number;
  inboxOwnerId: string;
  roomId: string;
  messageId: string;
  assignmentId?: string;
  kind: InboxEntryKind;
  state: InboxEntryState;
  messageCreatedAt: number;
  deliveredAt?: number;
  acknowledgedAt?: number;
  createdAt: number;
}

export interface EnqueueTriggerInput {
  inboxOwnerId: string;
  roomId: string;
  messageId: string;
  assignmentId?: string;
  messageCreatedAt: number;
  now?: number;
}

export interface EnqueueSilentInput {
  inboxOwnerId: string;
  roomId: string;
  messageId: string;
  messageCreatedAt: number;
  now?: number;
}

export interface BackfillOptions {
  accessSince?: number;
  accessSinceSequence?: number;
  limit?: number;
  now?: number;
}

export interface ContextWindowOptions {
  windowMs?: number;
  maxEntries?: number;
  accessSince?: number;
  accessSinceSequence?: number;
}

export interface AckThroughResult {
  ok: boolean;
  acknowledgedCount: number;
  code?: 'prefix_gap' | 'not_found';
  blockedByEntryId?: number;
}

const DEFAULT_CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CONTEXT_LIMIT = 50;
const DEFAULT_BACKFILL_LIMIT = 50;

type Row = Record<string, SQLOutputValue>;

function mapInboxRow(row: Row): InboxEntry {
  return {
    id: Number(row.id),
    inboxOwnerId: String(row.inbox_owner_id),
    roomId: String(row.room_id),
    messageId: String(row.message_id),
    assignmentId: row.assignment_id != null ? String(row.assignment_id) : undefined,
    kind: String(row.kind) as InboxEntryKind,
    state: String(row.state) as InboxEntryState,
    messageCreatedAt: Number(row.message_created_at),
    deliveredAt: row.delivered_at != null ? Number(row.delivered_at) : undefined,
    acknowledgedAt: row.acknowledged_at != null ? Number(row.acknowledged_at) : undefined,
    createdAt: Number(row.created_at),
  };
}

export class InboxEngine {
  private readonly db: DatabaseSync;
  private readonly clock: () => number;

  constructor(db: DatabaseSync, clock: () => number = () => Date.now()) {
    this.db = db;
    this.clock = clock;
  }

  enqueueTrigger(input: EnqueueTriggerInput): InboxEntry {
    const now = input.now ?? this.clock();
    return withTransaction(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM inbox_entries
           WHERE inbox_owner_id = ? AND room_id = ? AND message_id = ?`
        )
        .get(input.inboxOwnerId, input.roomId, input.messageId);

      if (existing) {
        if (existing.kind === 'silent' && existing.state === 'pending') {
          this.db
            .prepare(
              `UPDATE inbox_entries
               SET kind = 'trigger', assignment_id = COALESCE(?, assignment_id)
               WHERE id = ?`
            )
            .run(input.assignmentId ?? null, existing.id);
          const upgraded = this.db
            .prepare('SELECT * FROM inbox_entries WHERE id = ?')
            .get(existing.id);
          return mapInboxRow(upgraded!);
        }
        return mapInboxRow(existing);
      }

      const info = this.db
        .prepare(
          `INSERT INTO inbox_entries (
             inbox_owner_id, room_id, message_id, assignment_id,
             kind, state, message_created_at, created_at
           ) VALUES (?, ?, ?, ?, 'trigger', 'pending', ?, ?)`
        )
        .run(
          input.inboxOwnerId,
          input.roomId,
          input.messageId,
          input.assignmentId ?? null,
          input.messageCreatedAt,
          now
        );

      const inserted = this.db
        .prepare('SELECT * FROM inbox_entries WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      return mapInboxRow(inserted!);
    });
  }

  enqueueSilent(input: EnqueueSilentInput): InboxEntry {
    const now = input.now ?? this.clock();
    return withTransaction(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM inbox_entries
           WHERE inbox_owner_id = ? AND room_id = ? AND message_id = ?`
        )
        .get(input.inboxOwnerId, input.roomId, input.messageId);

      if (existing) {
        return mapInboxRow(existing);
      }

      const info = this.db
        .prepare(
          `INSERT INTO inbox_entries (
             inbox_owner_id, room_id, message_id, assignment_id,
             kind, state, message_created_at, created_at
           ) VALUES (?, ?, ?, NULL, 'silent', 'pending', ?, ?)`
        )
        .run(
          input.inboxOwnerId,
          input.roomId,
          input.messageId,
          input.messageCreatedAt,
          now
        );

      const inserted = this.db
        .prepare('SELECT * FROM inbox_entries WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      return mapInboxRow(inserted!);
    });
  }

  /**
   * Backfills up to `limit` (default 50) recent room messages as silent context entries,
   * strictly honoring the `accessSince` / `accessSinceSequence` boundary so newly added
   * agents never receive earlier restricted messages (B13).
   */
  backfillSilentContext(
    inboxOwnerId: string,
    roomId: string,
    accessSinceOrOptions?: number | BackfillOptions
  ): InboxEntry[] {
    const opts: BackfillOptions =
      typeof accessSinceOrOptions === 'number'
        ? { accessSince: accessSinceOrOptions }
        : accessSinceOrOptions ?? {};

    const limit = opts.limit ?? DEFAULT_BACKFILL_LIMIT;
    const now = opts.now ?? this.clock();

    return withTransaction(this.db, () => {
      const memberRow = this.db
        .prepare(
          `SELECT access_since, access_since_sequence
           FROM room_members
           WHERE room_id = ? AND participant_id = ?`
        )
        .get(roomId, inboxOwnerId);

      const accessSince =
        opts.accessSince !== undefined
          ? opts.accessSince
          : memberRow != null
            ? Number(memberRow.access_since)
            : 0;

      const accessSinceSequence =
        opts.accessSinceSequence !== undefined
          ? opts.accessSinceSequence
          : memberRow != null
            ? Number(memberRow.access_since_sequence)
            : 0;

      const recentMessages = this.db
        .prepare(
          `SELECT id, created_at, sequence
           FROM messages
           WHERE room_id = ?
             AND created_at >= ?
             AND sequence > ?
           ORDER BY sequence DESC
           LIMIT ?`
        )
        .all(roomId, accessSince, accessSinceSequence, limit)
        .reverse();

      const created: InboxEntry[] = [];
      for (const msg of recentMessages) {
        const messageId = String(msg.id);
        const existing = this.db
          .prepare(
            `SELECT * FROM inbox_entries
             WHERE inbox_owner_id = ? AND room_id = ? AND message_id = ?`
          )
          .get(inboxOwnerId, roomId, messageId);
        if (existing) continue;

        const info = this.db
          .prepare(
            `INSERT INTO inbox_entries (
               inbox_owner_id, room_id, message_id, assignment_id,
               kind, state, message_created_at, created_at
             ) VALUES (?, ?, ?, NULL, 'silent', 'pending', ?, ?)`
          )
          .run(inboxOwnerId, roomId, messageId, Number(msg.created_at), now);

        const inserted = this.db
          .prepare('SELECT * FROM inbox_entries WHERE id = ?')
          .get(Number(info.lastInsertRowid));
        if (inserted) {
          created.push(mapInboxRow(inserted));
        }
      }
      return created;
    });
  }

  /**
   * Selects silent pending context entries in the same room preceding `triggerEntryId`,
   * bounded by the previous trigger, a 24h window, max 50 entries, and the member's
   * access boundary (B13). Returned oldest-first.
   */
  selectContextWindow(
    inboxOwnerId: string,
    roomId: string,
    triggerEntryId: number,
    options: ContextWindowOptions = {}
  ): InboxEntry[] {
    const windowMs = options.windowMs ?? DEFAULT_CONTEXT_WINDOW_MS;
    const maxEntries = options.maxEntries ?? DEFAULT_CONTEXT_LIMIT;

    const triggerRow = this.db
      .prepare(
        `SELECT * FROM inbox_entries
         WHERE id = ? AND inbox_owner_id = ? AND room_id = ?`
      )
      .get(triggerEntryId, inboxOwnerId, roomId);

    if (!triggerRow) {
      return [];
    }

    const triggerTime = Number(triggerRow.message_created_at);
    const windowStart = triggerTime - windowMs;

    const prevTrigger = this.db
      .prepare(
        `SELECT MAX(id) AS prev_id
         FROM inbox_entries
         WHERE inbox_owner_id = ?
           AND room_id = ?
           AND kind = 'trigger'
           AND id < ?`
      )
      .get(inboxOwnerId, roomId, triggerEntryId);

    const prevTriggerId =
      prevTrigger && prevTrigger.prev_id != null ? Number(prevTrigger.prev_id) : 0;

    const memberRow = this.db
      .prepare(
        `SELECT access_since, access_since_sequence
         FROM room_members
         WHERE room_id = ? AND participant_id = ?`
      )
      .get(roomId, inboxOwnerId);

    const accessSince =
      options.accessSince !== undefined
        ? options.accessSince
        : memberRow != null
          ? Number(memberRow.access_since)
          : 0;

    const accessSinceSequence =
      options.accessSinceSequence !== undefined
        ? options.accessSinceSequence
        : memberRow != null
          ? Number(memberRow.access_since_sequence)
          : 0;

    const effectiveMinTime = Math.max(windowStart, accessSince);

    const rows = this.db
      .prepare(
        `SELECT e.*
         FROM inbox_entries e
         JOIN messages m ON m.id = e.message_id
         WHERE e.inbox_owner_id = ?
           AND e.room_id = ?
           AND e.kind = 'silent'
           AND e.state = 'pending'
           AND e.id > ?
           AND e.id < ?
           AND e.message_created_at >= ?
           AND e.message_created_at <= ?
           AND m.sequence > ?
         ORDER BY e.id DESC
         LIMIT ?`
      )
      .all(
        inboxOwnerId,
        roomId,
        prevTriggerId,
        triggerEntryId,
        effectiveMinTime,
        triggerTime,
        accessSinceSequence,
        maxEntries
      )
      .reverse();

    return rows.map(mapInboxRow);
  }

  /**
   * Fair round-robin backlog claim across rooms (DELIVERY.md §3).
   * Ranks pending trigger entries within each room, applies remaining per-room
   * allowance (perChatLimit minus currently delivered in-flight triggers),
   * sorts by (chat_rank ASC, id ASC), takes totalLimit, and marks them delivered.
   */
  claimFairBacklog(
    inboxOwnerId: string,
    totalLimit = 10,
    perChatLimit = 2,
    now?: number
  ): InboxEntry[] {
    if (totalLimit <= 0 || perChatLimit <= 0) {
      return [];
    }
    const ts = now ?? this.clock();

    return withTransaction(this.db, () => {
      const candidates = this.db
        .prepare(
          `WITH in_flight AS (
             SELECT room_id, COUNT(*) AS delivered_count
             FROM inbox_entries
             WHERE inbox_owner_id = ?
               AND kind = 'trigger'
               AND state = 'delivered'
             GROUP BY room_id
           ),
           ranked AS (
             SELECT
               e.*,
               ROW_NUMBER() OVER (PARTITION BY e.room_id ORDER BY e.id ASC) AS chat_rank,
               COALESCE(f.delivered_count, 0) AS in_flight_count
             FROM inbox_entries e
             LEFT JOIN in_flight f ON f.room_id = e.room_id
             WHERE e.inbox_owner_id = ?
               AND e.kind = 'trigger'
               AND e.state = 'pending'
           )
           SELECT *
           FROM ranked
           WHERE chat_rank <= (? - in_flight_count)
           ORDER BY chat_rank ASC, id ASC
           LIMIT ?`
        )
        .all(inboxOwnerId, inboxOwnerId, perChatLimit, totalLimit);

      if (candidates.length === 0) {
        return [];
      }

      const markStmt = this.db.prepare(
        `UPDATE inbox_entries
         SET state = 'delivered', delivered_at = ?
         WHERE id = ? AND state = 'pending'`
      );
      const getStmt = this.db.prepare('SELECT * FROM inbox_entries WHERE id = ?');

      const claimed: InboxEntry[] = [];
      for (const row of candidates) {
        const entryId = Number(row.id);
        const res = markStmt.run(ts, entryId);
        if (Number(res.changes) === 1) {
          const updated = getStmt.get(entryId);
          if (updated) {
            claimed.push(mapInboxRow(updated));
          }
        }
      }
      return claimed;
    });
  }

  /**
   * Contiguous prefix acknowledgement scoped to (inboxOwnerId, roomId) (B16).
   * Rejects with { ok: false, code: 'prefix_gap', blockedByEntryId } if any
   * notifying trigger entry <= entryId is still pending and never delivered.
   * Otherwise acknowledges delivered/previously-delivered triggers and drains
   * pending silent entries through entryId.
   */
  acknowledgeThrough(
    inboxOwnerId: string,
    roomId: string,
    entryId: number,
    now?: number
  ): AckThroughResult {
    const ts = now ?? this.clock();

    return withTransaction(this.db, () => {
      const target = this.db
        .prepare(
          `SELECT * FROM inbox_entries
           WHERE id = ? AND inbox_owner_id = ? AND room_id = ?`
        )
        .get(entryId, inboxOwnerId, roomId);

      if (!target) {
        return { ok: false, acknowledgedCount: 0, code: 'not_found' };
      }

      const blocking = this.db
        .prepare(
          `SELECT id
           FROM inbox_entries
           WHERE inbox_owner_id = ?
             AND room_id = ?
             AND kind = 'trigger'
             AND id <= ?
             AND state = 'pending'
             AND delivered_at IS NULL
           ORDER BY id ASC
           LIMIT 1`
        )
        .get(inboxOwnerId, roomId, entryId);

      if (blocking) {
        return {
          ok: false,
          acknowledgedCount: 0,
          code: 'prefix_gap',
          blockedByEntryId: Number(blocking.id),
        };
      }

      const res = this.db
        .prepare(
          `UPDATE inbox_entries
           SET state = 'acknowledged', acknowledged_at = ?
           WHERE inbox_owner_id = ?
             AND room_id = ?
             AND id <= ?
             AND state != 'acknowledged'
             AND (
               kind = 'silent'
               OR (kind = 'trigger' AND (state = 'delivered' OR delivered_at IS NOT NULL))
             )`
        )
        .run(ts, inboxOwnerId, roomId, entryId);

      return {
        ok: true,
        acknowledgedCount: Number(res.changes),
      };
    });
  }

  /**
   * Resets delivered notifying entries back to pending after disconnect while
   * preserving their prior `delivered_at` timestamp (DELIVERY.md §3).
   */
  resetDeliveredToPending(inboxOwnerId: string, roomId?: string): number {
    return withTransaction(this.db, () => {
      if (roomId) {
        const res = this.db
          .prepare(
            `UPDATE inbox_entries
             SET state = 'pending'
             WHERE inbox_owner_id = ?
               AND room_id = ?
               AND kind = 'trigger'
               AND state = 'delivered'`
          )
          .run(inboxOwnerId, roomId);
        return Number(res.changes);
      }

      const res = this.db
        .prepare(
          `UPDATE inbox_entries
           SET state = 'pending'
           WHERE inbox_owner_id = ?
             AND kind = 'trigger'
             AND state = 'delivered'`
        )
        .run(inboxOwnerId);
      return Number(res.changes);
    });
  }

  listEntries(inboxOwnerId: string, roomId?: string): InboxEntry[] {
    if (roomId) {
      return this.db
        .prepare(
          `SELECT * FROM inbox_entries
           WHERE inbox_owner_id = ? AND room_id = ?
           ORDER BY id ASC`
        )
        .all(inboxOwnerId, roomId)
        .map(mapInboxRow);
    }
    return this.db
      .prepare(
        `SELECT * FROM inbox_entries
         WHERE inbox_owner_id = ?
         ORDER BY id ASC`
      )
      .all(inboxOwnerId)
      .map(mapInboxRow);
  }

  getEntry(entryId: number): InboxEntry | null {
    const row = this.db
      .prepare('SELECT * FROM inbox_entries WHERE id = ?')
      .get(entryId);
    return row ? mapInboxRow(row) : null;
  }
}
