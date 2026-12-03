import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { actorId } from './domain.js';

export function isStorableText(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

const identifier = z.string().min(1).refine(isStorableText);

const lineEvent = z.object({
  destination: identifier.brand<'LineDestination'>(),
  webhookEventId: identifier.brand<'LineWebhookEventId'>(),
  providerId: identifier.brand<'LineProviderId'>(),
  userId: identifier.brand<'LineUserId'>(),
  actorId: actorId.refine(isStorableText),
  timestamp: z.int().nonnegative(),
});

export const lineTextEvent = lineEvent.extend({
  messageId: identifier.brand<'LineMessageId'>(),
  text: z.string().min(1).refine(isStorableText),
});

export const lineActionPrefix = 'case-action:v1:';
export const lineActionData = z.string().regex(/^case-action:v1:[0-9a-f]{32}$/);
export const linePostbackEvent = lineEvent.extend({ data: lineActionData });

export type LineTextEvent = z.infer<typeof lineTextEvent>;
export type LinePostbackEvent = z.infer<typeof linePostbackEvent>;
export type LineInboxEvent = LineTextEvent | LinePostbackEvent;
export type LineEventKey = { destination: string; webhookEventId: string };
export type LineEventKind = 'text' | 'postback';

export class LineInbox {
  private readonly insert: StatementSync;
  private readonly match: StatementSync;
  private readonly insertPostback: StatementSync;
  private readonly matchPostback: StatementSync;
  private readonly findText: StatementSync;
  private readonly findPostback: StatementSync;
  private readonly enqueue: StatementSync;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS line_inbox (
        destination TEXT NOT NULL, webhookEventId TEXT NOT NULL, providerId TEXT NOT NULL,
        userId TEXT NOT NULL, actorId TEXT NOT NULL, messageId TEXT NOT NULL, text TEXT NOT NULL,
        timestamp INTEGER NOT NULL, PRIMARY KEY (destination, webhookEventId)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS line_postbacks (
        destination TEXT NOT NULL, webhookEventId TEXT NOT NULL, providerId TEXT NOT NULL,
        userId TEXT NOT NULL, actorId TEXT NOT NULL, data TEXT NOT NULL,
        timestamp INTEGER NOT NULL, PRIMARY KEY (destination, webhookEventId)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS line_work (
        id INTEGER PRIMARY KEY, destination TEXT NOT NULL, providerId TEXT NOT NULL,
        userId TEXT NOT NULL, webhookEventId TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','postback')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0), attemptId TEXT, leaseUntil INTEGER,
        reply TEXT, UNIQUE(destination, webhookEventId),
        CHECK((attemptId IS NULL) = (leaseUntil IS NULL)),
        CHECK(reply IS NULL OR attemptId IS NULL)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS line_work_pending ON line_work(destination, providerId, id) WHERE reply IS NULL;
      CREATE INDEX IF NOT EXISTS line_work_pending_user ON line_work(destination, providerId, userId, id) WHERE reply IS NULL;
      CREATE TABLE IF NOT EXISTS line_deliveries (
        workId INTEGER PRIMARY KEY REFERENCES line_work(id), deliveryId TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('sending','sent','cancelled','failed','unknown')),
        startedAt INTEGER NOT NULL, leaseUntil INTEGER NOT NULL, finishedAt INTEGER, receipt TEXT,
        CHECK((state = 'sending') = (finishedAt IS NULL)),
        CHECK((state = 'sent') = (receipt IS NOT NULL))
      ) STRICT;
    `);
    this.insert = db.prepare(`
      INSERT INTO line_inbox (destination, webhookEventId, providerId, userId, actorId, messageId, text, timestamp)
      VALUES ($destination, $webhookEventId, $providerId, $userId, $actorId, $messageId, $text, $timestamp)
      ON CONFLICT (destination, webhookEventId) DO NOTHING
    `);
    this.match = db.prepare(`
      SELECT 1 FROM line_inbox
      WHERE destination = $destination AND webhookEventId = $webhookEventId
        AND providerId = $providerId AND userId = $userId AND actorId = $actorId
        AND messageId = $messageId AND text = $text AND timestamp = $timestamp
    `);
    this.insertPostback = db.prepare(`
      INSERT INTO line_postbacks (destination, webhookEventId, providerId, userId, actorId, data, timestamp)
      VALUES ($destination, $webhookEventId, $providerId, $userId, $actorId, $data, $timestamp)
      ON CONFLICT (destination, webhookEventId) DO NOTHING
    `);
    this.matchPostback = db.prepare(`
      SELECT 1 FROM line_postbacks
      WHERE destination = $destination AND webhookEventId = $webhookEventId
        AND providerId = $providerId AND userId = $userId AND actorId = $actorId
        AND data = $data AND timestamp = $timestamp
    `);
    this.findText = db.prepare('SELECT * FROM line_inbox WHERE destination = ? AND webhookEventId = ?');
    this.findPostback = db.prepare('SELECT * FROM line_postbacks WHERE destination = ? AND webhookEventId = ?');
    this.enqueue = db.prepare(`
      INSERT INTO line_work (destination,providerId,userId,webhookEventId,kind) VALUES (?,?,?,?,?)
      ON CONFLICT (destination,webhookEventId) DO NOTHING
    `);
  }

  text(key: LineEventKey) {
    const row = this.findText.get(key.destination, key.webhookEventId);
    return row && lineTextEvent.parse(row);
  }

  postback(key: LineEventKey) {
    const row = this.findPostback.get(key.destination, key.webhookEventId);
    return row && linePostbackEvent.parse(row);
  }

  private sameOrNew(event: LineInboxEvent) {
    const key = [event.destination, event.webhookEventId] as const;
    if ('data' in event) {
      return !this.findText.get(...key) && (this.insertPostback.run(event).changes > 0 || this.matchPostback.get(event));
    }
    return !this.findPostback.get(...key) && (this.insert.run(event).changes > 0 || this.match.get(event));
  }

  store(events: readonly LineInboxEvent[]): 'saved' | 'conflict' {
    if (events.length === 0) return 'saved';

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const event of events) {
        if (!this.sameOrNew(event)) {
          this.db.exec('ROLLBACK');
          return 'conflict';
        }
        this.enqueue.run(event.destination, event.providerId, event.userId, event.webhookEventId,
          'data' in event ? 'postback' : 'text');
      }
      this.db.exec('COMMIT');
      return 'saved';
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
