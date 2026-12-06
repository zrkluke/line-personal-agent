import { z } from 'zod';
import type { LanguageModel } from 'ai';
import { CaseLedger } from '../case-ledger.js';
import type { CaseSql, SqlRow, SqlValue } from '../case-sql.js';
import { driveFileId, Rejected, type OperationKey } from '../domain.js';
import { attachmentMetadata, isLineFileUnsent, isRecentGroupAttachment, lineFileSource,
  recordLineFileUnsend, storeLineAttachment } from '../line-attachments.js';
import { LineCaseWorkflow, lineCommandSchema } from '../line-case-workflow.js';
import { LineDeliveryLedger, lineDeliverySchema } from '../line-delivery-ledger.js';
import { lineFileEvent, lineInboxEvent, linePostbackEvent, lineTextEvent, receivedLineEvent,
  type LineEventKey, type LineFileEvent, type LineInboxEvent } from '../line-events.js';
import { replyDraft, type ReplyDraft } from '../line-reply.js';
import { archiveClosePhrases, archiveCloseTrim } from '../line-rejections.js';
import { schema } from '../schema.js';
import { readChannel, type WorkerEnv } from './config.js';
import { DriveArchiveQueue, driveArchiveSchema } from './drive-archive-queue.js';
import { createDriveArchive } from './google-drive.js';
import { createDriveAccess } from './google-oauth.js';
import { createLineFileReader } from './line-file-content.js';
import { createOpenAiModel } from './openai-model.js';
import { createLineReplySender, replyCredential, type WorkerReplySender } from './line-messaging.js';

