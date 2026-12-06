import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { MockLanguageModelV4 } from 'ai/test';
import { askStep, call, check, find, finishReply, read, script, seed, step } from '../examples/synthetic.js';
import { CaseService } from '../src/case-service.js';
import { Rejected } from '../src/domain.js';
import { LineCaseActions } from '../src/line-case-actions.js';
import { LineDelivery } from '../src/line-delivery.js';
import { LineInbox } from '../src/line-inbox.js';
import { createLineWebhookHandler } from '../src/line-webhook.js';
import { LineWork } from '../src/line-work.js';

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

test('LINE 登記案號重送不建新案、同內容須確認另案，清單送出前重查權限', async t => {
  const db = memoryDb(t);
  const clock = { now: 1_765_000_000_010 };
  const channel = { ...config, caseFolderId: 'synthetic-private-folder' };
  const actions = new LineCaseActions(db, channel, () => clock.now);
  seed(db);
  const send = await start(t, db);
  const key = (webhookEventId: string) => ({ destination: config.destination, webhookEventId });
  const text = '//登記案號 民事 合成客戶 追加補件說明';
  const first = textEvent('register-first', text);
  assert.equal((await send(packet(first, textEvent('register-incomplete', '//登記案號 民事 合成客戶')))).status, 200);
  assert.deepEqual(await actions.processText(key('register-incomplete')), { kind: 'case-command-help', issue: 'register-usage' });
  assert.deepEqual(await new LineCaseActions(db, config).processText(key('register-first')),
    { kind: 'case-command-help', issue: 'folder-unavailable' });

  const saved = await actions.processText(key('register-first'));
  assert.equal(saved.kind, 'case-registered');
  assert.equal((await send(packet({ ...first, deliveryContext: { isRedelivery: true } }))).status, 200);
  assert.deepEqual(await new LineCaseActions(db, channel, () => clock.now).processText(key('register-first')), saved);
  assert.equal(db.prepare('SELECT destination FROM cases WHERE caseId=?').get(saved.caseId)?.destination, channel.caseFolderId);
  const originalReply = actions.messageForDelivery(key('register-first'), 'text', 'synthetic-user', saved);
  assert.match(originalReply.text, /內部案件 ID case-.+\n法院案號 尚未登記/);
  assert.doesNotMatch(originalReply.text, /synthetic-private-folder/);

  const duplicate = key('register-second');
  assert.equal((await send(packet(textEvent(duplicate.webhookEventId, text)))).status, 200);
  const prompt = await actions.processText(duplicate);
  assert.equal(prompt.kind, 'case-registration-confirm');
  const confirmation = actions.messageForDelivery(duplicate, 'text', 'synthetic-user', prompt);
  assert.equal(confirmation.button?.label, '確認另立一案');
  assert.equal(db.prepare('SELECT count(*) AS n FROM case_registrations WHERE caseId IS NOT NULL').get()?.n, 1);

  assert.equal((await send(packet(postbackEvent('register-intruder', prompt.button.data, 'synthetic-user-b'),
    postbackEvent('register-confirm', prompt.button.data), postbackEvent('register-confirm-again', prompt.button.data)))).status, 200);
  assert.throws(() => actions.processPostback(key('register-intruder')), Rejected);
  const movedFolder = new LineCaseActions(db, { ...channel, caseFolderId: 'another-folder' }, () => clock.now);
  assert.throws(() => movedFolder.processPostback(key('register-confirm')), /另案確認已失效/);
  const another = actions.processPostback(key('register-confirm'));
  assert.equal(another.kind, 'case-registered');
  assert.notEqual(another.caseId, saved.caseId);
  assert.deepEqual(actions.processPostback(key('register-confirm-again')), another);
  assert.equal(db.prepare('SELECT count(*) AS n FROM case_registrations WHERE caseId IS NOT NULL').get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 0);

  assert.equal((await send(packet(textEvent('register-list', '//已登記案號'),
    { ...textEvent('register-list-other', '//已登記案號'), source: { type: 'user', userId: 'synthetic-user-b' } }))).status, 200);
  const list = await actions.processText(key('register-list'));
  const other = await actions.processText(key('register-list-other'));
  assert.equal(list.kind, 'case-list');
  assert.ok(list.ids.includes(saved.caseId) && list.ids.includes(another.caseId));
  assert.equal(other.kind, 'case-list');
  assert.ok(!other.ids.includes(saved.caseId) && !other.ids.includes(another.caseId));
  db.prepare("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId=?").run(saved.caseId);
  const visible = actions.messageForDelivery(key('register-list'), 'text', 'synthetic-user', list).text;
  assert.ok(visible.includes(another.caseId) && !visible.includes(saved.caseId));
  assert.throws(() => actions.messageForDelivery(key('register-first'), 'text', 'synthetic-user', saved), Rejected);
  assert.throws(() => actions.messageForDelivery(key('register-list'), 'text', 'synthetic-user-b', list), Rejected);

  db.exec(`
    INSERT INTO cases VALUES ('legacy-registration','民事・舊案合成客戶・補件','synthetic-private-folder');
    INSERT INTO case_access VALUES ('lawyer-a','legacy-registration');
  `);
  assert.equal((await send(packet(textEvent('register-legacy', '//登記案號 民事 舊案合成客戶 補件')))).status, 200);
  assert.equal((await actions.processText(key('register-legacy'))).kind, 'case-registration-confirm');
  assert.equal(db.prepare('SELECT count(*) AS n FROM case_registrations WHERE caseId IS NOT NULL').get()?.n, 2);

  for (let index = 0; index < 10; index++) {
    const id = 'long-legacy-' + index;
    db.prepare('INSERT INTO cases VALUES (?,?,?)').run(id, '長檔名測試'.repeat(300), 'synthetic-private-folder');
    db.prepare("INSERT INTO case_access VALUES ('lawyer-a',?)").run(id);
  }
  const firstPageKey = key('register-paged-list');
  assert.equal((await send(packet(textEvent(firstPageKey.webhookEventId, '//已登記案號')))).status, 200);
  const firstPage = await actions.processText(firstPageKey);
  assert.equal(firstPage.kind, 'case-list');
  assert.equal(firstPage.ids.length, 10);
  const pageMessage = actions.messageForDelivery(firstPageKey, 'text', 'synthetic-user', firstPage);
  assert.ok(pageMessage.text.length < 5000 && pageMessage.text.includes('…'));
  assert.ok(pageMessage.button);
  assert.equal((await send(packet(postbackEvent('register-next-page', pageMessage.button.data)))).status, 200);
  const nextPage = actions.processPostback(key('register-next-page'));
  assert.equal(nextPage.kind, 'case-list');
  assert.ok(nextPage.ids.length > 0 && nextPage.ids.every(id => !firstPage.ids.includes(id)));
});

