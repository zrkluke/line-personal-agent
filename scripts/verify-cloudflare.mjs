import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { build } from 'esbuild';

const binary = process.argv[2] ? path.resolve(process.argv[2]) : 'workerd';
const repo = path.resolve(import.meta.dirname, '..');
const wrangler = JSON.parse(await readFile(path.join(repo, 'wrangler.jsonc'), 'utf8'));
const binding = wrangler.durable_objects.bindings.find(item => item.name === 'LINE_INBOX');
assert.equal(binding?.class_name, 'LineInboxObject');
assert.ok(wrangler.migrations.some(item => item.new_sqlite_classes.includes(binding.class_name)));
const parent = await realpath(tmpdir());
const sandbox = await mkdtemp(path.join(parent, 'line-worker-verify-'));
const state = path.join(sandbox, 'state');
const prodState = path.join(sandbox, 'prod-state');
const legacyState = path.join(sandbox, 'legacy-state');
const deliveryState = path.join(sandbox, 'delivery-state');
const replyApiState = path.join(sandbox, 'reply-api-state');
const driveState = path.join(sandbox, 'drive-state');
const revokedDriveState = path.join(sandbox, 'revoked-drive-state');
const attachmentState = path.join(sandbox, 'attachment-state');
const rejectionState = path.join(sandbox, 'rejection-state');
const replacementState = path.join(sandbox, 'replacement-state');
const closeState = path.join(sandbox, 'close-state');
const registrationState = path.join(sandbox, 'registration-state');
const groupState = path.join(sandbox, 'group-state');
const synthetic = { destination: 'test-bot', provider: 'test-provider', secret: 'local-test-secret',
  user: 'test-user', otherUser: 'test-other-user' };
const bytes = [0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0d, 0x0a];
let runtime;

function event(id, text = '本機測試 📝') {
  return { webhookEventId: id, type: 'message', timestamp: 1000, mode: 'active',
    source: { type: 'user', userId: synthetic.user }, message: { type: 'text', id: `message-${id}`, text },
    deliveryContext: { isRedelivery: false }, replyToken: 'ignored-local-token' };
}

function postback(id, data, userId = synthetic.user) {
  return { ...event(id), type: 'postback', source: { type: 'user', userId }, message: undefined,
    postback: { data } };
}

function fileEvent(id, fileSize = 9) {
  return { ...event(id),
    message: { type: 'file', id: 'message-' + id, fileName: '合成附件.pdf', fileSize },
    replyToken: 'fixture-reply-' + id,
  };
}

function unsendFile(id, file) {
  return { ...event(id), type: 'unsend', message: undefined, replyToken: undefined,
    unsend: { messageId: file.message.id } };
}

function legacyText(id) {
  const { webhookEventId, timestamp, message } = event(id);
  return { destination: synthetic.destination, providerId: synthetic.provider, userId: synthetic.user,
    actorId: 'fixture-actor', webhookEventId, timestamp, messageId: message.id, text: message.text };
}

function packet(...events) {
  return JSON.stringify({ destination: synthetic.destination, events });
}

function signed(body, options = {}) {
  const bytes = Buffer.from(body);
  const signature = createHmac('sha256', options.secret ?? synthetic.secret).update(bytes).digest('base64');
  const headers = new Headers();
  if (options.signature !== false) headers.append('x-line-signature', signature);
  if (options.duplicate) headers.append('x-line-signature', signature);
  if (options.chunked) {
    const stream = new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 1024) controller.enqueue(bytes.subarray(i, i + 1024));
      controller.close();
    } });
    return fetch(runtime.origin + '/webhook', { method: 'POST', body: stream, duplex: 'half', headers,
      signal: AbortSignal.timeout(5000) });
  }
  return fetch(runtime.origin + '/webhook', { method: 'POST', body: bytes, headers, signal: AbortSignal.timeout(5000) });
}

async function checkStatus(response, status) {
  const result = await response;
  assert.equal(result.status, status, await result.text());
}

async function start(configFile = 'test.capnp', dataDir = state) {
  const child = spawn(binary, ['serve', configFile, '--control-fd=1', `--directory-path=state=${dataDir}`], {
    cwd: sandbox, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { SystemRoot: process.env.SystemRoot, TEMP: sandbox, TMP: sandbox },
  });
  const exited = new Promise(resolve => child.on('close', resolve));
  const running = { child, exited, diagnostics: '' };
  runtime = running;
  child.stdout.setEncoding('utf8').on('data', chunk => { running.diagnostics += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { running.diagnostics += chunk; });
  const line = await new Promise((resolve, reject) => {
    const output = createInterface({ input: child.stdout });
    const timer = setTimeout(() => reject(new Error(`workerd did not start: ${running.diagnostics}`)), 5000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); reject(new Error(`workerd exited (${code}): ${running.diagnostics}`)); });
    output.once('line', value => { clearTimeout(timer); resolve(value); });
  });
  const control = JSON.parse(line);
  assert.equal(control.event, 'listen');
  runtime.origin = `http://127.0.0.1:${control.port}`;
}

async function stop() {
  if (!runtime) return;
  runtime.child.kill();
  await runtime.exited;
  runtime = undefined;
}

