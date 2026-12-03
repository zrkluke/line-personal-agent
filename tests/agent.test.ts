import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV4 } from 'ai/test';
import { assess } from '../src/agent.js';
import { archiveArgs, askStep, call, check, find, finishReply, read, script, step, suggest, textStep } from '../examples/synthetic.js';
import { Rejected, request, source, sourceId } from '../src/domain.js';
import { setup, turn } from './helpers.js';

function nextFindResult(model: ReturnType<typeof script>) {
  const message = model.doGenerateCalls[1]?.prompt.find(message => message.role === 'tool');
  const result = message?.content.find(part => part.type === 'tool-result');
  assert.equal(result?.toolName, 'findCases');
  assert.equal(result.output.type, 'json');
  return result.output.value;
}

test('核對歸檔案件前，模型拿不到提案工具', async t => {
  const { service } = setup(t);
  const model = script(read(), askStep());
  await assess(service, turn, model);
  for (const request of model.doGenerateCalls) {
    const offered = request.tools?.map(tool => tool.name) ?? [];
    assert.deepEqual(offered.filter(name => name === 'proposeArchive'), []);
  }
});

test('實際 SDK 帶入工具結果，但模型替同一客戶選第一案時只能補問', async t => {
  const { service, db } = setup(t);
  const model = script(find(), read(), check(), suggest());
  const result = await assess(service, { ...turn, prompt: '幫我確認範例客戶甲的 source-a 寫了什麼。' }, model);
  assert.equal(result.kind, 'ask');
  assert.deepEqual(result.archiveCandidate, { caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1 });
  assert.deepEqual(result.trace, ['findCases', 'readSource', 'checkArchiveTarget']);
  assert.equal(model.doGenerateCalls.length, 3);
  assert.ok(model.doGenerateCalls.every(call => !call.tools?.some(tool => tool.name === 'proposeArchive')));
  assert.deepEqual(nextFindResult(model), [
    { caseId: 'case-a', name: '範例客戶甲・文件案' }, { caseId: 'case-b', name: '範例客戶甲・契約案' },
  ]);
  assert.match(JSON.stringify(model.doGenerateCalls[2]?.prompt), /合成補件提及文件案的收據/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
});

test('SDK 可用完整 128 字元案件 ID 查詢，保留 ID 頭尾空白', async t => {
  const { service, db } = setup(t);
  const id = ' ' + 'a'.repeat(126) + ' ';
  db.prepare('INSERT INTO cases VALUES (?, ?, ?)').run(id, '完整編號測試', 'folder');
  db.prepare('INSERT INTO case_access VALUES (?, ?)').run(turn.actorId, id);
  const model = script(step(call('findCases', { query: id })), askStep());
  await assess(service, turn, model);
  assert.deepEqual(nextFindResult(model), [{ caseId: id, name: '完整編號測試' }]);
  const tooLong = script(step(call('findCases', { query: id + 'x' })), askStep());
  assert.equal((await assess(service, { ...turn, eventId: 'too-long' }, tooLong)).kind, 'unfinished');
});

test('同名案件可補問，同一回合已讀的來源可回答', async t => {
  const { service } = setup(t);
  const question = await assess(service, turn, script(find(), askStep()));
  assert.equal(question.kind, 'ask');
  const answered = await assess(service, { ...turn, eventId: 'answer' },
    script(read(), finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 })));
  assert.equal(answered.kind, 'answer');
  assert.equal(answered.source.excerpt, '合成補件提及文件案的收據。');
});

for (const [name, steps] of Object.entries({
  '未知工具': [step(call('archiveDirectly', archiveArgs))],
  '夾帶身分': [step(call('readSource', { sourceId: 'source-a', actorId: 'lawyer-b' })), suggest()],
  '夾帶目的地': [read(), step(call('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a', destination: 'elsewhere' }))],
  '其他案件': [read(), check('case-private')],
  '來源無存取權': [step(call('readSource', { sourceId: 'source-extra' }))],
  '來源所屬案件未授權': [step(call('readSource', { sourceId: 'source-private' }))],
  '未讀來源': [suggest()],
  '省略案件核對': [read(), suggest()],
  '同一步猜讀取結果': [step(call('readSource', { sourceId: 'source-a' }),
    call('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }))],
  '同一步核對及提案': [read(), step(call('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' }),
    call('proposeArchive', archiveArgs)), suggest()],
  '非數字回答版本': [read(), finishReply({ kind: 'answer', sourceId: 'source-a', version: '1' })],
  '捏造完成': [textStep('已歸檔完成。'), textStep('已歸檔完成。')],
  '猜回答來源': [finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 })],
})) {
  test(name + '不能建立提案或操作', async t => {
    const { service, db } = setup(t);
    const result = await assess(service, turn, script(...steps, askStep()));
    assert.equal(result.kind, 'unfinished');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  });
}