test('已驗簽 LINE 拒絕只限提案操作者，直接回不用歸檔即可結束且重送不問模型', async t => {
  const db = memoryDb(t);
  const channel = { ...config, actorsByLineUserId: new Map([
    ...config.actorsByLineUserId, ['alternate-account', 'lawyer-a'],
  ]) };
  const now = Date.now();
  const workflow = () => new LineCaseActions(db, channel, () => now);
  const actions = workflow();
  seed(db);
  const send = await start(t, db, channel);
  const key = (webhookEventId: string) => ({ destination: config.destination, webhookEventId });
  const root = textEvent('reject-root', '請建議將 source-a 收進 case-a');
  assert.equal((await send(packet(root))).status, 200);
  const ask = await actions.processText(key('reject-root'), script(find(), read(), check()));
  assert.ok(ask.kind === 'ask' && 'button' in ask && ask.button);
  const pick = key('reject-pick');
  assert.equal((await send(packet(postbackEvent(pick.webhookEventId, ask.button.data)))).status, 200);
  const pending = actions.processPostback(pick);
  assert.equal(pending.kind, 'pending');
  const card = actions.messageForDelivery(pick, 'postback', 'synthetic-user', pending);
  assert.deepEqual(card.buttons?.map(button => button.label), ['批准歸檔', '拒絕']);
  const reject = key('reject-initiated');
  const foreign = key('reject-forwarded');
  const stale = key('reject-old-approval');
  assert.equal((await send(packet(
    postbackEvent(foreign.webhookEventId, pending.rejectButton.data, 'alternate-account'),
    postbackEvent(reject.webhookEventId, pending.rejectButton.data),
    postbackEvent(stale.webhookEventId, pending.button.data),
  ))).status, 200);
  assert.throws(() => actions.processPostback(foreign), Rejected);
  const prompt = workflow().processPostback(reject);
  assert.equal(prompt.kind, 'rejection-prompt');
  assert.equal(actions.messageForDelivery(reject, 'postback', 'synthetic-user', prompt).text, '已拒絕這張歸檔提案。請直接回覆原因。');
  assert.throws(() => actions.processPostback(stale), /提案已拒絕/);
  assert.throws(() => actions.messageForDelivery(pick, 'postback', 'synthetic-user', pending), Rejected);

  const reason = { ...textEvent('reject-reason', '不用歸檔了'), timestamp: 1_765_000_000_002 };
  const wrongUser = { ...reason, webhookEventId: 'wrong-reason', source: { type: 'user', userId: 'alternate-account' } };
  assert.equal((await send(packet(wrongUser, reason))).status, 200);
  assert.deepEqual(await workflow().processText(key('wrong-reason'), script()), { kind: 'rejection-input', issue: 'no-pending' });
  const model = script(step(call('guideRejection', { decision: 'close' })));
  const result = await workflow().processText(key('reject-reason'), model);
  assert.deepEqual(result, { kind: 'rejection-guidance' });
  assert.deepEqual(await workflow().processText(key('reject-reason'), model), result);
  assert.equal(model.doGenerateCalls.length, 0);
  assert.match(actions.messageForDelivery(key('reject-reason'), 'text', 'synthetic-user', result).text, /已記錄拒絕原因.*已結束/);
  assert.deepEqual(db.prepare('SELECT reason,decision FROM proposal_rejection_reasons').all().map(row => ({ ...row })),
    [{ reason: '不用歸檔了', decision: 'close' }]);
  assert.throws(() => actions.processPostback(stale), /提案已拒絕/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 0);

  db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'");
  assert.throws(() => actions.messageForDelivery(key('reject-reason'), 'text', 'synthetic-user', result), Rejected);
});

