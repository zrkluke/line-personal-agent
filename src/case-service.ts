import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { CaseLedger } from './case-ledger.js';
import { nodeCaseSql } from './node-case-sql.js';
import { archiveResult, proposal, Rejected, type Archive, type Operation, type OperationKey } from './domain.js';
import { schema } from './schema.js';

function processHasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH';
  }
}

export class CaseService extends CaseLedger {
  constructor(private readonly db: DatabaseSync, now = Date.now, assertCurrent?: () => void) {
    super(nodeCaseSql(db), now, assertCurrent);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.exec(schema);
  }

  private approvedSnapshot(key: OperationKey) {
    const candidates = this.db.prepare(`
      SELECT p.* FROM operation_approvals a JOIN proposals p USING(proposalId) WHERE a.operationKey=?
    `);
    for (const row of candidates.iterate(key)) {
      const snapshot = proposal.parse(row);
      try {
        this.validateSnapshot(snapshot);
        return snapshot;
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
      }
    }
  }

  async dispatch(key: OperationKey, archive: Archive): Promise<Operation> {
    const claim = this.transaction(() => {
      const existing = this.status(key);
      if (existing.state === 'dispatching' && processHasExited(existing.ownerPid)) {
        this.db.prepare(`UPDATE operations SET state='unknown',detail=? WHERE operationKey=? AND state='dispatching'`)
          .run('派送工作者已退出，等待核對外部結果', key);
        return;
      }
      if (existing.state !== 'prepared') return;
      const p = this.approvedSnapshot(key);
      if (!p) {
        this.db.prepare("UPDATE operations SET state='blocked',detail=? WHERE operationKey=? AND state='prepared'")
          .run('目前沒有有效的歸檔批准', key);
        return;
      }
      const claimed = this.db.prepare("UPDATE operations SET state='dispatching',ownerPid=? WHERE operationKey=? AND state='prepared'")
        .run(process.pid, key);
      if (claimed.changes === 1) return p;
    });
    if (!claim) return this.status(key);

    let result: z.infer<typeof archiveResult>;
    try {
      result = archiveResult.parse(await archive({
        operationKey: key, caseId: claim.caseId, sourceId: claim.sourceId,
        sourceVersion: claim.sourceVersion, destination: claim.destination,
      }));
    } catch {
      result = { state: 'unknown', detail: '未取得可確認的歸檔結果' };
    }
    const receipt = result.state === 'succeeded' ? result.receipt : null;
    const detail = result.state === 'succeeded' ? null : result.detail;
    this.db.prepare(`UPDATE operations SET state=?,receipt=?,detail=? WHERE operationKey=? AND state='dispatching' AND ownerPid=?`)
      .run(result.state, receipt, detail, key, process.pid);
    return this.status(key);
  }
}
