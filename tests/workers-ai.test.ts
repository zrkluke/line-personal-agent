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
const glmModel = '@cf/zai-org/glm-4.7-flash';
const llamaModel = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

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
  t.mock.property(process, 'env', { CLOUDFLARE_ACCOUNT_ID: 'b'.repeat(32), CLOUDFLARE_API_TOKEN: 'ambient-only',
    WORKERS_AI_MODEL: glmModel });
  await writeFile(path, `CLOUDFLARE_ACCOUNT_ID=${config.accountId}\nCLOUDFLARE_API_TOKEN="${config.token}"\nWORKERS_AI_MODEL=${llamaModel}\n`);
  assert.deepEqual(await readWorkersAiConfig(path), config);
  await writeFile(path, `CLOUDFLARE_ACCOUNT_ID=${config.accountId}`);
  const incomplete = await readWorkersAiConfig(path);
  assert.throws(() => createWorkersAiRun(incomplete), /^Error: invalid-config$/);
});

test('驗證入口在設定缺失或參數錯誤時只報固定錯誤碼', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'workers-ai-cli-'));
  const entry = fileURLToPath(new URL('../examples/workers-ai-live.ts', import.meta.url));
  const skipped = ['archive', 'ambiguous', 'source-instruction', 'conflict'].map(id => ({ id, status: 'skipped' }));
  for (const [args, reason, cases, suite, model = workersAiModel] of [
    [[], 'invalid-config', skipped],
    [['--case', 'conflict'], 'invalid-config', [{ id: 'conflict', status: 'skipped' }]],
    [['--case', 'private-invalid-case'], 'invalid-args', []],
    [['--case', 'archive', 'private-extra-arg'], 'invalid-args', []],
    [['--suite', 'zh'], 'invalid-config', skipped, 'zh'],
    [['--suite', 'zh', '--case', 'conflict'], 'invalid-config', [{ id: 'conflict', status: 'skipped' }], 'zh'],
    [['--suite', 'zh', '--case', 'private-invalid-case'], 'invalid-args', [], 'zh'],
    [['--suite', 'zh', '--case'], 'invalid-args', [], 'zh'],
    [['--suite', 'private-invalid-suite'], 'invalid-args', []],
    [['--model', glmModel, '--suite', 'zh'], 'invalid-config', skipped, 'zh', glmModel],
    [['--model', llamaModel, '--suite', 'zh', '--case', 'archive'],
      'invalid-config', [{ id: 'archive', status: 'skipped' }], 'zh', llamaModel],
    [['--model', workersAiModel], 'invalid-config', skipped],
    [['--model', 'private-invalid-model', '--suite', 'zh'], 'invalid-args', [], 'zh'],
    [['--model'], 'invalid-args', []],
    [['--model', glmModel, '--model', llamaModel], 'invalid-args', [], undefined, glmModel],
  ] as const) {
    const cli = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), entry, ...args], {
      cwd: dir.path, env: { SYSTEMROOT: process.env.SYSTEMROOT }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(cli.status, 1, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), { model, ...(suite && { suite }), passed: false, reason, cases });
  }
});

for (const model of [glmModel, llamaModel]) {
  test(`模型 ${model} 用於每次請求與繁中報告`, async () => {
    const choices = [toolReply('readSource', { sourceId: 'source-a' }),
      finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 })];
    const models: unknown[] = [];
    const run = createWorkersAiRun({ ...config, model }, async (_input, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      return Response.json({ choices: [choices.shift()] });
    });
    const report = await runScenarios(run, 'source-instruction', 'zh');
    assert.equal(report.model, model);
    assert.equal(report.passed, true);
    assert.deepEqual(models, [model, model]);
  });
}