test('舊提案遭撤權又恢復後，拒絕原因仍綁定正在等候的新提案', async t => {
  const db = memoryDb(t);
  const actions = new LineCaseActions(db, config);
  seed(db);
  db.exec("INSERT INTO sources VALUES ('source-b','case-b',1,'另一案件的合成資料。',1);"
    + "INSERT INTO source_access VALUES ('lawyer-a','source-b')");
  const send = await start(t, db);
  const key = (webhookEventId: string) => ({ destination: config.destination, webhookEventId });
  async function select(caseId: string, sourceId: string) {
    const root = key('request-' + caseId);
    assert.equal((await send(packet(textEvent(root.webhookEventId, `歸檔 ${sourceId} 到 ${caseId}`)))).status, 200);
    const ask = await actions.processText(root, script(step(call('findCases', { query: caseId })),
      step(call('readSource', { sourceId })), step(call('checkArchiveTarget', { sourceId, targetCaseId: caseId }))));
    assert.ok(ask.kind === 'ask' && 'button' in ask && ask.button);
    const pick = key('pick-' + caseId);
    assert.equal((await send(packet(postbackEvent(pick.webhookEventId, ask.button.data)))).status, 200);
    const pending = actions.processPostback(pick);
    assert.equal(pending.kind, 'pending');
    return pending;
  }
  const first = await select('case-a', 'source-a');
  const second = await select('case-b', 'source-b');
  async function reject(eventId: string, data: string) {
    assert.equal((await send(packet(postbackEvent(eventId, data)))).status, 200);
    return actions.processPostback(key(eventId));
  }
  assert.equal((await reject('reject-a', first.rejectButton.data)).kind, 'rejection-prompt');
  assert.deepEqual(await reject('reject-b-busy', second.rejectButton.data), { kind: 'rejection-input', issue: 'busy' });
  db.exec("DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'");
  assert.equal((await reject('reject-b', second.rejectButton.data)).kind, 'rejection-prompt');
  db.exec("INSERT INTO source_access VALUES ('lawyer-a','source-a')");
  const reason = { ...textEvent('reason-b', '拒絕原因：案件乙不需歸檔'), timestamp: 1_765_000_000_002 };
  assert.equal((await send(packet(reason))).status, 200);
  assert.deepEqual(await actions.processText(key('reason-b'), script(step(call('guideRejection', { decision: 'close' })))),
    { kind: 'rejection-guidance' });
  assert.equal(db.prepare('SELECT proposalId FROM proposal_rejection_reasons').get()?.proposalId, second.proposal.proposalId);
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
  assert.equal((await sendThird(packet(postbackEvent('reject-after-approval', chosen.rejectButton.data)))).status, 200);
  assert.throws(() => third.actions.processPostback(key('reject-after-approval')), Rejected);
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

test('簽章收件與待辦一起提交，背景程序自動處理文字及各自獨立的按鈕', { timeout: 7_000 }, async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(find(), read(), check()));
  const stop = new AbortController();
  const running = work.run(stop.signal);
  async function replyFor(id: string) {
    for (let i = 0; i < 150; i++) {
      const result = work.pendingReplies().find(row => row.webhookEventId === id);
      if (result) return result.reply;
      await sleep(20);
    }
    assert.fail('背景程序未保存待送回覆：' + id);
  }
  try {
    db.exec(`CREATE TEMP TRIGGER fail_enqueue BEFORE INSERT ON line_work WHEN NEW.webhookEventId='root'
      BEGIN SELECT RAISE(ABORT, 'simulated queue failure'); END`);
    const text = textEvent('root', '請建議將 source-a 歸檔至 case-a');
    assert.equal((await send(packet(textEvent('before-root'), text))).status, 503);
    assert.deepEqual(savedEvents(db), []);
    assert.deepEqual(work.pendingReplies(), []);
    db.exec('DROP TRIGGER fail_enqueue');
    assert.equal((await send(packet(text))).status, 200);
    const ask = await replyFor('root');
    assert.ok(ask.kind === 'ask' && ask.button);
    assert.equal(db.prepare('SELECT count(*) AS n FROM proposals').get()?.n, 0);

    const choose = postbackEvent('choose-in-background', ask.button.data);
    assert.equal((await send(packet(choose))).status, 200);
    const chosen = await replyFor('choose-in-background');
    assert.equal(chosen.kind, 'pending');
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 0);

    const approve = postbackEvent('approve-in-background', chosen.button.data);
    assert.equal((await send(packet(approve))).status, 200);
    const approved = await replyFor('approve-in-background');
    assert.equal(approved.kind, 'recorded');
    assert.equal(approved.operation.state, 'prepared');
    assert.equal((await send(packet(choose, { ...approve, deliveryContext: { isRedelivery: true } }))).status, 200);
    assert.equal(await work.runOnce(), 'idle');
    assert.equal(work.pendingReplies().length, 3);
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()?.n, 1);
  } finally {
    stop.abort();
    await running;
  }
});

