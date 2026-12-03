import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { check, find, read, script, seed } from '../examples/synthetic.js';
import { CaseService } from '../src/case-service.js';
import { Rejected } from '../src/domain.js';
import { LineCaseActions } from '../src/line-case-actions.js';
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

function postbackEvent(webhookEventId: string, data: string, userId = 'synthetic-user') {
  return {
    type: 'postback', mode: 'active', webhookEventId, timestamp: 1_765_000_000_001,
    source: { type: 'user', userId }, postback: { data }, replyToken: 'synthetic-reply-token',
    deliveryContext: { isRedelivery: false },
  };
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

test('LINE 按鈕與文字共用事件去重，跨種類或內容衝突時回滾整批', async t => {
  const db = memoryDb(t);
  const send = await start(t, db);
  const inbox = new LineInbox(db);
  const data = 'case-action:v1:' + 'a'.repeat(32);
  const click = postbackEvent('click', data);
  const key = { destination: config.destination, webhookEventId: click.webhookEventId };
  const ignored = [postbackEvent('foreign', 'rich-menu'), postbackEvent('outsider', data, 'outsider'),
    { ...click, source: { type: 'group', userId: 'synthetic-user' } }, { ...click, mode: 'standby' }];
  assert.equal((await send(packet(...ignored))).status, 200);
  assert.equal(inbox.postback(key), undefined);
  assert.equal((await send(packet(textEvent('before-bad'), postbackEvent('bad', 'case-action:v1:invalid')))).status, 400);
  assert.deepEqual(savedEvents(db), []);
  assert.equal((await send(packet(click), { signature: null })).status, 401);
  assert.equal((await send(packet({ ...click, actorId: 'lawyer-b' }))).status, 200);
  assert.deepEqual({ ...inbox.postback(key) }, { ...key, providerId: config.providerId, userId: 'synthetic-user',
    actorId: 'lawyer-a', data, timestamp: click.timestamp });
  assert.equal((await send(packet({ ...click, replyToken: 'other', deliveryContext: { isRedelivery: true } }))).status, 200);
  assert.equal((await send(packet(textEvent('rolled-back'), textEvent('click')))).status, 409);
  assert.equal((await send(packet(textEvent('rolled-back'), postbackEvent('click', 'case-action:v1:' + 'b'.repeat(32))))).status, 409);
  assert.equal((await send(packet(textEvent('mixed-id'), postbackEvent('mixed-id', data)))).status, 409);
  assert.deepEqual(savedEvents(db), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM line_postbacks').get()?.n, 1);
});

test('已驗簽 LINE 按鈕重啟後仍能選案及批准，換事件重送也只處理一次', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'line-case-action-test-'));
  const file = join(directory, 'line.sqlite');
  const dbs: DatabaseSync[] = [];
  t.after(() => {
    for (const db of dbs) if (db.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const channel = { ...config, actorsByLineUserId: new Map([
    ...config.actorsByLineUserId, ['another-line-account', 'lawyer-a'],
  ]) };
  const now = 1_765_000_000_003;
  function open(clock = now) {
    const db = new DatabaseSync(file);
    dbs.push(db);
    return { db, actions: new LineCaseActions(db, channel, () => clock) };
  }
  const key = (webhookEventId: string) => ({ destination: config.destination, webhookEventId });
  const first = open();
  seed(first.db);
  const sendFirst = await start(t, first.db, channel);
  assert.equal((await sendFirst(packet(textEvent('root', '請建議將 source-a 收進 case-a')))).status, 200);
  const ask = await first.actions.processText(key('root'), script(find(), read(), check()));
  assert.ok(ask.kind === 'ask' && 'button' in ask);
  assert.match(ask.question, /case-a.*source-a/);
  assert.deepEqual(await first.actions.processText(key('root'), script()), { ...ask, trace: [] });
  for (const [id, user] of [['choose', 'synthetic-user'], ['forwarded', 'synthetic-user-b'],
    ['other-line-account', 'another-line-account']] as const) {
    assert.equal((await sendFirst(packet(postbackEvent(id, ask.button.data, user)))).status, 200);
  }
  assert.equal(first.db.prepare('SELECT count(*) AS n FROM proposals').get()?.n, 0);
  first.db.close();

  const second = open();
  assert.throws(() => second.actions.processPostback(key('forwarded')), Rejected);
  assert.throws(() => second.actions.processPostback(key('other-line-account')), Rejected);
  const revoked = new LineCaseActions(second.db, { ...config, actorsByLineUserId: new Map() }, () => now);
  assert.throws(() => revoked.processPostback(key('choose')), Rejected);
  second.db.exec(`CREATE TEMP TRIGGER fail_button BEFORE INSERT ON line_case_actions
    BEGIN SELECT RAISE(ABORT, 'simulated button storage failure'); END`);
  assert.throws(() => second.actions.processPostback(key('choose')), /simulated button storage failure/);
  assert.equal(second.db.prepare('SELECT count(*) AS n FROM proposals').get()?.n, 1);
  assert.equal(second.db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 0);
  second.db.close();

  const afterFailure = open();
  const fromText = await afterFailure.actions.processText(key('root'), script());
  assert.ok(fromText.kind === 'pending' && 'button' in fromText);
  const chosen = afterFailure.actions.processPostback(key('choose'));
  assert.ok(chosen.kind === 'pending');
  assert.deepEqual(fromText, { ...chosen, trace: [] });
  assert.equal(chosen.proposal.caseId, 'case-a');
  assert.notEqual(chosen.button.data, ask.button.data);
  assert.equal(afterFailure.db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 0);
  const sendSecond = await start(t, afterFailure.db);
  assert.equal((await sendSecond(packet(postbackEvent('choose-again', ask.button.data)))).status, 200);
  assert.deepEqual(afterFailure.actions.processPostback(key('choose-again')), chosen);
  const click = postbackEvent('approve', chosen.button.data);
  assert.equal((await sendSecond(packet(click))).status, 200);
  afterFailure.db.close();

  const third = open();
  const sendThird = await start(t, third.db);
  assert.equal((await sendThird(packet({ ...click, deliveryContext: { isRedelivery: true } },
    postbackEvent('approve-again', chosen.button.data)))).status, 200);
  const approved = third.actions.processPostback(key('approve'));
  assert.equal(approved.kind, 'recorded');
  assert.equal(approved.operation.state, 'prepared');
  const cases = new CaseService(third.db, () => now);
  let runs = 0;
  const dispatch = () => cases.dispatch(approved.operation.operationKey, async () => {
    runs++;
    return { state: 'succeeded', receipt: 'synthetic-drive' };
  });
  const completed = await dispatch();
  assert.equal(completed.state, 'succeeded');
  assert.deepEqual(await dispatch(), completed);
  assert.equal(runs, 1);
  assert.deepEqual(third.actions.processPostback(key('approve-again')), { kind: 'recorded', operation: completed });
  assert.equal(third.db.prepare('SELECT count(*) AS n FROM proposals').get()?.n, 1);
  assert.equal(third.db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 1);
  third.db.close();

  const fourth = open(chosen.proposal.expiresAt);
  assert.deepEqual(fourth.actions.processPostback(key('approve')), { kind: 'recorded', operation: completed });
  fourth.db.close();
});

test('過期的批准、未發出的按鈕及改版後的選案不能建立操作', async t => {
  const db = memoryDb(t);
  let clock = 1_765_000_000_003;
  const actions = new LineCaseActions(db, config, () => clock);
  seed(db);
  const send = await start(t, db);
  const key = (webhookEventId: string) => ({ destination: config.destination, webhookEventId });
  assert.equal((await send(packet(textEvent('root-a'), textEvent('root-b'),
    postbackEvent('unknown', 'case-action:v1:' + '0'.repeat(32))))).status, 200);
  assert.throws(() => actions.processPostback(key('unknown')), Rejected);
  const askA = await actions.processText(key('root-a'), script(read(), check()));
  const askB = await actions.processText(key('root-b'), script(read(), check()));
  assert.ok(askA.kind === 'ask' && 'button' in askA);
  assert.ok(askB.kind === 'ask' && 'button' in askB);
  assert.equal((await send(packet(postbackEvent('pick-a', askA.button.data), postbackEvent('pick-b', askB.button.data)))).status, 200);
  const chosen = actions.processPostback(key('pick-a'));
  assert.equal(chosen.kind, 'pending');
  assert.equal((await send(packet(postbackEvent('late', chosen.button.data)))).status, 200);
  clock = chosen.proposal.expiresAt;
  assert.throws(() => actions.processPostback(key('late')), /過期/);
  clock--;
  db.exec("UPDATE sources SET version = 2 WHERE sourceId = 'source-a'");
  assert.throws(() => actions.processPostback(key('pick-b')), /版本不符/);
  assert.throws(() => actions.processPostback(key('late')), /過期/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM proposals').get()?.n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 0);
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