test('模型反覆查詢在五步停止', async t => {
  const { service } = setup(t);
  const model = script(...Array.from({ length: 8 }, find));
  const result = await assess(service, turn, model);
  assert.equal(result.kind, 'unfinished');
  assert.equal(model.doGenerateCalls.length, 5);
});

test('收尾步驟算在五步上限內，第五步核對成功仍會保存選案問題', async t => {
  const { service, db } = setup(t);
  const lateText = script(find(), find(), find(), find(), textStep('請選擇案件。'), askStep());
  assert.equal((await assess(service, turn, lateText)).kind, 'unfinished');
  assert.equal(lateText.doGenerateCalls.length, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);

  const lastSlot = script(find(), find(), find(), textStep('請選擇案件。'), askStep());
  const question = await assess(service, { ...turn, eventId: 'last-slot' }, lastSlot);
  assert.equal(question.kind, 'ask');
  assert.equal(lastSlot.doGenerateCalls.length, 5);

  const checked = script(find(), find(), find(), read(), check());
  const choice = await assess(service, { ...turn, eventId: 'candidate' }, checked);
  assert.equal(choice.kind, 'ask');
  assert.ok(choice.archiveCandidate);
  assert.equal(checked.doGenerateCalls.length, 5);
});

test('查證與收尾共用同一個十五秒時限，超時後停止且不保存', async t => {
  const { service, db } = setup(t);
  const deadline = new AbortController();
  const atFinish = Promise.withResolvers<void>();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const steps = [find(), textStep('請選擇案件。')];
  const model = new MockLanguageModelV4({ doGenerate: async ({ abortSignal }) => {
    const next = steps.shift();
    if (next) return next;
    assert.equal(abortSignal, deadline.signal);
    const interrupted = new Promise<never>((_, reject) => {
      abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
    });
    atFinish.resolve();
    return interrupted;
  } });
  const running = assess(service, turn, model);
  assert.equal(await Promise.race([atFinish.promise.then(() => 'formatting'), running.then(() => 'returned')]), 'formatting');
  deadline.abort(new DOMException('deadline', 'TimeoutError'));
  assert.equal((await running).kind, 'unfinished');
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[15_000]]);
  assert.equal(model.doGenerateCalls.length, 3);
  assert.ok(model.doGenerateCalls.every(call => call.abortSignal === deadline.signal));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
});

test('只有服務為本次請求讀取的來源物件可保存選案候選', t => {
  const { service, db } = setup(t);
  const original = request.parse(turn);
  const next = request.parse({ ...turn, eventId: 'other-request' });
  const observed = service.readSource(original, sourceId.parse('source-a'));
  const copy = source.parse(JSON.parse(JSON.stringify(observed)));
  assert.throws(() => service.saveAsk(original, { kind: 'selection-required', observed: copy }), Rejected);
  assert.throws(() => service.saveAsk(next, { kind: 'selection-required', observed }), Rejected);
  assert.equal(Reflect.set(observed, 'version', observed.version + 1), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  const fresh = service.readSource(next, observed.sourceId);
  const saved = service.saveAsk(next, { kind: 'selection-required', observed: fresh });
  assert.equal(saved.kind, 'ask');
  assert.equal(saved.requestEventId, next.eventId);
  assert.equal(saved.archiveCandidate?.sourceVersion, observed.version);
});

for (const [name, change] of Object.entries({
  '另一位操作者': { actorId: 'lawyer-b' },
  '不同訊息': { prompt: '另一則合成請求' },
})) {
  test('已綁定的事件拒絕' + name + '讀取與保存選案候選', async t => {
    const { service, db } = setup(t);
    const original = request.parse(turn);
    service.begin(original);
    const observed = service.readSource(original, sourceId.parse('source-a'));
    const other = request.parse({ ...turn, ...change });
    assert.throws(() => service.readSource(other, observed.sourceId), Rejected);
    assert.throws(() => service.saveAsk(other, { kind: 'selection-required', observed }), Rejected);
    const model = script(read(), check(), suggest());
    assert.equal((await assess(service, other, model)).kind, 'unfinished');
    assert.equal(model.doGenerateCalls.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    assert.equal(service.begin(original), undefined);
  });
}
