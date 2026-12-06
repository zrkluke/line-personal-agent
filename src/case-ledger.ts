import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  actorId, approval, archiveSelection, caseId, caseSummary, eventId, operation, operationKey, proposal,
  Rejected, source, sourceId, version, type ActorId, type Ask, type AttachmentChoice, type CaseId, type EventId,
  type Operation, type OperationKey, type Proposal, type ProposalId, type Request,
  type Source, type SourceId,
} from './domain.js';
import type { CaseSql } from './case-sql.js';
import { attachmentMetadata, lineFileSource } from './line-attachments.js';
import type { LineFileEvent } from './line-events.js';
import { groupCaseLinked, type GroupScope } from './line-groups.js';
import { latestLineRejection, rejectionClosed } from './line-rejections.js';

const lifetime = 15 * 60 * 1000;
const requestBinding = z.tuple([z.literal('request'), actorId, z.string()]);
const attachmentCaseSummary = caseSummary.extend({ sameName: z.union([z.literal(0), z.literal(1)]) });
const groupCandidate = `(? IS NULL OR EXISTS (
  SELECT 1 FROM line_group_cases g WHERE g.caseId=c.caseId AND g.groupId=? AND g.destination=? AND g.providerId=?
))`;
function candidateScope(scope: GroupScope | undefined) {
  return [scope?.groupId ?? null, scope?.groupId ?? null, scope?.destination ?? null, scope?.providerId ?? null];
}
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

export class CaseLedger {
  readonly #reads = new WeakMap<Source, Request>();

  constructor(protected readonly sql: CaseSql, private readonly now = Date.now,
    private readonly assertCurrent?: () => void) {}

  protected transaction<T>(run: () => T): T {
    return this.sql.transaction(() => {
      this.assertCurrent?.();
      return run();
    });
  }

  private bindEvent(id: EventId, parts: readonly unknown[]) {
    const binding = JSON.stringify(parts);
    this.sql.write('INSERT INTO events(eventId,binding) VALUES (?, ?) ON CONFLICT DO NOTHING', id, binding);
    const match = this.sql.one('SELECT denial,acceptedKey FROM events WHERE eventId=? AND binding=?', id, binding);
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
    const row = this.sql.one(`
      SELECT p.*, a.operationKey FROM proposals p LEFT JOIN operation_approvals a USING(proposalId)
      WHERE p.eventId=?
    `, input.eventId);
    if (!row) return;
    const snapshot = proposal.parse(row);
    if (snapshot.actorId !== input.actorId) throw new Rejected('提案與請求的操作者不符');
    if (row.operationKey !== null) {
      this.validateAccess(snapshot);
      return { kind: 'recorded', operation: this.status(operationKey.parse(row.operationKey)) } as const;
    }
    this.requireNotRejected(snapshot.proposalId);
    this.validateSnapshot(snapshot);
    return { kind: 'pending', proposal: snapshot } as const;
  }