function seedAfterSchema(db: DatabaseSync) {
  new CaseService(db);
  seed(db);
}

test('待送回覆寫入中斷後重開，領回待辦並使用原補問', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'line-work-recovery-'));
  const file = join(directory, 'local.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  seedAfterSchema(db);
  let now = 100_000;
  const first = new LineWork(db, config, script(read(), check()), () => now);
  const send = await start(t, db);
  assert.equal((await send(packet(textEvent('interrupted')))).status, 200);
  db.exec(`CREATE TEMP TRIGGER fail_reply BEFORE UPDATE OF reply ON line_work
    BEGIN SELECT RAISE(ABORT, 'simulated reply storage failure'); END`);
  await assert.rejects(first.runOnce(), /simulated reply storage failure/);
  assert.deepEqual(first.pendingReplies(), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM clarifications').get()?.n, 1);
  for (let i = 0; i < 2; i++) {
    now += 60_000;
    await assert.rejects(first.runOnce(), /simulated reply storage failure/);
  }
  db.close();

  db = new DatabaseSync(file);
  const replayModel = script();
  const recovered = new LineWork(db, config, replayModel, () => now);
  assert.equal(await recovered.runOnce(), 'idle');
  now += 60_000;
  assert.equal(await recovered.runOnce(), 'completed');
  assert.equal(replayModel.doGenerateCalls.length, 0);
  const [result] = recovered.pendingReplies();
  assert.ok(result?.reply.kind === 'ask' && result.reply.button);
  assert.equal(result.webhookEventId, 'interrupted');
  assert.equal(db.prepare('SELECT count(*) AS n FROM line_case_actions').get()?.n, 1);
  assert.equal(await recovered.runOnce(), 'idle');
});