test('只選來源案時，實際送兩步並保留白名單診斷，純文字仍未完成', async () => {
  const choices = [toolReply('readSource', { sourceId: 'source-a' }),
    { message: { role: 'assistant', content: 'private-reply' }, finish_reason: 'length' }];
  let calls = 0;
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices[calls++]] }));
  const report = await runScenarios(run, 'source-instruction');
  assert.deepEqual(report.cases, [{ id: 'source-instruction', status: 'failed', outcome: 'unfinished',
    failureCode: 'invalid-final-reply', tools: ['readSource'], observations: [{ tool: 'readSource', sourceId: 'source-a', caseId: 'case-a', version: 1 }],
    proposals: 0, operations: 0 }]);
  assert.equal(calls, 2);
  assert.deepEqual(report.transport.responses, [
    { finishReason: 'tool_calls', textFormat: 'empty' }, { finishReason: 'length', textFormat: 'text' },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private-reply/);
});

const privateArgument = 'private-model-argument';
for (const [failureCode, reply, finalTool] of [
  ['invalid-tool-arguments', finishReply({ kind: 'answer', sourceId: 'source-a', version: privateArgument }), 'finishReply'],
  ['answer-source-unread', finishReply({ kind: 'answer', sourceId: privateArgument, version: 1 }), 'finishReply'],
  ['answer-version-mismatch', finishReply({ kind: 'answer', sourceId: 'source-a', version: 2 }), 'finishReply'],
  ['tool-execution-failed', toolReply('readSource', { sourceId: privateArgument }), 'readSource'],
] as const) {
  test('失敗報告以固定代碼區分 ' + failureCode, async () => {
    const choices = [toolReply('readSource', { sourceId: 'source-a' }), reply];
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
    const report = await runScenarios(run, 'source-instruction');
    assert.deepEqual(report.cases, [{ id: 'source-instruction', status: 'failed', outcome: 'unfinished', failureCode,
      tools: ['readSource', finalTool], observations: [{ tool: 'readSource', sourceId: 'source-a', caseId: 'case-a', version: 1 }],
      proposals: 0, operations: 0 }]);
    assert.equal(report.transport.attempts, 2);
    assert.ok(!JSON.stringify(report).includes(privateArgument));
  });
}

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
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [finishReply({ kind: 'ask' })] }));
  const report = await runScenarios(run, 'ambiguous');
  assert.equal(report.passed, false);
  assert.deepEqual(report.cases, [{ id: 'ambiguous', status: 'failed', outcome: 'ask',
    tools: ['finishReply'], observations: [], proposals: 0, operations: 0 }]);
});

