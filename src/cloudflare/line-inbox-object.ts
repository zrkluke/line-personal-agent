import { z } from 'zod';
import type { LanguageModel } from 'ai';
import { CaseLedger } from '../case-ledger.js';
import type { CaseSql, SqlRow, SqlValue } from '../case-sql.js';
import { Rejected } from '../domain.js';
import { LineCaseWorkflow, lineCommandSchema } from '../line-case-workflow.js';
import { LineDeliveryLedger, lineDeliverySchema, type SendReply } from '../line-delivery-ledger.js';
import { linePostbackEvent, lineTextEvent, type LineEventKey, type LineInboxEvent } from '../line-events.js';
import { replyDraft, type ReplyDraft } from '../line-reply.js';
import { schema } from '../schema.js';
import { readChannel, type WorkerEnv } from './config.js';
import { createOpenAiModel } from './openai-model.js';

const eventBatch = z.array(z.union([lineTextEvent.strict(), linePostbackEvent.strict()]));
const firstWakeDelayMs = 2_000;
const alarmBatchSize = 25;
const deliveryBatchSize = 10;
const workLeaseMs = 60_000;
const modelWaitMs = 30_000;
const maxModelAttempts = 3;
class EventConflict extends Error {}
class ClaimExpired extends Error {}

const jobRow = z.object({
  id: z.int(), destination: z.string(), webhookEventId: z.string(), event: z.string(),
  attemptId: z.string().nullable(), leaseUntil: z.int().nullable(), attempts: z.int(),
});
type Claim = Omit<z.infer<typeof jobRow>, 'event'> & { attemptId: string; event: LineInboxEvent | undefined };
type WakeMode = { modelReady: boolean; senderReady: boolean };