  private getClarification(root: EventId) {
    const row = this.sql.one('SELECT * FROM clarifications WHERE requestEventId=?', root);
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
      const visible = this.sql.one(`
        SELECT 1 FROM sources s JOIN source_access a USING(sourceId) JOIN case_access c USING(caseId)
        WHERE a.actorId=? AND c.actorId=a.actorId AND s.active=1 AND s.sourceId=? AND s.caseId=? AND s.version=?
      `, actor, cause.sourceId, cause.caseId, cause.sourceVersion);
      if (visible) {
        const { caseId, sourceId, sourceVersion } = cause;
        return { ...result, question: `要用案件 ${caseId}、來源 ${sourceId} 第 ${sourceVersion} 版建立歸檔建議嗎？`,
          archiveCandidate: { caseId, sourceId, sourceVersion } };
      }
      question = '原先核對的案件或來源已無法使用，請送出新請求。';
    }
    if (cause.kind === 'case-mismatch') {
      const visible = this.sql.one(`
        SELECT 1 FROM sources s JOIN source_access a USING(sourceId) JOIN case_access c USING(caseId)
        JOIN case_access target ON target.actorId=c.actorId AND target.caseId=?
        WHERE a.actorId=? AND c.actorId=a.actorId AND s.active=1 AND s.sourceId=? AND s.caseId=? AND s.version=?
      `, cause.targetCaseId, actor, cause.sourceId, cause.sourceCaseId, cause.sourceVersion);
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
      this.sql.write('INSERT INTO clarifications(requestEventId,cause,expiresAt) VALUES (?,?,?)', input.eventId, JSON.stringify(askCause.parse(cause)), expiresAt);
      return this.renderAsk(input.actorId, { requestEventId: input.eventId, cause, expiresAt, selectionEventId: null });
    });
  }

  findCases(actor: ActorId, query: string) {
    return this.sql.all(`
      WITH visible AS (
        SELECT c.caseId, c.name FROM cases c JOIN case_access a USING(caseId) WHERE a.actorId=?
      )
      SELECT caseId, name FROM visible
      WHERE caseId=? OR (
        instr(name, ?) > 0 AND NOT EXISTS (SELECT 1 FROM visible WHERE caseId=?)
      )
      ORDER BY caseId LIMIT 10
    `, actor, query, query, query).map(row => caseSummary.parse(row));
  }

  readSource(input: Request, id: SourceId): Source {
    return this.transaction(() => {
      this.bindRequest(input);
      if (attachmentMetadata(this.sql, id)) throw new Rejected('附件原檔不可供模型讀取');
      const observed = Object.freeze(this.lookupSource(input.actorId, id));
      this.#reads.set(observed, { ...input });
      return observed;
    });
  }

  private lookupSource(actor: ActorId, id: SourceId): Source {
    const row = this.sql.one(`
      SELECT s.* FROM sources s JOIN case_access c USING(caseId) JOIN source_access a USING(sourceId)
      WHERE c.actorId=? AND a.actorId=? AND s.sourceId=? AND s.active=1
    `, actor, actor, id);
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
    const bound = this.sql.one('SELECT 1 FROM events WHERE eventId=? AND binding=?', input.eventId, JSON.stringify(['request', input.actorId, input.prompt]));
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
    const target = this.sql.one('SELECT 1 FROM cases WHERE caseId=? AND destination=?', p.caseId, p.destination);
    const attachment = attachmentMetadata(this.sql, p.sourceId);
    if (!target || current.version !== p.sourceVersion || p.expiresAt <= this.now()
      || (attachment && (!attachment.available || attachment.expiresAt <= this.now()
        || (attachment.groupId && !groupCaseLinked(this.sql, { ...attachment, groupId: attachment.groupId }, p.caseId))))) {
      throw new Rejected('提案已過期，或來源、目的地已變更');
    }
    return current;
  }

  approvedArchive(key: OperationKey, eligible?: (proposal: Proposal) => boolean) {
    const candidates = this.sql.all(`
      SELECT p.* FROM operation_approvals a JOIN proposals p USING(proposalId) WHERE a.operationKey=?
    `, key);
    for (const row of candidates) {
      const approved = proposal.parse(row);
      if (eligible && !eligible(approved)) continue;
      try {
        return { proposal: approved, source: this.validateSnapshot(approved) };
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
      }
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
    const visible = this.sql.one('SELECT 1 FROM case_access WHERE actorId=? AND caseId=?', actor, target);
    if (!visible) throw new Rejected('目標案件無法使用');
  }

  private insertProposal(input: Pick<Request, 'eventId' | 'actorId'>, current: Source, reason: string) {
    const target = this.sql.one('SELECT destination FROM cases WHERE caseId=?', current.caseId);
    const destination = z.object({ destination: z.string().min(1).max(128) }).parse(target).destination;
    const snapshot = proposal.parse({
      proposalId: randomUUID(), actorId: input.actorId, caseId: current.caseId, sourceId: current.sourceId,
      sourceVersion: current.version, revision: 1, destination, reason, expiresAt: this.now() + lifetime,
    });
    this.sql.write(`
      INSERT INTO proposals (proposalId,eventId,actorId,caseId,sourceId,sourceVersion,revision,destination,reason,expiresAt)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `, snapshot.proposalId, input.eventId, input.actorId, current.caseId, current.sourceId, current.version,
      snapshot.revision, destination, reason, snapshot.expiresAt);
    return snapshot;
  }

  attachmentCases(actor: ActorId, after: CaseId | null, excluded: CaseId | null, scope?: GroupScope) {
    return this.sql.all(`
      SELECT c.caseId,c.name FROM cases c JOIN case_access a USING(caseId)
      WHERE a.actorId=? AND (? IS NULL OR c.caseId>?) AND (? IS NULL OR c.caseId<>?) AND ${groupCandidate}
      ORDER BY c.caseId LIMIT 11
    `, actor, after, after, excluded, excluded, ...candidateScope(scope)).map(row => caseSummary.parse(row));
  }

  attachmentCasesForReply(actor: ActorId, ids: readonly CaseId[], scope?: GroupScope) {
    return this.sql.all(`
      SELECT c.caseId,c.name,EXISTS (
        SELECT 1 FROM cases other JOIN case_access a ON a.caseId=other.caseId
        WHERE a.actorId=access.actorId AND other.caseId<>c.caseId AND trim(other.name)=trim(c.name)
      ) AS sameName
      FROM json_each(?) requested JOIN cases c ON c.caseId=requested.value
      JOIN case_access access ON access.caseId=c.caseId
      WHERE access.actorId=? AND ${groupCandidate} ORDER BY requested.key
    `, JSON.stringify(ids), actor, ...candidateScope(scope)).map(row => attachmentCaseSummary.parse(row));
  }

  attachmentReselection(actor: ActorId, id: SourceId, reason: EventId) {
    const now = this.now();
    const row = this.sql.one(`
      SELECT p.* FROM proposal_rejection_reasons n JOIN proposal_rejections r USING(proposalId)
      JOIN proposals p USING(proposalId) JOIN line_attachments l ON l.sourceId=p.sourceId
      WHERE n.eventId=? AND n.decision='reselect' AND p.sourceId=? AND p.actorId=? AND r.expiresAt>?
        AND l.actorId=p.actorId AND l.userId=r.userId AND l.destination=r.destination AND l.providerId=r.providerId
        AND l.payload IS NOT NULL AND l.expiresAt>?
        AND NOT EXISTS (
          SELECT 1 FROM operation_approvals a JOIN proposals approved USING(proposalId)
          WHERE approved.sourceId=p.sourceId
        )
    `, reason, id, actor, now, now);
    if (!row) throw new Rejected('附件重選已失效');
    const rejected = proposal.parse(row);
    if (rejectionClosed(this.sql, rejected.proposalId)) throw new Rejected('這次歸檔已結束');
    return this.sourceForReply(actor, { sourceId: id, caseId: rejected.caseId, version: rejected.sourceVersion });
  }

  selectAttachment(input: AttachmentChoice & { eventId: EventId; actorId: ActorId; userId: string; caseId: CaseId }) {
    return this.transaction(() => {
      const { sourceId, caseId, reselectionEventId } = input;
      const binding = ['select-attachment', input.actorId, input.userId, sourceId, caseId];
      if (reselectionEventId) binding.push(reselectionEventId);
      this.bindEvent(input.eventId, binding);
      const previous = this.proposalResult(input);
      if (previous) return previous;
      const attachment = attachmentMetadata(this.sql, sourceId);
      if (!attachment?.available || attachment.expiresAt <= this.now() || attachment.actorId !== input.actorId
        || attachment.userId !== input.userId) throw new Rejected('附件無法使用');
      this.requireCaseAccess(input.actorId, caseId);
      if (attachment.groupId && !groupCaseLinked(this.sql, { ...attachment, groupId: attachment.groupId }, caseId)) {
        throw new Rejected('案件已不在這個群組的綁定範圍');
      }
      if (reselectionEventId) {
        const original = this.attachmentReselection(input.actorId, sourceId, reselectionEventId);
        if (original.caseId === caseId) throw new Rejected('請選擇其他案件');
        const current = source.parse({ ...original, caseId, version: original.version + 1 });
        this.sql.write('UPDATE sources SET caseId=?,version=? WHERE sourceId=?', caseId, current.version, sourceId);
        return { kind: 'pending', proposal: this.insertProposal(input, current, '操作者已為原始 LINE 附件重新選案。') } as const;
      }
      return this.proposeNewAttachment(input, attachment, caseId, '操作者已為原始 LINE 附件選案。');
    });
  }

  private proposeNewAttachment(input: Pick<Request, 'eventId' | 'actorId'>,
    attachment: { sourceId: SourceId; fileName: string }, caseId: CaseId, reason: string) {
    if (this.sql.one('SELECT 1 FROM sources WHERE sourceId=?', attachment.sourceId)) throw new Rejected('附件已選案');
    const current = source.parse({
      sourceId: attachment.sourceId, caseId, version: 1, excerpt: `LINE 附件 ${attachment.fileName}`,
    });
    this.sql.write('INSERT INTO sources VALUES (?,?,?,?,1)', current.sourceId, current.caseId, current.version, current.excerpt);
    this.sql.write('INSERT INTO source_access VALUES (?,?)', input.actorId, current.sourceId);
    return { kind: 'pending', proposal: this.insertProposal(input, current, reason) } as const;
  }

  replaceAttachment(event: LineFileEvent) {
    return this.transaction(() => {
      const { actorId, userId, destination, providerId, timestamp } = event;
      const id = lineFileSource(event);
      const input = { actorId, eventId: eventId.parse('line-replacement:' + id) };
      const binding = ['replace-attachment', actorId, userId, destination, providerId, id];
      const attachment = attachmentMetadata(this.sql, id);
      if (!attachment?.available || attachment.expiresAt <= this.now() || attachment.actorId !== actorId
        || attachment.userId !== userId || attachment.destination !== destination || attachment.providerId !== providerId) {
        throw new Rejected('附件無法使用');
      }
      if (this.sql.one('SELECT 1 FROM line_attachment_replacements WHERE replacementSourceId=?', id)) {
        this.bindEvent(input.eventId, binding);
        const previous = this.proposalResult(input);
        if (!previous) throw new Rejected('補傳提案無法使用');
        return previous;
      }

      const latest = latestLineRejection(this.sql, event);
      if (!latest || rejectionClosed(this.sql, latest)) return;
      const pending = this.sql.one(`
        SELECT n.eventId,c.caseId FROM proposal_rejections r JOIN proposal_rejection_reasons n USING(proposalId)
        JOIN line_attachment_replacements x ON x.reasonEventId=n.eventId JOIN proposals p USING(proposalId)
        JOIN line_attachments old ON old.sourceId=p.sourceId
        JOIN sources s ON s.sourceId=p.sourceId AND s.caseId=p.caseId AND s.version=p.sourceVersion AND s.active=1
        JOIN source_access a ON a.sourceId=s.sourceId AND a.actorId=p.actorId
        JOIN cases c ON c.caseId=p.caseId AND c.destination=p.destination
        JOIN case_access access ON access.caseId=c.caseId AND access.actorId=p.actorId
        WHERE r.proposalId=? AND r.expiresAt>? AND r.expiresAt>? AND x.readyAt<=? AND x.replacementSourceId IS NULL
          AND n.decision='replace' AND old.userId=? AND old.actorId=p.actorId AND old.destination=? AND old.providerId=?
          AND NOT EXISTS (SELECT 1 FROM sources WHERE sourceId=?)
          AND NOT EXISTS (SELECT 1 FROM line_attachment_groups WHERE sourceId=old.sourceId)
      `, latest, this.now(), timestamp, timestamp, userId, destination, providerId, id);
      if (!pending) return;

      const target = z.object({ eventId, caseId }).parse(pending);
      this.bindEvent(input.eventId, binding);
      const result = this.proposeNewAttachment(input, attachment, target.caseId, '操作者已為原案件補傳 LINE 附件。');
      this.sql.write('UPDATE line_attachment_replacements SET replacementSourceId=? WHERE reasonEventId=?',
        id, target.eventId);
      return result;
    });
  }

  selectArchive(selection: z.input<typeof archiveSelection>) {
    const parsed = archiveSelection.safeParse(selection);
    if (!parsed.success) {
      const envelope = z.object({ eventId }).safeParse(selection);
      if (envelope.success) this.transaction(() => {
        const fingerprint = createHash('sha256').update(JSON.stringify(selection)).digest('hex');
        this.bindEvent(envelope.data.eventId, ['invalid-archive-selection', fingerprint]);
        this.sql.write('UPDATE events SET denial=? WHERE eventId=?', '選擇事件格式不符', envelope.data.eventId);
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
        const row = this.sql.one('SELECT binding FROM events WHERE eventId=?', root.eventId);
        if (!ask || typeof row?.binding !== 'string') throw new Rejected('無法回應此補問');
        const [, owner] = requestBinding.parse(JSON.parse(row.binding));
        if (owner !== input.actorId) throw new Rejected('無法回應此補問');
        if (ask.selectionEventId) throw new Rejected('補問已有選擇');
        if (ask.expiresAt <= this.now()) throw new Rejected('補問已過期，請送出新請求');
        const { cause } = ask;
        if (cause.kind === 'selection-required' && (cause.caseId !== input.caseId
          || cause.sourceId !== input.sourceId || cause.sourceVersion !== input.sourceVersion)) {
          throw new Rejected('選擇與本次核對的案件或來源不符，請送出新請求');
        }
        if (attachmentMetadata(this.sql, input.sourceId)) throw new Rejected('請使用 LINE 附件的選案卡');
        const current = this.lookupSource(owner, input.sourceId);
        if (current.caseId !== input.caseId || current.version !== input.sourceVersion) {
          throw new Rejected('案件或來源版本不符');
        }
        this.sql.write('UPDATE clarifications SET selectionEventId=? WHERE requestEventId=?', input.eventId, root.eventId);
        const saved = this.insertProposal(root, current, '操作者已選擇此案件與來源版本，要求提出歸檔建議。');
        return { kind: 'pending', proposal: saved } as const;
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        this.sql.write('UPDATE events SET denial=? WHERE eventId=?', error.message, input.eventId);
        return error;
      }
    });
    if (outcome instanceof Rejected) throw outcome;
    return outcome;
  }

  private loadProposal(id: ProposalId) {
    const row = this.sql.one('SELECT * FROM proposals WHERE proposalId=?', id);
    if (!row) throw new Rejected('無法確認此提案');
    return proposal.parse(row);
  }

  private requireNotRejected(id: ProposalId) {
    if (this.sql.one('SELECT 1 FROM proposal_rejections WHERE proposalId=?', id)) throw new Rejected('歸檔提案已拒絕');
  }

  rejectedProposalForReply(actor: ActorId, id: ProposalId): Proposal {
    const current = this.loadProposal(id);
    if (current.actorId !== actor) throw new Rejected('無法回覆此提案');
    this.sourceForReply(actor, { sourceId: current.sourceId, caseId: current.caseId, version: current.sourceVersion });
    return current;
  }

  proposalForReply(actor: ActorId, observed: Pick<Proposal, 'proposalId' | 'revision'>): Proposal {
    const current = this.loadProposal(observed.proposalId);
    if (current.actorId !== actor || current.revision !== observed.revision
      || this.sql.one('SELECT 1 FROM operation_approvals WHERE proposalId=?', current.proposalId)) {
      throw new Rejected('提案已失效');
    }
    this.requireNotRejected(current.proposalId);
    this.validateSnapshot(current);
    return current;
  }

  operationForReply(actor: ActorId, key: OperationKey): Operation {
    const row = this.sql.one(`
      SELECT p.* FROM proposals p JOIN operation_approvals a USING(proposalId)
      WHERE a.operationKey=? AND p.actorId=? ORDER BY p.proposalId LIMIT 1
    `, key, actor);
    if (!row) throw new Rejected('無法回覆此操作');
    const p = proposal.parse(row);
    this.sourceForReply(actor, { sourceId: p.sourceId, caseId: p.caseId, version: p.sourceVersion });
    return this.status(key);
  }

  approve(click: z.input<typeof approval>, queue?: (key: OperationKey, proposal: ProposalId) => void,
    media?: 'file' | 'excerpt'): Operation {
    const input = approval.parse(click);
    const outcome = this.transaction(() => {
      const event = this.bindEvent(input.eventId, ['approve', input.actorId, input.proposalId, input.revision]);
      if (event.denial) return new Rejected(event.denial);
      try {
        const p = this.loadProposal(input.proposalId);
        if (p.actorId !== input.actorId || p.revision !== input.revision) throw new Rejected('無法確認此提案');
        this.requireNotRejected(p.proposalId);
        if (media && media !== (attachmentMetadata(this.sql, p.sourceId) ? 'file' : 'excerpt')) {
          throw new Rejected('歸檔內容與批准不符');
        }
        if (event.acceptedKey) {
          this.validateAccess(p);
          return this.status(event.acceptedKey);
        }
        this.validateSnapshot(p);
        const key = archiveKey(p);
        this.sql.write(`
          INSERT INTO operations(operationKey,state) VALUES (?,'prepared')
          ON CONFLICT(operationKey) DO UPDATE SET state='prepared', detail=NULL WHERE state='blocked'
        `, key);
        this.sql.write(`
          INSERT INTO operation_approvals(proposalId,operationKey) VALUES (?,?)
          ON CONFLICT(proposalId) DO NOTHING
        `, p.proposalId, key);
        this.sql.write('UPDATE events SET acceptedKey=? WHERE eventId=?', key, input.eventId);
        queue?.(key, p.proposalId);
        return this.status(key);
      } catch (error) {
        if (!(error instanceof Rejected)) throw error;
        if (!event.acceptedKey) this.sql.write('UPDATE events SET denial=? WHERE eventId=?', error.message, input.eventId);
        return error;
      }
    });
    if (outcome instanceof Rejected) throw outcome;
    return outcome;
  }

  status(key: OperationKey): Operation {
    return operation.parse(this.sql.one('SELECT * FROM operations WHERE operationKey=?', key));
  }

}
