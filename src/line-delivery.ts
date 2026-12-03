import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Rejected } from './domain.js';
import { LineCaseActions, type LineChannel } from './line-case-actions.js';
import { isStorableText, type LineEventKey } from './line-events.js';
import { LineInbox } from './line-inbox.js';
import { replyDraft, type LineReplyMessage } from './line-reply.js';

const deliveryCandidate = z.object({
  id: z.int(), destination: z.string(), webhookEventId: z.string(), userId: z.string(),
  kind: z.enum(['text', 'postback']), reply: z.string(),
});

const deliveryRecord = z.object({
  deliveryId: z.uuid(), state: z.enum(['sending', 'sent', 'cancelled', 'failed', 'unknown']),
  startedAt: z.int(), finishedAt: z.int().nullable(), receipt: z.string().nullable(),
});

const transportResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sent'), receipt: z.string().min(1).max(256).refine(isStorableText) }),
  z.strictObject({ kind: z.literal('failed') }),
]);

type SendReply = (input: {
  deliveryId: string; destination: string; providerId: string; userId: string;
  message: LineReplyMessage; signal: AbortSignal;
}) => Promise<z.input<typeof transportResult>>;

const sendTimeoutMs = 10_000;
const deliveryLeaseMs = 60_000;

export class LineDelivery {
  private readonly channel: LineChannel;

  constructor(private readonly db: DatabaseSync, channel: LineChannel,
    private readonly send: SendReply, private readonly now = Date.now) {
    this.channel = { ...channel };
    new LineInbox(db);
  }

  private recoverExpired() {
    const now = this.now();
    this.db.prepare(`
      UPDATE line_deliveries SET state='unknown', finishedAt=?
      WHERE state='sending' AND leaseUntil<=? AND workId IN (
        SELECT id FROM line_work WHERE destination=? AND providerId=?
      )
    `).run(now, now, this.channel.destination, this.channel.providerId);
  }

  private prepareNext(actions: LineCaseActions) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.recoverExpired();
      const row = this.db.prepare(`
        SELECT w.id,w.destination,w.webhookEventId,w.userId,w.kind,w.reply FROM line_work w
        WHERE w.destination=? AND w.providerId=? AND w.reply IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM line_deliveries d WHERE d.workId=w.id)
          AND NOT EXISTS (
            SELECT 1 FROM line_work other JOIN line_deliveries running ON running.workId=other.id
            WHERE other.destination=w.destination AND other.providerId=w.providerId AND other.userId=w.userId
              AND running.state='sending'
          )
        ORDER BY w.id LIMIT 1
      `).get(this.channel.destination, this.channel.providerId);
      if (!row) {
        this.db.exec('COMMIT');
        return;
      }
      const candidate = deliveryCandidate.parse(row);
      let message: LineReplyMessage | undefined;
      let rejectedState: 'cancelled' | 'failed' = 'failed';
      try {
        const draft = replyDraft.parse(JSON.parse(candidate.reply));
        message = actions.messageForDelivery(candidate, candidate.kind, candidate.userId, draft);
      } catch (error) {
        if (error instanceof Rejected) rejectedState = 'cancelled';
        else if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      }
      const deliveryId = randomUUID();
      const startedAt = this.now();
      this.db.prepare(`
        INSERT INTO line_deliveries(workId,deliveryId,state,startedAt,leaseUntil,finishedAt) VALUES(?,?,?,?,?,?)
      `).run(candidate.id, deliveryId, message ? 'sending' : rejectedState, startedAt,
        startedAt + deliveryLeaseMs, message ? null : startedAt);
      this.db.exec('COMMIT');
      return { candidate, deliveryId, message };
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async sendNext() {
    const actions = new LineCaseActions(this.db, this.channel, this.now);
    const prepared = this.prepareNext(actions);
    if (!prepared) return;
    const { candidate, deliveryId, message } = prepared;
    if (message) {
      const signal = AbortSignal.timeout(sendTimeoutMs);
      let state: 'sent' | 'failed' | 'unknown' = 'unknown';
      let receipt: string | null = null;
      try {
        const timeout = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
        const result = transportResult.safeParse(await Promise.race([
          this.send({ deliveryId, destination: candidate.destination, providerId: this.channel.providerId,
            userId: candidate.userId, message, signal }), timeout,
        ]));
        if (!signal.aborted && result.success) {
          state = result.data.kind;
          receipt = result.data.kind === 'sent' ? result.data.receipt : null;
        }
      } catch {
        state = 'unknown';
      }
      const now = this.now();
      this.db.prepare(`
        UPDATE line_deliveries SET state=?, finishedAt=?, receipt=?
        WHERE workId=? AND deliveryId=? AND state='sending' AND leaseUntil>?
      `).run(state, now, receipt, candidate.id, deliveryId, now);
      this.recoverExpired();
    }
    return this.record(candidate);
  }

  record(key: LineEventKey) {
    if (key.destination !== this.channel.destination) return;
    const row = this.db.prepare(`
      SELECT d.deliveryId,d.state,d.startedAt,d.finishedAt,d.receipt
      FROM line_deliveries d JOIN line_work w ON w.id=d.workId
      WHERE w.destination=? AND w.providerId=? AND w.webhookEventId=?
    `).get(key.destination, this.channel.providerId, key.webhookEventId);
    return row && deliveryRecord.parse(row);
  }
}