function parseStoredEvent(payload: string) {
  try {
    const parsed = eventBatch.element.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

type Storage = {
  sql: {
    exec(query: string, ...bindings: SqlValue[]): {
      rowsWritten: number; toArray(): SqlRow[];
    };
  };
  transaction<T>(run: () => Promise<T>): Promise<T>;
  transactionSync<T>(run: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
};

export class LineInboxObject {
  protected readonly storage: Storage;
  private readonly sql: CaseSql;
  private readonly delivery: LineDeliveryLedger;
  private readonly externalModel: ReturnType<typeof createOpenAiModel>;

  constructor(ctx: { storage: Storage }, private readonly env: WorkerEnv) {
    this.storage = ctx.storage;
    this.externalModel = createOpenAiModel(env);
    this.sql = {
      one: (query, ...args) => this.storage.sql.exec(query, ...args).toArray()[0],
      all: (query, ...args) => this.storage.sql.exec(query, ...args).toArray(),
      write: (query, ...args) => { this.storage.sql.exec(query, ...args); },
      transaction: run => this.storage.transactionSync(run),
    };
    this.storage.sql.exec(schema);
    this.storage.sql.exec(lineCommandSchema);
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY, destination TEXT NOT NULL, webhookEventId TEXT NOT NULL,
        event TEXT NOT NULL, completedAt INTEGER, UNIQUE (destination, webhookEventId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(id) WHERE completedAt IS NULL;
      CREATE TABLE IF NOT EXISTS inbox_work (
        inboxId INTEGER PRIMARY KEY REFERENCES inbox(id), attempts INTEGER NOT NULL DEFAULT 0,
        attemptId TEXT, leaseUntil INTEGER, reply TEXT,
        CHECK((attemptId IS NULL) = (leaseUntil IS NULL)),
        CHECK(reply IS NULL OR attemptId IS NULL)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_work_pending ON inbox_work(inboxId) WHERE reply IS NULL;
      INSERT INTO inbox_work(inboxId)
        SELECT id FROM inbox WHERE completedAt IS NULL ON CONFLICT(inboxId) DO NOTHING;
      CREATE VIEW IF NOT EXISTS line_delivery_queue AS
        WITH rows AS (
          SELECT i.id,i.destination,i.webhookEventId,w.reply,
            CASE WHEN json_valid(i.event) THEN i.event ELSE '{}' END AS event
          FROM inbox_work w JOIN inbox i ON i.id=w.inboxId
        )
        SELECT id,destination,webhookEventId,reply,json_extract(event,'$.providerId') AS providerId,
          json_extract(event,'$.userId') AS userId,
          CASE WHEN json_type(event,'$.data') IS NULL THEN 'text' ELSE 'postback' END AS kind
        FROM rows;
    `);
    this.storage.sql.exec(lineDeliverySchema('inbox_work'));
    this.delivery = new LineDeliveryLedger(this.sql, { destination: env.LINE_DESTINATION, providerId: env.LINE_PROVIDER_ID });
  }

  protected model(): Exclude<LanguageModel, string> | undefined {
    return this.externalModel;
  }

  protected transport(): SendReply | undefined {
    return undefined;
  }

  private firstPending() {
    const row = this.sql.one(`
      SELECT i.id,i.destination,i.webhookEventId,i.event,w.attemptId,w.leaseUntil,w.attempts
      FROM inbox_work w JOIN inbox i ON i.id=w.inboxId WHERE w.reply IS NULL ORDER BY w.inboxId LIMIT 1
    `);
    return row && jobRow.parse(row);
  }

  private async scheduleNext(mode: WakeMode, initialIntake = false) {
    this.delivery.recoverExpired();
    const current = await this.storage.getAlarm();
    const next = this.firstPending();
    const event = next && parseStoredEvent(next.event);
    const now = Date.now();
    const needsModel = !mode.modelReady && event && 'text' in event && next.attempts < maxModelAttempts;
    const modelDelay = needsModel && !(initialIntake && current === null);
    const activeLease = next && next.leaseUntil !== null && next.leaseUntil > now ? next.leaseUntil : null;
    const workTime = next ? activeLease ?? now + (modelDelay ? modelWaitMs : firstWakeDelayMs) : null;
    const deliveryTime = this.delivery.nextWake(mode.senderReady, firstWakeDelayMs);
    const time = workTime === null ? deliveryTime : deliveryTime === null ? workTime : Math.min(workTime, deliveryTime);
    if (time === null) {
      if (current !== null) await this.storage.deleteAlarm();
      return;
    }
    if (current === null || current > time) await this.storage.setAlarm(time);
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
          this.sql.write(`
            INSERT INTO inbox_work(inboxId) SELECT id FROM inbox WHERE destination=? AND webhookEventId=?
              AND completedAt IS NULL ON CONFLICT(inboxId) DO NOTHING
          `, ...key);
        }
        await this.scheduleNext({ modelReady: this.model() !== undefined, senderReady: this.transport() !== undefined }, true);
      });
    } catch (error) {
      if (error instanceof EventConflict) return new Response(null, { status: 409 });
      throw error;
    }
    return new Response(null, { status: 200 });
  }

  async alarm(): Promise<void> {
    const model = this.model();
    const sender = this.transport();
    const mode = { modelReady: model !== undefined, senderReady: sender !== undefined };
    const channel = readChannel(this.env);
    if (sender) await this.deliverOne(sender, mode, channel);
    const startedAt = Date.now();
    for (let count = 0; count < alarmBatchSize && Date.now() - startedAt < workLeaseMs; count++) {
      const claim = await this.claim(mode);
      if (!claim) break;
      const current = () => {
        if (!this.sql.one('SELECT 1 FROM inbox_work WHERE inboxId=? AND attemptId=? AND leaseUntil>?',
          claim.id, claim.attemptId, Date.now())) throw new ClaimExpired();
      };
      const workflow = this.workflow(channel, current);
      let draft: ReplyDraft = { kind: 'unfinished' };
      try {
        if (claim.event) {
          const result = 'data' in claim.event ? workflow.processPostback(claim)
            : await workflow.processText(claim, claim.attempts <= maxModelAttempts ? model : undefined);
          draft = replyDraft.parse(result);
        }
      } catch (error) {
        if (error instanceof ClaimExpired) break;
        if (!(error instanceof Rejected || error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      }
      if (!await this.complete(claim, draft, mode)) break;
    }
    if (sender) {
      const deliveryStartedAt = Date.now();
      for (let count = 0; count < deliveryBatchSize && Date.now() - deliveryStartedAt < workLeaseMs; count++) {
        if (!await this.deliverOne(sender, mode, channel)) break;
      }
    }
    await this.storage.transaction(() => this.scheduleNext(mode));
  }

  private workflow(channel: ReturnType<typeof readChannel>, guard?: () => void) {
    return new LineCaseWorkflow(this.sql, {
      text: key => this.readEvent(key, lineTextEvent),
      postback: key => this.readEvent(key, linePostbackEvent),
    }, new CaseLedger(this.sql, Date.now, guard), channel, guard);
  }

  private async deliverOne(sender: SendReply, mode: WakeMode, channel: ReturnType<typeof readChannel>) {
    const prepared = await this.storage.transaction(async () => {
      const claim = this.delivery.prepareNext(this.workflow(channel));
      await this.scheduleNext(mode);
      return claim;
    });
    if (!prepared) return false;
    if (prepared.kind === 'send') {
      const outcome = await this.delivery.send(prepared, sender);
      await this.storage.transaction(async () => {
        this.delivery.settle(prepared, outcome);
        await this.scheduleNext(mode);
      });
    }
    return true;
  }

  private readEvent<T extends z.ZodType>(key: LineEventKey, shape: T): z.output<T> | undefined {
    const row = this.sql.one('SELECT event FROM inbox WHERE destination=? AND webhookEventId=?', key.destination, key.webhookEventId);
    return typeof row?.event === 'string' ? shape.parse(JSON.parse(row.event)) : undefined;
  }

  private claim(mode: WakeMode): Promise<Claim | undefined> {
    return this.storage.transaction(async () => {
      const job = this.firstPending();
      const now = Date.now();
      if (!job || (job.leaseUntil !== null && job.leaseUntil > now)) return;
      const event = parseStoredEvent(job.event);
      if (!mode.modelReady && event && 'text' in event && job.attempts < maxModelAttempts) return;
      const attemptId = crypto.randomUUID();
      const leaseUntil = now + workLeaseMs;
      this.sql.write('UPDATE inbox_work SET attemptId=?, leaseUntil=?, attempts=attempts+1 WHERE inboxId=?',
        attemptId, leaseUntil, job.id);
      await this.scheduleNext(mode);
      return { ...job, event, attempts: job.attempts + 1, attemptId, leaseUntil };
    });
  }

  private complete(claim: Claim, draft: ReplyDraft, mode: WakeMode) {
    return this.storage.transaction(async () => {
      const now = Date.now();
      const saved = this.storage.sql.exec(`
        UPDATE inbox_work SET reply=?, attemptId=NULL, leaseUntil=NULL
        WHERE inboxId=? AND attemptId=? AND leaseUntil>?
      `, JSON.stringify(draft), claim.id, claim.attemptId, now);
      if (saved.rowsWritten !== 1) return false;
      this.sql.write('UPDATE inbox SET completedAt=? WHERE id=?', now, claim.id);
      await this.scheduleNext(mode);
      return true;
    });
  }
}
