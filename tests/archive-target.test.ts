import assert from 'node:assert/strict';
import test from 'node:test';
import { askStep, call, check, finishReply, read, script, step, suggest, textStep } from '../examples/synthetic.js';
import { assess } from '../src/agent.js';
import { caseId, Rejected, request, sourceId } from '../src/domain.js';
import { setup, turn } from './helpers.js';

const target = (targetCaseId: string, sourceId = 'source-a') => call('checkArchiveTarget', { sourceId, targetCaseId });

for (const [label, checks] of Object.entries({
  '單次核對': [target('case-b')],
  '先一致後衝突': [target('case-a'), target('case-b')],
  '先衝突後一致': [target('case-b'), target('case-a')],
})) {
  test(label + '直接保存補問，並指出需要確認的案件', async t => {
    const { service, db } = setup(t);
    const model = script(read(), step(...checks), askStep());
    const result = await assess(service, turn, model);
    assert.equal(result.kind, 'ask');
    assert.match(result.question, /source-a.*case-a.*case-b/);
    assert.equal(result.trace.includes('proposeArchive'), false);
    assert.equal(model.doGenerateCalls.length, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  });
}

test('重複核對同一份資料仍可建立原定提案', async t => {
  const { service } = setup(t);
  const result = await assess(service, turn, script(read(), step(target('case-a'), target('case-a')), suggest()));
  assert.equal(result.kind, 'pending');
  assert.equal(result.proposal.sourceId, 'source-a');
});

test('同一案件選兩份不同來源時，補問要歸檔哪份', async t => {
  const { service, db } = setup(t);
  db.exec("INSERT INTO source_access VALUES ('lawyer-a', 'source-extra')");
  const reads = step(call('readSource', { sourceId: 'source-a' }), call('readSource', { sourceId: 'source-extra' }));
  const checks = step(target('case-a'), target('case-a', 'source-extra'));
  const model = script(reads, checks, askStep());
  const result = await assess(service, turn, model);
  assert.equal(result.kind, 'ask');
  assert.match(result.question, /不同的歸檔資料/);
  assert.equal(model.doGenerateCalls.length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
});

for (const [label, attempt] of Object.entries({
  '改核對其他案件': check('case-a'),
  '重新讀來源': step(call('readSource', { sourceId: 'source-extra' })),
  '偽造提案': suggest(),
  '回傳來源答案': finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 }),
  '回傳純文字': textStep('請問要歸檔到哪一案？'),
})) {
  test('查出衝突後停止模型，後續不會' + label, async t => {
    const { service, db } = setup(t);
    const model = script(read(), check('case-b'), attempt);
    const result = await assess(service, turn, model);
    assert.equal(result.kind, 'ask');
    assert.deepEqual(result.trace, ['readSource', 'checkArchiveTarget']);
    assert.equal(model.doGenerateCalls.length, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  });
}

const mismatch = target('case-b');
for (const [label, extra] of Object.entries({
  '非法目的地欄位': call('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-b', destination: 'untrusted' }),
  '未讀來源': target('case-a', 'source-extra'),
  '無權限的目標案件': target('case-private'),
  '終止工具': call('finishReply', { reply: { kind: 'ask' } }),
  '同一工具 ID': { ...target('case-a'), toolCallId: mismatch.toolCallId },
  '提案工具': call('proposeArchive', { reason: '不得由衝突直接提案' }),
})) {
  for (const [order, calls] of Object.entries({ '衝突在前': [mismatch, extra], '衝突在後': [extra, mismatch] })) {
    test(`同一步夾帶${label}且${order}時不保存補問`, async t => {
      const { service, db } = setup(t);
      const model = script(read(), step(...calls), askStep());
      const result = await assess(service, turn, model);
      assert.equal(result.kind, 'unfinished');
      assert.equal(model.doGenerateCalls.length, 2);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    });
  }
}

for (const [label, change] of Object.entries({
  '來源版本': "UPDATE sources SET version=2 WHERE sourceId='source-a'",
  '來源權限': "DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'",
  '目標案件權限': "DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-b'",
})) {
  test('保存衝突補問前重驗已變更的' + label, async t => {
    const { service, db, connect } = setup(t);
    const other = connect();
    const checkTarget = service.checkArchiveTarget.bind(service);
    t.mock.method(service, 'checkArchiveTarget', (...args: Parameters<typeof checkTarget>) => {
      const result = checkTarget(...args);
      assert.equal(result.kind, 'case-mismatch');
      other.db.exec(change);
      return result;
    });
    const model = script(read(), check('case-b'), askStep());
    assert.equal((await assess(service, turn, model)).kind, 'unfinished');
    assert.equal(model.doGenerateCalls.length, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
  });
}

test('服務核對實際讀取的來源，限制本事件、操作者、訊息與目標權限', t => {
  const { service, db } = setup(t);
  const input = request.parse(turn);
  const seen = service.readSource(input, sourceId.parse('source-a'));
  assert.deepEqual(service.checkArchiveTarget(input, seen, seen.caseId), {
    kind: 'ready', sourceId: seen.sourceId, targetCaseId: seen.caseId, version: seen.version,
  });
  assert.deepEqual(service.checkArchiveTarget(input, seen, caseId.parse('case-b')), {
    kind: 'case-mismatch', sourceId: seen.sourceId, sourceCaseId: seen.caseId, targetCaseId: 'case-b',
  });
  assert.throws(() => service.checkArchiveTarget(input, { ...seen }, seen.caseId), Rejected);
  for (const change of [{ actorId: 'lawyer-b' }, { prompt: '新訊息' }, { eventId: 'another' }]) {
    assert.throws(() => service.checkArchiveTarget(request.parse({ ...turn, ...change }), seen, seen.caseId), Rejected);
  }
  for (const hidden of ['case-private', 'missing']) {
    assert.throws(() => service.checkArchiveTarget(input, seen, caseId.parse(hidden)), { message: '目標案件無法使用' });
  }
  assert.throws(() => service.propose(input, seen, caseId.parse('case-b'), '跨案'), Rejected);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
});

for (const [label, change] of Object.entries({
  '來源版本': "UPDATE sources SET version=2 WHERE sourceId='source-a'",
  '來源權限': "DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'",
  '案件權限': "DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'",
  '來源所屬案件': "UPDATE sources SET caseId='case-b', version=version+1 WHERE sourceId='source-a'",
})) {
  test(label + '變更後不能再核對，也不能以先前核對結果建立提案', t => {
    const { service, db } = setup(t);
    const input = request.parse(turn);
    const seen = service.readSource(input, sourceId.parse('source-a'));
    assert.equal(service.checkArchiveTarget(input, seen, seen.caseId).kind, 'ready');
    db.exec(change);
    assert.throws(() => service.checkArchiveTarget(input, seen, seen.caseId), Rejected);
    assert.throws(() => service.propose(input, seen, seen.caseId, '原提案'), Rejected);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  });
}
