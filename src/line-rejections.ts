import { z } from 'zod';
import type { CaseLedger } from './case-ledger.js';
import type { CaseSql } from './case-sql.js';
import { proposalId, Rejected, rejectionDecision,
  type EventId, type Proposal, type ProposalId, type RejectionDecision } from './domain.js';
import type { LineInboxEvent } from './line-events.js';

export const rejectionReasonPrefix = /^拒絕原因(?: *[:：]|$)/u;
export const rejectionReason = z.string().min(1).max(1000);
export const archiveClosePhrases = ['不用歸檔了', '這次不用歸檔了'] as const;
export const archiveCloseTrim = ' \t\r\n　。！!';

const archiveClosePattern = new RegExp(`^[${archiveCloseTrim}]*(?:${archiveClosePhrases.join('|')})[${archiveCloseTrim}]*$`, 'u');

export function isArchiveCloseText(text: string) {
  return archiveClosePattern.test(text);
}

const reasonWindowMs = 15 * 60_000;
const savedReason = z.object({ proposalId, reason: rejectionReason, decision: rejectionDecision.nullable() });

function scope(event: LineInboxEvent) {
  return [event.destination, event.providerId, event.userId, event.actorId] as const;
}

export function latestLineRejection(sql: CaseSql, event: LineInboxEvent) {
  const row = sql.one(`
    SELECT r.proposalId FROM proposal_rejections r JOIN proposals p USING(proposalId)
    WHERE r.destination=? AND r.providerId=? AND r.userId=? AND p.actorId=?
    ORDER BY r.rowid DESC LIMIT 1
  `, ...scope(event));
  return row && proposalId.parse(row.proposalId);
}

export function rejectionClosed(sql: CaseSql, id: ProposalId) {
  return sql.one(`
    SELECT 1 FROM proposal_rejection_reasons WHERE proposalId=? AND decision='close'
  `, id) !== undefined;
}

export class LineRejections {
  constructor(private readonly sql: CaseSql, private readonly cases: CaseLedger,
    private readonly now: () => number, private readonly assertCurrent?: () => void) {}

  private transaction<T>(run: () => T): T {
    return this.sql.transaction(() => {
      this.assertCurrent?.();
      return run();
    });
  }

  private awaitingReason(event: LineInboxEvent, sentAt: number | null = null) {
    const row = this.sql.one(`
      SELECT r.proposalId FROM proposal_rejections r JOIN proposals p USING(proposalId)
      WHERE r.destination=? AND r.providerId=? AND r.userId=? AND p.actorId=? AND r.expiresAt>?
        AND (? IS NULL OR r.rejectedAt<=?)
        AND NOT EXISTS (
          SELECT 1 FROM proposal_rejection_reasons n WHERE n.proposalId=r.proposalId AND n.decision<>'clarify'
        )
    `, ...scope(event), this.now(), sentAt, sentAt);
    return row && proposalId.parse(row.proposalId);
  }

  private requireRejection(event: LineInboxEvent, id: ProposalId) {
    if (!this.sql.one(`
      SELECT 1 FROM proposal_rejections r JOIN proposals p USING(proposalId)
      WHERE r.destination=? AND r.providerId=? AND r.userId=? AND p.actorId=? AND r.proposalId=? AND r.expiresAt>?
    `, ...scope(event), id, this.now())) throw new Rejected('拒絕原因輸入已失效');
    return this.cases.rejectedProposalForReply(event.actorId, id);
  }

  start(event: LineInboxEvent, target: Pick<Proposal, 'proposalId' | 'revision'>): 'rejected' | 'busy' {
    return this.transaction(() => {
      const id = target.proposalId;
      if (this.sql.one('SELECT 1 FROM proposal_rejections WHERE proposalId=?', id)) {
        this.requireRejection(event, id);
        return 'rejected';
      }
      this.cases.proposalForReply(event.actorId, target);
      const now = this.now();
      const previous = this.awaitingReason(event);
      if (previous) {
        try {
          this.cases.rejectedProposalForReply(event.actorId, previous);
          return 'busy';
        } catch (error) {
          if (!(error instanceof Rejected)) throw error;
          this.sql.write('UPDATE proposal_rejections SET expiresAt=? WHERE proposalId=?', now, previous);
        }
      }
      this.sql.write('INSERT INTO proposal_rejections VALUES (?,?,?,?,?,?)',
        id, event.destination, event.providerId, event.userId, Math.min(event.timestamp, now), now + reasonWindowMs);
      return 'rejected';
    });
  }

  shouldPrompt(event: LineInboxEvent, id: ProposalId) {
    this.requireRejection(event, id);
    return this.awaitingReason(event) === id;
  }

