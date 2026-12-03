import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  actorId, approval, archiveResult, archiveSelection, caseId, caseSummary, eventId, operation, operationKey, proposal,
  Rejected, source, sourceId, version, type ActorId, type Archive, type Ask, type CaseId, type EventId,
  type Operation, type OperationKey, type Proposal, type ProposalId, type Request,
  type Source, type SourceId,
} from './domain.js';
import { schema } from './schema.js';

const lifetime = 15 * 60 * 1000;
const requestBinding = z.tuple([z.literal('request'), actorId, z.string()]);
const askCause = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('missing-context') }),
  z.strictObject({ kind: z.literal('changed-selection') }),
  z.strictObject({ kind: z.literal('selection-required'), sourceId, caseId, sourceVersion: version }),
  z.strictObject({ kind: z.literal('case-mismatch'), sourceId, sourceCaseId: caseId, targetCaseId: caseId, sourceVersion: version }),
]);
type AskEvidence =
  | { kind: 'missing-context' | 'changed-selection' }
  | { kind: 'selection-required'; observed: Source }
  | { kind: 'case-mismatch'; observed: Source; targetCaseId: CaseId };
const clarification = z.object({
  requestEventId: eventId, cause: z.string().transform(s => askCause.parse(JSON.parse(s))),
  expiresAt: z.number().int(), selectionEventId: eventId.nullable(),
});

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

  constructor(private readonly db: DatabaseSync, private readonly now = Date.now,
    private readonly assertCurrent?: () => void) {
    db.exec(schema);
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.assertCurrent?.();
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
      return this.savedResult(input);
    });
  }

  private proposalResult(input: Pick<Request, 'eventId' | 'actorId'>) {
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
  }

  private getClarification(root: EventId) {
    const row = this.db.prepare('SELECT * FROM clarifications WHERE requestEventId=?').get(root);
    return row && clarification.parse(row);
  }

  private savedResult(input: Request) {
    const result = this.proposalResult(input);
    if (result) return result;
    const ask = this.getClarification(input.eventId);
    if (ask) return this.renderAsk(input.actorId, ask);
  }

  private renderAsk(actor: ActorId, ask: z.infer<typeof clarification>): Ask {
    if (ask.expiresAt <= this.now()) throw new Rejected('補問已過期，請送出新請求');
    const { cause } = ask;
    const result = { kind: 'ask', requestEventId: ask.requestEventId, revision: 1, expiresAt: ask.expiresAt } as const;
    let question = '請提供案件編號或其他能辨識案件的線索。如要提出歸檔建議，請選擇案件、來源及您看過的來源版本。';
    if (cause.kind === 'changed-selection') question = '本次選了不同的歸檔資料。請確認要歸檔的案件、來源及來源版本。';
    if (cause.kind === 'selection-required') {
      const visible = this.db.prepare(`
        SELECT 1 FROM sources s JOIN source_access a USING(sourceId) JOIN case_access c USING(caseId)
        WHERE a.actorId=? AND c.actorId=a.actorId AND s.active=1 AND s.sourceId=? AND s.caseId=? AND s.version=?
      `).get(actor, cause.sourceId, cause.caseId, cause.sourceVersion);
      if (visible) {
        const { caseId, sourceId, sourceVersion } = cause;
        return { ...result, question: `要用案件 ${caseId}、來源 ${sourceId} 第 ${sourceVersion} 版建立歸檔建議嗎？`,
          archiveCandidate: { caseId, sourceId, sourceVersion } };
      }
      question = '原先核對的案件或來源已無法使用，請送出新請求。';
    }
    if (cause.kind === 'case-mismatch') {
      const visible = this.db.prepare(`
        SELECT 1 FROM sources s JOIN source_access a USING(sourceId) JOIN case_access c USING(caseId)
        JOIN case_access target ON target.actorId=c.actorId AND target.caseId=?
        WHERE a.actorId=? AND c.actorId=a.actorId AND s.active=1 AND s.sourceId=? AND s.caseId=? AND s.version=?
      `).get(cause.targetCaseId, actor, cause.sourceId, cause.sourceCaseId, cause.sourceVersion);
      if (visible) question = `來源 ${cause.sourceId} 第 ${cause.sourceVersion} 版屬於 ${cause.sourceCaseId}，您指定的目標是 ${cause.targetCaseId}。請確認要歸檔的案件、來源及來源版本。`;
    }
    return { ...result, question };
  }

  saveAsk(input: Request, evidence: AskEvidence) {
    return this.transaction(() => {
      this.bindRequest(input);
      const previous = this.savedResult(input);
      if (previous) return previous;
      let cause: z.infer<typeof askCause>;
      if (evidence.kind === 'case-mismatch') {
        const current = this.validateRead(input, evidence.observed);
        if (current.caseId === evidence.targetCaseId) throw new Rejected('案件並無衝突');
        this.requireCaseAccess(input.actorId, evidence.targetCaseId);
        cause = { kind: 'case-mismatch', sourceId: current.sourceId, sourceCaseId: current.caseId,
          sourceVersion: current.version, targetCaseId: evidence.targetCaseId };
      } else if (evidence.kind === 'selection-required') {
        const current = this.validateRead(input, evidence.observed);
        cause = { kind: evidence.kind, caseId: current.caseId, sourceId: current.sourceId, sourceVersion: current.version };
      } else {
        cause = { kind: evidence.kind };
      }
      const expiresAt = this.now() + lifetime;
      this.db.prepare('INSERT INTO clarifications(requestEventId,cause,expiresAt) VALUES (?,?,?)')
        .run(input.eventId, JSON.stringify(askCause.parse(cause)), expiresAt);
      return this.renderAsk(input.actorId, { requestEventId: input.eventId, cause, expiresAt, selectionEventId: null });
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

  sourceForReply(actor: ActorId, observed: Pick<Source, 'sourceId' | 'caseId' | 'version'>): Source {
    const current = this.lookupSource(actor, observed.sourceId);
    if (current.caseId !== observed.caseId || current.version !== observed.version) {
      throw new Rejected('回答使用的案件或來源版本已變更');
    }
    return current;
  }

  askForReply(input: Request): Ask {
    const bound = this.db.prepare('SELECT 1 FROM events WHERE eventId=? AND binding=?')
      .get(input.eventId, JSON.stringify(['request', input.actorId, input.prompt]));
    const saved = bound && this.savedResult(input);
    if (!saved || !('kind' in saved) || saved.kind !== 'ask') throw new Rejected('補問已失效');
    return saved;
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
        this.requireCaseAccess(input.actorId, targetCaseId);
        return { kind: 'case-mismatch', sourceId: current.sourceId, sourceCaseId: current.caseId, targetCaseId } as const;
      }
      return { kind: 'ready', sourceId: current.sourceId, targetCaseId: current.caseId, version: current.version } as const;
    });
  }

  private requireCaseAccess(actor: ActorId, target: CaseId) {
    const visible = this.db.prepare('SELECT 1 FROM case_access WHERE actorId=? AND caseId=?').get(actor, target);
    if (!visible) throw new Rejected('目標案件無法使用');
  }

  private insertProposal(input: Request, current: Source, reason: string) {
    const target = this.db.prepare('SELECT destination FROM cases WHERE caseId=?').get(current.caseId);
    const destination = z.object({ destination: z.string().min(1).max(128) }).parse(target).destination;
    const snapshot = proposal.parse({
      proposalId: randomUUID(), actorId: input.actorId, caseId: current.caseId, sourceId: current.sourceId,
      sourceVersion: current.version, revision: 1, destination, reason, expiresAt: this.now() + lifetime,
    });
    this.db.prepare(`
      INSERT INTO proposals (proposalId,eventId,actorId,caseId,sourceId,sourceVersion,revision,destination,reason,expiresAt)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(snapshot.proposalId, input.eventId, input.actorId, current.caseId, current.sourceId, current.version,
      snapshot.revision, destination, reason, snapshot.expiresAt);
    return snapshot;
  }

  selectArchive(selection: z.input<typeof archiveSelection>) {
    const parsed = archiveSelection.safeParse(selection);
    if (!parsed.success) {
      const envelope = z.object({ eventId }).safeParse(selection);
      if (envelope.success) this.transaction(() => {
        const fingerprint = createHash('sha256').update(JSON.stringify(selection)).digest('hex');
        this.bindEvent(envelope.data.eventId, ['invalid-archive-selection', fingerprint]);
        this.db.prepare('UPDATE events SET denial=? WHERE eventId=?').run('選擇事件格式不符', envelope.data.eventId);
      });
      throw new Rejected('選擇事件格式不符');
    }
    const input = parsed.data;
    const outcome = this.transaction(() => {
      const event = this.bindEvent(input.eventId, [input.intent, input.actorId, input.requestEventId,
        input.revision, input.caseId, input.sourceId, input.sourceVersion]);
      if (event.denial) return new Rejected(event.denial);
      const ask = this.getClarification(input.requestEventId);
      const root = { eventId: input.requestEventId, actorId: input.actorId };
      if (ask?.selectionEventId === input.eventId) {
        const saved = this.proposalResult(root);
        if (!saved) throw new Error('選擇事件缺少提案');
        return saved;
      }
      try {
        const row = this.db.prepare('SELECT binding FROM events WHERE eventId=?').get(root.eventId);
        if (!ask || typeof row?.binding !== 'string') throw new Rejected('無法回應此補問');
        const [, owner, prompt] = requestBinding.parse(JSON.parse(row.binding));
        if (owner !== input.actorId) throw new Rejected('無法回應此補問');
        if (ask.selectionEventId) throw new Rejected('補問已有選擇');
        if (ask.expiresAt <= this.now()) throw new Rejected('補問已過期，請送出新請求');
        const { cause } = ask;
        if (cause.kind === 'selection-required' && (cause.caseId !== input.caseId
          || cause.sourceId !== input.sourceId || cause.sourceVersion !== input.sourceVersion)) {
          throw new Rejected('選擇與本次核對的案件或來源不符，請送出新請求');
        }
        const current = this.lookupSource(owner, input.sourceId);
        if (current.caseId !== input.caseId || current.version !== input.sourceVersion) {
          throw new Rejected('案件或來源版本不符');
        }
        this.db.prepare('UPDATE clarifications SET selectionEventId=? WHERE requestEventId=?')
          .run(input.eventId, root.eventId);
        const saved = this.insertProposal({ ...root, prompt }, current, '操作者已選擇此案件與來源版本，要求提出歸檔建議。');
        return { kind: 'pending', proposal: saved } as const;
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        this.db.prepare('UPDATE events SET denial=? WHERE eventId=?').run(error.message, input.eventId);
        return error;
      }
    });
    if (outcome instanceof Rejected) throw outcome;
    return outcome;
  }

  private loadProposal(id: ProposalId) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE proposalId=?').get(id);
    if (!row) throw new Rejected('無法確認此提案');
    return proposal.parse(row);
  }

  proposalForReply(actor: ActorId, observed: Pick<Proposal, 'proposalId' | 'revision'>): Proposal {
    const current = this.loadProposal(observed.proposalId);
    if (current.actorId !== actor || current.revision !== observed.revision
      || this.db.prepare('SELECT 1 FROM operation_approvals WHERE proposalId=?').get(current.proposalId)) {
      throw new Rejected('提案已失效');
    }
    this.validateSnapshot(current);
    return current;
  }

  operationForReply(actor: ActorId, key: OperationKey): Operation {
    const row = this.db.prepare(`
      SELECT p.* FROM proposals p JOIN operation_approvals a USING(proposalId)
      WHERE a.operationKey=? AND p.actorId=? ORDER BY p.proposalId LIMIT 1
    `).get(key, actor);
    if (!row) throw new Rejected('無法回覆此操作');
    const p = proposal.parse(row);
    this.sourceForReply(actor, { sourceId: p.sourceId, caseId: p.caseId, version: p.sourceVersion });
    return this.status(key);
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
