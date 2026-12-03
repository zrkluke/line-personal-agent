import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { MockLanguageModelV4 } from 'ai/test';
import { askStep, check, find, finishReply, read, script, textStep } from '../examples/synthetic.js';
import { assess } from '../src/agent.js';
import type { CaseService } from '../src/case-service.js';
import { caseId, Rejected, request, sourceId, type Archive } from '../src/domain.js';
import { click, propose, setup, startWorker, turn } from './helpers.js';

const selection = {
  intent: 'propose-archive', actorId: turn.actorId, eventId: 'human-choice', requestEventId: turn.eventId,
  revision: 1, caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1,
} as const;

async function conflict(service: CaseService) {
  const result = await assess(service, turn, script(read(), check('case-b')));
  assert.equal(result.kind, 'ask');
  assert.match(result.question, /source-a.*case-a.*case-b/);
  return result;
}

test('案件相符仍要選擇，重啟後只能採用原候選，選擇本身不會批准', async t => {
  const first = setup(t);
  first.db.exec("INSERT INTO source_access VALUES ('lawyer-a', 'source-extra')");
  const ask = await assess(first.service, turn, script(find(), read(), check()));
  assert.equal(ask.kind, 'ask');
  assert.deepEqual(ask.archiveCandidate, { caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1 });
  first.close();
  const { service, db } = first.connect();
  assert.deepEqual(await assess(service, turn, script()), { ...ask, trace: [] });
  assert.throws(() => service.selectArchive({ ...selection, eventId: 'different-source', sourceId: 'source-extra' }), /本次核對/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  const picked = service.selectArchive(selection);
  assert.equal(picked.kind, 'pending');
  assert.deepEqual(service.selectArchive(selection), picked);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  const approved = service.approve(click(picked.proposal));
  const completed = await service.dispatch(approved.operationKey, async () => ({ state: 'succeeded', receipt: 'fake-drive' }));
  assert.equal(completed.state, 'succeeded');
});

test('候選來源改版後隱藏候選，原選擇或自行更新版本都無法建立提案', async t => {
  const { service, db } = setup(t);
  const ask = await assess(service, turn, script(read(), check()));
  assert.equal(ask.kind, 'ask');
  assert.ok(ask.archiveCandidate);
  db.exec("UPDATE sources SET version=2 WHERE sourceId='source-a'");
  const replay = await assess(service, turn, script());
  assert.equal(replay.kind, 'ask');
  assert.equal(replay.archiveCandidate, undefined);
  assert.doesNotMatch(replay.question, /source-a|case-a/);
  assert.throws(() => service.selectArchive(selection), Rejected);
  assert.throws(() => service.selectArchive({ ...selection, eventId: 'changed-version', sourceVersion: 2 }), Rejected);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
});

test('重開資料庫恢復衝突補問，選錯案件後可用新事件更正，批准才會模擬歸檔', async t => {
  const first = setup(t);
  const ask = await conflict(first.service);
  assert.equal(ask.requestEventId, turn.eventId);
  assert.equal(ask.revision, 1);
  assert.equal(ask.expiresAt, first.clock.now + 900_000);
  first.close();
  first.clock.now += 1200;
  const second = first.connect();
  const replayModel = script();
  assert.deepEqual(await assess(second.service, turn, replayModel), { ...ask, trace: [] });
  const wrong = { ...selection, eventId: 'wrong', caseId: 'case-b' };
  assert.throws(() => second.service.selectArchive(wrong), Rejected);
  assert.throws(() => second.service.selectArchive({ ...selection, eventId: wrong.eventId }), /不同內容/);
  assert.deepEqual(await assess(second.service, turn, replayModel), { ...ask, trace: [] });
  assert.equal(second.db.prepare('SELECT caseId FROM sources WHERE sourceId=?').get(selection.sourceId)?.caseId, 'case-a');
  assert.equal(second.db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  const result = second.service.selectArchive(selection);
  assert.equal(result.kind, 'pending');
  assert.equal(result.proposal.destination, 'fake-folder-a');
  assert.equal(result.proposal.caseId, selection.caseId);
  assert.equal(result.proposal.sourceId, selection.sourceId);
  assert.equal(result.proposal.sourceVersion, selection.sourceVersion);
  assert.equal(second.db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
  second.close();
  const third = first.connect();
  assert.deepEqual(await assess(third.service, turn, replayModel), { ...result, trace: [] });
  assert.deepEqual(third.service.selectArchive(selection), result);
  for (const change of [{ eventId: 'replacement' }, { actorId: 'lawyer-b' }, { requestEventId: 'other-root' },
    { sourceId: 'source-extra' }, { caseId: 'case-b' }, { sourceVersion: 2 }]) {
    assert.throws(() => third.service.selectArchive({ ...selection, ...change }), Rejected);
  }
  const approved = third.service.approve(click(result.proposal));
  let calls = 0;
  const archive: Archive = async () => { calls++; return { state: 'succeeded', receipt: 'receipt-1' }; };
  const operation = await third.service.dispatch(approved.operationKey, archive);
  assert.equal(operation.state, 'succeeded');
  third.close();
  const fourth = first.connect();
  first.clock.now = result.proposal.expiresAt;
  assert.deepEqual(fourth.service.selectArchive(selection), { kind: 'recorded', operation });
  assert.deepEqual(await assess(fourth.service, turn, replayModel), { kind: 'recorded', operation, trace: [] });
  assert.deepEqual(fourth.service.approve(click(result.proposal)), operation);
  assert.deepEqual(await fourth.service.dispatch(approved.operationKey, archive), operation);
  assert.equal(calls, 1);
  assert.equal(replayModel.doGenerateCalls.length, 0);
  fourth.db.exec("DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'");
  assert.throws(() => fourth.service.selectArchive(selection), Rejected);
  assert.equal((await assess(fourth.service, turn, replayModel)).kind, 'unfinished');
});

test('選擇只接受完整明示意圖，另一操作者或未知請求不能答覆', async t => {
  const { service, db } = setup(t);
  await conflict(service);
  const { sourceVersion: _version, ...missingVersion } = selection;
  const invalid = [missingVersion, { ...selection, sourceVersion: '1' }, { ...selection, revision: 2 },
    { ...selection, intent: 'approve' }, { ...selection, trustedActor: 'lawyer-a' },
    { ...selection, actorId: 'lawyer-b' }, { ...selection, requestEventId: 'unknown' }];
  for (const [i, input] of invalid.entries()) {
    const eventId = 'denied-' + i;
    assert.throws(() => Reflect.apply(service.selectArchive, service, [{ ...input, eventId }]), Rejected);
    assert.throws(() => service.selectArchive({ ...selection, eventId }), Rejected);
  }
  const other = script();
  assert.equal((await assess(service, { ...turn, actorId: 'lawyer-b' }, other)).kind, 'unfinished');
  assert.equal(other.doGenerateCalls.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
});

test('過期時間不因補問重播而延長，必須發起新請求', async t => {
  const { service, clock } = setup(t);
  const ask = await conflict(service);
  const replay = script();
  clock.now = ask.expiresAt - 1;
  assert.deepEqual(await assess(service, turn, replay), { ...ask, trace: [] });
  clock.now++;
  assert.equal((await assess(service, turn, replay)).kind, 'unfinished');
  assert.throws(() => service.selectArchive(selection), /過期/);
  assert.equal(replay.doGenerateCalls.length, 0);
  assert.equal((await assess(service, { ...turn, eventId: 'fresh' }, script(askStep()))).kind, 'ask');
});

for (const [name, change] of Object.entries({
  '撤銷來源權限': "DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'",
  '撤銷來源所屬案件權限': "DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'",
  '來源停用': "UPDATE sources SET active=0 WHERE sourceId='source-a'",
  '來源改版': "UPDATE sources SET version=2 WHERE sourceId='source-a'",
  '來源移案': "UPDATE sources SET caseId='case-b',version=2 WHERE sourceId='source-a'",
  '撤銷原指定目標權限': "DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-b'",
})) {
  test(name + '後重播只顯示通用問題', async t => {
    const { service, db } = setup(t);
    await conflict(service);
    db.exec(change);
    const replay = script();
    const result = await assess(service, turn, replay);
    assert.equal(result.kind, 'ask');
    assert.doesNotMatch(result.question, /source-a|case-a|case-b/);
    assert.equal(replay.doGenerateCalls.length, 0);
    const chosenCase = name === '撤銷原指定目標權限' ? 'case-b' : selection.caseId;
    assert.throws(() => service.selectArchive({ ...selection, caseId: chosenCase }), Rejected);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  });
}

test('選擇遭拒後恢復來源權限，原事件仍被拒，新事件才可建立提案', async t => {
  const first = setup(t);
  await conflict(first.service);
  first.db.exec("UPDATE sources SET active=0 WHERE sourceId='source-a'");
  assert.throws(() => first.service.selectArchive(selection), Rejected);
  first.close();
  const { service, db } = first.connect();
  db.exec("UPDATE sources SET active=1 WHERE sourceId='source-a'");
  assert.throws(() => service.selectArchive(selection), Rejected);
  const chosen = { ...selection, eventId: 'new-choice' };
  const p = service.selectArchive(chosen);
  assert.equal(p.kind, 'pending');
  db.exec("UPDATE cases SET destination='new-folder' WHERE caseId='case-a'");
  assert.throws(() => service.selectArchive(chosen), Rejected);
  assert.throws(() => service.approve(click(p.proposal)), Rejected);
  db.exec("UPDATE cases SET destination='fake-folder-a' WHERE caseId='case-a'");
  assert.deepEqual(service.selectArchive(chosen), p);
});

test('提案寫入失敗會回滾選擇和事件，原事件能安全重試', async t => {
  const { service, db } = setup(t);
  const ask = await conflict(service);
  db.exec("CREATE TEMP TRIGGER fail_proposal BEFORE INSERT ON proposals BEGIN SELECT RAISE(ABORT,'disk failure'); END");
  assert.throws(() => service.selectArchive(selection), /disk failure/);
  assert.equal(db.prepare('SELECT 1 FROM events WHERE eventId=?').get(selection.eventId), undefined);
  assert.equal(db.prepare('SELECT selectionEventId FROM clarifications').get()?.selectionEventId, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
  assert.deepEqual(await assess(service, turn, script()), { ...ask, trace: [] });
  db.exec('DROP TRIGGER fail_proposal');
  assert.equal(service.selectArchive(selection).kind, 'pending');
});

test('衝突補問不能保存偽造、跨請求、失效或不可見的來源證明', t => {
  const { service, db } = setup(t);
  const root = request.parse(turn);
  assert.throws(() => Reflect.apply(service.saveAsk, service, [root, { kind: 'invalid-cause' }]));
  const observed = service.readSource(root, sourceId.parse('source-a'));
  const evidence = { kind: 'case-mismatch', observed, targetCaseId: caseId.parse('case-b') } as const;
  assert.throws(() => service.saveAsk(root, { ...evidence, observed: { ...observed } }), Rejected);
  assert.throws(() => service.saveAsk(request.parse({ ...turn, eventId: 'other' }), evidence), Rejected);
  assert.throws(() => service.saveAsk(root, { ...evidence, targetCaseId: caseId.parse('case-private') }), Rejected);
  db.exec("UPDATE sources SET version=2 WHERE sourceId='source-a'");
  assert.throws(() => service.saveAsk(root, evidence), Rejected);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
});

test('另一連線先保存補問時，模型核對後取回既有補問', async t => {
  const first = setup(t);
  const second = first.connect();
  const atCheck = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const steps = [read()];
  const model = new MockLanguageModelV4({ doGenerate: async () => {
    const next = steps.shift();
    if (next) return next;
    atCheck.resolve();
    await release.promise;
    return check();
  } });
  const running = assess(first.service, turn, model);
  await atCheck.promise;
  const ask = second.service.saveAsk(request.parse(turn), { kind: 'missing-context' });
  release.resolve();
  const result = await running;
  assert.deepEqual(result, { ...ask, trace: ['readSource', 'checkArchiveTarget'] });
  assert.equal(first.db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 0);
});

function textAfterFind(beforeReply: () => Promise<void>) {
  const steps = [find()];
  return new MockLanguageModelV4({ doGenerate: async () => {
    const next = steps.shift();
    if (next) return next;
    await beforeReply();
    return textStep('{"kind":"ask"}');
  } });
}

test('模型回純文字前，另一連線保存的補問仍會取回', async t => {
  const first = setup(t);
  const second = first.connect();
  const model = textAfterFind(async () => { await conflict(second.service); });
  const result = await assess(first.service, turn, model);
  const saved = second.service.begin(request.parse(turn));
  assert.equal(saved?.kind, 'ask');
  assert.deepEqual(result, { ...saved, trace: ['findCases'] });
  assert.equal(model.doGenerateCalls.length, 2);
});

for (const revoke of [false, true]) {
  test('模型回純文字時，另一連線保存的提案' + (revoke ? '仍須重驗權限' : '仍會取回'), async t => {
    const first = setup(t);
    const second = first.connect();
    const model = textAfterFind(async () => {
      await propose(second.service);
      if (revoke) second.db.exec("DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'");
    });
    const result = await assess(first.service, turn, model);
    if (revoke) {
      assert.deepEqual(result, { kind: 'unfinished', failureCode: 'rejected', reason: '來源無法使用', trace: ['findCases'] });
    } else {
      const saved = second.service.begin(request.parse(turn));
      assert.equal(saved?.kind, 'pending');
      assert.deepEqual(result, { ...saved, trace: ['findCases'] });
    }
    assert.equal(model.doGenerateCalls.length, 2);
  });
}

test('沒有已存結果時，模型回純文字仍拒絕補問', async t => {
  const { service, db } = setup(t);
  const model = script(find(), textStep('{"kind":"ask"}'), textStep('{"kind":"ask"}'), askStep());
  assert.deepEqual(await assess(service, turn, model), {
    kind: 'unfinished', failureCode: 'invalid-final-reply', reason: '無法完成這次查證', trace: ['findCases'],
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 0);
  assert.equal(model.doGenerateCalls.length, 3);
});

test('收尾工具回答前取回另一連線已保存的補問', async t => {
  const first = setup(t);
  const second = first.connect();
  const steps = [read(), textStep('來源包含收據。')];
  const model = new MockLanguageModelV4({ doGenerate: async () => {
    const next = steps.shift();
    if (next) return next;
    await conflict(second.service);
    return finishReply({ kind: 'answer', sourceId: 'source-a', version: 1 });
  } });
  const result = await assess(first.service, turn, model);
  const saved = second.service.begin(request.parse(turn));
  assert.equal(saved?.kind, 'ask');
  assert.deepEqual(result, { ...saved, trace: ['readSource', 'finishReply'] });
  assert.equal(model.doGenerateCalls.length, 3);
  assert.equal(first.db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 1);
});

test('提案先提交後，遲到的補問會取回原提案', async t => {
  const first = setup(t);
  const second = first.connect();
  const saved = await propose(first.service);
  assert.deepEqual(second.service.saveAsk(request.parse(turn), { kind: 'missing-context' }), { kind: 'pending', proposal: saved });
  assert.equal(first.db.prepare('SELECT COUNT(*) AS n FROM clarifications').get()?.n, 1);
});

test('既有資料庫加建補問表後仍可讀出原批准與收據', async t => {
  const first = setup(t);
  const p = await propose(first.service);
  const op = first.service.approve(click(p));
  const operation = await first.service.dispatch(op.operationKey, async () => ({ state: 'succeeded', receipt: 'existing' }));
  first.db.exec('DROP TABLE clarifications');
  first.close();
  const { service } = first.connect();
  assert.deepEqual(service.begin(request.parse(turn)), { kind: 'recorded', operation });
  const fresh = { ...turn, eventId: 'after-upgrade' };
  assert.equal((await assess(service, fresh, script(askStep()))).kind, 'ask');
});

async function race(t: TestContext, jobs: unknown[]) {
  const workers = await Promise.all(jobs.map(job => startWorker(t, job)));
  const replies = workers.map(({ child }) => once(child, 'message'));
  for (const { child } of workers) child.send('go');
  const results = await Promise.all(replies);
  for (const { exit } of workers) assert.equal((await exit)[0], 0);
  return results.map(([result]) => result);
}

test('兩個行程同時選擇不同來源，只採用一個事件', { timeout: 30_000 }, async t => {
  const { db, service, file } = setup(t);
  await conflict(service);
  db.exec("INSERT INTO source_access VALUES ('lawyer-a', 'source-extra')");
  const choices = [selection, { ...selection, eventId: 'choice-b', sourceId: 'source-extra' }];
  const results = await race(t, choices.map(choice => ({ kind: 'select', file, selection: choice })));
  assert.deepEqual(results.map(result => result.kind).sort(), ['pending', 'rejected']);
  for (const [i, choice] of choices.entries()) {
    if (results[i].kind === 'rejected') assert.throws(() => service.selectArchive(choice), Rejected);
    else assert.equal(service.selectArchive(choice).kind, 'pending');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()?.n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
});

test('兩個行程同時保存補問，最先提交的結果具有唯一效力', { timeout: 30_000 }, async t => {
  const { db, service, file } = setup(t);
  const [ask, checkedAsk] = await race(t, ['ask', 'checked-ask'].map(kind => ({ kind, file, turn })));
  const saved = service.begin(request.parse(turn));
  assert.deepEqual(saved, ask);
  assert.deepEqual(checkedAsk, saved);
  assert.equal(db.prepare('SELECT (SELECT COUNT(*) FROM proposals)+(SELECT COUNT(*) FROM clarifications) AS n').get()?.n, 1);
});