  acceptsReason(event: LineInboxEvent, key: EventId) {
    return this.awaitingReason(event, event.timestamp) !== undefined
      || this.sql.one('SELECT 1 FROM proposal_rejection_reasons WHERE eventId=?', key) !== undefined;
  }

  close(event: LineInboxEvent, key: EventId, reason: string) {
    return this.transaction(() => {
      const previous = this.reasonForEvent(event, key);
      if (previous) {
        if (previous.reason !== reason || previous.decision !== 'close') throw new Rejected('事件已綁定不同的拒絕原因');
        return true;
      }
      const id = latestLineRejection(this.sql, event);
      if (!id || rejectionClosed(this.sql, id) || !this.sql.one(`
        SELECT 1 FROM proposal_rejections r WHERE r.proposalId=? AND r.rejectedAt<=? AND r.expiresAt>?
          AND r.expiresAt>? AND NOT EXISTS (
            SELECT 1 FROM proposal_rejection_reasons n JOIN line_attachment_replacements x ON x.reasonEventId=n.eventId
            WHERE n.proposalId=r.proposalId AND x.replacementSourceId IS NOT NULL
          )
      `, id, event.timestamp, event.timestamp, this.now())) return false;

      this.requireRejection(event, id);
      this.sql.write(`
        INSERT INTO proposal_rejection_reasons(eventId,proposalId,reason,decision) VALUES (?,?,?,'close')
      `, key, id, reason);
      return true;
    });
  }

  private reasonForEvent(event: LineInboxEvent, key: EventId) {
    const row = this.sql.one('SELECT proposalId,reason,decision FROM proposal_rejection_reasons WHERE eventId=?', key);
    if (!row) return;
    const saved = savedReason.parse(row);
    const proposal = this.requireRejection(event, saved.proposalId);
    return { ...saved, proposal };
  }

  recordReason(event: LineInboxEvent, key: EventId, reason: string) {
    return this.transaction(() => {
      const previous = this.reasonForEvent(event, key);
      if (previous && previous.reason !== reason) throw new Rejected('事件已綁定不同的拒絕原因');
      const id = previous?.proposalId ?? this.awaitingReason(event, event.timestamp);
      if (!id) return;
      if (!previous) {
        if (this.sql.one('SELECT 1 FROM proposal_rejection_reasons WHERE proposalId=? AND decision IS NULL', id)) {
          return { kind: 'processing' as const };
        }
        this.requireRejection(event, id);
        this.sql.write('INSERT INTO proposal_rejection_reasons(eventId,proposalId,reason) VALUES (?,?,?)', key, id, reason);
      }
      const reasons = this.sql.all(`
        SELECT reason FROM proposal_rejection_reasons WHERE proposalId=? AND rowid<=(
          SELECT rowid FROM proposal_rejection_reasons WHERE eventId=?
        ) ORDER BY rowid DESC LIMIT 3
      `, id, key).map(row => rejectionReason.parse(row.reason)).reverse();
      return { kind: 'recorded' as const, reasons, decision: previous?.decision ?? null };
    });
  }

  saveDecision(event: LineInboxEvent, key: EventId, decision: RejectionDecision) {
    this.transaction(() => {
      const saved = this.reasonForEvent(event, key);
      if (!saved || rejectionClosed(this.sql, saved.proposalId)) throw new Rejected('拒絕原因無法使用');
      this.sql.write('UPDATE proposal_rejection_reasons SET decision=? WHERE eventId=? AND decision IS NULL', decision, key);
      if (decision === 'replace') {
        this.sql.write(`
          INSERT INTO line_attachment_replacements(reasonEventId,readyAt)
          SELECT n.eventId,? FROM proposal_rejection_reasons n JOIN proposals p USING(proposalId)
          JOIN line_attachments l USING(sourceId)
          WHERE n.eventId=? AND n.decision='replace'
            AND NOT EXISTS (SELECT 1 FROM line_attachment_groups WHERE sourceId=l.sourceId)
          ON CONFLICT(reasonEventId) DO NOTHING
        `, Math.max(event.timestamp, this.now()), key);
      }
    });
  }

  waitingForAttachment(event: LineInboxEvent, key: EventId, target: ProposalId) {
    return latestLineRejection(this.sql, event) === target && this.sql.one(`
      SELECT 1 FROM line_attachment_replacements WHERE reasonEventId=? AND replacementSourceId IS NULL
    `, key) !== undefined;
  }

  decisionForReply(event: LineInboxEvent, key: EventId) {
    const saved = this.reasonForEvent(event, key);
    if (!saved?.decision || (saved.decision !== 'close' && rejectionClosed(this.sql, saved.proposalId))) {
      throw new Rejected('拒絕原因回覆已失效');
    }
    return { proposal: saved.proposal, decision: saved.decision };
  }
}
