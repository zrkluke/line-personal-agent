import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assess } from '../src/agent.js';
import { CaseService } from '../src/case-service.js';
import { Rejected, type Archive } from '../src/domain.js';
import { check, read, script, seed, textStep } from './synthetic.js';

const folder = mkdtempSync(join(tmpdir(), 'clarification-demo-'));
const file = join(folder, 'case.sqlite');
let db = new DatabaseSync(file);
function reopen() {
  db.close();
  db = new DatabaseSync(file);
  return new CaseService(db);
}
try {
  let service = new CaseService(db);
  seed(db);
  const turn = { actorId: 'lawyer-a', eventId: 'original-request', prompt: '請把 source-a 歸檔到 case-b。' };
  const first = await assess(service, turn, script(read(), check('case-b'), textStep('{"kind":"ask"}')));
  assert.equal(first.kind, 'ask');
  process.stdout.write(`本機示範使用合成資料，由呼叫端模擬已驗證的使用者。\n${first.question}\n`);

  service = reopen();
  const replayModel = script();
  const restored = await assess(service, turn, replayModel);
  assert.deepEqual(restored, { ...first, trace: [] });
  assert.equal(restored.kind, 'ask');
  process.stdout.write(`重開 SQLite 取回原補問，期限相同，模型呼叫 ${replayModel.doGenerateCalls.length} 次。\n`);
  const choice = {
    actorId: turn.actorId, intent: 'propose-archive', requestEventId: restored.requestEventId,
    revision: restored.revision, caseId: 'case-a', sourceId: 'source-a', sourceVersion: 1,
  } as const;
  assert.throws(() => service.selectArchive({ ...choice, caseId: 'case-b', eventId: 'wrong-choice' }), Rejected);
  assert.deepEqual(await assess(service, turn, replayModel), restored);
  process.stdout.write('選擇 case-b 被拒，原補問仍可回答。\n');
  const selected = service.selectArchive({ ...choice, eventId: 'confirmed-choice' });
  assert.equal(selected.kind, 'pending');
  service = reopen();
  const replay = await assess(service, turn, replayModel);
  assert.deepEqual(replay, { ...selected, trace: [] });
  assert.equal(replay.kind, 'pending');
  const p = replay.proposal;
  const operations = db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n;
  assert.equal(operations, 0);
  process.stdout.write(`重開後待批准：案件 ${p.caseId}，來源 ${p.sourceId} 第 ${p.sourceVersion} 版，目的地 ${p.destination}，操作數 ${operations}。\n`);

  const approval = { actorId: turn.actorId, eventId: 'approve-proposal', proposalId: p.proposalId, revision: p.revision };
  const op = service.approve(approval);
  let calls = 0;
  const fakeArchive: Archive = async () => { calls++; return { state: 'succeeded', receipt: '合成收據 001' }; };
  const sent = await service.dispatch(op.operationKey, fakeArchive);
  assert.equal(sent.state, 'succeeded');
  assert.deepEqual(service.approve(approval), sent);
  assert.deepEqual(await service.dispatch(op.operationKey, fakeArchive), sent);
  assert.equal(calls, 1);
  process.stdout.write(`獨立批准並派送，重送仍回「${sent.receipt}」，模擬歸檔共 ${calls} 次。\n`);
} finally {
  db.close();
  rmSync(folder, { recursive: true, force: true });
}
