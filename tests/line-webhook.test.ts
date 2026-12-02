import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { LineInbox } from '../src/line-inbox.js';
import { createLineWebhookHandler } from '../src/line-webhook.js';

const config = {
  destination: 'synthetic-bot',
  providerId: 'synthetic-provider',
  channelSecret: 'synthetic-secret',
  actorsByLineUserId: new Map([['synthetic-user', 'lawyer-a'], ['synthetic-user-b', 'lawyer-b']]),
};

function textEvent(webhookEventId = 'event-1', text = '  合成訊息 📝\n第二行  ') {
  return {
    webhookEventId,
    type: 'message',
    mode: 'active',
    timestamp: 1_765_000_000_000,
    source: { type: 'user', userId: 'synthetic-user' },
    message: { type: 'text', id: 'message-1', text, quoteToken: 'synthetic-quote-token' },
    replyToken: 'synthetic-reply-token',
    deliveryContext: { isRedelivery: false },
  };
}

function packet(...events: unknown[]): string {
  return JSON.stringify({ destination: config.destination, events });
}

function memoryDb(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return db;
}

function savedEvents(db: DatabaseSync) {
  return db.prepare('SELECT * FROM line_inbox ORDER BY destination, webhookEventId').all().map(row => ({ ...row }));
}

type HttpOptions = {
  path?: string;
  method?: string;
  signature?: string | string[] | null;
  chunked?: boolean;
};

