import assert from 'node:assert/strict';
import test from 'node:test';
import { call, check, read, script, step, suggest, textStep } from '../examples/synthetic.js';
import { assess } from '../src/agent.js';
import { caseId, Rejected, request, sourceId } from '../src/domain.js';
import { setup, turn } from './helpers.js';

const ask = () => textStep('{"kind":"ask"}');
const target = (targetCaseId: string, sourceId = 'source-a') => call('checkArchiveTarget', { sourceId, targetCaseId });

for (const [label, checks] of Object.entries({
  '單次核對': [target('case-b')],
  '先一致後衝突': [target('case-a'), target('case-b')],
  '先衝突後一致': [target('case-b'), target('case-a')],
})) {
  test(label + '只讓模型補問，並指出需要確認的案件', async t => {
    const { service, db } = setup(t);
    const model = script(read(), step(...checks), ask());
    const result = await assess(service, turn, model);
    assert.equal(result.kind, 'ask');
    assert.match(result.question, /source-a.*case-a.*case-b/);
    assert.equal(result.trace.includes('proposeArchive'), false);
    assert.deepEqual(model.doGenerateCalls[2]?.tools ?? [], []);
    assert.deepEqual(model.doGenerateCalls[2]?.toolChoice, { type: 'none' });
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
  const result = await assess(service, turn, script(reads, checks, ask()));
  assert.equal(result.kind, 'ask');
  assert.match(result.question, /不同的歸檔資料/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
});

for (const [label, attempt] of Object.entries({
  '改核對其他案件': check('case-a'),
  '重新讀來源': step(call('readSource', { sourceId: 'source-extra' })),
  '偽造提案': suggest(),
  '回傳來源答案': textStep('{"kind":"answer","sourceId":"source-a","version":1}'),
  '回傳純文字': textStep('請問要歸檔到哪一案？'),
})) {
  test('衝突後' + label + '不能通過或新增提案', async t => {
    const { service, db } = setup(t);
    db.exec("INSERT INTO source_access VALUES ('lawyer-a', 'source-extra')");
    const result = await assess(service, turn, script(read(), check('case-b'), attempt, suggest(), ask()));
    assert.equal(result.kind, 'unfinished');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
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
