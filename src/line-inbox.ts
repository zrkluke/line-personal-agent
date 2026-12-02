import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { actorId } from './domain.js';

export function isStorableText(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

const identifier = z.string().min(1).refine(isStorableText);

export const lineTextEvent = z.object({
  destination: identifier.brand<'LineDestination'>(),
  webhookEventId: identifier.brand<'LineWebhookEventId'>(),
  providerId: identifier.brand<'LineProviderId'>(),
  userId: identifier.brand<'LineUserId'>(),
  actorId: actorId.refine(isStorableText),
  messageId: identifier.brand<'LineMessageId'>(),
  text: z.string().min(1).refine(isStorableText),
  timestamp: z.int().nonnegative(),
});

export type LineTextEvent = z.infer<typeof lineTextEvent>;

export class LineInbox {
  private readonly insert: StatementSync;
  private readonly match: StatementSync;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS line_inbox (
        destination TEXT NOT NULL, webhookEventId TEXT NOT NULL, providerId TEXT NOT NULL,
        userId TEXT NOT NULL, actorId TEXT NOT NULL, messageId TEXT NOT NULL, text TEXT NOT NULL,
        timestamp INTEGER NOT NULL, PRIMARY KEY (destination, webhookEventId)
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
  }

  store(events: readonly LineTextEvent[]): 'saved' | 'conflict' {
    if (events.length === 0) return 'saved';

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const event of events) {
        if (this.insert.run(event).changes === 0 && !this.match.get(event)) {
          this.db.exec('ROLLBACK');
          return 'conflict';
        }
      }
      this.db.exec('COMMIT');
      return 'saved';
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