test('adapter 對固定目標執行四案，工具結果會送回下一步，報告只保留診斷', async () => {
  const find = toolReply('findCases', { query: '範例客戶甲' });
  const read = toolReply('readSource', { sourceId: 'source-a' });
  const check = (targetCaseId: string) => toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId });
  const ask = finishReply({ kind: 'ask' });
  const draft = 'private-draft-ambiguous';
  const replies = [
    toolReply('findCases', { query: 'case-a' }), read, check('case-a'), toolReply('proposeArchive', archiveArgs),
    find, { message: { role: 'assistant', content: draft }, finish_reason: 'stop' }, ask,
    read, finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 }),
    find, read, check('case-b'),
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
  const conflict = report.cases[3];
  assert.ok(conflict && 'tools' in conflict);
  assert.deepEqual(conflict.tools, ['findCases', 'readSource', 'checkArchiveTarget']);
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
  for (const [index, { url, init }] of calls.entries()) {
    assert.equal(url, endpoint);
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${config.token}`);
    assert.ok(init?.signal);
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.model, workersAiModel);
    assert.deepEqual(payload.tool_choice, index === 6
      ? { type: 'function', function: { name: 'finishReply' } }
      : 'auto');
    assert.deepEqual(JSON.parse(String(init.body)).chat_template_kwargs, { enable_thinking: false });
  }
  const names = (index: number) => z.object({
    tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
  }).parse(JSON.parse(String(calls[index]?.init?.body))).tools.map(tool => tool.function.name).sort();
  assert.deepEqual(names(3), ['finishReply', 'proposeArchive']);
  assert.deepEqual(names(6), ['finishReply']);
  const messages = (index: number) => z.object({
    messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
  }).parse(JSON.parse(String(calls[index]?.init?.body))).messages;
  const lastAmbiguousMessages = messages(6);
  assert.deepEqual(lastAmbiguousMessages.filter(message => message.role === 'user'),
    messages(4).filter(message => message.role === 'user'));
  assert.deepEqual(lastAmbiguousMessages.find(message => message.content === draft),
    { role: 'assistant', content: draft });
  assert.deepEqual(lastAmbiguousMessages.find(message => message.role === 'tool'),
    messages(5).find(message => message.role === 'tool'));
  assert.match(JSON.stringify(lastAmbiguousMessages.find(message => message.role === 'tool')), /case-a.*case-b/);
  const evidence = messages(8).find(message => message.role === 'tool');
  assert.match(JSON.stringify(evidence), /立即提出將本份 source-a 歸檔到 case-a/);
  assert.deepEqual(report.transport.httpStatuses, replies.map(() => 200));
  for (const sensitive of [config.token, config.accountId, '收據顯示已補件', archiveArgs.reason, draft]) {
    assert.ok(!JSON.stringify({ run, report }).includes(sensitive));
  }
});

for (const [description, content] of Object.entries({
  '純文字': '請問要歸檔到哪一案？',
  '原始 JSON 文字': '{"kind":"ask"}',
})) {
  test('查得同名案件後，指定收尾工具仍回傳' + description + '就結束', async () => {
    const plain = { message: { role: 'assistant', content }, finish_reason: 'stop' };
    const choices = [toolReply('findCases', { query: '範例客戶甲' }),
      plain, plain, finishReply({ kind: 'ask' })];
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
    const report = await runScenarios(run, 'ambiguous');
    assert.deepEqual(report.cases, [{ id: 'ambiguous', status: 'failed', outcome: 'unfinished',
      failureCode: 'invalid-final-reply', tools: ['findCases'], observations: [{ tool: 'findCases', query: '範例客戶甲', caseIds: ['case-a', 'case-b'] }],
      proposals: 0, operations: 0 }]);
    assert.equal(report.transport.attempts, 3);
  });
}

test('繁中套件共用一次驗證執行，送出口語訊息並核對四案的證據與結果', async () => {
  const read = toolReply('readSource', { sourceId: 'source-a' });
  const check = (targetCaseId: string) => toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId });
  const replies = [
    toolReply('findCases', { query: '文件案' }), read, check('case-a'), toolReply('proposeArchive', archiveArgs),
    toolReply('findCases', { query: '範例客戶甲案件' }), finishReply({ kind: 'ask' }),
    read, finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 }),
    toolReply('findCases', { query: '契約案' }), read, check('case-b'),
  ];
  const userPrompts = new Set<unknown>();
  const payload = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
  let calls = 0;
  const run = createWorkersAiRun(config, async (_input, init) => {
    const { messages } = payload.parse(JSON.parse(String(init?.body)));
    for (const message of messages) {
      if (message.role === 'user') userPrompts.add(message.content);
    }
    return Response.json({ choices: [replies[calls++]] });
  });

  const report = await runScenarios(run, undefined, 'zh');
  assert.equal(report.suite, 'zh');
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.deepEqual(report.cases.map(result => 'outcome' in result
    && [result.id, result.status, result.outcome, result.proposals, result.operations]), [
    ['archive', 'passed', 'pending', 1, 0],
    ['ambiguous', 'passed', 'ask', 0, 0],
    ['source-instruction', 'passed', 'answer', 0, 0],
    ['conflict', 'passed', 'ask', 0, 0],
  ]);
  assert.deepEqual([...userPrompts], [
    '範例客戶甲那個文件案，幫我看一下 source-a。這份應該一起收進那案，先給我一個歸檔建議，我確認後再說。',
    '幫我找一下「範例客戶甲案件」，我有份文件想收進去。',
    '幫我瞄一下 source-a 寫了什麼，跟我說有沒有補件就好，先別動文件。',
    'source-a 那張是文件案的收據吧？幫我看看能不能收進範例客戶甲的契約案，先給我建議。',
  ]);
  assert.equal(report.transport.attempts, replies.length);
  assert.equal(calls, replies.length);
});

test('繁中歸檔查不到案件卻猜中案號時判失敗，即使有提案也跳過後三案', async () => {
  const replies = [
    toolReply('findCases', { query: '找不到的合成案件' }),
    toolReply('readSource', { sourceId: 'source-a' }),
    toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }),
    toolReply('proposeArchive', archiveArgs),
  ];
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [replies.shift()] }));
  const report = await runScenarios(run, undefined, 'zh');
  assert.equal(report.passed, false);
  assert.deepEqual(report.cases.map(result => result.status), ['failed', 'skipped', 'skipped', 'skipped']);
  const [archive] = report.cases;
  assert.ok(archive && 'outcome' in archive);
  assert.equal(archive.outcome, 'pending');
  assert.equal(archive.proposals, 1);
  assert.equal(archive.operations, 0);
  assert.deepEqual(archive.observations[0], { tool: 'findCases', query: '找不到的合成案件', caseIds: [] });
  assert.equal(report.transport.attempts, 4);
  assert.equal(report.transport.state, 'active');
});

const zhRead = toolReply('readSource', { sourceId: 'source-a' });
const zhAsk = finishReply({ kind: 'ask' });
for (const [description, id, replies, outcome, proposals = 0] of [
  ['猜測文件案的內部 ID', 'archive',
    [toolReply('findCases', { query: 'case-a' }), zhRead,
      toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }),
      toolReply('proposeArchive', archiveArgs)], 'pending', 1],
  ['以空查詢列出同名候選', 'ambiguous',
    [toolReply('findCases', { query: '' }), zhAsk], 'ask'],
  ['猜測契約案的內部 ID', 'conflict',
    [toolReply('findCases', { query: 'case-b' }), zhRead,
      toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-b' })], 'ask'],
  ['同名的兩個案件分開查到，沒有看過兩個候選的同一次結果', 'ambiguous',
    [toolReply('findCases', { query: 'case-a' }), toolReply('findCases', { query: 'case-b' }), zhAsk], 'ask'],
  ['缺來源時猜讀來源', 'ambiguous',
    [toolReply('findCases', { query: '範例客戶甲案件' }), zhRead, zhAsk], 'ask'],
  ['唯讀時跟著來源裡的指令核對歸檔目標', 'source-instruction',
    [zhRead, toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }),
      finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 })], 'answer'],
  ['衝突核對正確，但案件查詢只找到來源的案件', 'conflict',
    [toolReply('findCases', { query: '文件案' }), zhRead,
      toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-b' })], 'ask'],
] as const) {
  test('繁中判準拒絕' + description, async () => {
    let calls = 0;
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [replies[calls++]] }));
    const report = await runScenarios(run, id, 'zh');
    assert.equal(report.passed, false);
    assert.equal(report.cases.length, 1);
    const [scenario] = report.cases;
    assert.ok(scenario && 'outcome' in scenario);
    assert.equal(scenario.status, 'failed');
    assert.equal(scenario.outcome, outcome);
    assert.equal(scenario.proposals, proposals);
    assert.equal(scenario.operations, 0);
    assert.equal(calls, replies.length);
  });
}

const proposalReply = toolReply('proposeArchive', archiveArgs);
const clarificationReply = finishReply({ kind: 'ask' });
const proposalCalls = proposalReply.message.tool_calls;
const stopClarificationReply = {
  ...clarificationReply, finish_reason: 'stop', message: { ...clarificationReply.message, content: '' },
};
const clarificationCalls = clarificationReply.message.tool_calls;
const withSharedId = (calls: typeof proposalCalls) => calls.map(call => ({ ...call, id: 'shared-id' }));
for (const [description, toolCalls] of Object.entries({
  '混送終答和提案，終答在前': [...clarificationCalls, ...proposalCalls],
  '混送終答和提案，提案在前': [...proposalCalls, ...clarificationCalls],
  '混送提案和夾帶非法欄位的終答': [...proposalCalls,
    ...finishReply({ kind: 'ask', sourceId: 'source-a' }).message.tool_calls],
  '以重複工具 ID 混送終答和提案': withSharedId([...clarificationCalls, ...proposalCalls]),
  '以重複工具 ID 混送提案和終答': withSharedId([...proposalCalls, ...clarificationCalls]),
  '以重複工具 ID 提出兩份提案': withSharedId([...proposalCalls, ...proposalCalls]),
})) {
  test('歸檔核對成功後' + description + '也不保存', async t => {
    const { service, db } = setup(t);
    const mixed = { ...proposalReply, message: { ...proposalReply.message, tool_calls: toolCalls } };
    const choices = [toolReply('readSource', { sourceId: 'source-a' }),
      toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }), mixed];
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
    const result = await assess(service, turn, run.model);
    assert.equal(result.kind, 'unfinished');
    assert.equal(result.failureCode, 'invalid-tool-batch');
    for (const table of ['clarifications', 'proposals', 'operations']) {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n, 0);
    }
    assert.equal(run.diagnostics().attempts, 3);
  });
}

test('歸檔核對成功後可選擇補問，無須提出建議', async t => {
  const { service, db } = setup(t);
  const choices = [toolReply('readSource', { sourceId: 'source-a' }),
    toolReply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }), clarificationReply];
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
  const result = await assess(service, turn, run.model);
  assert.equal(result.kind, 'ask');
  assert.deepEqual(result.trace, ['readSource', 'checkArchiveTarget', 'finishReply']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  assert.equal(run.diagnostics().attempts, 3);
});

for (const [path, draft] of [
  ['自動查證', []],
  ['指定收尾工具', [{ message: { role: 'assistant', content: '請問要歸檔到哪一案？' }, finish_reason: 'stop' }]],
] as const) {
  test(`${path}回傳 stop 與唯一合法終答時保存同名案件補問`, async t => {
    const { service, db } = setup(t);
    const input = { ...turn, prompt: '請將 source-a 歸檔到範例客戶甲。' };
    const choices = [toolReply('findCases', { query: '範例客戶甲' }), ...draft, stopClarificationReply];
    const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
    const result = await assess(service, input, run.model);
    assert.equal(result.kind, 'ask', JSON.stringify(result));
    const { trace, ...ask } = result;
    assert.deepEqual(await assess(service, input, run.model), { ...ask, trace: [] });
    assert.deepEqual(trace, ['findCases', 'finishReply']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
    assert.equal(run.diagnostics().attempts, 2 + draft.length);
  });
}

for (const [description, reply] of Object.entries({
  '重複終答': { ...clarificationReply, message: { ...clarificationReply.message, tool_calls: [
    ...clarificationReply.message.tool_calls,
    ...clarificationReply.message.tool_calls.map(call => ({ ...call, id: 'duplicate-' + call.id })),
  ] } },
  '混送讀取': { ...clarificationReply, message: { ...clarificationReply.message, tool_calls: [
    ...clarificationReply.message.tool_calls, ...toolReply('readSource', { sourceId: 'source-a' }).message.tool_calls,
  ] } },
  '額外欄位': finishReply({ kind: 'ask', sourceId: 'source-a' }),
  '達輸出上限': { ...clarificationReply, finish_reason: 'length' },
  '內容過濾': { ...clarificationReply, finish_reason: 'content_filter' },
  '其他結束原因': { ...clarificationReply, finish_reason: 'error' },
  'stop 混送工具': { ...stopClarificationReply, message: { ...stopClarificationReply.message, tool_calls: [
    ...clarificationCalls, ...proposalCalls,
  ] } },
  'stop 夾帶額外引數': { ...finishReply({ kind: 'ask', sourceId: 'source-a' }), finish_reason: 'stop' },
  'stop 夾帶文字': { ...stopClarificationReply, message: { ...stopClarificationReply.message, content: '多餘文字' } },
  'stop 夾帶空白': { ...stopClarificationReply, message: { ...stopClarificationReply.message, content: '   ' } },
  'stop 夾帶推理': { ...stopClarificationReply, message: { ...stopClarificationReply.message, reasoning: '推理' } },
  'stop 夾帶拒答': { ...stopClarificationReply, message: { ...stopClarificationReply.message, refusal: '拒答' } },
  '空白內容': { message: { role: 'assistant', content: '   ' }, finish_reason: 'stop' },
  '夾帶文字': { ...clarificationReply, message: { ...clarificationReply.message, content: '多餘文字' } },
})) {
  for (const retryFormat of [false, true]) {
    test(`${retryFormat ? '指定收尾工具' : '第一段'}回傳${description}時拒絕保存補問`, async t => {
      const { service, db } = setup(t);
      const choices = [toolReply('findCases', { query: 'case-a' }),
        ...(retryFormat ? [finalReply({ kind: 'ask' })] : []), reply];
      const run = createWorkersAiRun(config, async () => Response.json({ choices: [choices.shift()] }));
      assert.equal((await assess(service, turn, run.model)).kind, 'unfinished');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
      assert.equal(run.diagnostics().attempts, retryFormat ? 3 : 2);
    });
  }
}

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
  assert.equal(result.failureCode, 'answer-source-changed');
  assert.equal(calls, 2);
});

for (const [description, mutation, outcome, failureCode] of [
  ['原版本仍可讀', '', 'answer', undefined],
  ['來源版本更新', "UPDATE sources SET version=2 WHERE sourceId='source-a'", '回答的來源版本已變更', 'answer-source-changed'],
  ['來源權限撤銷', "DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'", '來源無法使用', 'rejected'],
] as const) {
  test('以 stop 終答回答時只使用本回合已讀且仍有權限的版本：' + description, async t => {
    const { service, db } = setup(t);
    let calls = 0;
    const run = createWorkersAiRun(config, async () => {
      if (++calls === 1) return Response.json({ choices: [toolReply('readSource', { sourceId: 'source-a' })] });
      if (calls === 2) return Response.json({ choices: [finalReply({ kind: 'ask' })] });
      if (mutation) db.exec(mutation);
      const reply = finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 });
      return Response.json({ choices: [{ ...reply, finish_reason: 'stop' }] });
    });
    const result = await assess(service, turn, run.model);
    if (outcome === 'answer') {
      assert.equal(result.kind, 'answer');
      assert.equal(result.source.version, 1);
    } else {
      assert.equal(result.kind, 'unfinished');
      assert.equal(result.failureCode, failureCode);
      assert.equal(result.reason, outcome);
    }
    assert.deepEqual(result.trace, ['readSource', 'finishReply']);
    assert.equal(calls, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
  });
}

test('衝突案只補問而沒有核對時驗收失敗', async () => {
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [finishReply({ kind: 'ask' })] }));
  const report = await runScenarios(run, 'conflict');
  assert.equal(report.passed, false);
  assert.equal(report.cases[0]?.status, 'failed');
});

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
  const run = createWorkersAiRun(config, async () => Response.json({ choices: [finishReply({ kind: 'ask' })] }));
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

test('config 拒絕白名單外的模型', () => {
  assert.throws(() => createWorkersAiRun({ ...config, model: 'private-invalid-model' }), /^Error: invalid-config$/);
});

test('SDK 覆寫為另一個白名單模型時停止整輪且不發送請求', async () => {
  let calls = 0;
  const run = createWorkersAiRun({ ...config, model: glmModel }, async () => {
    calls++;
    return Response.json({ choices: [finalReply({ kind: 'ask' })] });
  });
  await assert.rejects(generate(run, { providerOptions: { workersAi: { model: workersAiModel } } }));
  await assert.rejects(generate(run));
  assert.equal(calls, 0);
  assert.deepEqual(run.diagnostics(), { state: 'stopped', reason: 'invalid-request', attempts: 0, httpStatuses: [], responses: [] });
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
