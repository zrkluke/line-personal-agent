import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  approval, archiveResult, caseSummary, operation, operationKey, proposal,
  Rejected, source, type ActorId, type Archive, type CaseId, type EventId,
  type Operation, type OperationKey, type Proposal, type ProposalId, type Request,
  type Source, type SourceId,
} from './domain.js';
import { schema } from './schema.js';

function archiveKey(p: Proposal) {
  const parts = ['archive', p.caseId, p.sourceId, p.sourceVersion, p.destination];
  return operationKey.parse(createHash('sha256').update(JSON.stringify(parts)).digest('hex'));
}

function processHasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH';
  }
}

export class CaseService {
  readonly #reads = new WeakMap<Source, Request>();

  constructor(private readonly db: DatabaseSync, private readonly now = Date.now) {
    db.exec(schema);
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private bindEvent(id: EventId, parts: readonly unknown[]) {
    const binding = JSON.stringify(parts);
    this.db.prepare('INSERT INTO events(eventId,binding) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, binding);
    const match = this.db.prepare('SELECT denial,acceptedKey FROM events WHERE eventId=? AND binding=?').get(id, binding);
    if (!match) throw new Rejected('事件識別碼已綁定不同內容');
    return z.object({ denial: z.string().nullable(), acceptedKey: operationKey.nullable() }).parse(match);
  }

  private bindRequest(input: Request) {
    this.bindEvent(input.eventId, ['request', input.actorId, input.prompt]);
  }

  begin(input: Request) {
    return this.transaction(() => {
      this.bindRequest(input);
      const row = this.db.prepare(`
        SELECT p.*, a.operationKey FROM proposals p LEFT JOIN operation_approvals a USING(proposalId)
        WHERE p.eventId=?
      `).get(input.eventId);
      if (!row) return;
      const snapshot = proposal.parse(row);
      if (snapshot.actorId !== input.actorId) throw new Rejected('提案與請求的操作者不符');
      if (row.operationKey !== null) {
        this.validateAccess(snapshot);
        return { kind: 'recorded', operation: this.status(operationKey.parse(row.operationKey)) } as const;
      }
      this.validateSnapshot(snapshot);
      return { kind: 'pending', proposal: snapshot } as const;
    });
  }

  findCases(actor: ActorId, query: string) {
    return this.db.prepare(`
      WITH visible AS (
        SELECT c.caseId, c.name FROM cases c JOIN case_access a USING(caseId) WHERE a.actorId=$actor
      )
      SELECT caseId, name FROM visible
      WHERE caseId=$query OR (
        instr(name, $query) > 0 AND NOT EXISTS (SELECT 1 FROM visible WHERE caseId=$query)
      )
      ORDER BY caseId LIMIT 10
    `).all({ $actor: actor, $query: query }).map(row => caseSummary.parse(row));
  }

  readSource(input: Request, id: SourceId): Source {
    return this.transaction(() => {
      this.bindRequest(input);
      const observed = Object.freeze(this.lookupSource(input.actorId, id));
      this.#reads.set(observed, { ...input });
      return observed;
    });
  }

  private lookupSource(actor: ActorId, id: SourceId): Source {
    const row = this.db.prepare(`
      SELECT s.* FROM sources s JOIN case_access c USING(caseId) JOIN source_access a USING(sourceId)
      WHERE c.actorId=? AND a.actorId=? AND s.sourceId=? AND s.active=1
    `).get(actor, actor, id);
    if (!row) throw new Rejected('來源無法使用');
    return source.parse(row);
  }

  private validateAccess(p: Proposal) {
    const current = this.lookupSource(p.actorId, p.sourceId);
    if (current.caseId !== p.caseId) throw new Rejected('來源所屬案件已變更');
    return current;
  }

  private validateSnapshot(p: Proposal) {
    const current = this.validateAccess(p);
    const target = this.db.prepare('SELECT 1 FROM cases WHERE caseId=? AND destination=?').get(p.caseId, p.destination);
    if (!target || current.version !== p.sourceVersion || p.expiresAt <= this.now()) {
      throw new Rejected('提案已過期，或來源、目的地已變更');
    }
  }

  private validateRead(input: Request, observed: Source) {
    this.bindRequest(input);
    const read = this.#reads.get(observed);
    if (!read || read.eventId !== input.eventId || read.actorId !== input.actorId || read.prompt !== input.prompt) {
      throw new Rejected('本回合尚未讀取這個來源');
    }
    const current = this.lookupSource(input.actorId, observed.sourceId);
    if (current.version !== observed.version || current.caseId !== observed.caseId) {
      throw new Rejected('案件或來源版本不符');
    }
    return current;
  }

  checkArchiveTarget(input: Request, observed: Source, targetCaseId: CaseId) {
    return this.transaction(() => {
      const current = this.validateRead(input, observed);
      if (current.caseId !== targetCaseId) {
        const visible = this.db.prepare('SELECT 1 FROM case_access WHERE actorId=? AND caseId=?')
          .get(input.actorId, targetCaseId);
        if (!visible) throw new Rejected('目標案件無法使用');
        return { kind: 'case-mismatch', sourceId: current.sourceId, sourceCaseId: current.caseId, targetCaseId } as const;
      }
      return { kind: 'ready', sourceId: current.sourceId, targetCaseId: current.caseId, version: current.version } as const;
    });
  }

  propose(input: Request, observed: Source, targetCase: CaseId, reason: string): Proposal {
    return this.transaction(() => {
      const current = this.validateRead(input, observed);
      if (current.caseId !== targetCase) throw new Rejected('案件或來源版本不符');
      const previous = this.db.prepare('SELECT * FROM proposals WHERE eventId=?').get(input.eventId);
      if (previous) {
        const saved = proposal.parse(previous);
        if (saved.actorId !== input.actorId || saved.caseId !== targetCase ||
            saved.sourceId !== observed.sourceId || saved.sourceVersion !== observed.version) {
          throw new Rejected('本事件已綁定另一份提案');
        }
        this.validateSnapshot(saved);
        return saved;
      }
      const target = this.db.prepare('SELECT destination FROM cases WHERE caseId=?').get(targetCase);
      const destination = z.object({ destination: z.string().min(1).max(128) }).parse(target).destination;
      const snapshot = proposal.parse({
        proposalId: randomUUID(), actorId: input.actorId, caseId: targetCase, sourceId: observed.sourceId,
        sourceVersion: observed.version, revision: 1, destination, reason, expiresAt: this.now() + 900_000,
      });
      this.db.prepare(`
        INSERT INTO proposals (proposalId,eventId,actorId,caseId,sourceId,sourceVersion,revision,destination,reason,expiresAt)
        VALUES (?,?,?,?,?,?,?,?,?,?)
      `).run(snapshot.proposalId, input.eventId, input.actorId, targetCase, observed.sourceId, observed.version,
        snapshot.revision, destination, reason, snapshot.expiresAt);
      return snapshot;
    });
  }

  private loadProposal(id: ProposalId) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE proposalId=?').get(id);
    if (!row) throw new Rejected('無法確認此提案');
    return proposal.parse(row);
  }

  approve(click: z.input<typeof approval>): Operation {
    const input = approval.parse(click);
    const outcome = this.transaction(() => {
      const event = this.bindEvent(input.eventId, ['approve', input.actorId, input.proposalId, input.revision]);
      if (event.denial) return new Rejected(event.denial);
      try {
        const p = this.loadProposal(input.proposalId);
        if (p.actorId !== input.actorId || p.revision !== input.revision) throw new Rejected('無法確認此提案');
        if (event.acceptedKey) {
          this.validateAccess(p);
          return this.status(event.acceptedKey);
        }
        this.validateSnapshot(p);
        const key = archiveKey(p);
        this.db.prepare(`
          INSERT INTO operations(operationKey,state) VALUES (?,'prepared')
          ON CONFLICT(operationKey) DO UPDATE SET state='prepared', detail=NULL WHERE state='blocked'
        `).run(key);
        this.db.prepare(`
          INSERT INTO operation_approvals(proposalId,operationKey) VALUES (?,?)
          ON CONFLICT(proposalId) DO NOTHING
        `).run(p.proposalId, key);
        this.db.prepare('UPDATE events SET acceptedKey=? WHERE eventId=?').run(key, input.eventId);
        return this.status(key);
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        if (!event.acceptedKey) this.db.prepare('UPDATE events SET denial=? WHERE eventId=?').run(error.message, input.eventId);
        return error;
      }
    });
    if (outcome instanceof Rejected) throw outcome;
    return outcome;
  }

  status(key: OperationKey): Operation {
    return operation.parse(this.db.prepare('SELECT * FROM operations WHERE operationKey=?').get(key));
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