test('同一私訊依入列順序處理，租期已失效的舊模型無法寫入補問或待送回覆', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'line-work-fencing-'));
  const file = join(directory, 'local.sqlite');
  const writer = new DatabaseSync(file);
  const reader = new DatabaseSync(file);
  t.after(() => {
    writer.close();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  });
  seedAfterSchema(writer);
  let now = 100_000;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const claimedAgain = Promise.withResolvers<void>();
  const releaseNew = Promise.withResolvers<void>();
  const steps = [read()];
  const delayedModel = new MockLanguageModelV4({ doGenerate: async () => {
    const step = steps.shift();
    if (step) return step;
    entered.resolve();
    await release.promise;
    return check();
  } });
  const old = new LineWork(writer, config, delayedModel, () => now);
  let freshCalls = 0;
  const freshModel = new MockLanguageModelV4({ doGenerate: async () => {
    if (++freshCalls === 2) {
      claimedAgain.resolve();
      await releaseNew.promise;
    }
    return askStep();
  } });
  const fresh = new LineWork(reader, config, freshModel, () => now);
  const send = await start(t, writer);
  const another = textEvent('other-user');
  assert.equal((await send(packet(textEvent('first'), textEvent('second'),
    { ...another, source: { type: 'user', userId: 'synthetic-user-b' } }))).status, 200);
  const oldResult = old.runOnce();
  let recoveredResult: ReturnType<LineWork['runOnce']> | undefined;
  try {
    assert.equal(await Promise.race([entered.promise.then(() => 'entered'), oldResult]), 'entered');
    assert.equal(await fresh.runOnce(), 'completed');
    assert.deepEqual(fresh.pendingReplies().map(row => row.webhookEventId), ['other-user']);
    assert.equal(await fresh.runOnce(), 'idle');
    now += 60_000;
    recoveredResult = fresh.runOnce();
    assert.equal(await Promise.race([claimedAgain.promise.then(() => 'claimed'), recoveredResult]), 'claimed');
    release.resolve();
    assert.equal(await oldResult, 'superseded');
    assert.deepEqual(fresh.pendingReplies().map(row => row.webhookEventId), ['other-user']);
    assert.equal(writer.prepare('SELECT count(*) AS n FROM clarifications').get()?.n, 1);
    releaseNew.resolve();
    assert.equal(await recoveredResult, 'completed');
    assert.equal(await fresh.runOnce(), 'completed');
    assert.deepEqual(fresh.pendingReplies().map(row => row.webhookEventId), ['first', 'second', 'other-user']);
  } finally {
    release.resolve();
    releaseNew.resolve();
    await oldResult;
    await recoveredResult;
  }
});