async function probe() {
  const response = await fetch(runtime.origin + '/__verify-inbox', { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

function fixture(route, options) {
  return fetch(runtime.origin + '/__verify-' + route, { signal: AbortSignal.timeout(5000), ...options });
}

async function deliveryProbe() {
  const response = await fixture('delivery');
  assert.equal(response.status, 200);
  return response.json();
}

function setTransport(mode) {
  return checkStatus(fixture('delivery', { method: 'POST', body: JSON.stringify(mode) }), 204);
}

async function drainDeliveries(mode = 'sent') {
  const next = completedAlarms() + 1;
  await setTransport(mode);
  await waitForAlarms(next);
  return deliveryProbe();
}

function delivery(proof, webhookEventId, expectedState) {
  const record = proof.deliveries.find(row => row.webhookEventId === webhookEventId);
  assert.equal(record?.state, expectedState, `unexpected delivery state for ${webhookEventId}`);
  assert.match(record.deliveryId, /^[a-f0-9-]{36}$/);
  assert.ok(Number.isSafeInteger(record.startedAt));
  if (expectedState === 'sending') assert.equal(record.finishedAt, null);
  else assert.ok(Number.isSafeInteger(record.finishedAt) && record.finishedAt >= record.startedAt);
  assert.equal(record.receipt, expectedState === 'sent' ? `fixture-receipt-${record.deliveryId}` : null);
  return record;
}

function witnessedSend(record, message) {
  return { deliveryId: record.deliveryId, destination: synthetic.destination,
    providerId: synthetic.provider, userId: synthetic.user, message };
}

function lineRequests() {
  return [...runtime.diagnostics.matchAll(/^TEST_LINE_REPLY (.+)$/gm)].map(([, body]) => JSON.parse(body));
}

function lineMessagesFor(id) {
  return lineRequests().find(request => request.replyToken === 'fixture-reply-' + id)?.messages ?? [];
}

function pickCards(id) {
  const flex = lineMessagesFor(id)[1];
  assert.equal(flex?.type, 'flex', `expected Flex cards for ${id}`);
  const cards = flex.contents.type === 'bubble' ? [flex.contents] : flex.contents.contents;
  return cards.map(card => ({
    title: card.body.contents[0].text,
    detail: card.body.contents[1]?.text,
    action: card.footer.contents[0].action,
  }));
}

function driveUploads() {
  return [...runtime.diagnostics.matchAll(/^TEST_DRIVE_UPLOAD (.+)$/gm)].map(([, body]) => JSON.parse(body));
}

function driveBinaryUploads() {
  return [...runtime.diagnostics.matchAll(/^TEST_DRIVE_BINARY (.+)$/gm)].map(([, body]) => JSON.parse(body));
}

function lineFileReads() {
  return [...runtime.diagnostics.matchAll(/^TEST_LINE_FILE (.+)$/gm)].map(([, file]) => file);
}

function driveFolderReads() {
  return [...runtime.diagnostics.matchAll(/^TEST_DRIVE_FOLDER (.+)$/gm)].map(([, folder]) => folder);
}

function driveRefreshes() {
  return [...runtime.diagnostics.matchAll(/^TEST_DRIVE_REFRESH (\d+)$/gm)].map(([, generation]) => Number(generation));
}

function driveAuthorizations() {
  return [...runtime.diagnostics.matchAll(/^TEST_DRIVE_AUTH (.+)$/gm)].map(([, request]) => request);
}

function modelRequests() {
  return runtime.diagnostics.match(/TEST_OPENAI_REQUEST/g)?.length ?? 0;
}

function completedAlarms() {
  return runtime.diagnostics.match(/TEST_ALARM_COMPLETED/g)?.length ?? 0;
}

function settledAlarms() {
  return runtime.diagnostics.match(/TEST_ALARM_SETTLED/g)?.length ?? 0;
}

async function waitForAlarms(count, timeoutMs = 15_000, observedAlarms = completedAlarms) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && observedAlarms() < count) await sleep(50);
  assert.ok(observedAlarms() >= count, `expected ${count} alarms: ${runtime.diagnostics}`);
}

async function submitAndDrain(...events) {
  const next = completedAlarms() + 1;
  await checkStatus(signed(packet(...events)), 200);
  await waitForAlarms(next);
  const inbox = await probe();
  assert.equal(inbox.alarm, null);
  for (const event of events) {
    const row = inbox.rows.find(row => row.webhookEventId === event.webhookEventId);
    assert.ok(Number.isSafeInteger(row?.completedAt), `missing completion for ${event.webhookEventId}`);
  }
  return inbox;
}

function draft(inbox, eventId) {
  const row = inbox.drafts.find(row => row.webhookEventId === eventId);
  assert.equal(row?.attempts, 1, `expected a saved first-attempt draft for ${eventId}`);
  return row.reply;
}

function button(reply, label) {
  assert.equal(reply.button?.type, 'postback');
  assert.equal(reply.button.label, label);
  assert.match(reply.button.data, /^case-action:v1:[a-f0-9]{32}$/);
  return reply.button.data;
}

async function selectArchive(label) {
  const requested = await submitAndDrain({ ...event(label + '-request', '歸檔 source-a 到 case-a'),
    replyToken: 'fixture-reply-' + label + '-request' });
  const select = button(draft(requested, label + '-request'), '選擇此案件與來源');
  const choose = { ...postback(label + '-select', select), replyToken: 'fixture-reply-' + label + '-select' };
  return button(draft(await submitAndDrain(choose), label + '-select'), '批准歸檔');
}

function drivePostback(id, data, userId) {
  return { ...postback(id, data, userId), replyToken: 'fixture-reply-' + id };
}

function setDriveFolder(folder) {
  return checkStatus(fixture('drive-folder', { method: 'POST', body: JSON.stringify('fixture-folder-' + folder) }), 204);
}

try {
  await Promise.all([mkdir(state), mkdir(prodState), mkdir(legacyState), mkdir(deliveryState),
    mkdir(replyApiState), mkdir(driveState), mkdir(revokedDriveState), mkdir(attachmentState),
    mkdir(rejectionState), mkdir(replacementState), mkdir(closeState), mkdir(registrationState), mkdir(groupState)]);
  const bundleOptions = { absWorkingDir: repo, bundle: true, format: 'esm', platform: 'browser', target: 'es2024',
    external: ['node:*'] };
  await Promise.all([
    build({ ...bundleOptions, entryPoints: ['examples/cloudflare-test-worker.ts'], outfile: path.join(sandbox, 'bundle.mjs') }),
    build({ ...bundleOptions, entryPoints: [wrangler.main], outfile: path.join(sandbox, 'production.mjs') }),
    build({ ...bundleOptions, entryPoints: ['examples/cloudflare-model-fixture.ts'], outfile: path.join(sandbox, 'model.mjs') }),
  ]);
  const stringBinding = (name, value) => `(name = "${name}", text = ${JSON.stringify(value)})`;
  const config = (bundle, apiKey, channelAccessToken = '', driveRefreshToken = '') => `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "worker", worker = (
      modules = [(name = "worker.mjs", esModule = embed "${bundle}")],
      compatibilityDate = ${JSON.stringify(wrangler.compatibility_date)},
      compatibilityFlags = ${JSON.stringify(wrangler.compatibility_flags)},
      bindings = [(name = "LINE_INBOX", durableObjectNamespace = "${binding.class_name}"),
        ${stringBinding('LINE_DESTINATION', synthetic.destination)}, ${stringBinding('LINE_PROVIDER_ID', synthetic.provider)},
        ${stringBinding('LINE_CHANNEL_SECRET', synthetic.secret)}, ${stringBinding('LINE_ACTORS', JSON.stringify({
          [synthetic.user]: 'fixture-actor', [synthetic.otherUser]: 'fixture-other-actor',
        }))}, ${stringBinding('OPENAI_MODEL', 'gpt-6-luna')},
        ${stringBinding('OPENAI_API_KEY', apiKey)},
        ${stringBinding('LINE_CHANNEL_ACCESS_TOKEN', channelAccessToken)},
        ${stringBinding('GOOGLE_DRIVE_ACCESS_TOKEN', driveRefreshToken ? 'fixture-never-use-static' : '')},
        ${stringBinding('GOOGLE_OAUTH_CLIENT_ID', 'fixture-drive-client')},
        ${stringBinding('GOOGLE_OAUTH_CLIENT_SECRET', 'fixture-drive-client-secret')},
        ${stringBinding('GOOGLE_DRIVE_REFRESH_TOKEN', driveRefreshToken)},
        ${stringBinding('LINE_CASE_DRIVE_FOLDER_ID', driveRefreshToken ? 'fixture-folder-registration' : '')}],
      durableObjectNamespaces = [(className = "${binding.class_name}", uniqueKey = "line-worker-verify", enableSql = true)],
      durableObjectStorage = (localDisk = "state"), globalOutbound = "model-fixture",
    )),
    (name = "state", disk = (path = ".", writable = true)),
    (name = "model-fixture", worker = (
      modules = [(name = "model.mjs", esModule = embed "model.mjs")],
      compatibilityDate = "2026-04-30",
    )),
    (name = "internet", network = (allow = [], deny = ["0.0.0.0/0", "::/0"])),
  ],
  sockets = [(name = "test", address = "127.0.0.1:0", http = (), service = "worker")],
);`;
  await Promise.all([
    writeFile(path.join(sandbox, 'test.capnp'), config('bundle.mjs', 'fixture-openai-key')),
    writeFile(path.join(sandbox, 'production.capnp'), config('production.mjs', '')),
    writeFile(path.join(sandbox, 'reply-api.capnp'), config('bundle.mjs', 'fixture-openai-key', 'fixture-line-access')),
    writeFile(path.join(sandbox, 'drive-api.capnp'), config('bundle.mjs', 'fixture-openai-key', 'fixture-line-access', 'fixture-drive-refresh')),
    writeFile(path.join(sandbox, 'drive-revoked.capnp'), config('bundle.mjs', 'fixture-openai-key', '', 'fixture-revoked-refresh')),
    writeFile(path.join(sandbox, 'attachment-api.capnp'), config('bundle.mjs', '', 'fixture-line-access', 'fixture-drive-refresh')),
  ]);
  await start('production.capnp', prodState);
  await checkStatus(fetch(runtime.origin + '/__verify-inbox'), 404);
  await checkStatus(fetch(runtime.origin + '/__verify-legacy-inbox', { method: 'POST' }), 404);
  await checkStatus(fetch(runtime.origin + '/__verify-source-version', { method: 'POST' }), 404);
  await checkStatus(fetch(runtime.origin + '/__verify-egress'), 404);
  await checkStatus(fixture('delivery'), 404);
  await checkStatus(fixture('delivery', { method: 'POST' }), 404);
  await checkStatus(fixture('drive-folder', { method: 'POST' }), 404);
  await checkStatus(fixture('expire-drive', { method: 'POST' }), 404);
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 404);
  await checkStatus(fixture('held-work', { method: 'POST' }), 404);
  await checkStatus(fixture('expire-delivery', { method: 'POST' }), 404);
  await checkStatus(fixture('expire-reply-token', { method: 'POST' }), 404);
  await checkStatus(fixture('expired-work', { method: 'POST' }), 404);
  await checkStatus(fixture('source-access', { method: 'DELETE' }), 404);
  await checkStatus(signed(packet(event('production-entry-only'))), 200);
  await sleep(3_000);
  assert.equal(modelRequests(), 0);
  await stop();
  console.log('PASS the Wrangler entrypoint accepts signed events and excludes test endpoints');

  await start();
  await checkStatus(fetch(runtime.origin + '/__verify-egress'), 403);
  await checkStatus(fetch(runtime.origin + '/test-state'), 404);
  await checkStatus(fetch(runtime.origin + '/events', { method: 'POST' }), 404);
  await checkStatus(fetch(runtime.origin + '/webhook'), 405);
  await checkStatus(signed('{', { signature: false }), 401);
  await checkStatus(signed(packet(event('duplicate-header')), { duplicate: true }), 401);
  await checkStatus(signed(packet(event('wrong-signature')), { secret: 'unrelated-synthetic-secret' }), 401);
  await checkStatus(signed('{'), 400);
  await checkStatus(signed(Buffer.of(255)), 400);
  await checkStatus(signed(JSON.stringify({ destination: 'other-bot', events: [] })), 403);
  const empty = packet();
  const exactly = empty.padEnd(65_536);
  await checkStatus(signed(exactly, { chunked: true }), 200);
  await checkStatus(signed(exactly + ' ', { chunked: true }), 413);
  await checkStatus(signed(packet({ ...event('group'), source: { type: 'group', groupId: 'unbound-group', userId: synthetic.user } },
    { ...event('unknown-user'), source: { type: 'user', userId: 'outside-list' } })), 200);
  assert.deepEqual(await probe(), { rows: [], drafts: [], proposals: 0, operations: [], archiveReceipts: [], alarm: null });
  console.log('PASS Web Crypto signature, raw byte limit, whitelist, and private routes');

  const original = event('original');
  const clicks = postback('click', 'case-action:v1:' + 'a'.repeat(32));
  await checkStatus(signed(packet(original, clicks)), 200);
  const initial = await probe();
  assert.ok(initial.alarm > Date.now());
  assert.deepEqual(initial.rows, [{ webhookEventId: 'original', completedAt: null }, { webhookEventId: 'click', completedAt: null }]);
  await checkStatus(signed(packet({ ...original, replyToken: 'another-token', deliveryContext: { isRedelivery: true } })), 200);
  await checkStatus(signed(packet(event('conflict-rollback'), event('click'))), 409);
  assert.deepEqual(await probe(), initial);
  console.log('PASS signed text and postback, deduplication, and atomic conflict rollback');

  const extra = Array.from({ length: 30 }, (_, i) => event(`batch-${i}`));
  await checkStatus(signed(packet(...extra)), 200);
  const queued = await probe();
  assert.equal(queued.alarm, initial.alarm);
  assert.equal(queued.rows.length, 32);
  await stop();
  assert.ok(Date.now() < queued.alarm, 'restart must occur before the first wake');
  await start();
  await waitForAlarms(2);
  const completed = await probe();
  assert.equal(completed.rows.length, 32);
  assert.ok(completed.rows.every(row => Number.isSafeInteger(row.completedAt)));
  assert.equal(completed.alarm, null);
  assert.equal(completed.drafts.length, 32);
  for (const message of [original, ...extra]) assert.equal(draft(completed, message.webhookEventId).kind, 'ask', runtime.diagnostics);
  assert.deepEqual(draft(completed, clicks.webhookEventId), { kind: 'unfinished' });
  await checkStatus(signed(packet(original, clicks, ...extra)), 200);
  assert.deepEqual(await probe(), completed);
  console.log('PASS Durable Object restarts, drains two alarm batches before the first request, and does not reprocess finished events');

  const requested = await submitAndDrain(event('read', '讀取 source-a'), event('archive', '歸檔 source-a 到 case-a'),
    event('stale-archive', '歸檔 source-a 到 case-a，稍後選案'));
  assert.deepEqual(draft(requested, 'read'), { kind: 'answer',
    source: { sourceId: 'source-a', caseId: 'case-a', version: 1, excerpt: '合成來源摘錄' } });
  const archive = draft(requested, 'archive');
  assert.equal(archive.kind, 'ask');
  assert.deepEqual(archive.archiveCandidate, { caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1 });
  const select = button(archive, '選擇此案件與來源');
  const staleSelect = button(draft(requested, 'stale-archive'), '選擇此案件與來源');
  assert.notEqual(staleSelect, select);
  assert.equal(requested.proposals, 0);
  assert.deepEqual(requested.operations, []);
  console.log('PASS signed source read and archive verification save an answer and a case selection draft');

  const selected = await submitAndDrain(postback('other-select', select, synthetic.otherUser), postback('select', select));
  assert.deepEqual(draft(selected, 'other-select'), { kind: 'unfinished' });
  const pending = draft(selected, 'select');
  assert.equal(pending.kind, 'pending');
  const { actorId, caseId, sourceId, sourceVersion, destination } = pending.proposal;
  assert.deepEqual({ actorId, caseId, sourceId, sourceVersion, destination },
    { actorId: 'fixture-actor', caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1, destination: 'fixture-folder-a' });
  const approve = button(pending, '批准歸檔');
  assert.notEqual(approve, select);
  assert.equal(selected.proposals, 1);
  assert.deepEqual(selected.operations, []);
  console.log('PASS the scoped selection creates one proposal and saves an approval draft');

  const approval = postback('approve', approve);
  const approved = await submitAndDrain(postback('other-approve', approve, synthetic.otherUser), approval,
    postback('approve-again', approve));
  assert.deepEqual(draft(approved, 'other-approve'), { kind: 'unfinished' });
  const recorded = draft(approved, 'approve');
  assert.equal(recorded.kind, 'recorded');
  assert.equal(recorded.operation.state, 'prepared');
  assert.deepEqual(draft(approved, 'approve-again'), recorded);
  assert.equal(approved.proposals, 1);
  assert.deepEqual(approved.operations, [recorded.operation]);
  await checkStatus(signed(packet({ ...approval, deliveryContext: { isRedelivery: true } })), 200);
  assert.deepEqual(await probe(), approved);
  console.log('PASS the scoped approval records one prepared operation across repeated clicks and webhook redelivery');

  await checkStatus(fetch(runtime.origin + '/__verify-source-version', { method: 'POST' }), 204);
  const stale = await submitAndDrain(postback('stale-select', staleSelect));
  assert.deepEqual(draft(stale, 'stale-select'), { kind: 'unfinished' });
  assert.equal(stale.proposals, 1);
  assert.deepEqual(stale.operations, approved.operations);
  console.log('PASS a selection for an outdated source version cannot create a proposal');
  await stop();

  await start('test.capnp', legacyState);
  const legacyPending = legacyText('legacy-pending');
  const legacyCompleted = legacyText('legacy-completed');
  const seeded = await fetch(runtime.origin + '/__verify-legacy-inbox', { method: 'POST',
    body: JSON.stringify([legacyPending, legacyCompleted]), signal: AbortSignal.timeout(5000) });
  assert.equal(seeded.status, 200);
  const { alarm } = await seeded.json();
  await stop();
  assert.ok(Date.now() < alarm, 'legacy fixture must restart before its stored alarm');
  await start('test.capnp', legacyState);
  await waitForAlarms(1);
  const legacy = await probe();
  assert.deepEqual(legacy.rows.map(row => row.webhookEventId), ['legacy-pending', 'legacy-completed']);
  assert.ok(Number.isSafeInteger(legacy.rows[0].completedAt) && legacy.rows[0].completedAt >= alarm);
  assert.equal(legacy.rows[1].completedAt, legacyCompleted.timestamp);
  assert.equal(legacy.drafts.length, 1);
  assert.equal(draft(legacy, legacyPending.webhookEventId).kind, 'ask');
  assert.equal(legacy.alarm, null);
  console.log('PASS a persisted alarm recovers a legacy pending event and preserves a legacy completed event');
  await stop();

  await start('test.capnp', prodState);
  await waitForAlarms(1, 35_000);
  const recovered = await probe();
  assert.equal(recovered.rows.length, 1);
  assert.equal(recovered.rows[0].webhookEventId, 'production-entry-only');
  assert.ok(Number.isSafeInteger(recovered.rows[0].completedAt));
  assert.equal(recovered.drafts.length, 1);
  assert.equal(draft(recovered, 'production-entry-only').kind, 'ask');
  assert.equal(recovered.alarm, null);
  assert.equal(modelRequests(), 1);
  console.log('PASS work deferred without a model resumes on its alarm when OpenAI is configured');

  const rateLimited = event('openai-rate-limit', '模擬模型供應商限流');
  const redirected = event('openai-redirect', '模擬模型供應商重新導向');
  const followup = event('openai-followup');
  const modelOutcome = await submitAndDrain(rateLimited, redirected, followup);
  assert.deepEqual(draft(modelOutcome, rateLimited.webhookEventId), { kind: 'unfinished' });
  assert.deepEqual(draft(modelOutcome, redirected.webhookEventId), { kind: 'unfinished' });
  assert.equal(draft(modelOutcome, followup.webhookEventId).kind, 'ask', runtime.diagnostics);
  assert.equal(modelRequests(), 4);
  assert.ok(!runtime.diagnostics.includes('provider-private-fixture'));
  assert.ok(!runtime.diagnostics.includes('TEST_OPENAI_REDIRECT_FOLLOWED'));
  console.log('PASS provider errors and redirects produce unfinished drafts without replaying or redirecting the request');
  await stop();

  await start('test.capnp', deliveryState);
  const answer = event('delivery-answer', '讀取 source-a');
  const archiveForDelivery = event('delivery-archive', '歸檔 source-a 到 case-a');
  const drafts = await submitAndDrain(answer, archiveForDelivery);
  assert.deepEqual(await deliveryProbe(), { deliveries: [], tokenCount: 0, sends: [] });
  const archiveDraft = draft(drafts, archiveForDelivery.webhookEventId);
  const selectForDelivery = button(archiveDraft, '選擇此案件與來源');
  const delivered = await drainDeliveries();
  const answerRecord = delivery(delivered, answer.webhookEventId, 'sent');
  const archiveRecord = delivery(delivered, archiveForDelivery.webhookEventId, 'sent');
  assert.notEqual(answerRecord.deliveryId, archiveRecord.deliveryId);
  assert.deepEqual(delivered.sends, [
    witnessedSend(answerRecord, { text: '合成來源摘錄\n來源 source-a 第 1 版' }),
    witnessedSend(archiveRecord, { text: archiveDraft.question, button: archiveDraft.button }),
  ]);
  await checkStatus(signed(packet({ ...answer, deliveryContext: { isRedelivery: true } }, archiveForDelivery)), 200);
  assert.deepEqual(await drainDeliveries(), delivered);
  console.log('PASS a real alarm delivers the authorized answer and selection button once with scoped recipient and receipt');

  await setTransport('disabled');
  const revoked = postback('delivery-revoked', selectForDelivery);
  const revokedDraft = await submitAndDrain(revoked);
  assert.equal(draft(revokedDraft, revoked.webhookEventId).kind, 'pending');
  await checkStatus(fixture('source-access', { method: 'DELETE' }), 204);
  const rejectedAccess = await drainDeliveries();
  delivery(rejectedAccess, revoked.webhookEventId, 'cancelled');
  assert.deepEqual(rejectedAccess.sends, delivered.sends);

  await setTransport('disabled');
  await checkStatus(fixture('source-access', { method: 'PUT' }), 204);
  const archiveForVersion = event('delivery-archive-version', '歸檔 source-a 到 case-a');
  const versionArchive = await submitAndDrain(archiveForVersion);
  const versionSelect = button(draft(versionArchive, archiveForVersion.webhookEventId), '選擇此案件與來源');
  const versionPostback = postback('delivery-version', versionSelect);
  const versionDraft = await submitAndDrain(versionPostback);
  assert.equal(draft(versionDraft, versionPostback.webhookEventId).kind, 'pending');
  await checkStatus(fixture('source-version', { method: 'POST' }), 204);
  const rejectedVersion = await drainDeliveries();
  delivery(rejectedVersion, versionPostback.webhookEventId, 'cancelled');
  delivery(rejectedVersion, archiveForVersion.webhookEventId, 'cancelled');
  assert.deepEqual(rejectedVersion.sends, delivered.sends);
  console.log('PASS saved pending approval drafts are cancelled without sending after source access revocation or version change');

  const unknown = event('delivery-unknown');
  await setTransport('disabled');
  await submitAndDrain(unknown);
  const ambiguous = await drainDeliveries('unknown');
  const unknownRecord = delivery(ambiguous, unknown.webhookEventId, 'unknown');
  assert.equal(ambiguous.sends.filter(send => send.deliveryId === unknownRecord.deliveryId).length, 1);
  await checkStatus(signed(packet({ ...unknown, deliveryContext: { isRedelivery: true } })), 200);
  assert.deepEqual(await drainDeliveries(), ambiguous);
  const failed = event('delivery-failed');
  await setTransport('disabled');
  await submitAndDrain(failed);
  const declined = await drainDeliveries('failed');
  const failedRecord = delivery(declined, failed.webhookEventId, 'failed');
  assert.equal(declined.sends.filter(send => send.deliveryId === failedRecord.deliveryId).length, 1);
  console.log('PASS transport ambiguity and explicit rejection have distinct records, and ambiguous work is never sent twice');

  await setTransport('disabled');
  const lostReceipt = event('delivery-lost-receipt');
  await submitAndDrain(lostReceipt);
  const next = settledAlarms() + 1;
  await setTransport('receipt-write-failure');
  await waitForAlarms(next, 5_000, settledAlarms);
  const uncertain = await deliveryProbe();
  const interruptedRecord = delivery(uncertain, lostReceipt.webhookEventId, 'sending');
  assert.equal(uncertain.sends.filter(send => send.deliveryId === interruptedRecord.deliveryId).length, 1);
  const expiry = await fixture('expire-delivery', { method: 'POST' });
  assert.equal(expiry.status, 200);
  const { alarm: recoveryAlarm, originalAlarm, sending } = await expiry.json();
  assert.ok(Number.isSafeInteger(originalAlarm) && originalAlarm > recoveryAlarm, 'the original production alarm must still be scheduled');
  assert.deepEqual(sending, [{ deliveryId: interruptedRecord.deliveryId, leaseUntil: originalAlarm }]);
  await stop();
  assert.ok(Date.now() < recoveryAlarm, 'restart must occur before the delivery recovery alarm');
  await start('test.capnp', deliveryState);
  await waitForAlarms(1);
  const recoveredDelivery = await deliveryProbe();
  assert.equal(delivery(recoveredDelivery, lostReceipt.webhookEventId, 'unknown').deliveryId, interruptedRecord.deliveryId);
  assert.deepEqual(recoveredDelivery.sends, uncertain.sends);
  console.log('PASS receipt write failure recovers on a persisted alarm after restart without resending');

  await setTransport('disabled');
  const deferred = event('expired-lease-without-model');
  const wake = completedAlarms() + 1;
  await checkStatus(signed(packet(deferred)), 200);
  await checkStatus(fixture('expired-work', { method: 'POST', body: JSON.stringify(deferred.webhookEventId) }), 204);
  await waitForAlarms(wake);
  const waiting = await probe();
  assert.deepEqual(waiting.rows.find(row => row.webhookEventId === deferred.webhookEventId),
    { webhookEventId: deferred.webhookEventId, completedAt: null });
  assert.ok(!waiting.drafts.some(row => row.webhookEventId === deferred.webhookEventId));
  const untilRetry = waiting.alarm - Date.now();
  assert.ok(untilRetry >= 25_000 && untilRetry <= 31_000, `expected a model-wait alarm about 30 seconds ahead, got ${untilRetry} ms`);
  console.log('PASS expired work waits on a future alarm when its model is unavailable');
  await stop();

  await start('reply-api.capnp', replyApiState);
  const apiRead = { ...event('api-read', '讀取 source-a'), replyToken: 'fixture-reply-read' };
  const apiArchive = { ...event('api-archive', '歸檔 source-a 到 case-a'), replyToken: 'fixture-reply-archive' };
  const apiExpired = { ...event('api-expired', '讀取 source-a'), replyToken: 'fixture-reply-expired' };
  const modelWake = completedAlarms() + 1;
  await checkStatus(signed(packet(apiRead, apiArchive, apiExpired)), 200);
  await waitForAlarms(modelWake);
  const apiDrafts = await probe();
  const apiSelection = draft(apiDrafts, 'api-archive');
  const apiSelect = button(apiSelection, '選擇此案件與來源');
  assert.equal((await deliveryProbe()).tokenCount, 3);
  await checkStatus(signed(packet({ ...apiRead, replyToken: 'fixture-reply-changed',
    deliveryContext: { isRedelivery: true } })), 200);

  await checkStatus(fixture('expire-reply-token', { method: 'POST', body: JSON.stringify('api-expired') }), 204);

  const apiResults = await drainDeliveries('line-api');
  const apiRequests = lineRequests();
  assert.deepEqual(apiRequests, [
    { replyToken: 'fixture-reply-read', messages: [{ type: 'text', text: '合成來源摘錄\n來源 source-a 第 1 版' }] },
    { replyToken: 'fixture-reply-archive', messages: [{ type: 'text', text: apiSelection.question,
      quickReply: { items: [{ type: 'action', action: apiSelection.button }] } }] },
  ]);
  assert.deepEqual(apiResults.deliveries.map(({ webhookEventId, state, receipt }) => ({ webhookEventId, state, receipt })), [
    { webhookEventId: 'api-read', state: 'sent', receipt: 'receipt-fixture-reply-read' },
    { webhookEventId: 'api-archive', state: 'sent', receipt: 'receipt-fixture-reply-archive' },
    { webhookEventId: 'api-expired', state: 'failed', receipt: null },
  ]);
  assert.equal(apiResults.tokenCount, 0);
  assert.deepEqual(apiResults.sends, []);
  const apiSelectedButton = apiRequests[1].messages[0].quickReply.items[0].action.data;
  assert.equal(apiSelectedButton, apiSelect);
  const apiChosen = { ...postback('api-select', apiSelectedButton), replyToken: 'fixture-reply-select' };
  const apiApproval = draft(await submitAndDrain(apiChosen), 'api-select');
  const apiApprove = button(apiApproval, '批准歸檔');
  const requestsAfterSelect = lineRequests();
  assert.equal(requestsAfterSelect.length, 3);
  const approvalRequest = requestsAfterSelect[2];
  assert.equal(approvalRequest.replyToken, 'fixture-reply-select');
  assert.equal(approvalRequest.messages[0].quickReply?.items[0].action.data, apiApprove);
  const selectionDelivery = (await deliveryProbe()).deliveries.find(row => row.webhookEventId === 'api-select');
  assert.equal(selectionDelivery?.state, 'sent');
  assert.equal(selectionDelivery.receipt, 'receipt-fixture-reply-select');
  console.log('PASS LINE reply API sends text and quick reply buttons, saves receipts, and skips expired tokens');

  const apiLimited = { ...event('api-limited'), replyToken: 'fixture-reply-limited' };
  const apiAmbiguous = { ...event('api-ambiguous'), replyToken: 'fixture-reply-ambiguous' };
  const apiMissing = { ...event('api-missing'), replyToken: undefined };
  const staleRedelivery = { ...event('api-stale-redelivery'), replyToken: 'fixture-reply-stale',
    timestamp: Date.now() - 21 * 60_000, deliveryContext: { isRedelivery: true } };
  await submitAndDrain(apiLimited, apiAmbiguous, apiMissing, staleRedelivery);
  const apiFailures = await deliveryProbe();
  delivery(apiFailures, 'api-limited', 'failed');
  delivery(apiFailures, 'api-ambiguous', 'unknown');
  delivery(apiFailures, 'api-missing', 'failed');
  delivery(apiFailures, 'api-stale-redelivery', 'failed');
  assert.equal(apiFailures.tokenCount, 0);
  const requestsOnError = lineRequests();
  assert.deepEqual(requestsOnError.slice(requestsAfterSelect.length).map(request => request.replyToken),
    ['fixture-reply-limited', 'fixture-reply-ambiguous']);

  await checkStatus(signed(packet({ ...apiAmbiguous, deliveryContext: { isRedelivery: true } })), 200);
  await drainDeliveries('line-api');
  assert.deepEqual(lineRequests(), requestsOnError);
  assert.deepEqual(await deliveryProbe(), apiFailures);
  assert.ok(!runtime.diagnostics.includes('fixture LINE error'));
  console.log('PASS LINE rejection and ambiguity are recorded, and redelivery never retries the provider');

  await setTransport('disabled');
  const apiRevoked = { ...event('api-revoked', '讀取 source-a'), replyToken: 'fixture-reply-revoked' };
  const revokeWake = completedAlarms() + 1;
  await checkStatus(signed(packet(apiRevoked)), 200);
  await waitForAlarms(revokeWake);
  assert.equal(draft(await probe(), 'api-revoked').kind, 'answer');
  assert.equal((await deliveryProbe()).tokenCount, 1);
  await checkStatus(fixture('source-access', { method: 'DELETE' }), 204);
  const revokedBeforeReply = await drainDeliveries('line-api');
  delivery(revokedBeforeReply, 'api-revoked', 'cancelled');
  assert.equal(revokedBeforeReply.tokenCount, 0);
  assert.deepEqual(lineRequests(), requestsOnError);
  console.log('PASS revoked source access cancels LINE reply and consumes its token without contacting LINE');
  await stop();

  await start('test.capnp', driveState);
  const legacyApprove = await selectArchive('legacy-drive');
  const legacyApproved = await submitAndDrain(postback('legacy-drive-approved', legacyApprove));
  const operationKey = draft(legacyApproved, 'legacy-drive-approved').operation.operationKey;
  assert.deepEqual(legacyApproved.operations, [{ operationKey, state: 'prepared' }]);
  await stop();

  await start('drive-api.capnp', driveState);
  const crossed = await submitAndDrain({ ...postback('old-button-in-drive-mode', legacyApprove), replyToken: undefined });
  assert.deepEqual(draft(crossed, 'old-button-in-drive-mode'), { kind: 'unfinished' });
  assert.deepEqual(crossed.operations, legacyApproved.operations);
  assert.deepEqual(driveFolderReads(), []);
  await drainDeliveries('line-api');
  const driveApprove = await selectArchive('drive');
  assert.match(lineRequests().find(request => request.replyToken === 'fixture-reply-drive-select')?.messages[0].text,
    /將把此版本的來源摘錄存成 Google Drive 文字檔/);
  await submitAndDrain(drivePostback('drive-wrong-user', driveApprove, synthetic.otherUser));
  assert.deepEqual(driveFolderReads(), []);
  assert.deepEqual(driveUploads(), []);
  assert.deepEqual(driveRefreshes(), []);

  const driveClick = drivePostback('drive-approve', driveApprove);
  const driveFinished = await submitAndDrain(driveClick, drivePostback('drive-approve-again', driveApprove));
  assert.deepEqual(driveFinished.operations, [{ operationKey, state: 'succeeded' }], runtime.diagnostics);
  assert.deepEqual(driveFinished.archiveReceipts, [{ operationKey, receipt: 'receipt-fixture-folder-a' }]);
  assert.deepEqual(driveFolderReads(), ['fixture-folder-a']);
  assert.deepEqual(driveRefreshes(), [1]);
  assert.deepEqual(driveAuthorizations(), ['GET 1', 'POST 1']);
  assert.deepEqual(driveUploads(), [{
    excerpt: '合成來源摘錄',
    metadata: { name: '來源摘錄-source-a-v1.txt', description: '案件 case-a，來源 source-a 第 1 版摘錄',
      mimeType: 'text/plain', parents: ['fixture-folder-a'], appProperties: { operationKey } },
  }]);
  assert.equal(lineRequests().find(request => request.replyToken === 'fixture-reply-drive-approve')?.messages[0].text, '歸檔已完成。');
  await checkStatus(signed(packet({ ...driveClick, deliveryContext: { isRedelivery: true } })), 200);
  assert.equal(driveUploads().length, 1);
  console.log('PASS scoped Drive consent creates one approved excerpt, saves its receipt and reports completion in LINE');

  await setDriveFolder('shared');
  const sharedApprove = await selectArchive('shared');
  const shared = await submitAndDrain(drivePostback('drive-shared-approve', sharedApprove));
  const sharedKey = draft(shared, 'drive-shared-approve').operation.operationKey;
  assert.ok(shared.operations.some(op => op.operationKey === sharedKey && op.state === 'blocked'));
  assert.equal(driveFolderReads().at(-1), 'fixture-folder-shared');
  assert.equal(driveUploads().length, 1);
  assert.deepEqual(driveRefreshes(), [1, 2]);
  assert.equal(driveAuthorizations().at(-1), 'GET 2');

  await setDriveFolder('slow');
  const revokedApprove = await selectArchive('slow');
  const revokeArchiveWake = completedAlarms() + 1;
  const priorReads = driveFolderReads().length;
  await checkStatus(signed(packet(drivePostback('drive-revoked-approve', revokedApprove))), 200);
  await waitForAlarms(priorReads + 1, 10_000, () => driveFolderReads().length);
  await checkStatus(fixture('source-access', { method: 'DELETE' }), 204);
  await waitForAlarms(revokeArchiveWake);
  const revokedArchive = await probe();
  const revokedKey = draft(revokedArchive, 'drive-revoked-approve').operation.operationKey;
  assert.ok(revokedArchive.operations.some(op => op.operationKey === revokedKey && op.state === 'blocked'));
  assert.equal(driveUploads().length, 1);
  assert.deepEqual(driveRefreshes(), [1, 2, 3]);
  assert.deepEqual(driveAuthorizations().slice(-2), ['GET 2', 'GET 3']);
  await checkStatus(fixture('source-access', { method: 'PUT' }), 204);
  console.log('PASS Drive blocks a shared destination and rechecks source permission after the folder lookup');

  await setDriveFolder('ambiguous');
  const ambiguousApprove = await selectArchive('ambiguous');
  const ambiguousClick = drivePostback('drive-ambiguous-approve', ambiguousApprove);
  const uncertainArchive = await submitAndDrain(ambiguousClick);
  const uncertainKey = draft(uncertainArchive, ambiguousClick.webhookEventId).operation.operationKey;
  assert.ok(uncertainArchive.operations.some(op => op.operationKey === uncertainKey && op.state === 'unknown'));
  await checkStatus(signed(packet({ ...ambiguousClick, deliveryContext: { isRedelivery: true } })), 200);
  await submitAndDrain(drivePostback('drive-ambiguous-approve-again', ambiguousApprove));
  assert.equal(driveUploads().length, 2);
  assert.deepEqual(driveRefreshes(), [1, 2, 3]);
  assert.equal(driveAuthorizations().at(-1), 'POST 3');
  console.log('PASS ambiguous Drive responses are recorded once without another upload');

  await setDriveFolder('interrupted');
  const interruptedApprove = await selectArchive('interrupted');
  const crashWake = settledAlarms() + 1;
  await checkStatus(signed(packet(drivePostback('drive-interrupted-approve', interruptedApprove))), 200);
  await waitForAlarms(crashWake, 15_000, settledAlarms);
  const interrupted = await probe();
  const interruptedKey = draft(interrupted, 'drive-interrupted-approve').operation.operationKey;
  assert.ok(interrupted.operations.some(op => op.operationKey === interruptedKey && op.state === 'dispatching'));
  assert.equal(driveUploads().length, 3);
  assert.ok(Number.isSafeInteger(interrupted.alarm));
  await checkStatus(fixture('expire-drive', { method: 'POST' }), 204);
  await stop();
  await start('test.capnp', driveState);
  await waitForAlarms(1);
  const recoveredArchive = await probe();
  assert.ok(recoveredArchive.operations.some(op => op.operationKey === interruptedKey && op.state === 'unknown'));
  assert.deepEqual(recoveredArchive.archiveReceipts, driveFinished.archiveReceipts);
  assert.deepEqual(driveUploads(), []);
  console.log('PASS restarting without a Drive secret recovers an interrupted upload without writing again');
  await stop();

  await start('drive-revoked.capnp', revokedDriveState);
  const credentialApprove = await selectArchive('revoked');
  const refusedArchive = await submitAndDrain(postback('drive-refused-approve', credentialApprove));
  const refusedKey = draft(refusedArchive, 'drive-refused-approve').operation.operationKey;
  assert.ok(refusedArchive.operations.some(op => op.operationKey === refusedKey && op.state === 'blocked'));
  assert.match(runtime.diagnostics, /^TEST_DRIVE_REFRESH_REJECTED$/m);
  assert.doesNotMatch(runtime.diagnostics, /provider-private-drive-fixture/);
  assert.deepEqual(driveAuthorizations(), []);
  assert.deepEqual(driveUploads(), []);
  console.log('PASS OAuth renews expired and unauthorized tokens, reuses the renewed one, and blocks uploads after refresh revocation');
  await stop();

  await start('attachment-api.capnp', attachmentState);
  await drainDeliveries('line-api');
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 204);
  const originalFile = fileEvent('archive-file');
  const fileWake = completedAlarms() + 1;
  const heldPostback = { ...postback('held-postback', 'case-action:v1:' + '0'.repeat(32)), replyToken: undefined };
  await checkStatus(signed(packet(heldPostback, event('wait-for-model'), originalFile, fileEvent('missing-file'),
    fileEvent('oversized-file', 1024 * 1024 + 1))), 200);
  await checkStatus(fixture('held-work', { method: 'POST', body: JSON.stringify('held-postback') }), 204);
  await waitForAlarms(fileWake);
  const stagedFile = await probe();
  assert.equal(stagedFile.rows.find(row => row.webhookEventId === 'wait-for-model')?.completedAt, null);
  assert.equal(stagedFile.rows.find(row => row.webhookEventId === 'held-postback')?.completedAt, null);
  assert.deepEqual(lineFileReads(), ['message-archive-file', 'message-missing-file']);
  assert.equal(modelRequests(), 0);
  assert.deepEqual(stagedFile.operations, []);
  assert.deepEqual(driveRefreshes(), []);
  assert.deepEqual(draft(stagedFile, 'missing-file'), { kind: 'attachment-unavailable' });
  assert.deepEqual(draft(stagedFile, 'oversized-file'), { kind: 'attachment-unavailable' });
  const [choices] = lineMessagesFor('archive-file');
  assert.match(choices?.text, /合成附件\.pdf/);
  assert.doesNotMatch(choices.text, /選擇案件 \d|case-[ab]/);
  assert.equal(choices.quickReply, undefined);
  const choiceCards = pickCards('archive-file');
  assert.deepEqual(choiceCards.map(({ title, detail, action }) => [title, detail, action.label]), [
    ['合成案件甲', '案號 case-a', '選這案'], ['合成案件甲', '案號 case-b', '選這案'],
  ]);
  console.log('PASS a signed LINE file is staged before blocked model work and rendered as authorized case cards');
  await stop();

  await start('attachment-api.capnp', attachmentState);
  async function attachmentAction(...events) {
    const wake = completedAlarms() + 1;
    await checkStatus(signed(packet(...events)), 200);
    await waitForAlarms(wake);
    const result = await probe();
    for (const event of events) {
      assert.ok(Number.isSafeInteger(result.rows.find(row => row.webhookEventId === event.webhookEventId)?.completedAt));
    }
    return result;
  }
  const chooseFileCase = choiceCards[1].action.data;
  const selection = await attachmentAction(drivePostback('file-wrong-user', chooseFileCase, synthetic.otherUser),
    drivePostback('file-choose', chooseFileCase));
  assert.deepEqual(draft(selection, 'file-wrong-user'), { kind: 'unfinished' });
  const selectedFile = draft(selection, 'file-choose');
  assert.equal(selectedFile.proposal.caseId, 'case-b');
  assert.equal(selectedFile.proposal.sourceVersion, 1);
  assert.deepEqual(selection.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  assert.deepEqual(lineFileReads(), []);
  const approveFile = button(selectedFile, '批准歸檔');
  const approvalText = lineRequests().find(request => request.replyToken === 'fixture-reply-file-choose')?.messages[0].text;
  assert.match(approvalText, /原始 LINE 附件[\s\S]*合成附件\.pdf[\s\S]*case-b[\s\S]*fixture-folder-b/);

  const approvedFileEvent = drivePostback('file-approve', approveFile);
  const completedFile = await attachmentAction(approvedFileEvent, drivePostback('file-approve-again', approveFile));
  const fileOperationKey = draft(completedFile, 'file-approve').operation.operationKey;
  assert.deepEqual(completedFile.operations, [{ operationKey: fileOperationKey, state: 'succeeded' }]);
  assert.deepEqual(completedFile.archiveReceipts, [{ operationKey: fileOperationKey, receipt: 'receipt-fixture-folder-b' }]);
  assert.deepEqual(driveBinaryUploads(), [{ bytes, metadata: {
    name: '合成附件.pdf', description: `案件 case-b，來源 ${selectedFile.proposal.sourceId} 第 1 版原檔`,
    mimeType: 'application/octet-stream', parents: ['fixture-folder-b'],
    appProperties: { operationKey: fileOperationKey, sha256: createHash('sha256').update(Buffer.from(bytes)).digest('hex') },
  } }]);
  assert.deepEqual(driveUploads(), []);
  assert.equal(lineRequests().find(request => request.replyToken === 'fixture-reply-file-approve')?.messages[0].text, '歸檔已完成。');
  await checkStatus(signed(packet({ ...originalFile, deliveryContext: { isRedelivery: true } },
    { ...approvedFileEvent, deliveryContext: { isRedelivery: true } })), 200);
  assert.deepEqual(lineFileReads(), []);
  assert.equal(driveBinaryUploads().length, 1);
  console.log('PASS after restart, separate approval uploads the original bytes once to the selected private folder');

  const arrivesLate = fileEvent('late-file');
  await attachmentAction(unsendFile('unsend-before', arrivesLate), arrivesLate);
  assert.deepEqual(lineFileReads(), []);
  await setDriveFolder('slow');
  const withdrawnFile = fileEvent('withdrawn-file');
  await attachmentAction(withdrawnFile);
  assert.deepEqual(lineFileReads(), ['message-withdrawn-file']);
  const withdrawnChoice = pickCards('withdrawn-file')[0].action.data;
  const withdrawnSelected = await attachmentAction(drivePostback('withdrawn-choose', withdrawnChoice));
  const withdrawnApproval = button(draft(withdrawnSelected, 'withdrawn-choose'), '批准歸檔');
  const withdrawnClick = drivePostback('withdrawn-approve', withdrawnApproval);
  const withdrawnWake = completedAlarms() + 1;
  const beforeWithdrawal = driveFolderReads().length;
  await checkStatus(signed(packet(withdrawnClick)), 200);
  await waitForAlarms(beforeWithdrawal + 1, 10_000, () => driveFolderReads().length);
  await checkStatus(signed(packet(unsendFile('unsend-during-check', withdrawnFile))), 200);
  await waitForAlarms(withdrawnWake);
  const withdrawn = await probe();
  const withdrawnKey = draft(withdrawn, 'withdrawn-approve').operation.operationKey;
  assert.ok(withdrawn.operations.some(op => op.operationKey === withdrawnKey && op.state === 'blocked'));
  assert.equal(driveBinaryUploads().length, 1);
  console.log('PASS LINE unsend before intake and during Drive preflight prevents file upload');
  await stop();

  await start('drive-api.capnp', rejectionState);
  await drainDeliveries('line-api');
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 204);
  const lineMessage = id => lineMessagesFor(id)[0];
  const actionsIn = id => lineMessage(id)?.quickReply?.items.map(item => item.action);
  await attachmentAction(fileEvent('rejected-file'));
  const [badCase, oldOtherCase] = pickCards('rejected-file');
  const originalSelection = await attachmentAction(drivePostback('reject-select', badCase.action.data));
  const originalProposal = draft(originalSelection, 'reject-select').proposal;
  const card = actionsIn('reject-select');
  assert.deepEqual(card?.map(action => action.label), ['批准歸檔', '拒絕']);
  const [previousApproval, reject] = card;
  const olderText = { ...event('before-rejection', '這是拒絕前提的一般請求'), timestamp: 999 };
  const rejected = await attachmentAction(olderText, drivePostback('foreign-reject', reject.data, synthetic.otherUser),
    drivePostback('reject-file', reject.data), drivePostback('duplicate-reject', reject.data),
    drivePostback('stale-approval', previousApproval.data));
  assert.equal(draft(rejected, 'before-rejection').kind, 'ask');
  assert.deepEqual(draft(rejected, 'foreign-reject'), { kind: 'unfinished' });
  assert.equal(draft(rejected, 'reject-file').kind, 'rejection-prompt');
  assert.equal(draft(rejected, 'duplicate-reject').proposalId, draft(rejected, 'reject-file').proposalId);
  assert.deepEqual(draft(rejected, 'stale-approval'), { kind: 'unfinished' });
  assert.equal(lineMessage('reject-file')?.text, '已拒絕這張歸檔提案。請直接回覆原因。');
  assert.deepEqual(rejected.operations, []);

  const priorModelRequests = modelRequests();
  const vague = { ...event('vague-reason', '不對'), timestamp: 1001, replyToken: 'fixture-reply-vague-reason' };
  const otherReason = { ...event('foreign-reason', '不是這份'), timestamp: 1001, replyToken: 'fixture-reply-foreign-reason',
    source: { type: 'user', userId: synthetic.otherUser } };
  const vagueOutcome = await attachmentAction(otherReason, vague);
  assert.equal(draft(vagueOutcome, 'foreign-reason').kind, 'ask');
  assert.match(lineMessage('vague-reason')?.text, /已記錄.*需要改選案件.*補傳資料.*請直接補充/);
  await checkStatus(signed(packet({ ...vague, deliveryContext: { isRedelivery: true } })), 200);
  assert.equal(modelRequests(), priorModelRequests + 2);
  const explicit = { ...event('explicit-reason', '選錯案件了'), timestamp: 1002, replyToken: 'fixture-reply-explicit-reason' };
  const advised = await attachmentAction(explicit);
  assert.match(lineMessage('explicit-reason')?.text, /使用原附件.*重新選案.*另行批准/);
  const reselectionCards = pickCards('explicit-reason');
  assert.deepEqual(reselectionCards.map(({ detail, action }) => [detail, action.label]), [['案號 case-b', '選這案']]);
  assert.equal(modelRequests(), priorModelRequests + 3);
  assert.deepEqual(advised.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  const afterGuidance = await attachmentAction({ ...event('after-guidance'), timestamp: 1003 });
  assert.equal(draft(afterGuidance, 'after-guidance').kind, 'ask');

  const correctCase = reselectionCards[0].action.data;
  assert.notEqual(correctCase, oldOtherCase.action.data);
  const reselection = await attachmentAction(drivePostback('foreign-reselect', correctCase, synthetic.otherUser),
    drivePostback('old-other-case', oldOtherCase.action.data),
    drivePostback('corrected-select', correctCase), drivePostback('repeat-reselect', correctCase),
    drivePostback('repeat-stale-approval', previousApproval.data));
  assert.deepEqual(draft(reselection, 'foreign-reselect'), { kind: 'unfinished' });
  assert.deepEqual(draft(reselection, 'old-other-case'), { kind: 'unfinished' });
  assert.deepEqual(draft(reselection, 'repeat-stale-approval'), { kind: 'unfinished' });
  const correctedProposal = draft(reselection, 'corrected-select').proposal;
  assert.equal(correctedProposal.sourceId, originalProposal.sourceId);
  assert.equal(correctedProposal.sourceVersion, originalProposal.sourceVersion + 1);
  assert.notEqual(correctedProposal.proposalId, originalProposal.proposalId);
  assert.deepEqual(draft(reselection, 'repeat-reselect').proposal, correctedProposal);
  assert.match(lineMessage('corrected-select')?.text, /案件 case-b/);
  assert.deepEqual(reselection.operations, []);
  assert.deepEqual(lineFileReads(), ['message-rejected-file']);
  const replacementApproval = actionsIn('corrected-select')?.[0].data;
  assert.notEqual(replacementApproval, previousApproval.data);
  const corrected = await attachmentAction(drivePostback('corrected-approve', replacementApproval));
  assert.equal(corrected.operations.length, 1);
  assert.equal(corrected.operations[0].state, 'succeeded');
  assert.deepEqual(driveBinaryUploads().map(upload => [upload.bytes, upload.metadata.parents]), [[bytes, ['fixture-folder-b']]]);
  console.log('PASS LINE reselects the original file, blocks stale cards, and uploads once after separate approval');

  await checkStatus(fixture('attachment-cases', { method: 'POST', body: JSON.stringify('overflow') }), 204);
  const pagedFile = fileEvent('paged-file');
  await attachmentAction(pagedFile);
  const firstPage = pickCards('paged-file');
  assert.equal(firstPage.length, 11);
  assert.deepEqual([firstPage[2].title, firstPage[2].detail, firstPage[2].action.label], ['合成分頁案件 1', undefined, '選這案']);
  assert.equal(firstPage.at(-1).action.label, '更多案件');
  const paged = await attachmentAction(drivePostback('file-next-page', firstPage.at(-1).action.data));
  const secondPage = pickCards('file-next-page');
  assert.equal(lineMessagesFor('file-next-page')[1].contents.type, 'bubble');
  assert.equal(secondPage.length, 1);
  assert.match(secondPage[0].title, /…$/);
  assert.equal(secondPage[0].detail, '案號 case-m-9');
  assert.equal(secondPage[0].action.label, '選這案');
  const pagedSelection = await attachmentAction(drivePostback('file-paged-select', secondPage[0].action.data));
  assert.equal(draft(pagedSelection, 'file-paged-select').proposal.caseId, 'case-m-9');
  assert.deepEqual(pagedSelection.operations, paged.operations);
  assert.equal(driveBinaryUploads().length, 1);
  console.log('PASS card pagination preserves the case on each action, including long or repeated titles and separate approval');

  const noModelReject = actionsIn('file-paged-select')[1].data;
  await stop();
  await start('attachment-api.capnp', rejectionState);
  const noModel = await attachmentAction(drivePostback('no-model-reject', noModelReject),
    { ...event('no-model-reason', '不對'), replyToken: 'fixture-reply-no-model-reason' });
  assert.equal(draft(noModel, 'no-model-reason').kind, 'rejection-guidance');
  assert.match(lineMessage('no-model-reason')?.text, /已記錄拒絕原因.*請直接補充/);
  assert.equal(modelRequests(), 0);
  assert.deepEqual(noModel.operations, pagedSelection.operations);
  console.log('PASS an unprefixed rejection reason receives fallback guidance without a configured model');
  await stop();
  await start('drive-api.capnp', rejectionState);
  const restoredReason = { ...event('restored-reason', '選錯案件了'), timestamp: 1001, replyToken: 'fixture-reply-restored-reason' };
  await attachmentAction(restoredReason);
  const firstChoice = pickCards('restored-reason')[0].action.data;
  await checkStatus(signed(packet(unsendFile('withdraw-reselect-file', pagedFile))), 200);
  const unavailable = await attachmentAction(drivePostback('unavailable-reselect', firstChoice));
  assert.deepEqual(draft(unavailable, 'unavailable-reselect'), { kind: 'attachment-unavailable', reselection: true });
  assert.match(lineMessage('unavailable-reselect')?.text, /原附件已無法使用.*請重新傳送附件/);
  assert.deepEqual(unavailable.operations, pagedSelection.operations);
  assert.deepEqual(driveBinaryUploads(), []);
  console.log('PASS withdrawing the original attachment invalidates its reselection card and prompts a resend');
  await stop();

  await start('drive-api.capnp', replacementState);
  await drainDeliveries('line-api');
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 204);
  await attachmentAction(fileEvent('replacement-original'));
  const replacementCase = pickCards('replacement-original')[1];
  const initialReplacement = await attachmentAction(drivePostback('replacement-select', replacementCase.action.data));
  const initialProposal = draft(initialReplacement, 'replacement-select').proposal;
  const [initialApprove, initialReject] = actionsIn('replacement-select');
  const replacementReason = { ...event('replacement-reason', '附件缺頁，我會補傳完整版'),
    timestamp: Date.now(), replyToken: 'fixture-reply-replacement-reason' };
  await attachmentAction(drivePostback('replacement-reject', initialReject.data), replacementReason);
  assert.match(lineMessage('replacement-reason')?.text, /下一個有效附件會沿用案件 case-b.*另行批准/);
  await stop();

  await start('drive-api.capnp', replacementState);
  const rejectedReplacement = await attachmentAction(drivePostback('replacement-stale-approve', initialApprove.data),
    { ...fileEvent('replacement-delayed'), timestamp: replacementReason.timestamp - 1 },
    { ...fileEvent('replacement-foreign'), timestamp: Date.now(), source: { type: 'user', userId: synthetic.otherUser } },
    { ...fileEvent('replacement-missing'), timestamp: Date.now() });
  assert.equal(draft(rejectedReplacement, 'replacement-stale-approve').kind, 'unfinished');
  assert.equal(draft(rejectedReplacement, 'replacement-delayed').kind, 'attachment');
  assert.deepEqual(pickCards('replacement-foreign').map(card => card.title), ['其他帳號專用案']);
  assert.equal(draft(rejectedReplacement, 'replacement-missing').kind, 'attachment-unavailable');
  assert.deepEqual(driveBinaryUploads(), []);

  const newFile = fileEvent('replacement-new');
  newFile.timestamp = Date.now();
  newFile.message.fileName = '補傳完整版.pdf';
  const extraFile = { ...fileEvent('replacement-extra'), timestamp: newFile.timestamp + 1 };
  const both = await attachmentAction(newFile, extraFile);
  const updated = draft(both, 'replacement-new').proposal;
  assert.equal(updated.caseId, initialProposal.caseId);
  assert.notEqual(updated.proposalId, initialProposal.proposalId);
  assert.notEqual(updated.sourceId, initialProposal.sourceId);
  assert.equal(draft(both, 'replacement-extra').kind, 'attachment');
  assert.match(lineMessage('replacement-new')?.text, /待批准歸檔[\s\S]*補傳完整版\.pdf[\s\S]*案件 case-b/);
  assert.equal(lineMessagesFor('replacement-new').length, 1);
  assert.deepEqual(both.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  const [approveUpdate] = actionsIn('replacement-new');
  const receiveAgain = await attachmentAction({ ...newFile,
    webhookEventId: 'replacement-new-replay', replyToken: 'fixture-reply-replacement-new-replay' });
  assert.deepEqual(draft(receiveAgain, 'replacement-new-replay').proposal, updated);
  assert.equal(actionsIn('replacement-new-replay')[0].data, approveUpdate.data);
  assert.equal(lineFileReads().filter(id => id === 'message-replacement-new').length, 1);

  const acceptedUpdate = await attachmentAction(drivePostback('replacement-new-approve', approveUpdate.data),
    drivePostback('replacement-new-approve-again', approveUpdate.data));
  assert.equal(acceptedUpdate.operations.length, 1);
  assert.equal(acceptedUpdate.operations[0].state, 'succeeded');
  assert.deepEqual(driveBinaryUploads().map(upload => [upload.metadata.name, upload.metadata.parents, upload.bytes]), [
    ['補傳完整版.pdf', ['fixture-folder-b'], [0x25, 0x50, 0x44, 0x46, 0x00, 0xfe, 0x81, 0x0d, 0x0a]],
  ]);
  assert.equal(lineMessage('replacement-new-approve')?.text, '歸檔已完成。');
  console.log('PASS a replacement uses the original case and uploads only the updated attachment after separate approval');

  const extraCase = pickCards('replacement-extra')[0].action.data;
  await attachmentAction(drivePostback('replacement-disabled-select', extraCase));
  const [, rejectWithoutDrive] = actionsIn('replacement-disabled-select');
  await stop();
  await start('reply-api.capnp', replacementState);
  await attachmentAction(drivePostback('replacement-disabled-reject', rejectWithoutDrive.data),
    { ...event('replacement-disabled-reason', '附件缺頁，我會補傳完整版'),
      timestamp: Date.now(), replyToken: 'fixture-reply-replacement-disabled-reason' });
  assert.match(lineMessage('replacement-disabled-reason')?.text, /Google Drive 歸檔尚未啟用/);
  assert.deepEqual(driveBinaryUploads(), []);
  console.log('PASS a replacement prompt reports when Drive archiving is disabled');
  await stop();

  await start('attachment-api.capnp', closeState);
  await drainDeliveries('line-api');
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 204);
  await attachmentAction(fileEvent('close-original'));
  await attachmentAction(drivePostback('close-select', pickCards('close-original')[0].action.data));
  const [closeOldApprove, closeReject] = actionsIn('close-select');
  await attachmentAction(drivePostback('close-reject', closeReject.data));
  const closing = { ...event('close-reason', '不用歸檔了'), timestamp: Date.now(), replyToken: 'fixture-reply-close-reason' };
  const nextFile = { ...fileEvent('close-next'), timestamp: closing.timestamp + 1 };
  const closed = await attachmentAction(closing, nextFile);
  assert.equal(draft(closed, 'close-reason').kind, 'rejection-guidance');
  assert.equal(lineMessage('close-reason')?.text, '已記錄拒絕原因。這次歸檔已結束。');
  assert.equal(draft(closed, 'close-next').kind, 'attachment');
  assert.equal(pickCards('close-next').length, 2);
  assert.deepEqual(closed.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  assert.equal(modelRequests(), 0);
  await stop();

  await start('drive-api.capnp', closeState);
  const oldClick = await attachmentAction(drivePostback('close-stale-approve', closeOldApprove.data));
  assert.equal(draft(oldClick, 'close-stale-approve').kind, 'unfinished');
  await checkStatus(signed(packet({ ...closing, deliveryContext: { isRedelivery: true } })), 200);
  assert.deepEqual(oldClick.operations, []);
  const pickNext = await attachmentAction(drivePostback('close-select-next', draft(closed, 'close-next').choices[1].button.data));
  assert.equal(draft(pickNext, 'close-select-next').proposal.caseId, 'case-b');
  const [, rejectNext] = actionsIn('close-select-next');
  await attachmentAction(drivePostback('close-next-reject', rejectNext.data), {
    ...event('close-replacement-reason', '附件缺頁，我會補傳完整版'), timestamp: Date.now(),
    replyToken: 'fixture-reply-close-replacement-reason',
  });
  assert.match(lineMessage('close-replacement-reason')?.text, /有效附件會沿用案件 case-b/);
  const afterReplacement = { ...event('close-cancel-replacement', '不用歸檔了。'), timestamp: Date.now(),
    replyToken: 'fixture-reply-close-cancel-replacement' };
  const normal = await attachmentAction(afterReplacement,
    { ...fileEvent('close-after-replacement'), timestamp: afterReplacement.timestamp + 1 });
  assert.equal(lineMessage('close-cancel-replacement')?.text, '已記錄拒絕原因。這次歸檔已結束。');
  assert.equal(draft(normal, 'close-after-replacement').kind, 'attachment');
  assert.equal(pickCards('close-after-replacement').length, 2);
  assert.deepEqual(normal.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  assert.equal(modelRequests(), 1);
  console.log('PASS direct closure needs no model, blocks old approval, and sends later attachments to case selection');
  await stop();

  await start('attachment-api.capnp', registrationState);
  await drainDeliveries('line-api');
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 204);
  const registrationText = '//登記案號 民事 本機合成客戶 合成送件｜法院案號 115年度訴字第123號';
  const caseName = '民事・本機合成客戶・合成送件';
  const initialCommand = { ...event('registration-command', registrationText), replyToken: 'fixture-reply-registration-command' };
  const initialCase = await attachmentAction(initialCommand);
  const registered = draft(initialCase, 'registration-command');
  assert.equal(registered.kind, 'case-registered');
  assert.match(lineMessage('registration-command')?.text, /已登記案件 民事・本機合成客戶・合成送件[\s\S]*法院案號 115年度訴字第123號/);
  assert.deepEqual(initialCase.operations, []);
  assert.deepEqual(driveFolderReads(), []);
  await stop();

  await start('attachment-api.capnp', registrationState);
  const redelivery = { ...initialCommand, deliveryContext: { isRedelivery: true } };
  await checkStatus(signed(packet(redelivery)), 200);
  const lists = await attachmentAction(
    { ...event('registration-list', '//已登記案號'), replyToken: 'fixture-reply-registration-list' },
    { ...event('registration-foreign-list', '//已登記案號'), replyToken: 'fixture-reply-registration-foreign-list',
      source: { type: 'user', userId: synthetic.otherUser } },
  );
  assert.equal(draft(lists, 'registration-list').ids.filter(id => id === registered.caseId).length, 1);
  assert.match(lineMessage('registration-list')?.text, /內部案件 ID case-.+\n法院案號 115年度訴字第123號/);
  assert.equal(lineMessage('registration-list')?.text.split(caseName).length - 1, 1);
  assert.doesNotMatch(lineMessage('registration-list')?.text, /fixture-folder-registration/);
  assert.match(lineMessage('registration-foreign-list')?.text, /其他帳號專用案/);
  assert.doesNotMatch(lineMessage('registration-foreign-list')?.text, /本機合成客戶|115年度訴字/);

  const confirmation = await attachmentAction({
    ...event('registration-duplicate', registrationText), replyToken: 'fixture-reply-registration-duplicate',
  });
  assert.equal(draft(confirmation, 'registration-duplicate').kind, 'case-registration-confirm');
  const [registerAnother] = actionsIn('registration-duplicate');
  assert.equal(registerAnother.label, '確認另立一案');
  const rejectedDuplicate = await attachmentAction(drivePostback('registration-foreign-confirm', registerAnother.data, synthetic.otherUser));
  assert.equal(draft(rejectedDuplicate, 'registration-foreign-confirm').kind, 'unfinished');

  const registrationFile = fileEvent('registration-file');
  const foreignFile = { ...fileEvent('registration-foreign-file'), source: { type: 'user', userId: synthetic.otherUser } };
  await attachmentAction(registrationFile, foreignFile);
  assert.deepEqual(pickCards('registration-foreign-file').map(card => card.title), ['其他帳號專用案']);
  const matchingCases = pickCards('registration-file').filter(card => card.title === caseName);
  assert.equal(matchingCases.length, 1);
  const selectedRegistration = await attachmentAction(drivePostback('registration-file-select', matchingCases[0].action.data));
  const newProposal = draft(selectedRegistration, 'registration-file-select').proposal;
  assert.equal(newProposal.caseId, registered.caseId);
  assert.deepEqual(selectedRegistration.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  const [registrationApproval] = actionsIn('registration-file-select');
  const registrationArchived = await attachmentAction(drivePostback('registration-file-approve', registrationApproval.data),
    drivePostback('registration-file-repeat-approve', registrationApproval.data));
  assert.equal(registrationArchived.operations.length, 1);
  assert.equal(registrationArchived.operations[0].state, 'succeeded');
  assert.deepEqual(driveBinaryUploads().map(file => [file.metadata.parents, file.bytes]), [[['fixture-folder-registration'], bytes]]);
  assert.equal(modelRequests(), 0);
  console.log('PASS signed LINE registration deduplicates, stays private to its actor, and requires separate attachment approval');
  await stop();

  await start('attachment-api.capnp', groupState);
  await drainDeliveries('line-api');
  await checkStatus(fixture('attachment-cases', { method: 'POST' }), 204);
  await checkStatus(fixture('attachment-cases', { method: 'POST', body: JSON.stringify('overflow') }), 204);
  const group = (item, groupId = 'synthetic-group', userId = synthetic.user) => ({
    ...item, timestamp: Date.now(), source: { type: 'group', groupId, userId },
  });
  const groupText = (id, message, groupId, userId) => group({
    ...event(id, message), replyToken: 'fixture-reply-' + id,
  }, groupId, userId);
  const directText = (id, message, userId = synthetic.user) => ({
    ...event(id, message), source: { type: 'user', userId }, replyToken: 'fixture-reply-' + id,
  });
  const handoffPattern = /\/\/(?:綁定群組|群組附件) ([a-f0-9]{24})/;
  const groupPublic = id => {
    const messages = lineMessagesFor(id);
    assert.equal(messages.length, 1);
    const [message] = messages;
    assert.equal(message.type, 'text');
    assert.equal(message.quickReply, undefined);
    assert.doesNotMatch(message.text, /合成案件|合成附件\.pdf|case-[ab]|fixture-folder|Google Drive/);
    return message.text;
  };

  const unbound = group(fileEvent('group-unbound'), 'group-unbound');
  const unauthorised = group(fileEvent('group-nonlawyer'), 'synthetic-group', 'unverified-user');
  const noActor = group(fileEvent('group-missing-user'));
  delete noActor.source.userId;
  const privateCommandInGroup = groupText('group-ignored-list', '//已登記案號');
  await checkStatus(signed(packet(unauthorised, noActor, privateCommandInGroup)), 200);
  const startGroup = groupText('group-start-a', '//群組綁定');
  const startOther = groupText('group-start-other', '//群組綁定', 'synthetic-group', synthetic.otherUser);
  const starting = await attachmentAction(unbound, startGroup, startOther);
  assert.equal(draft(starting, 'group-unbound').kind, 'group-file-unavailable');
  assert.deepEqual(lineFileReads(), []);
  assert.ok(!starting.rows.some(row => ['group-nonlawyer', 'group-missing-user', 'group-ignored-list'].includes(row.webhookEventId)));
  const [, codeA] = groupPublic('group-start-a').match(handoffPattern);
  const [, codeOther] = groupPublic('group-start-other').match(handoffPattern);
  const preBind = await attachmentAction(
    directText('group-prepare-a', '//綁定群組 ' + codeA + ' case-a'),
    directText('group-prepare-stolen', '//綁定群組 ' + codeA + ' case-private', synthetic.otherUser),
    directText('group-prepare-forbidden', '//綁定群組 ' + codeOther + ' case-a', synthetic.otherUser),
  );
  assert.equal(draft(preBind, 'group-prepare-a').kind, 'group-binding-confirm');
  assert.equal(draft(preBind, 'group-prepare-stolen').kind, 'unfinished');
  assert.equal(draft(preBind, 'group-prepare-forbidden').kind, 'unfinished');
  assert.match(lineMessage('group-prepare-a')?.text, /合成案件甲.*case-a/);
  const [bindA] = actionsIn('group-prepare-a');
  await checkStatus(signed(packet(group(drivePostback('group-bind-in-public', bindA.data)))), 200);
  const untouched = await attachmentAction(group(fileEvent('group-before-confirm')));
  assert.ok(!untouched.rows.some(row => row.webhookEventId === 'group-bind-in-public'));
  assert.equal(draft(untouched, 'group-before-confirm').kind, 'group-file-unavailable');
  assert.deepEqual(lineFileReads(), []);
  const boundA = await attachmentAction(drivePostback('group-confirm-a', bindA.data),
    drivePostback('group-confirm-a-repeat', bindA.data),
    drivePostback('group-confirm-a-stolen', bindA.data, synthetic.otherUser));
  assert.equal(draft(boundA, 'group-confirm-a').kind, 'group-bound');
  assert.equal(draft(boundA, 'group-confirm-a-repeat').kind, 'group-bound');
  assert.equal(draft(boundA, 'group-confirm-a-stolen').kind, 'unfinished');
  assert.deepEqual(boundA.operations, []);

  await attachmentAction(groupText('group-start-b', '//群組綁定'));
  const [, codeB] = groupPublic('group-start-b').match(handoffPattern);
  await attachmentAction(directText('group-prepare-b', '//綁定群組 ' + codeB + ' case-b'));
  const [bindB] = actionsIn('group-prepare-b');
  await attachmentAction(drivePostback('group-confirm-b', bindB.data));
  await stop();

  await start('attachment-api.capnp', groupState);
  const fileInGroup = group(fileEvent('group-original'));
  const notInScope = group(fileEvent('group-other-scope'), 'another-group');
  const noGroupCaseAccess = group(fileEvent('group-other-lawyer'), 'synthetic-group', synthetic.otherUser);
  const staleGroupFile = { ...group(fileEvent('group-late')), timestamp: Date.now() - 16 * 60_000 };
  const stagedGroup = await attachmentAction(fileInGroup, notInScope, noGroupCaseAccess, staleGroupFile);
  assert.equal(draft(stagedGroup, 'group-original').kind, 'group-handoff');
  assert.equal(draft(stagedGroup, 'group-other-scope').kind, 'group-file-unavailable');
  assert.equal(draft(stagedGroup, 'group-other-lawyer').kind, 'group-file-unavailable');
  assert.equal(draft(stagedGroup, 'group-late').kind, 'group-file-unavailable');
  assert.deepEqual(lineFileReads(), ['message-group-original']);
  assert.deepEqual(stagedGroup.operations, []);
  const [, fileCode] = groupPublic('group-original').match(handoffPattern);
  const prompted = await attachmentAction(directText('group-take-file', '//群組附件 ' + fileCode),
    directText('group-steal-file', '//群組附件 ' + fileCode, synthetic.otherUser));
  assert.equal(draft(prompted, 'group-take-file').kind, 'attachment');
  assert.equal(draft(prompted, 'group-steal-file').kind, 'unfinished');
  assert.match(lineMessage('group-take-file')?.text, /請選擇這份群組附件要歸到哪個案件/);
  const groupChoices = pickCards('group-take-file');
  assert.deepEqual(groupChoices.map(card => card.detail), ['案號 case-a', '案號 case-b']);
  const groupSelection = await attachmentAction(drivePostback('group-file-select', groupChoices[1].action.data));
  assert.equal(draft(groupSelection, 'group-file-select').proposal.caseId, 'case-b');
  assert.deepEqual(groupSelection.operations, []);
  assert.deepEqual(driveBinaryUploads(), []);
  const [groupApproval] = actionsIn('group-file-select');
  await checkStatus(signed(packet(group(drivePostback('group-approve-in-public', groupApproval.data)))), 200);
  const foreignApproval = await attachmentAction(drivePostback('group-approval-stolen', groupApproval.data, synthetic.otherUser));
  assert.equal(draft(foreignApproval, 'group-approval-stolen').kind, 'unfinished');
  assert.ok(!foreignApproval.rows.some(row => row.webhookEventId === 'group-approve-in-public'));
  assert.deepEqual(foreignApproval.operations, []);
  const groupApproved = await attachmentAction(drivePostback('group-file-approved', groupApproval.data),
    drivePostback('group-file-approved-again', groupApproval.data));
  assert.equal(groupApproved.operations.length, 1);
  assert.equal(groupApproved.operations[0].state, 'succeeded');
  assert.deepEqual(driveBinaryUploads().map(file => [file.metadata.parents, file.bytes]), [[['fixture-folder-b'], bytes]]);
  assert.equal(lineMessage('group-file-approved')?.text, '歸檔已完成。');
  await checkStatus(signed(packet({ ...fileInGroup, deliveryContext: { isRedelivery: true } })), 200);
  assert.deepEqual(lineFileReads(), ['message-group-original']);

  const withdrawnGroup = group(fileEvent('group-withdrawn'));
  await attachmentAction(withdrawnGroup);
  const [, withdrawnCode] = groupPublic('group-withdrawn').match(handoffPattern);
  const otherGroupUnsend = group(unsendFile('group-withdraw-wrong-scope', withdrawnGroup), 'another-group');
  delete otherGroupUnsend.source.userId;
  await checkStatus(signed(packet(otherGroupUnsend)), 200);
  const stillAvailable = await attachmentAction(directText('group-withdrawn-check', '//群組附件 ' + withdrawnCode));
  assert.equal(draft(stillAvailable, 'group-withdrawn-check').kind, 'attachment');
  const unsentInGroup = group(unsendFile('group-withdraw', withdrawnGroup), 'synthetic-group');
  delete unsentInGroup.source.userId;
  await checkStatus(signed(packet(unsentInGroup)), 200);
  const removedGroup = await attachmentAction(directText('group-withdrawn-take', '//群組附件 ' + withdrawnCode));
  assert.equal(draft(removedGroup, 'group-withdrawn-take').kind, 'unfinished');
  assert.ok(!removedGroup.rows.some(row => row.webhookEventId === 'group-withdraw'));
  assert.equal(driveBinaryUploads().length, 1);
  assert.equal(modelRequests(), 0);
  console.log('PASS group handoffs expose no case records publicly, require binding permission, clarify multiple cases, and archive after separate approval');
} finally {
  await stop();
  const resolved = await realpath(sandbox);
  assert.equal(path.dirname(resolved), parent);
  assert.ok(path.basename(resolved).startsWith('line-worker-verify-'));
  await rm(resolved, { recursive: true, force: true });
}
