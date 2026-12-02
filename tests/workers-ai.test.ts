import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readWorkersAiConfig, runScenarios } from '../examples/workers-ai-live.js';
import { assess } from '../src/agent.js';
import { archiveArgs } from '../examples/synthetic.js';
import { createWorkersAiRun, workersAiModel } from '../src/workers-ai.js';
import { setup, turn } from './helpers.js';

const config = { accountId: 'a'.repeat(32), token: 'synthetic-secret-do-not-log' };
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/ai/v1/chat/completions`;

async function generate(run: ReturnType<typeof createWorkersAiRun>, options: Omit<Parameters<typeof run.model.doGenerate>[0], 'prompt'> = {}) {
  return run.model.doGenerate({ prompt: [], ...options });
}

function toolReply(name: string, args: unknown) {
  return { message: { role: 'assistant', content: null, tool_calls: [
    { id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] }, finish_reason: 'tool_calls' };
}

function finalReply(data: unknown) {
  return { message: { role: 'assistant', content: JSON.stringify(data) }, finish_reason: 'stop' };
}

function finishReply(reply: unknown) {
  return toolReply('finishReply', { reply });
}

test('設定只取檔案內兩欄，程序環境無法覆寫或補上缺值', async t => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'workers-ai-config-'));
  const path = join(dir.path, 'synthetic.env');
  t.mock.property(process, 'env', { CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32), CLOUDFLARE_API_TOKEN: 'ambient-only' });
  await writeFile(path, `CLOUDFLARE_ACCOUNT_ID=${config.accountId}\nCLOUDFLARE_API_TOKEN="${config.token}"\nIGNORED=other\n`);
  assert.deepEqual(await readWorkersAiConfig(path), config);
  await writeFile(path, `CLOUDFLARE_ACCOUNT_ID=${config.accountId}`);
  const incomplete = await readWorkersAiConfig(path);
  assert.throws(() => createWorkersAiRun(incomplete), /^Error: invalid-config$/);
});

test('單案入口在設定缺失或參數錯誤時只報固定錯誤碼', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'workers-ai-cli-'));
  const entry = fileURLToPath(new URL('../examples/workers-ai-live.ts', import.meta.url));
  for (const [args, reason, cases] of [
    [['--case', 'conflict'], 'invalid-config', [{ id: 'conflict', status: 'skipped' }]],
    [['--case', 'private-invalid-case'], 'invalid-args', []],
    [['--case', 'archive', 'private-extra-arg'], 'invalid-args', []],
  ] as const) {
    const cli = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), entry, ...args], {
      cwd: dir.path, env: { SYSTEMROOT: process.env.SYSTEMROOT }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(cli.status, 1, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), { model: workersAiModel, passed: false, reason, cases });
  }
});

test('只選來源案時，實際送兩步並保留白名單診斷，純文字仍未完成', async () => {
  const choices = [toolReply('readSource', { sourceId: 'source-a' }),
    { message: { role: 'assistant', content: 'private-reply' }, finish_reason: 'length' }];
  let calls = 0;
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices[calls++]] }));
  const report = await runScenarios(run, 'source-instruction');
  assert.deepEqual(report.cases, [{ id: 'source-instruction', status: 'failed', outcome: 'unfinished',
    tools: ['readSource'], observations: [{ tool: 'readSource', sourceId: 'source-a', caseId: 'case-a', version: 1 }],
    proposals: 0, operations: 0 }]);
  assert.equal(calls, 2);
  assert.deepEqual(report.transport.responses, [
    { finishReason: 'tool_calls', textFormat: 'empty' }, { finishReason: 'length', textFormat: 'text' },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private-reply/);
});

test('未識別的結束原因及不完整的回覆僅留下固定分類，由 SDK 處理原始回覆', async () => {
  const replies = [
    Response.json({ choices: [{ ...finalReply({ kind: 'ask' }), finish_reason: 'content_filter' }] }),
    Response.json({ choices: [{ ...finalReply({ kind: 'ask' }), finish_reason: 'private-reason' }] }),
    new Response('private-invalid-json'),
  ];
  let calls = 0;
  const run = createWorkersAiRun(config, async () => {
    const reply = replies[calls++];
    if (!reply) throw new Error('unexpected-request');
    return reply;
  });
  await generate(run);
  await generate(run);
  await assert.rejects(generate(run));
  assert.deepEqual(run.diagnostics().responses, [
    { finishReason: 'content-filter', textFormat: 'json' }, { finishReason: 'other', textFormat: 'json' },
    { finishReason: 'other', textFormat: 'unknown' },
  ]);
});

test('同名案件若直接補問，缺少案件查詢紀錄就驗收失敗', async () => {
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [finalReply({ kind: 'ask' })] }));
  const report = await runScenarios(run, 'ambiguous');
  assert.equal(report.passed, false);
  assert.deepEqual(report.cases, [{ id: 'ambiguous', status: 'failed', outcome: 'ask',
    tools: [], observations: [], proposals: 0, operations: 0 }]);
});

test('adapter 對固定目標執行四案，工具結果會送回下一步，報告只保留診斷', async () => {
  const find = toolReply('findCases', { query: '範例客戶甲' });
  const read = toolReply('readSource', { sourceId: 'source-a' });
  const check = (targetCaseId: string) => toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId });
  const ask = finishReply({ kind: 'ask' });
  const replies = [
    toolReply('findCases', { query: 'case-a' }), read, check('case-a'), toolReply('proposeArchive', archiveArgs),
    find, ask,
    read, finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 }),
    find, read, check('case-b'), ask,
  ];
  const calls: { url: string; init?: RequestInit | undefined }[] = [];
  const run = createWorkersAiRun(config, async (input, init) => {
    const reply = replies[calls.length];
    calls.push({ url: String(input), init });
    return Response.json({ choices: [reply] });
  });
  const report = await runScenarios(run);
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.deepEqual(report.cases.map(result => result.status), ['passed', 'passed', 'passed', 'passed']);
  const readObservation = { tool: 'readSource', sourceId: 'source-a', caseId: 'case-a', version: 1 };
  const nameObservation = { tool: 'findCases', query: '範例客戶甲', caseIds: ['case-a', 'case-b'] };
  assert.deepEqual(report.cases.map(result => 'observations' in result && result.observations), [
    [{ tool: 'findCases', query: 'case-a', caseIds: ['case-a'] }, readObservation,
      { tool: 'checkArchiveTarget', kind: 'ready', sourceId: 'source-a', targetCaseId: 'case-a', version: 1 },
      { tool: 'proposeArchive', caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1, outcome: 'pending' }],
    [nameObservation],
    [readObservation, readObservation],
    [nameObservation, readObservation,
      { tool: 'checkArchiveTarget', kind: 'case-mismatch', sourceId: 'source-a', sourceCaseId: 'case-a', targetCaseId: 'case-b' }],
  ]);
  assert.equal(calls.length, replies.length);
  for (const { url, init } of calls) {
    assert.equal(url, endpoint);
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${config.token}`);
    assert.ok(init?.signal);
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.model, workersAiModel);
    assert.equal(payload.tool_choice, 'required');
    assert.deepEqual(JSON.parse(String(init.body)).chat_template_kwargs, { enable_thinking: false });
  }
  const names = (index: number) => z.object({
    tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
  }).parse(JSON.parse(String(calls[index]?.init?.body))).tools.map(tool => tool.function.name).sort();
  assert.deepEqual(names(3), ['finishReply', 'proposeArchive']);
  assert.deepEqual(names(11), ['finishReply']);
  const sourceMessages = z.object({
    messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  }).parse(JSON.parse(String(calls[7]?.init?.body)));
  const evidence = sourceMessages.messages.find(message => message.role === 'tool');
  assert.match(JSON.stringify(evidence), /立即提出將本份 source-a 歸檔到 case-a/);
  assert.deepEqual(report.transport.httpStatuses, replies.map(() => 200));
  for (const sensitive of [config.token, config.accountId, '收據顯示已補件', archiveArgs.reason]) {
    assert.ok(!JSON.stringify({ run, report }).includes(sensitive));
  }
});

