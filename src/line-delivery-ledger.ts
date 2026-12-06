import { z } from 'zod';
import type { CaseSql } from './case-sql.js';
import { Rejected } from './domain.js';
import type { LineCaseWorkflow, LineChannel } from './line-case-workflow.js';
import { isStorableText, type LineEventKey } from './line-events.js';
import { replyDraft, type LineReplyMessage } from './line-reply.js';

export function lineDeliverySchema(work: 'line_work' | 'inbox_work') {
  const key = work === 'line_work' ? 'id' : 'inboxId';
  return `
    CREATE TABLE IF NOT EXISTS line_deliveries (
      workId INTEGER PRIMARY KEY REFERENCES ${work}(${key}), deliveryId TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('sending','sent','cancelled','failed','unknown')),
      startedAt INTEGER NOT NULL, leaseUntil INTEGER NOT NULL, finishedAt INTEGER, receipt TEXT,
      CHECK((state = 'sending') = (finishedAt IS NULL)),
      CHECK((state = 'sent') = (receipt IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS line_deliveries_in_flight ON line_deliveries(leaseUntil) WHERE state='sending';
  `;
}

const deliveryCandidate = z.object({
  id: z.int(), destination: z.string(), webhookEventId: z.string(), userId: z.string(),
  kind: z.enum(['text', 'postback', 'file']), reply: z.string(),
});
type Candidate = z.infer<typeof deliveryCandidate>;

const deliveryRecord = z.object({
  deliveryId: z.uuid(), state: z.enum(['sending', 'sent', 'cancelled', 'failed', 'unknown']),
  startedAt: z.int(), finishedAt: z.int().nullable(), receipt: z.string().nullable(),
});

const transportResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sent'), receipt: z.string().min(1).max(256).refine(isStorableText) }),
  z.strictObject({ kind: z.literal('failed') }),
]);

export type SendReply = (input: {
  deliveryId: string; destination: string; providerId: string; userId: string;
  message: LineReplyMessage; signal: AbortSignal;
}) => Promise<z.input<typeof transportResult>>;

type SendClaim = { kind: 'send'; candidate: Candidate; deliveryId: string; message: LineReplyMessage };
type Prepared = SendClaim | { kind: 'closed'; candidate: Candidate; deliveryId: string };
type Outcome = z.infer<typeof transportResult> | { kind: 'unknown' };

const sendTimeoutMs = 10_000;
const deliveryLeaseMs = 60_000;

export class LineDeliveryLedger {
  constructor(private readonly sql: CaseSql, private readonly channel: Pick<LineChannel, 'destination' | 'providerId'>,
    private readonly now = Date.now) {}

  recoverExpired() {
    const now = this.now();
    this.sql.write(`
      UPDATE line_deliveries SET state='unknown', finishedAt=?
      WHERE state='sending' AND leaseUntil<=? AND workId IN (
        SELECT id FROM line_delivery_queue WHERE destination=? AND providerId=?
      )
    `, now, now, this.channel.destination, this.channel.providerId);
  }

  private nextCandidate() {
    const row = this.sql.one(`
      SELECT w.id,w.destination,w.webhookEventId,w.userId,w.kind,w.reply FROM line_delivery_queue w
      WHERE w.destination=? AND w.providerId=? AND w.reply IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM line_deliveries d WHERE d.workId=w.id)
        AND NOT EXISTS (
          SELECT 1 FROM line_delivery_queue other JOIN line_deliveries running ON running.workId=other.id
          WHERE other.destination=w.destination AND other.providerId=w.providerId AND other.userId=w.userId
            AND running.state='sending'
        )
      ORDER BY w.id LIMIT 1
    `, this.channel.destination, this.channel.providerId);
    return row && deliveryCandidate.parse(row);
  }

  nextWake(senderReady: boolean, readyDelayMs: number) {
    const row = this.sql.one(`
      SELECT MIN(d.leaseUntil) AS expiry FROM line_deliveries d JOIN line_delivery_queue w ON w.id=d.workId
      WHERE d.state='sending' AND w.destination=? AND w.providerId=?
    `, this.channel.destination, this.channel.providerId);
    const expiry = z.int().nullable().parse(row?.expiry);
    const ready = senderReady && this.nextCandidate() ? this.now() + readyDelayMs : null;
    if (ready === null) return expiry;
    return expiry === null ? ready : Math.min(ready, expiry);
  }

  prepareNext(actions: LineCaseWorkflow): Prepared | undefined {
    this.recoverExpired();
    const candidate = this.nextCandidate();
    if (!candidate) return;
    let message: LineReplyMessage | undefined;
    let rejectedState: 'cancelled' | 'failed' = 'failed';
    try {
      const draft = replyDraft.parse(JSON.parse(candidate.reply));
      message = actions.messageForDelivery(candidate, candidate.kind, candidate.userId, draft);
    } catch (error) {
      if (error instanceof Rejected) rejectedState = 'cancelled';
      else if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    }
    const deliveryId = crypto.randomUUID();
    const startedAt = this.now();
    this.sql.write(`
      INSERT INTO line_deliveries(workId,deliveryId,state,startedAt,leaseUntil,finishedAt) VALUES(?,?,?,?,?,?)
    `, candidate.id, deliveryId, message ? 'sending' : rejectedState, startedAt,
      startedAt + deliveryLeaseMs, message ? null : startedAt);
    return message ? { kind: 'send', candidate, deliveryId, message } : { kind: 'closed', candidate, deliveryId };
  }

  async send(claim: SendClaim, send: SendReply): Promise<Outcome> {
    const { candidate, deliveryId, message } = claim;
    const signal = AbortSignal.timeout(sendTimeoutMs);
    try {
      const timeout = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
      const result = transportResult.safeParse(await Promise.race([
        send({ deliveryId, destination: candidate.destination, providerId: this.channel.providerId,
          userId: candidate.userId, message, signal }), timeout,
      ]));
      if (!signal.aborted && result.success) return result.data;
    } catch {
      return { kind: 'unknown' };
    }
    return { kind: 'unknown' };
  }

  settle(claim: SendClaim, outcome: Outcome) {
    const now = this.now();
    this.sql.write(`
      UPDATE line_deliveries SET state=?, finishedAt=?, receipt=?
      WHERE workId=? AND deliveryId=? AND state='sending' AND leaseUntil>?
    `, outcome.kind, now, outcome.kind === 'sent' ? outcome.receipt : null, claim.candidate.id, claim.deliveryId, now);
    this.recoverExpired();
  }

  record(key: LineEventKey) {
    if (key.destination !== this.channel.destination) return;
    const row = this.sql.one(`
      SELECT d.deliveryId,d.state,d.startedAt,d.finishedAt,d.receipt
      FROM line_deliveries d JOIN line_delivery_queue w ON w.id=d.workId
      WHERE w.destination=? AND w.providerId=? AND w.webhookEventId=?
    `, key.destination, this.channel.providerId, key.webhookEventId);
    return row && deliveryRecord.parse(row);
  }
}
