import { z } from 'zod';
import worker, { type WorkerEnv } from '../src/cloudflare/worker.js';
import { LineInboxObject as Inbox } from '../src/cloudflare/line-inbox-object.js';
import type { WorkerReplySender } from '../src/cloudflare/line-messaging.js';
import { lineTextEvent } from '../src/line-events.js';
import { replyDraft } from '../src/line-reply.js';

const legacyEvents = z.tuple([lineTextEvent.strict(), lineTextEvent.strict()]);
const transportMode = z.enum(['disabled', 'sent', 'failed', 'unknown', 'receipt-write-failure', 'line-api']);

export class LineInboxObject extends Inbox {
  constructor(...args: ConstructorParameters<typeof Inbox>) {
    super(...args);
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS fixture_model_disabled (disabled INTEGER PRIMARY KEY CHECK(disabled=1)) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_transport (mode TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_sends (
        id INTEGER PRIMARY KEY, deliveryId TEXT NOT NULL, destination TEXT NOT NULL,
        providerId TEXT NOT NULL, userId TEXT NOT NULL, message TEXT NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO cases VALUES ('case-a','合成案件甲','fixture-folder-a');
      INSERT OR IGNORE INTO case_access VALUES ('fixture-actor','case-a');
      INSERT OR IGNORE INTO sources VALUES ('source-a','case-a',1,'合成來源摘錄',1);
      INSERT OR IGNORE INTO source_access VALUES ('fixture-actor','source-a');
    `);
  }

  protected override model() {
    if (this.storage.sql.exec('SELECT 1 FROM fixture_model_disabled').toArray().length) return;
    return super.model();
  }

  protected override transport(): WorkerReplySender | undefined {
    const mode = transportMode.parse(this.storage.sql.exec('SELECT mode FROM fixture_transport').toArray()[0]?.mode ?? 'disabled');
    if (mode === 'disabled') return;
    if (mode === 'line-api') return super.transport();
    return async ({ deliveryId, destination, providerId, userId, message, signal }) => {
      signal.throwIfAborted();
      this.storage.sql.exec(`
        INSERT INTO fixture_sends(deliveryId,destination,providerId,userId,message) VALUES (?,?,?,?,?)
      `, deliveryId, destination, providerId, userId, JSON.stringify(message));
      if (mode === 'unknown') throw new Error('Synthetic transport result lost');
      if (mode === 'failed') return { kind: 'failed' };
      return { kind: 'sent', receipt: `fixture-receipt-${deliveryId}` };
    };
  }

  override async fetch(request: Request) {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/test-attachment-cases' && request.method === 'POST') {
      const mode = await request.text();
      if (mode) {
        z.literal('overflow').parse(JSON.parse(mode));
        for (let index = 1; index <= 9; index++) {
          const id = 'case-m-' + index;
          const name = index === 9 ? '合成案件乙'.repeat(25) : '合成分頁案件 ' + index;
          this.storage.sql.exec('INSERT INTO cases VALUES (?,?,?)', id, name, 'fixture-folder-b');
          this.storage.sql.exec("INSERT INTO case_access VALUES ('fixture-actor',?)", id);
        }
        return new Response(null, { status: 204 });
      }
      this.storage.sql.exec(`
        INSERT INTO cases VALUES ('case-b','合成案件甲','fixture-folder-b'),('case-private','其他帳號專用案','fixture-folder-private');
        INSERT INTO case_access VALUES ('fixture-actor','case-b'),('fixture-other-actor','case-private');
      `);
      return new Response(null, { status: 204 });
    }
    if (pathname === '/test-held-work' && request.method === 'POST') {
      const id = lineTextEvent.shape.webhookEventId.parse(await request.json());
      const row = this.storage.sql.exec(`
        UPDATE inbox_work SET attempts=1,attemptId=?,leaseUntil=?
        WHERE reply IS NULL AND attempts=0 AND inboxId IN (SELECT id FROM inbox WHERE webhookEventId=?)
      `, crypto.randomUUID(), Date.now() + 60_000, id);
      return new Response(null, { status: row.rowsWritten === 1 ? 204 : 409 });
    }
    if (pathname === '/test-drive-folder' && request.method === 'POST') {
      const folder = z.enum(['fixture-folder-ambiguous', 'fixture-folder-shared', 'fixture-folder-slow',
        'fixture-folder-interrupted']).parse(await request.json());
      this.storage.sql.exec("UPDATE cases SET destination=? WHERE caseId='case-a'", folder);
      if (folder === 'fixture-folder-interrupted') this.storage.sql.exec(`
        CREATE TRIGGER fixture_fail_drive_receipt BEFORE UPDATE ON operations
        WHEN NEW.state='succeeded' BEGIN SELECT RAISE(ABORT, 'Fixture Drive receipt write failed'); END
      `);
      return new Response(null, { status: 204 });
    }
    if (pathname === '/test-expire-drive' && request.method === 'POST') {
      await this.storage.transaction(async () => {
        this.storage.sql.exec('UPDATE drive_archive_jobs SET leaseUntil=1 WHERE leaseUntil IS NOT NULL');
        await this.storage.setAlarm(Date.now() + 2_000);
      });
      return new Response(null, { status: 204 });
    }
    if (pathname === '/test-delivery' && request.method === 'GET') {
      return Response.json({
        deliveries: this.storage.sql.exec(`
          SELECT inbox.webhookEventId, deliveryId, state, startedAt, finishedAt, receipt
          FROM line_deliveries JOIN inbox ON inbox.id=line_deliveries.workId ORDER BY inbox.id
        `).toArray(),
        tokenCount: this.storage.sql.exec('SELECT COUNT(*) AS count FROM inbox_reply_tokens').toArray()[0]?.count,
        sends: this.storage.sql.exec(`
          SELECT deliveryId,destination,providerId,userId,message FROM fixture_sends ORDER BY id
        `).toArray().map(({ message, ...send }) => ({ ...send, message: JSON.parse(z.string().parse(message)) })),
      });
    }
    if (pathname === '/test-delivery' && request.method === 'POST') {
      const mode = transportMode.parse(await request.json());
      await this.storage.transaction(async () => {
        this.storage.sql.exec('DELETE FROM fixture_transport');
        this.storage.sql.exec('INSERT INTO fixture_transport(mode) VALUES (?)', mode);
        if (mode === 'receipt-write-failure') this.storage.sql.exec(`
          CREATE TRIGGER fixture_fail_receipt BEFORE UPDATE ON line_deliveries
          WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT, 'Fixture receipt write failed'); END
        `);
        if (mode !== 'disabled') await this.storage.setAlarm(Date.now() + 100);
      });
      return new Response(null, { status: 204 });
    }
    if (pathname === '/test-expire-reply-token' && request.method === 'POST') {
      const eventId = lineTextEvent.shape.webhookEventId.parse(await request.json());
      const updated = this.storage.sql.exec(`
        UPDATE inbox_reply_tokens SET expiresAt=1 WHERE inboxId IN (SELECT id FROM inbox WHERE webhookEventId=?)
        RETURNING inboxId
      `, eventId).toArray();
      return new Response(null, { status: updated.length === 1 ? 204 : 409 });
    }
    if (pathname === '/test-expire-delivery' && request.method === 'POST') {
      const schedule = await this.storage.transaction(async () => {
        const originalAlarm = await this.storage.getAlarm();
        const sending = this.storage.sql.exec("SELECT deliveryId,leaseUntil FROM line_deliveries WHERE state='sending'").toArray();
        this.storage.sql.exec('DROP TRIGGER fixture_fail_receipt');
        this.storage.sql.exec("UPDATE line_deliveries SET leaseUntil=startedAt+1 WHERE state='sending'");
        this.storage.sql.exec("UPDATE fixture_transport SET mode='sent'");
        const alarm = Date.now() + 2_000;
        await this.storage.setAlarm(alarm);
        return { originalAlarm, sending, alarm };
      });
      return Response.json(schedule);
    }
    if (pathname === '/test-expired-work' && request.method === 'POST') {
      const webhookEventId = lineTextEvent.shape.webhookEventId.parse(await request.json());
      const seeded = await this.storage.transaction(async () => {
        const updated = this.storage.sql.exec(`
          UPDATE inbox_work SET attempts=1, attemptId=?, leaseUntil=?
          WHERE reply IS NULL AND attempts=0 AND inboxId IN (
            SELECT id FROM inbox WHERE webhookEventId=? AND completedAt IS NULL
          )
        `, crypto.randomUUID(), Date.now() - 1_000, webhookEventId);
        if (updated.rowsWritten !== 1) return false;
        this.storage.sql.exec('INSERT INTO fixture_model_disabled VALUES (1)');
        await this.storage.setAlarm(Date.now() + 100);
        return true;
      });
      return new Response(null, { status: seeded ? 204 : 409 });
    }
    if (pathname === '/test-source-access' && request.method === 'DELETE') {
      this.storage.sql.exec('DELETE FROM source_access WHERE actorId=? AND sourceId=?', 'fixture-actor', 'source-a');
      return new Response(null, { status: 204 });
    }
    if (pathname === '/test-source-access' && request.method === 'PUT') {
      this.storage.sql.exec('INSERT INTO source_access VALUES (?,?)', 'fixture-actor', 'source-a');
      return new Response(null, { status: 204 });
    }
    if (pathname === '/test-legacy-inbox' && request.method === 'POST') {
      const [pending, completed] = legacyEvents.parse(await request.json());
      const alarm = Date.now() + 2_000;
      await this.storage.transaction(async () => {
        this.storage.sql.exec(`
          INSERT INTO inbox(destination,webhookEventId,event,completedAt) VALUES (?,?,?,NULL),(?,?,?,?)
        `, pending.destination, pending.webhookEventId, JSON.stringify(pending),
        completed.destination, completed.webhookEventId, JSON.stringify(completed), completed.timestamp);
        await this.storage.setAlarm(alarm);
      });
      return Response.json({ alarm });
    }
    if (pathname === '/test-source-version' && request.method === 'POST') {
      this.storage.sql.exec('UPDATE sources SET version=2, excerpt=? WHERE sourceId=? AND version=1',
        '更新後的合成來源摘錄', 'source-a');
      return new Response(null, { status: 204 });
    }
    if (pathname !== '/test-state') return super.fetch(request);
    return Response.json({
      rows: this.storage.sql.exec('SELECT webhookEventId,completedAt FROM inbox ORDER BY id').toArray(),
      drafts: this.storage.sql.exec(`
        SELECT inbox.webhookEventId, inbox_work.attempts, inbox_work.reply
        FROM inbox JOIN inbox_work ON inbox.id=inbox_work.inboxId
        WHERE inbox_work.reply IS NOT NULL ORDER BY inbox.id
      `).toArray().map(({ reply, ...row }) => ({ ...row, reply: replyDraft.parse(JSON.parse(z.string().parse(reply))) })),
      proposals: this.storage.sql.exec('SELECT COUNT(*) AS count FROM proposals').toArray()[0]?.count,
      operations: this.storage.sql.exec('SELECT operationKey,state FROM operations ORDER BY operationKey').toArray(),
      archiveReceipts: this.storage.sql.exec('SELECT operationKey,receipt FROM operations WHERE receipt IS NOT NULL').toArray(),
      alarm: await this.storage.getAlarm(),
    });
  }

  override async alarm() {
    try {
      await super.alarm();
      console.log('TEST_ALARM_COMPLETED');
    } finally {
      console.log('TEST_ALARM_SETTLED');
    }
  }
}

export default {
  fetch(request: Request, env: WorkerEnv) {
    switch (new URL(request.url).pathname) {
      case '/__verify-inbox':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-state'));
      case '/__verify-legacy-inbox':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-legacy-inbox', request));
      case '/__verify-source-version':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-source-version', { method: request.method }));
      case '/__verify-delivery':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-delivery', request));
      case '/__verify-expire-reply-token':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-expire-reply-token', request));
      case '/__verify-expire-delivery':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-expire-delivery', request));
      case '/__verify-expired-work':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-expired-work', request));
      case '/__verify-source-access':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-source-access', request));
      case '/__verify-drive-folder':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-drive-folder', request));
      case '/__verify-attachment-cases':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-attachment-cases', request));
      case '/__verify-held-work':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-held-work', request));
      case '/__verify-expire-drive':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-expire-drive', request));
      case '/__verify-egress':
        return fetch('https://external.invalid/test');
      default:
        return worker.fetch(request, env);
    }
  },
};