test('SQLite 暫時無法領取時，原背景循環在可寫後保存含來源的回覆', { timeout: 6_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'line-work-locked-'));
  const file = join(directory, 'local.sqlite');
  const db = new DatabaseSync(file);
  const locker = new DatabaseSync(file);
  t.after(() => {
    db.close();
    locker.close();
    rmSync(directory, { recursive: true, force: true });
  });
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(read(), finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 })));
  assert.equal((await send(packet(textEvent('answer', '請讀 source-a')))).status, 200);
  db.exec('PRAGMA busy_timeout=0');
  locker.exec('BEGIN IMMEDIATE');
  const stop = new AbortController();
  const running = work.run(stop.signal);
  try {
    assert.deepEqual(work.pendingReplies(), []);
    locker.exec('COMMIT');
    for (let i = 0; i < 150 && work.pendingReplies().length === 0; i++) await sleep(20);
    const [finished] = work.pendingReplies();
    assert.ok(finished?.reply.kind === 'answer');
    assert.equal(finished.reply.source.sourceId, 'source-a');
    assert.equal(finished.reply.source.version, 1);
    assert.equal(finished.reply.source.excerpt, '合成補件提及文件案的收據。');
  } finally {
    if (locker.isTransaction) locker.exec('ROLLBACK');
    stop.abort();
    await running;
  }
});

const lineKey = (webhookEventId: string) => ({ destination: config.destination, webhookEventId });
const answerSource = () => script(read(), finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 }));

test('待送回覆以原 LINE 使用者為收件者，外部回執與交付時間會保存', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, answerSource());
  const text = textEvent('delivery-answer', '請讀 source-a');
  assert.equal((await send(packet(text))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  let calls = 0;
  const delivery = new LineDelivery(db, config, async payload => {
    calls++;
    assert.equal(payload.userId, text.source.userId);
    assert.equal(payload.destination, config.destination);
    assert.equal(payload.providerId, config.providerId);
    assert.match(payload.message.text, /source-a 第 1 版/);
    assert.match(payload.message.text, /合成補件提及文件案的收據/);
    assert.equal(payload.message.button, undefined);
    assert.equal(delivery.record(lineKey(text.webhookEventId))?.state, 'sending');
    return { kind: 'sent', receipt: 'synthetic-line-receipt' };
  }, () => 123_456);
  const sent = await delivery.sendNext();
  assert.equal(sent?.state, 'sent');
  assert.equal(sent.receipt, 'synthetic-line-receipt');
  assert.equal(sent.startedAt, 123_456);
  assert.equal(sent.finishedAt, 123_456);
  assert.deepEqual(delivery.record(lineKey(text.webhookEventId)), sent);
  assert.deepEqual(work.pendingReplies(), []);
  assert.equal((await send(packet({ ...text, deliveryContext: { isRedelivery: true } }))).status, 200);
  assert.equal(await work.runOnce(), 'idle');
  assert.equal(await delivery.sendNext(), undefined);
  assert.equal(calls, 1);
});

for (const [label, change] of Object.entries({
  '來源撤權': "DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'",
  '案件撤權': "DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'",
  '來源改版': "UPDATE sources SET version=2 WHERE sourceId='source-a'",
  '待送收件者與原事件不符': "UPDATE line_work SET userId='synthetic-user-b' WHERE webhookEventId='restricted'",
})) {
  test(label + '時取消已保存的回答，傳送端收不到內容', async t => {
    const db = memoryDb(t);
    seedAfterSchema(db);
    const send = await start(t, db);
    const work = new LineWork(db, config, answerSource());
    assert.equal((await send(packet(textEvent('restricted', '請讀 source-a')))).status, 200);
    assert.equal(await work.runOnce(), 'completed');
    db.exec(change);
    let calls = 0;
    const delivery = new LineDelivery(db, config, async () => { calls++; return { kind: 'failed' }; });
    assert.equal((await delivery.sendNext())?.state, 'cancelled');
    assert.equal(delivery.record(lineKey('restricted'))?.receipt, null);
    assert.equal(calls, 0);
    assert.deepEqual(work.pendingReplies(), []);
  });
}