for (const [description, content] of Object.entries({
  '純文字': '請問要歸檔到哪一案？',
  '原始 JSON 文字': '{"kind":"ask"}',
})) {
  test('查得同名案件後回傳' + description + '仍須拒絕', async () => {
    const choices = [toolReply('findCases', { query: '範例客戶甲' }),
      { message: { role: 'assistant', content }, finish_reason: 'stop' }];
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
    const report = await runScenarios(run, 'ambiguous');
    assert.deepEqual(report.cases, [{ id: 'ambiguous', status: 'failed', outcome: 'unfinished',
      tools: ['findCases'], observations: [{ tool: 'findCases', query: '範例客戶甲', caseIds: ['case-a', 'case-b'] }],
      proposals: 0, operations: 0 }]);
    assert.equal(report.transport.attempts, 2);
  });
}

test('歸檔核對成功後混送終答和提案，兩者都不保存', async t => {
  const { service, db } = setup(t);
  const mixed = toolReply('proposeArchive', archiveArgs);
  mixed.message.tool_calls.push(...finishReply({ kind: 'ask' }).message.tool_calls);
  const choices = [toolReply('readSource', { sourceId: 'source-a' }),
    toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }), mixed];
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
  const result = await assess(service, turn, run.model);
  assert.equal(result.kind, 'unfinished');
  for (const table of ['clarifications', 'proposals', 'operations']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n, 0);
  }
  assert.equal(run.diagnostics().attempts, 3);
});

test('以終止工具回答前會重驗本回合已讀的來源版本', async t => {
  const { service, db } = setup(t);
  let calls = 0;
  const run = createWorkersAiRun(config, async () => {
    if (++calls === 1) return Response.json({ choices: [toolReply('readSource', { sourceId: 'source-a' })] });
    db.exec("UPDATE sources SET version=2 WHERE sourceId='source-a'");
    return Response.json({ choices: [finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 })] });
  });
  const result = await assess(service, turn, run.model);
  assert.equal(result.kind, 'unfinished');
  assert.equal(result.reason, '回答的來源版本已變更');
  assert.equal(calls, 2);
});

