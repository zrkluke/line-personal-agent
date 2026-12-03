import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CaseService } from '../src/case-service.js';
import { assess } from '../src/agent.js';
import { check, find, read, script, seed } from './synthetic.js';

const folder = mkdtempSync(join(tmpdir(), 'synthetic-agent-'));
const file = join(folder, 'demo.sqlite');
let db = new DatabaseSync(file);
try {
  let service = new CaseService(db);
  seed(db);
  const turn = { actorId: 'lawyer-a', eventId: 'demo-request', prompt: '請整理合成附件 source-a 並提出歸檔建議。' };
  const ask = await assess(service, turn, script(find(), read(), check()));
  if (ask.kind !== 'ask' || !ask.archiveCandidate) throw new Error('未取得選案問題');
  process.stdout.write(`合成資料示範｜離線模型與模擬歸檔端\n工具呼叫：${ask.trace.join(' → ')}\n${ask.question}\n`);
  const result = service.selectArchive({ intent: 'propose-archive', actorId: turn.actorId, eventId: 'demo-choice',
    requestEventId: ask.requestEventId, revision: ask.revision, ...ask.archiveCandidate });
  if (result.kind !== 'pending') throw new Error('未取得待確認提案');
  process.stdout.write(`待確認：案件 ${result.proposal.caseId}，來源 ${result.proposal.sourceId} 第 ${result.proposal.sourceVersion} 版，目的地 ${result.proposal.destination}。\n`);
  db.close();
  db = new DatabaseSync(file);
  service = new CaseService(db);
  const restored = await assess(service, turn, script());
  if (restored.kind !== 'pending') throw new Error('無法恢復待確認提案');
  process.stdout.write('重新開啟 SQLite，已取回同一份待確認提案。\n');
  const { proposalId, revision } = restored.proposal;
  const prepared = service.approve({ actorId: turn.actorId, eventId: 'demo-click', proposalId, revision });
  const resultOp = await service.dispatch(prepared.operationKey, async () => ({
    state: 'succeeded', receipt: '合成歸檔收據 001',
  }));
  if (resultOp.state !== 'succeeded') throw new Error('模擬歸檔未成功');
  process.stdout.write(`批准後模擬歸檔成功：${resultOp.receipt}。\n`);
} finally {
  db.close();
  rmSync(folder, { recursive: true, force: true });
}