const eventBatch = z.object({ receivedAt: z.int().nonnegative(), events: z.array(receivedLineEvent) });
const replyWindowMs = 60_000;
const redeliveryWindowMs = 20 * 60_000;
const firstWakeDelayMs = 2_000;
const alarmBatchSize = 25;
const deliveryBatchSize = 10;
const workLeaseMs = 60_000;
const fileWorkLeaseMs = 12_000;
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
    const parsed = lineInboxEvent.safeParse(JSON.parse(payload));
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
  private readonly driveQueue: DriveArchiveQueue;
  private readonly driveArchive: ReturnType<typeof createDriveArchive>;
  private readonly fileReader: ReturnType<typeof createLineFileReader>;
  private readonly externalModel: ReturnType<typeof createOpenAiModel>;
  private readonly lineSender: WorkerReplySender | undefined;

  constructor(ctx: { storage: Storage }, private readonly env: WorkerEnv) {
    this.storage = ctx.storage;
    this.externalModel = createOpenAiModel(env);
    this.lineSender = createLineReplySender(env.LINE_CHANNEL_ACCESS_TOKEN);
    this.fileReader = createLineFileReader(env.LINE_CHANNEL_ACCESS_TOKEN);
    this.driveArchive = createDriveArchive(createDriveAccess(env));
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
      CREATE TABLE IF NOT EXISTS inbox_reply_tokens (
        inboxId INTEGER PRIMARY KEY REFERENCES inbox(id), token TEXT NOT NULL, expiresAt INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_reply_token_expiry ON inbox_reply_tokens(expiresAt);
      CREATE TABLE IF NOT EXISTS inbox_work (
        inboxId INTEGER PRIMARY KEY REFERENCES inbox(id), attempts INTEGER NOT NULL DEFAULT 0,
        attemptId TEXT, leaseUntil INTEGER, reply TEXT,
        CHECK((attemptId IS NULL) = (leaseUntil IS NULL)),
        CHECK(reply IS NULL OR attemptId IS NULL)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inbox_work_pending ON inbox_work(inboxId) WHERE reply IS NULL;
      INSERT INTO inbox_work(inboxId)
        SELECT id FROM inbox WHERE completedAt IS NULL ON CONFLICT(inboxId) DO NOTHING;
      DROP VIEW IF EXISTS line_delivery_queue;
      CREATE VIEW line_delivery_queue AS
        WITH rows AS (
          SELECT i.id,i.destination,i.webhookEventId,w.reply,
            CASE WHEN json_valid(i.event) THEN i.event ELSE '{}' END AS event
          FROM inbox_work w JOIN inbox i ON i.id=w.inboxId
        )
        SELECT id,destination,webhookEventId,reply,json_extract(event,'$.providerId') AS providerId,
          json_extract(event,'$.userId') AS userId,
          CASE WHEN json_type(event,'$.file') IS NOT NULL THEN 'file'
            WHEN json_type(event,'$.data') IS NOT NULL THEN 'postback' ELSE 'text' END AS kind
        FROM rows;
    `);
    this.storage.sql.exec(lineDeliverySchema('inbox_work'));
    this.delivery = new LineDeliveryLedger(this.sql, { destination: env.LINE_DESTINATION, providerId: env.LINE_PROVIDER_ID });
    this.storage.sql.exec(driveArchiveSchema);
    this.driveQueue = new DriveArchiveQueue(this.sql);
  }

  protected model(): Exclude<LanguageModel, string> | undefined {
    return this.externalModel;
  }

  protected transport(): WorkerReplySender | undefined {
    return this.lineSender;
  }

  private firstPending(now: number) {
    const row = this.sql.one(`
      SELECT i.id,i.destination,i.webhookEventId,i.event,w.attemptId,w.leaseUntil,w.attempts
      FROM inbox_work w JOIN inbox i ON i.id=w.inboxId
      WHERE w.reply IS NULL AND (w.leaseUntil IS NULL OR w.leaseUntil<=?)
      ORDER BY CASE WHEN json_valid(i.event) THEN
        CASE WHEN json_type(i.event,'$.data') IS NOT NULL THEN 0
          WHEN trim(json_extract(i.event,'$.text'),?) IN (SELECT value FROM json_each(?)) THEN 1
          WHEN json_type(i.event,'$.file') IS NOT NULL THEN 2 ELSE 3 END
        ELSE 3 END, w.inboxId LIMIT 1
    `, now, archiveCloseTrim, JSON.stringify(archiveClosePhrases));
    return row && jobRow.parse(row);
  }

  private waitsForModel(mode: WakeMode, event: LineInboxEvent | undefined, attempts: number) {
    return !mode.modelReady && event && 'text' in event && attempts < maxModelAttempts
      && !this.workflow(readChannel(this.env)).handlesTextWithoutModel(event);
  }

  private async scheduleNext(mode: WakeMode, initialIntake = false) {
    this.delivery.recoverExpired();
    this.driveQueue.recoverExpired();
    const current = await this.storage.getAlarm();
    const now = Date.now();
    const next = this.firstPending(now);
    const event = next && parseStoredEvent(next.event);
    const needsModel = next && this.waitsForModel(mode, event, next.attempts);
    const modelDelay = needsModel && !(initialIntake && current === null);
    const workTime = next ? now + (modelDelay ? modelWaitMs : firstWakeDelayMs) : null;
    const workLeaseExpiry = z.int().nullable().parse(this.sql.one(
      'SELECT MIN(leaseUntil) AS expiry FROM inbox_work WHERE reply IS NULL AND leaseUntil>?',
      now,
    )?.expiry);
    const deliveryTime = this.delivery.nextWake(mode.senderReady, firstWakeDelayMs);
    const archiveTime = this.driveQueue.nextWake(this.driveArchive !== undefined, firstWakeDelayMs);
    this.sql.write('DELETE FROM inbox_reply_tokens WHERE expiresAt<=?', now);
    const tokenExpiry = z.int().nullable().parse(this.sql.one('SELECT MIN(expiresAt) AS expiry FROM inbox_reply_tokens')?.expiry);
    this.sql.write('UPDATE line_attachments SET payload=NULL WHERE payload IS NOT NULL AND expiresAt<=?', now);
    const attachmentExpiry = z.int().nullable().parse(this.sql.one(
      'SELECT MIN(expiresAt) AS expiry FROM line_attachments WHERE payload IS NOT NULL',
    )?.expiry);
    this.sql.write('DELETE FROM line_group_file_unsends WHERE expiresAt<=?', now);
    const groupUnsendExpiry = z.int().nullable().parse(
      this.sql.one('SELECT MIN(expiresAt) AS expiry FROM line_group_file_unsends')?.expiry,
    );
    const times = [workTime, workLeaseExpiry, deliveryTime, archiveTime, tokenExpiry, attachmentExpiry, groupUnsendExpiry]
      .filter(time => time !== null);
    if (times.length === 0) {
      if (current !== null) await this.storage.deleteAlarm();
      return;
    }
    const time = Math.min(...times);
    if (current === null || current > time) await this.storage.setAlarm(time);
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/events' || request.method !== 'POST') return new Response(null, { status: 404 });
    const batch = eventBatch.safeParse(await request.json());
    if (!batch.success) return new Response(null, { status: 400 });
    const receiveDeadline = Math.min(batch.data.receivedAt, Date.now()) + replyWindowMs;
    try {
      await this.storage.transaction(async () => {
        for (const { event, replyToken, isRedelivery } of batch.data.events) {
          if ('unsentMessageId' in event && event.groupId) {
            recordLineFileUnsend(this.sql, event);
            continue;
          }
          const expiresAt = isRedelivery ? Math.min(receiveDeadline, event.timestamp + redeliveryWindowMs) : receiveDeadline;
          const payload = JSON.stringify(event);
          const key = [event.destination, event.webhookEventId] as const;
          const inserted = this.storage.sql.exec(`
            INSERT INTO inbox(destination,webhookEventId,event) VALUES (?,?,?)
            ON CONFLICT(destination,webhookEventId) DO NOTHING
          `, ...key, payload);
          if (inserted.rowsWritten === 0) {
            const [saved] = this.storage.sql.exec('SELECT event FROM inbox WHERE destination=? AND webhookEventId=?', ...key).toArray();
            if (saved?.event !== payload) throw new EventConflict();
          } else if (this.lineSender && replyToken && expiresAt > Date.now()) {
            this.sql.write(`
              INSERT INTO inbox_reply_tokens(inboxId,token,expiresAt)
              SELECT id,?,? FROM inbox WHERE destination=? AND webhookEventId=?
            `, replyToken, expiresAt, ...key);
          }
          if ('unsentMessageId' in event) {
            if (inserted.rowsWritten !== 0) {
              recordLineFileUnsend(this.sql, event);
              this.sql.write('UPDATE inbox SET completedAt=? WHERE destination=? AND webhookEventId=?', Date.now(), ...key);
            }
            continue;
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
    let deliveries = 0;
    let archived = false;
    if (sender && await this.deliverOne(sender, mode, channel)) deliveries++;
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
          const event = claim.event;
          if (!('unsentMessageId' in event)) {
            const result = 'file' in event ? await this.processFile(event, workflow, channel, current)
              : 'data' in event ? workflow.processPostback(claim)
                : await workflow.processText(claim, claim.attempts <= maxModelAttempts ? model : undefined);
            draft = replyDraft.parse(result);
          }
        }
      } catch (error) {
        if (error instanceof ClaimExpired) break;
        if (!(error instanceof Rejected || error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      }
      if (!await this.complete(claim, draft, mode)) break;
      if (!archived && draft.kind === 'recorded') {
        archived = await this.archiveOne(mode, channel, draft.operation.operationKey);
      }
      if (sender && deliveries < deliveryBatchSize && await this.deliverOne(sender, mode, channel)) deliveries++;
    }
    if (!archived) await this.archiveOne(mode, channel);
    if (sender) {
      const deliveryStartedAt = Date.now();
      for (; deliveries < deliveryBatchSize && Date.now() - deliveryStartedAt < workLeaseMs; deliveries++) {
        if (!await this.deliverOne(sender, mode, channel)) break;
      }
    }
    await this.storage.transaction(() => this.scheduleNext(mode));
  }

  private async processFile(event: LineFileEvent, workflow: LineCaseWorkflow,
    channel: ReturnType<typeof readChannel>, current: () => void): Promise<ReplyDraft> {
    if (event.destination !== channel.destination || event.providerId !== channel.providerId
      || channel.actorsByLineUserId.get(event.userId) !== event.actorId) throw new Rejected('附件操作者已失效');
    const unavailable = event.groupId ? { kind: 'group-file-unavailable' as const } : { kind: 'attachment-unavailable' as const };
    const id = lineFileSource(event);
    if (!isRecentGroupAttachment(event, Date.now()) || !workflow.permitsFileIntake(event)
      || isLineFileUnsent(this.sql, event)) return unavailable;
    const stored = attachmentMetadata(this.sql, id);
    if (stored) {
      if (stored.fileName !== event.file.name || stored.byteCount !== event.file.size || !stored.available
        || stored.groupId !== (event.groupId ?? null) || stored.expiresAt <= Date.now()) return unavailable;
      return workflow.processAttachment(event, id);
    }
    const bytes = await this.fileReader?.(event.file);
    const staged = bytes && this.sql.transaction(() => {
      current();
      const now = Date.now();
      if (isRecentGroupAttachment(event, now) && workflow.permitsFileIntake(event) && !isLineFileUnsent(this.sql, event)) {
        return storeLineAttachment(this.sql, event, bytes, now);
      }
    });
    if (!staged) return unavailable;
    return workflow.processAttachment(event, id);
  }

  private workflow(channel: ReturnType<typeof readChannel>, guard?: () => void) {
    const caseFolderId = this.driveArchive ? driveFileId.safeParse(this.env.LINE_CASE_DRIVE_FOLDER_ID).data : undefined;
    return new LineCaseWorkflow(this.sql, {
      text: key => this.readEvent(key, lineTextEvent),
      postback: key => this.readEvent(key, linePostbackEvent),
      file: key => this.readEvent(key, lineFileEvent),
    }, new CaseLedger(this.sql, Date.now, guard), caseFolderId ? { ...channel, caseFolderId } : channel, guard,
    this.driveArchive ? (key, proposal, userId) => this.driveQueue.enqueue(key, proposal, userId) : undefined);
  }

  private async archiveOne(mode: WakeMode, channel: ReturnType<typeof readChannel>, preferred?: OperationKey) {
    const archive = this.driveArchive;
    if (!archive) return false;
    const claim = await this.storage.transaction(async () => {
      const work = this.driveQueue.claimNext(channel, preferred);
      await this.scheduleNext(mode);
      return work;
    });
    if (!claim) return false;
    const outcome = await archive(claim.operationKey, claim.destination, () => this.driveQueue.contentForUpload(claim, channel));
    await this.storage.transaction(async () => {
      this.driveQueue.settle(claim, outcome);
      await this.scheduleNext(mode);
    });
    return true;
  }

  private async deliverOne(sender: WorkerReplySender, mode: WakeMode, channel: ReturnType<typeof readChannel>) {
    const attempt = await this.storage.transaction(async () => {
      const claim = this.delivery.prepareNext(this.workflow(channel));
      const token = claim && this.sql.one(`
        DELETE FROM inbox_reply_tokens WHERE inboxId=? RETURNING token,expiresAt
      `, claim.candidate.id);
      await this.scheduleNext(mode);
      return claim && { claim, reply: replyCredential.safeParse(token).data };
    });
    if (!attempt) return false;
    const { claim: prepared, reply } = attempt;
    if (prepared.kind === 'send') {
      const outcome = await this.delivery.send(prepared, input => sender({ ...input, reply }));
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
      const now = Date.now();
      const job = this.firstPending(now);
      if (!job) return;
      const event = parseStoredEvent(job.event);
      if (this.waitsForModel(mode, event, job.attempts)) return;
      const attemptId = crypto.randomUUID();
      const leaseUntil = now + (event && 'file' in event ? fileWorkLeaseMs : workLeaseMs);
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
