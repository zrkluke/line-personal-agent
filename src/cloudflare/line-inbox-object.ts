import { z } from 'zod';
import { linePostbackEvent, lineTextEvent } from '../line-events.js';

const eventBatch = z.array(z.union([lineTextEvent.strict(), linePostbackEvent.strict()]));
const firstWakeDelayMs = 2_000;
const alarmBatchSize = 25;
class EventConflict extends Error {}

type Storage = {
  sql: {
    exec(query: string, ...bindings: (string | number)[]): {
      rowsWritten: number; toArray(): Record<string, unknown>[];
    };
  };
  transaction<T>(run: () => Promise<T>): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
};

export class LineInboxObject {
  protected readonly storage: Storage;

  constructor(ctx: { storage: Storage }) {
    this.storage = ctx.storage;
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY, destination TEXT NOT NULL, webhookEventId TEXT NOT NULL,
        event TEXT NOT NULL, completedAt INTEGER, UNIQUE (destination, webhookEventId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(id) WHERE completedAt IS NULL;
    `);
  }

  private hasPending() {
    return this.storage.sql.exec('SELECT 1 FROM inbox WHERE completedAt IS NULL LIMIT 1').toArray().length !== 0;
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/events' || request.method !== 'POST') return new Response(null, { status: 404 });
    const events = eventBatch.safeParse(await request.json());
    if (!events.success) return new Response(null, { status: 400 });
    try {
      await this.storage.transaction(async () => {
        for (const event of events.data) {
          const payload = JSON.stringify(event);
          const key = [event.destination, event.webhookEventId] as const;
          const inserted = this.storage.sql.exec(`
            INSERT INTO inbox(destination,webhookEventId,event) VALUES (?,?,?)
            ON CONFLICT(destination,webhookEventId) DO NOTHING
          `, ...key, payload);
          if (inserted.rowsWritten === 0) {
            const [saved] = this.storage.sql.exec('SELECT event FROM inbox WHERE destination=? AND webhookEventId=?', ...key).toArray();
            if (saved?.event !== payload) throw new EventConflict();
          }
        }
        if (this.hasPending() && await this.storage.getAlarm() === null) {
          await this.storage.setAlarm(Date.now() + firstWakeDelayMs);
        }
      });
    } catch (error) {
      if (error instanceof EventConflict) return new Response(null, { status: 409 });
      throw error;
    }
    return new Response(null, { status: 200 });
  }

  async alarm(): Promise<void> {
    await this.storage.transaction(async () => {
      this.storage.sql.exec(`
        UPDATE inbox SET completedAt=? WHERE id IN (
          SELECT id FROM inbox WHERE completedAt IS NULL ORDER BY id LIMIT ?
        )
      `, Date.now(), alarmBatchSize);
      if (this.hasPending()) await this.storage.setAlarm(Date.now() + firstWakeDelayMs);
    });
  }
}