async function start(t: TestContext, db: DatabaseSync,
  changes: Partial<Omit<Parameters<typeof createLineWebhookHandler>[0], 'inbox'>> = {}) {
  const server = createServer(createLineWebhookHandler({ ...config, ...changes, inbox: new LineInbox(db) }));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');

  return (body: string | Buffer, options: HttpOptions = {}) => new Promise<{
    status: number | undefined; body: unknown; allow: string | undefined;
  }>((resolve, reject) => {
    const bytes = Buffer.from(body);
    const headers: Record<string, number | string | string[]> = {};
    if (!options.chunked) headers['content-length'] = bytes.length;
    if (options.signature !== null) {
      headers['x-line-signature'] = options.signature ??
        createHmac('sha256', config.channelSecret).update(bytes).digest('base64');
    }
    const req = request({
      host: '127.0.0.1', port: address.port, path: options.path ?? '/webhook',
      method: options.method ?? 'POST', headers, agent: false,
    }, res => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const decoded: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
          resolve({ status: res.statusCode, body: decoded, allow: res.headers.allow });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Local HTTP request timed out')));
    if (options.chunked) {
      for (let i = 0; i < bytes.length; i += 555) req.write(bytes.subarray(i, i + 555));
      req.end();
    } else {
      req.end(bytes);
    }
  });
}

test('LINE webhook validates the raw signature before reading JSON or destination', async t => {
  const db = memoryDb(t);
  const send = await start(t, db);
  const signed = JSON.stringify({ destination: config.destination, events: [textEvent()] }, null, 2);
  const signature = createHmac('sha256', config.channelSecret).update(signed).digest('base64');

  assert.equal((await send('{', { signature: null })).status, 401);
  assert.equal((await send('{', { signature })).status, 401);
  assert.equal((await send(signed, { signature: [signature, signature] })).status, 401);
  assert.equal((await send(signed, { signature: signature.slice(0, -1) })).status, 401);
  assert.equal((await send(packet(textEvent()), { signature })).status, 401);
  assert.equal((await send('{')).status, 400);
  assert.equal((await send(Buffer.from([0xff]))).status, 400);
  const wrongBot = JSON.stringify({ destination: 'another-bot', events: [] });
  assert.equal((await send(wrongBot, { signature })).status, 401);
  assert.equal((await send(wrongBot)).status, 403);
  assert.deepEqual(savedEvents(db), []);
  assert.equal((await send(signed, { signature })).status, 200);
  assert.equal(savedEvents(db).length, 1);
});

test('LINE webhook checks its route, accepts the verification packet and enforces the raw byte limit', async t => {
  const db = memoryDb(t);
  const send = await start(t, db);
  assert.equal((await send('', { path: '/elsewhere' })).status, 404);
  const method = await send('', { method: 'GET' });
  assert.equal(method.status, 405);
  assert.equal(method.allow, 'POST');
  assert.equal((await send(packet())).status, 200);
  assert.equal((await send(JSON.stringify({ destination: config.destination }))).status, 400);

  const blank = Buffer.from(packet());
  const capped = Buffer.concat([blank, Buffer.alloc(64 * 1024 - blank.length, 0x20)]);
  assert.equal((await send(capped, { chunked: true })).status, 200);
  const tooLarge = Buffer.from(packet(textEvent('long', '字'.repeat(22_000))));
  assert(tooLarge.byteLength > 64 * 1024);
  for (const chunked of [false, true]) {
    const result = await send(tooLarge, { chunked });
    assert.deepEqual([result.status, result.body], [413, { code: 'body_too_large' }]);
  }
  assert.deepEqual(savedEvents(db), []);
});

test('LINE webhook stores only whitelisted active private text and takes actor identity from server configuration', async t => {
  const db = memoryDb(t);
  const bindings = new Map(config.actorsByLineUserId);
  const send = await start(t, db, { actorsByLineUserId: bindings });
  bindings.set('synthetic-user', 'new-actor');
  bindings.set('outsider', 'forged-actor');

  const accepted = textEvent();
  const common = { type: 'message', mode: 'active' };
  const result = await send(packet(
    { type: 'future-event' },
    { type: 'message', mode: 'standby' },
    { ...common, source: { type: 'group', userId: 'synthetic-user' } },
    { ...common, source: { type: 'room' } },
    { ...common, source: { type: 'user', userId: 'outsider' } },
    { ...common, source: accepted.source, message: { type: 'file' } },
    { ...accepted, actorId: 'forged-actor', providerId: 'forged-provider' },
  ));
  assert.equal(result.status, 200);
  assert.deepEqual(savedEvents(db), [{
    destination: config.destination,
    webhookEventId: accepted.webhookEventId,
    providerId: config.providerId,
    userId: accepted.source.userId,
    actorId: 'lawyer-a',
    messageId: accepted.message.id,
    text: accepted.message.text,
    timestamp: accepted.timestamp,
  }]);
});

test('LINE webhook rejects a malformed candidate before writing any event in its batch', async t => {
  const db = memoryDb(t);
  const send = await start(t, db);
  const malformed = [
    null,
    { type: 'message' },
    { type: 'message', mode: 'active', source: { type: 'user' } },
    { ...textEvent(), message: { type: 'text' } },
    { ...textEvent(), timestamp: 2 ** 53 },
    { ...textEvent(), timestamp: -1 },
    textEvent('bad\0id'),
    textEvent('nul-text', '合成\0文字'),
    textEvent('invalid-text', '\ud800'),
  ];
  for (const event of malformed) {
    const result = await send(packet(textEvent('new-event'), event));
    assert.deepEqual([result.status, result.body], [400, { code: 'invalid_body' }]);
    assert.deepEqual(savedEvents(db), []);
  }
});

test('LINE webhook redelivery persists across reopens with the full text and ignores varying tokens', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'line-inbox-test-'));
  const database = join(directory, 'line.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const text = '  合成訊息 📝\n'.repeat(300);
  assert(text.length > 2000);
  const original = textEvent('event-1', text);
  const writer = new DatabaseSync(database);
  try {
    const send = await start(t, writer);
    assert.equal((await send(packet(original))).status, 200);
    assert.equal(savedEvents(writer)[0]?.text, text);
  } finally {
    writer.close();
  }
  const reader = new DatabaseSync(database);
  try {
    const sendAgain = await start(t, reader);
    const redelivery = {
      ...original,
      replyToken: 'different-token',
      deliveryContext: { isRedelivery: true },
      message: { ...original.message, quoteToken: 'different-quote-token' },
    };
    assert.equal((await sendAgain(packet(redelivery, redelivery))).status, 200);
    const rows = savedEvents(reader);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.text, text);
  } finally {
    reader.close();
  }
});

