import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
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
const synthetic = { destination: 'test-bot', provider: 'test-provider', secret: 'local-test-secret', user: 'test-user' };
let runtime;

function event(id, text = '本機測試 📝') {
  return { webhookEventId: id, type: 'message', timestamp: 1000, mode: 'active',
    source: { type: 'user', userId: synthetic.user }, message: { type: 'text', id: `message-${id}`, text },
    deliveryContext: { isRedelivery: false }, replyToken: 'ignored-local-token' };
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

try {
  await Promise.all([mkdir(state), mkdir(prodState)]);
  const bundleOptions = { absWorkingDir: repo, bundle: true, format: 'esm', platform: 'browser', target: 'es2024' };
  await Promise.all([
    build({ ...bundleOptions, entryPoints: ['examples/cloudflare-test-worker.ts'], outfile: path.join(sandbox, 'bundle.mjs') }),
    build({ ...bundleOptions, entryPoints: [wrangler.main], outfile: path.join(sandbox, 'production.mjs') }),
  ]);
  const stringBinding = (name, value) => `(name = "${name}", text = ${JSON.stringify(value)})`;
  const config = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "worker", worker = (
      modules = [(name = "worker.mjs", esModule = embed "bundle.mjs")],
      compatibilityDate = ${JSON.stringify(wrangler.compatibility_date)},
      bindings = [(name = "LINE_INBOX", durableObjectNamespace = "${binding.class_name}"),
        ${stringBinding('LINE_DESTINATION', synthetic.destination)}, ${stringBinding('LINE_PROVIDER_ID', synthetic.provider)},
        ${stringBinding('LINE_CHANNEL_SECRET', synthetic.secret)}, ${stringBinding('LINE_ACTORS', JSON.stringify({ [synthetic.user]: 'fixture-actor' }))}],
      durableObjectNamespaces = [(className = "${binding.class_name}", uniqueKey = "line-worker-verify", enableSql = true)],
      durableObjectStorage = (localDisk = "state"), globalOutbound = "blocked",
    )),
    (name = "state", disk = (path = ".", writable = true)),
    (name = "blocked", worker = (
      serviceWorkerScript = "addEventListener('fetch', e => e.respondWith(new Response('egress blocked', {status: 403})))",
      compatibilityDate = "2026-04-30",
    )),
    (name = "internet", network = (allow = [], deny = ["0.0.0.0/0", "::/0"])),
  ],
  sockets = [(name = "test", address = "127.0.0.1:0", http = (), service = "worker")],
);`;
  await writeFile(path.join(sandbox, 'test.capnp'), config);
  await writeFile(path.join(sandbox, 'production.capnp'), config.replace('embed "bundle.mjs"', 'embed "production.mjs"'));
  await start('production.capnp', prodState);
  await checkStatus(fetch(runtime.origin + '/__verify-inbox'), 404);
  await checkStatus(fetch(runtime.origin + '/__verify-egress'), 404);
  await checkStatus(signed(packet(event('production-entry-only'))), 200);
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
  await checkStatus(signed(packet({ ...event('group'), source: { type: 'group', userId: synthetic.user } },
    { ...event('unknown-user'), source: { type: 'user', userId: 'outside-list' } })), 200);
  assert.deepEqual(await probe(), { rows: [], alarm: null });
  console.log('PASS Web Crypto signature, raw byte limit, whitelist, and private routes');

  const original = event('original');
  const clicks = { ...original, type: 'postback', webhookEventId: 'click', message: undefined,
    postback: { data: 'case-action:v1:' + 'a'.repeat(32) } };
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
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (runtime.diagnostics.match(/TEST_ALARM_COMPLETED/g)?.length ?? 0) < 2) await sleep(50);
  assert.ok((runtime.diagnostics.match(/TEST_ALARM_COMPLETED/g)?.length ?? 0) >= 2,
    `two alarms should complete after restart without probing the object: ${runtime.diagnostics}`);
  const completed = await probe();
  assert.equal(completed.rows.length, 32);
  assert.ok(completed.rows.every(row => Number.isSafeInteger(row.completedAt)));
  assert.equal(completed.alarm, null);
  await checkStatus(signed(packet(original, clicks, ...extra)), 200);
  assert.deepEqual(await probe(), completed);
  console.log('PASS Durable Object restarts, drains two alarm batches before the first request, and does not reprocess finished events');
} finally {
  await stop();
  const resolved = await realpath(sandbox);
  assert.equal(path.dirname(resolved), parent);
  assert.ok(path.basename(resolved).startsWith('line-worker-verify-'));
  await rm(resolved, { recursive: true, force: true });
}
