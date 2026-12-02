import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LineInbox } from '../src/line-inbox.js';
import { createLineWebhookHandler } from '../src/line-webhook.js';

const folder = mkdtempSync(join(tmpdir(), 'synthetic-line-webhook-'));
const file = join(folder, 'line.sqlite');
const destination = 'synthetic-bot';
const channelSecret = 'synthetic-secret';
const userId = 'synthetic-user';
const text = '這是一則合成 LINE 私訊。';

try {
  const db = new DatabaseSync(file);
  try {
    const server = createServer(createLineWebhookHandler({
      inbox: new LineInbox(db), destination, channelSecret, providerId: 'synthetic-provider',
      actorsByLineUserId: new Map([[userId, 'synthetic-lawyer']]),
    }));
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert(address && typeof address === 'object');
      const endpoint = 'http://127.0.0.1:' + address.port + '/webhook';
      const event = {
        type: 'message', mode: 'active', webhookEventId: 'synthetic-event', timestamp: 1_765_000_000_000,
        source: { type: 'user', userId }, message: { type: 'text', id: 'synthetic-message', text },
      };
      const count = db.prepare('SELECT count(*) AS count FROM line_inbox');
      async function send(redelivered = false, signingKey = channelSecret): Promise<number> {
        const body = JSON.stringify({
          destination,
          events: [{ ...event, deliveryContext: { isRedelivery: redelivered } }],
        });
        const signature = createHmac('sha256', signingKey).update(body).digest('base64');
        const response = await fetch(endpoint, {
          method: 'POST', body,
          headers: { 'content-type': 'application/json', 'x-line-signature': signature },
          signal: AbortSignal.timeout(5000),
        });
        await response.arrayBuffer();
        return response.status;
      }

      assert.equal(await send(), 200);
      assert.equal(count.get()?.count, 1);
      process.stdout.write('簽章有效，回應 200，資料庫新增一筆。\n');
      assert.equal(await send(true), 200);
      assert.equal(count.get()?.count, 1);
      process.stdout.write('相同事件重送回應 200，資料庫仍為一筆。\n');
      assert.equal(await send(false, 'synthetic-incorrect-key'), 401);
      assert.equal(count.get()?.count, 1);
      process.stdout.write('簽章錯誤回應 401，資料庫仍為一筆。\n');
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
        });
      }
    }
  } finally {
    db.close();
  }

  const reopened = new DatabaseSync(file);
  try {
    const saved = reopened.prepare('SELECT actorId, text FROM line_inbox').all();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.actorId, 'synthetic-lawyer');
    assert.equal(saved[0]?.text, text);
    process.stdout.write('重開 SQLite 後，原始文字與綁定身分均可讀取。\n');
  } finally {
    reopened.close();
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
