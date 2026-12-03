import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';
import worker, { type WorkerEnv } from '../src/cloudflare/worker.js';
import { LineInboxObject as Inbox } from '../src/cloudflare/line-inbox-object.js';
import { lineTextEvent } from '../src/line-events.js';
import { replyDraft } from '../src/line-reply.js';

const testModelRequest = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});
const legacyEvents = z.tuple([lineTextEvent.strict(), lineTextEvent.strict()]);

function toolReply(name: string, args: unknown) {
  return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
    { id: `fixture-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] }, finish_reason: 'tool_calls' }] });
}

const provider = createOpenAICompatible({
  name: 'workerd-fixture',
  baseURL: 'https://model.invalid/v1',
  async fetch(input, init) {
    if (String(input) !== 'https://model.invalid/v1/chat/completions' || init?.method !== 'POST'
      || typeof init.body !== 'string') throw new Error('Unexpected fixture model request');
    const { messages } = testModelRequest.parse(JSON.parse(init.body));
    const text = z.string().parse(messages.find(message => message.role === 'user')?.content);
    const toolResults = messages.filter(message => message.role === 'tool').map(message => message.content);
    if (text.startsWith('歸檔')) {
      if (toolResults.length === 0) return toolReply('findCases', { query: 'case-a' });
      if (toolResults.length === 1 && String(toolResults[0]).includes('合成案件甲')) {
        return toolReply('readSource', { sourceId: 'source-a' });
      }
      if (toolResults.length === 2 && String(toolResults[1]).includes('合成來源摘錄')) {
        return toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' });
      }
      throw new Error('Unexpected archive tool results');
    }
    if (text.startsWith('讀取')) {
      if (toolResults.length === 0) return toolReply('readSource', { sourceId: 'source-a' });
      if (toolResults.length === 1 && String(toolResults[0]).includes('合成來源摘錄')) {
        return toolReply('finishReply', { reply: { kind: 'answer', sourceId: 'source-a', version: 1 } });
      }
      throw new Error('Unexpected source tool results');
    }
    return toolReply('finishReply', { reply: { kind: 'ask' } });
  },
});

export class LineInboxObject extends Inbox {
  constructor(...args: ConstructorParameters<typeof Inbox>) {
    super(...args);
    this.storage.sql.exec(`
      INSERT OR IGNORE INTO cases VALUES ('case-a','合成案件甲','fixture-folder-a');
      INSERT OR IGNORE INTO case_access VALUES ('fixture-actor','case-a');
      INSERT OR IGNORE INTO sources VALUES ('source-a','case-a',1,'合成來源摘錄',1);
      INSERT OR IGNORE INTO source_access VALUES ('fixture-actor','source-a');
    `);
  }

  protected override model() {
    return provider.chatModel('fixture-model');
  }

  override async fetch(request: Request) {
    const pathname = new URL(request.url).pathname;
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
      alarm: await this.storage.getAlarm(),
    });
  }

  override async alarm() {
    await super.alarm();
    console.log('TEST_ALARM_COMPLETED');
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
      case '/__verify-egress':
        return fetch('https://external.invalid/test');
      default:
        return worker.fetch(request, env);
    }
  },
};