test('LINE webhook rejects changed duplicate data and rolls back the whole batch', async t => {
  const db = memoryDb(t);
  const send = await start(t, db);
  const original = textEvent();
  assert.equal((await send(packet(original))).status, 200);
  const stored = savedEvents(db);

  const changedEvents = [
    textEvent('event-1', 'changed text'),
    { ...original, source: { type: 'user', userId: 'synthetic-user-b' } },
    { ...original, message: { ...original.message, id: 'different-message' } },
    { ...original, timestamp: original.timestamp + 1 },
  ];
  for (const changed of changedEvents) {
    const response = await send(packet(textEvent('new-event'), changed));
    assert.deepEqual([response.status, response.body], [409, { code: 'event_conflict' }]);
    assert.deepEqual(savedEvents(db), stored);
  }
  assert.equal((await send(packet(textEvent('new-event'), textEvent('new-event', 'different text')))).status, 409);
  assert.deepEqual(savedEvents(db), stored);

  const rebind = await start(t, db, { actorsByLineUserId: new Map([['synthetic-user', 'lawyer-new']]) });
  assert.equal((await rebind(packet(original))).status, 409);
  const differentProvider = await start(t, db, { providerId: 'other-provider' });
  assert.equal((await differentProvider(packet(original))).status, 409);
  assert.deepEqual(savedEvents(db), stored);

  const differentBot = await start(t, db, { destination: 'other-bot' });
  assert.equal((await differentBot(JSON.stringify({ destination: 'other-bot', events: [original] }))).status, 200);
  assert.equal(savedEvents(db).length, 2);
});

test('LINE webhook reports storage failures with a fixed code and retries the entire batch', async t => {
  const db = memoryDb(t);
  const errors: string[] = [];
  const send = await start(t, db, {
    onError(code) {
      errors.push(code);
    },
  });
  db.exec("CREATE TEMP TRIGGER fail_inbox BEFORE INSERT ON line_inbox WHEN NEW.webhookEventId = 'second' BEGIN SELECT RAISE(ABORT, 'synthetic private diagnostic'); END");
  const batch = packet(textEvent('first'), textEvent('second'));

  const result = await send(batch);
  assert.deepEqual([result.status, result.body], [503, { code: 'storage_unavailable' }]);
  assert.deepEqual(errors, ['storage_unavailable']);
  assert.deepEqual(savedEvents(db), []);

  db.exec('DROP TRIGGER fail_inbox');
  assert.equal((await send(batch)).status, 200);
  assert.equal(savedEvents(db).length, 2);
});

test('LINE webhook logs only fixed codes for signature and storage failures by default', async t => {
  const db = memoryDb(t);
  const errorLog = t.mock.method(console, 'error', () => {});
  const send = await start(t, db);
  const body = packet(textEvent('first', 'synthetic private message'));
  const unauthorized = await send(body, { signature: null });
  assert.deepEqual([unauthorized.status, unauthorized.body], [401, { code: 'invalid_signature' }]);

  db.exec("CREATE TEMP TRIGGER fail_inbox BEFORE INSERT ON line_inbox BEGIN SELECT RAISE(ABORT, 'synthetic private diagnostic'); END");
  const unavailable = await send(body);
  assert.deepEqual([unavailable.status, unavailable.body], [503, { code: 'storage_unavailable' }]);

  assert.deepEqual(errorLog.mock.calls.map(call => call.arguments), [
    ['invalid_signature'],
    ['storage_unavailable'],
  ]);
  assert.deepEqual(savedEvents(db), []);
});

test('LINE webhook responds and rolls back before an asynchronous reporter rejects', async t => {
  const db = memoryDb(t);
  const errors: string[] = [];
  const report = Promise.withResolvers<void>();
  const send = await start(t, db, {
    async onError(code) {
      errors.push(code);
      await report.promise;
      throw new Error('synthetic private reporter failure');
    },
  });
  db.exec("CREATE TEMP TRIGGER fail_inbox BEFORE INSERT ON line_inbox WHEN NEW.webhookEventId = 'second' BEGIN SELECT RAISE(ABORT, 'synthetic private diagnostic'); END");
  const batch = packet(textEvent('first'), textEvent('second'));

  const unavailable = await send(batch);
  assert.deepEqual([unavailable.status, unavailable.body], [503, { code: 'storage_unavailable' }]);
  assert.deepEqual(errors, ['storage_unavailable']);
  assert.deepEqual(savedEvents(db), []);

  report.resolve();
  db.exec('DROP TRIGGER fail_inbox');
  assert.equal((await send(batch)).status, 200);
  assert.equal(savedEvents(db).length, 2);
});
