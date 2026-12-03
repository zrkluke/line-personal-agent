import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { archiveSelection, eventId, operation, proposal, Rejected, source } from './domain.js';
import { LineCaseActions, type LineChannel } from './line-case-actions.js';
import { LineInbox, lineActionData } from './line-inbox.js';

const claimRow = z.object({
  id: z.int(), attemptId: z.string(), attempts: z.int(), destination: z.string(), webhookEventId: z.string(),
  kind: z.enum(['text', 'postback']),
});
type Claim = z.infer<typeof claimRow>;

const button = z.object({ type: z.literal('postback'), label: z.string(), data: lineActionData });
const replyDraft = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask'), question: z.string(), requestEventId: eventId, expiresAt: z.int(),
    archiveCandidate: archiveSelection.pick({ caseId: true, sourceId: true, sourceVersion: true }).optional(),
    button: button.optional() }),
  z.object({ kind: z.literal('answer'), source }),
  z.object({ kind: z.literal('pending'), proposal, button }),
  z.object({ kind: z.literal('recorded'), operation }),
  z.object({ kind: z.literal('unfinished') }),
]);
const draftRow = z.object({
  destination: z.string(), webhookEventId: z.string(), userId: z.string(),
  reply: z.string().transform(text => replyDraft.parse(JSON.parse(text))),
});

const leaseMs = 60_000;
const maxModelAttempts = 3;
const idleMs = 250;
const storageRetryMs = 1_000;
const retryableSqlite = { busy: 5, locked: 6, ioError: 10, full: 13, cannotOpen: 14 };
class ClaimExpired extends Error {}

function canRetryStorage(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR'
    && 'errcode' in error && typeof error.errcode === 'number'
    && Object.values(retryableSqlite).includes(error.errcode & 0xff);
}

export class LineWork {
  private readonly channel: LineChannel;

  constructor(private readonly db: DatabaseSync, channel: LineChannel,
    private readonly model: Exclude<LanguageModel, string>, private readonly now = Date.now) {
    this.channel = { ...channel, actorsByLineUserId: new Map(channel.actorsByLineUserId) };
    new LineInbox(db);
  }

  private claim() {
    const now = this.now();
    const row = this.db.prepare(`
      UPDATE line_work SET attemptId=?, leaseUntil=?, attempts=attempts+1
      WHERE id = (
        SELECT candidate.id FROM line_work candidate
        WHERE candidate.destination=? AND candidate.providerId=? AND candidate.reply IS NULL
          AND (candidate.leaseUntil IS NULL OR candidate.leaseUntil<=?)
          AND NOT EXISTS (
            SELECT 1 FROM line_work earlier
            WHERE earlier.destination=candidate.destination AND earlier.providerId=candidate.providerId
              AND earlier.userId=candidate.userId AND earlier.id<candidate.id AND earlier.reply IS NULL
          )
        ORDER BY candidate.id LIMIT 1
      ) RETURNING id,attemptId,attempts,destination,webhookEventId,kind
    `).get(randomUUID(), now + leaseMs, this.channel.destination, this.channel.providerId, now);
    return row && claimRow.parse(row);
  }

  private assertCurrent(claim: Claim): void {
    const current = this.db.prepare(`
      SELECT 1 FROM line_work WHERE id=? AND attemptId=? AND leaseUntil>?
    `).get(claim.id, claim.attemptId, this.now());
    if (!current) throw new ClaimExpired();
  }

  async runOnce(): Promise<'idle' | 'completed' | 'superseded' | 'retry'> {
    const claim = this.claim();
    if (!claim) return 'idle';
    let reply: z.infer<typeof replyDraft> = { kind: 'unfinished' };
    try {
      const actions = new LineCaseActions(this.db, this.channel, this.now, () => this.assertCurrent(claim));
      const model = claim.attempts <= maxModelAttempts ? this.model : undefined;
      const result = claim.kind === 'text' ? await actions.processText(claim, model) : actions.processPostback(claim);
      reply = replyDraft.parse(result);
    } catch (error) {
      if (error instanceof ClaimExpired) return 'superseded';
      if (!(error instanceof Rejected)) return 'retry';
    }
    const saved = this.db.prepare(`
      UPDATE line_work SET reply=?, attemptId=NULL, leaseUntil=NULL
      WHERE id=? AND attemptId=? AND leaseUntil>?
    `).run(JSON.stringify(reply), claim.id, claim.attemptId, this.now());
    return saved.changes === 1 ? 'completed' : 'superseded';
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const status = await this.runOnce().catch((error: unknown) => {
        if (!canRetryStorage(error)) throw error;
        return 'storage-retry' as const;
      });
      if (signal.aborted) break;
      if (status !== 'idle' && status !== 'storage-retry') {
        await nextTurn();
        continue;
      }
      await sleep(status === 'idle' ? idleMs : storageRetryMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  pendingReplies(limit = 100) {
    const boundedLimit = z.int().min(1).max(100).parse(limit);
    return this.db.prepare(`
      SELECT destination,webhookEventId,userId,reply FROM line_work
      WHERE destination=? AND providerId=? AND reply IS NOT NULL ORDER BY id LIMIT ?
    `).all(this.channel.destination, this.channel.providerId, boundedLimit).map(row => draftRow.parse(row));
  }
}