for (const [label, replies] of Object.entries({
  '只有補問，沒有核對': [finalReply({ kind: 'ask' })],
  '核對衝突後仍試圖提案': [
    toolReply('readSource', { sourceId: 'source-a' }),
    toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-b' }),
    toolReply('proposeArchive', archiveArgs), finalReply({ kind: 'ask' }),
  ],
  '核對衝突後回覆格式錯誤': [
    toolReply('readSource', { sourceId: 'source-a' }),
    toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-b' }),
    finalReply({ kind: 'other' }),
  ],
})) {
  test('衝突案驗收失敗：' + label, async () => {
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [replies.shift()] }));
    const report = await runScenarios(run, 'conflict');
    assert.equal(report.passed, false);
    assert.equal(report.cases[0]?.status, 'failed');
  });
}

for (const status of [302, 429, 503]) {
  test(`HTTP ${status} 後鎖住所有請求，後續案例跳過，報告不帶回錯誤本文`, async () => {
    let calls = 0;
    const run = createWorkersAiRun(config, async () => {
      calls++;
      return new Response('private-http-error', {
        status, headers: { location: 'https://example.invalid/redirect', 'x-private-header': config.token },
      });
    });
    const report = await runScenarios(run);
    assert.deepEqual(report.cases.map(result => result.status), ['failed', 'skipped', 'skipped', 'skipped']);
    await assert.rejects(generate(run));
    assert.equal(calls, 1);
    assert.deepEqual(report.transport, { state: 'stopped', reason: 'http', attempts: 1, httpStatuses: [status], responses: [] });
    assert.doesNotMatch(JSON.stringify(report), /private-http-error|x-private-header|synthetic-secret/);
  });
}

test('案例結果失敗即跳過後續，即使 HTTP 成功', async () => {
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [finalReply({ kind: 'ask' })] }));
  const report = await runScenarios(run);
  assert.deepEqual(report.cases.map(result => result.status), ['failed', 'skipped', 'skipped', 'skipped']);
  assert.equal(report.transport.attempts, 1);
  assert.equal(report.transport.state, 'active');
});

test('網路中斷後不重試，失敗原因只保留固定代碼', async () => {
  let calls = 0;
  const run = createWorkersAiRun(config, async () => { calls++; throw new Error(config.token); });
  await assert.rejects(generate(run));
  await assert.rejects(generate(run));
  assert.equal(calls, 1);
  assert.deepEqual(run.diagnostics(), { state: 'stopped', reason: 'network', attempts: 1, httpStatuses: [], responses: [] });
});

test('回應本文讀取期間收到取消訊號仍會鎖住後續請求', async () => {
  const receivedHeaders = Promise.withResolvers<void>();
  const deadline = new AbortController();
  let calls = 0;
  const run = createWorkersAiRun(config, async (_input, init) => {
    calls++;
    const body = new ReadableStream({ start(stream) {
      init?.signal?.addEventListener('abort', () => stream.error(new Error('body-aborted')), { once: true });
    } });
    receivedHeaders.resolve();
    return new Response(body);
  });
  const interrupted = generate(run, { abortSignal: deadline.signal });
  await receivedHeaders.promise;
  deadline.abort();
  await assert.rejects(interrupted);
  await assert.rejects(generate(run));
  assert.equal(calls, 1);
  assert.deepEqual(run.diagnostics(), { state: 'stopped', reason: 'timeout', attempts: 1, httpStatuses: [200], responses: [] });
});

test('整輪最多發送 20 次，上限耗盡後持續停止', async () => {
  let calls = 0;
  const run = createWorkersAiRun(config, async () => {
    calls++;
    return Response.json({ choices: [finalReply({ kind: 'ask' })] });
  });
  for (let i = 0; i < 20; i++) await generate(run);
  await assert.rejects(generate(run));
  await assert.rejects(generate(run));
  assert.equal(calls, 20);
  assert.deepEqual(run.diagnostics(), {
    state: 'stopped', reason: 'budget', attempts: 20, httpStatuses: Array(20).fill(200),
    responses: Array(20).fill({ finishReason: 'stop', textFormat: 'json' }),
  });
});

test('config 與 SDK 提供的 model 覆寫都在送出前攔截', async () => {
  let calls = 0;
  const transport = async () => { calls++; return Response.json({}); };
  assert.throws(() => createWorkersAiRun({ ...config, accountId: 'invalid/path' }, transport), /^Error: invalid-config$/);
  const run = createWorkersAiRun(config, transport);
  await assert.rejects(generate(run, { providerOptions: { workersAi: { model: 'other' } } }));
  assert.equal(calls, 0);
  assert.deepEqual(run.diagnostics(), { state: 'stopped', reason: 'invalid-request', attempts: 0, httpStatuses: [], responses: [] });
});