test('LINE 帳號在草稿建立後重新綁定時取消傳送', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const actors = new Map(config.actorsByLineUserId);
  const channel = { ...config, actorsByLineUserId: actors };
  const send = await start(t, db, channel);
  const work = new LineWork(db, channel, answerSource());
  let calls = 0;
  const delivery = new LineDelivery(db, channel, async () => { calls++; return { kind: 'failed' }; });
  assert.equal((await send(packet(textEvent('rebound')))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  actors.set('synthetic-user', 'lawyer-b');
  assert.equal((await delivery.sendNext())?.state, 'cancelled');
  assert.equal(calls, 0);
});

test('補問派送依最新權限改寫，撤權後問句不揭露原案件或舊按鈕', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(read(), check('case-b'), read(), check()));
  assert.equal((await send(packet(textEvent('mismatch'), textEvent('candidate')))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  assert.equal(await work.runOnce(), 'completed');
  const [mismatch, candidate] = work.pendingReplies();
  assert.ok(mismatch?.reply.kind === 'ask' && candidate?.reply.kind === 'ask');
  assert.match(mismatch.reply.question, /case-b/);
  assert.ok(candidate.reply.button);
  db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'");
  let calls = 0;
  const delivery = new LineDelivery(db, config, async ({ message }) => {
    calls++;
    assert.doesNotMatch(message.text, /case-a|case-b|source-a/);
    assert.equal(message.button, undefined);
    return { kind: 'sent', receipt: `safe-ask-${calls}` };
  });
  assert.equal((await delivery.sendNext())?.state, 'sent');
  assert.equal((await delivery.sendNext())?.state, 'sent');
  assert.equal(calls, 2);
});

test('選案按鈕能從交付端送出，歸檔目的地變更後取消已入列的批准按鈕', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(read(), check()));
  let deliveredButton: string | undefined;
  const delivery = new LineDelivery(db, config, async ({ message }) => {
    assert.equal(deliveredButton, undefined);
    assert.ok(message.button);
    deliveredButton = message.button.data;
    return { kind: 'sent', receipt: 'select-button' };
  });
  assert.equal((await send(packet(textEvent('for-selection')))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  assert.equal((await delivery.sendNext())?.state, 'sent');
  assert.ok(deliveredButton);
  assert.equal((await send(packet(postbackEvent('selected', deliveredButton)))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  assert.equal(work.pendingReplies()[0]?.reply.kind, 'pending');
  db.exec("UPDATE cases SET destination='another-folder' WHERE caseId='case-a'");
  assert.equal((await delivery.sendNext())?.state, 'cancelled');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
});

test('批准按鈕可以正常送出，批准後撤銷來源權限會取消狀態回覆', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(read(), check()));
  const buttons: string[] = [];
  const delivery = new LineDelivery(db, config, async ({ message }) => {
    assert.ok(message.button);
    buttons.push(message.button.data);
    return { kind: 'sent', receipt: `case-action-${buttons.length}` };
  });
  assert.equal((await send(packet(textEvent('can-approve')))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  assert.equal((await delivery.sendNext())?.state, 'sent');
  const selection = buttons[0];
  assert.ok(selection);
  assert.equal((await send(packet(postbackEvent('valid-selection', selection)))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  assert.equal((await delivery.sendNext())?.state, 'sent');
  const approval = buttons[1];
  assert.ok(approval);
  assert.notEqual(approval, selection);
  assert.equal((await send(packet(postbackEvent('valid-approval', approval)))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  assert.equal(work.pendingReplies()[0]?.reply.kind, 'recorded');
  db.exec("DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'");
  assert.equal((await delivery.sendNext())?.state, 'cancelled');
  assert.equal(buttons.length, 2);
});

test('明確未送出、傳送結果不明及逾時分別記錄，皆不盲目重試', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(askStep(), askStep(), askStep()));
  assert.equal((await send(packet(textEvent('not-sent'), textEvent('uncertain'), textEvent('timed-out')))).status, 200);
  for (let i = 0; i < 3; i++) assert.equal(await work.runOnce(), 'completed');
  let calls = 0;
  const delivery = new LineDelivery(db, config, async () => {
    calls++;
    if (calls === 1) return { kind: 'failed' };
    if (calls === 2) throw new Error('synthetic connection interruption');
    return new Promise(() => {});
  });
  assert.equal((await delivery.sendNext())?.state, 'failed');
  assert.equal((await delivery.sendNext())?.state, 'unknown');
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const late = delivery.sendNext();
  deadline.abort();
  assert.equal((await late)?.state, 'unknown');
  assert.equal(await delivery.sendNext(), undefined);
  assert.equal(calls, 3);
});

test('破損的待送草稿標為未送出，下一筆可以繼續傳送', async t => {
  const db = memoryDb(t);
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, script(askStep(), askStep(), askStep()));
  assert.equal((await send(packet(textEvent('bad-json'), textEvent('bad-draft'), textEvent('good-draft')))).status, 200);
  for (let i = 0; i < 3; i++) assert.equal(await work.runOnce(), 'completed');
  db.prepare('UPDATE line_work SET reply=? WHERE webhookEventId=?').run('{', 'bad-json');
  db.prepare('UPDATE line_work SET reply=? WHERE webhookEventId=?').run('{"kind":"answer"}', 'bad-draft');
  let calls = 0;
  const delivery = new LineDelivery(db, config, async () => {
    calls++;
    return { kind: 'sent', receipt: 'good-draft-receipt' };
  });
  assert.equal((await delivery.sendNext())?.state, 'failed');
  assert.equal((await delivery.sendNext())?.state, 'failed');
  assert.equal(calls, 0);
  assert.equal((await delivery.sendNext())?.state, 'sent');
  assert.equal(delivery.record(lineKey('good-draft'))?.receipt, 'good-draft-receipt');
  assert.equal(calls, 1);
});

test('傳送成功後交付寫入中斷，另一個程序保留待核對且不自動重送', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'line-delivery-restart-'));
  const file = join(directory, 'local.sqlite');
  let db = new DatabaseSync(file);
  const peerDb = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    peerDb.close();
    rmSync(directory, { recursive: true, force: true });
  });
  seedAfterSchema(db);
  const send = await start(t, db);
  const work = new LineWork(db, config, answerSource());
  assert.equal((await send(packet(textEvent('lost-receipt')))).status, 200);
  assert.equal(await work.runOnce(), 'completed');
  let now = 100_000;
  let calls = 0;
  const transport = async () => { calls++; return { kind: 'sent' as const, receipt: 'synthetic-accepted' }; };
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const first = new LineDelivery(db, config, async () => {
    entered.resolve();
    await finish.promise;
    return transport();
  }, () => now);
  const peer = new LineDelivery(peerDb, config, transport, () => now);
  db.exec(`CREATE TEMP TRIGGER fail_delivery BEFORE UPDATE OF state ON line_deliveries WHEN NEW.state='sent'
    BEGIN SELECT RAISE(ABORT, 'simulated receipt storage failure'); END`);
  const sending = first.sendNext();
  try {
    assert.equal(await Promise.race([entered.promise.then(() => 'entered'), sending]), 'entered');
    assert.equal(await peer.sendNext(), undefined);
  } finally {
    finish.resolve();
    await assert.rejects(sending, /simulated receipt storage failure/);
  }
  assert.equal(first.record(lineKey('lost-receipt'))?.state, 'sending');
  db.close();
  db = new DatabaseSync(file);
  now += 60_000;
  const reopened = new LineDelivery(db, config, transport, () => now);
  assert.equal(await reopened.sendNext(), undefined);
  assert.equal(reopened.record(lineKey('lost-receipt'))?.state, 'unknown');
  assert.equal(reopened.record(lineKey('lost-receipt'))?.receipt, null);
  assert.equal(calls, 1);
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
