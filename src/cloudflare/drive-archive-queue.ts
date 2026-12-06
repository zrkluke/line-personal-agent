import { z } from 'zod';
import { CaseLedger } from '../case-ledger.js';
import type { CaseSql } from '../case-sql.js';
import { operationKey, proposalId, type OperationKey, type ProposalId } from '../domain.js';
import type { LineChannel } from '../line-case-workflow.js';
import { attachmentMetadata, readAttachmentBytes } from '../line-attachments.js';
import type { DriveArchiveOutcome, DriveUpload } from './google-drive.js';

export const driveArchiveSchema = `
  CREATE TABLE IF NOT EXISTS drive_archive_jobs (
    operationKey TEXT PRIMARY KEY REFERENCES operations,
    leaseUntil INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS drive_archive_approvals (
    proposalId TEXT PRIMARY KEY REFERENCES operation_approvals,
    userId TEXT NOT NULL
  ) STRICT;
`;

const driveApproval = z.object({ proposalId, userId: z.string() });
type Claim = { operationKey: OperationKey; leaseUntil: number };
const leaseMs = 30_000;
const blocked = { state: 'blocked', detail: '目前沒有有效的 Google Drive 歸檔批准' } as const;

export class DriveArchiveQueue {
  private readonly cases: CaseLedger;

  constructor(private readonly sql: CaseSql) {
    this.cases = new CaseLedger(sql);
  }

  enqueue(key: OperationKey, proposal: ProposalId, userId: string) {
    this.sql.write(`
      INSERT INTO drive_archive_approvals(proposalId,userId) VALUES (?,?)
      ON CONFLICT(proposalId) DO NOTHING
    `, proposal, userId);
    this.sql.write(`
      INSERT INTO drive_archive_jobs(operationKey)
      SELECT operationKey FROM operations WHERE operationKey=? AND state='prepared'
      ON CONFLICT(operationKey) DO NOTHING
    `, key);
  }

  recoverExpired() {
    const now = Date.now();
    this.sql.write(`
      UPDATE operations SET state='unknown',detail=?
      WHERE state='dispatching' AND operationKey IN (SELECT operationKey FROM drive_archive_jobs WHERE leaseUntil<=?)
    `, 'Google Drive 工作中斷，等待核對外部結果', now);
    this.sql.write('DELETE FROM drive_archive_jobs WHERE leaseUntil<=?', now);
  }

  nextWake(ready: boolean, delay: number) {
    const expiry = z.int().nullable().parse(this.sql.one('SELECT MIN(leaseUntil) AS expiry FROM drive_archive_jobs')?.expiry);
    if (!ready || !this.sql.one('SELECT 1 FROM drive_archive_jobs WHERE leaseUntil IS NULL LIMIT 1')) return expiry;
    const next = Date.now() + delay;
    return expiry === null ? next : Math.min(expiry, next);
  }

  claimNext(channel: LineChannel, preferred?: OperationKey) {
    const row = this.sql.one(`
      SELECT operationKey FROM drive_archive_jobs JOIN operations USING(operationKey)
      WHERE state='prepared' AND leaseUntil IS NULL AND (? IS NULL OR operationKey=?)
      ORDER BY drive_archive_jobs.rowid LIMIT 1
    `, preferred ?? null, preferred ?? null);
    if (!row) return;
    const key = operationKey.parse(row.operationKey);
    const approved = this.checkApproval(key, channel);
    if (!approved) {
      this.finish(key, blocked);
      return;
    }
    const leaseUntil = Date.now() + leaseMs;
    this.sql.write('UPDATE drive_archive_jobs SET leaseUntil=? WHERE operationKey=?', leaseUntil, key);
    this.sql.write("UPDATE operations SET state='dispatching',ownerPid=NULL WHERE operationKey=?", key);
    return { operationKey: key, leaseUntil, destination: approved.proposal.destination };
  }

  private checkApproval(key: OperationKey, channel: LineChannel) {
    const rows = this.sql.all(`
      SELECT proposalId,userId FROM drive_archive_approvals JOIN operation_approvals USING(proposalId) WHERE operationKey=?
    `, key).map(row => driveApproval.parse(row));
    const users = new Map(rows.map(row => [row.proposalId, row.userId]));
    return this.cases.approvedArchive(key, proposal => {
      const user = users.get(proposal.proposalId);
      if (!user || channel.actorsByLineUserId.get(user) !== proposal.actorId) return false;
      const attachment = attachmentMetadata(this.sql, proposal.sourceId);
      return !attachment || (attachment.userId === user && attachment.destination === channel.destination
        && attachment.providerId === channel.providerId);
    });
  }

  private holdsLease(claim: Claim) {
    return this.sql.one('SELECT 1 FROM drive_archive_jobs WHERE operationKey=? AND leaseUntil=? AND leaseUntil>?',
      claim.operationKey, claim.leaseUntil, Date.now()) !== undefined;
  }

  sourceForUpload(claim: Claim, channel: LineChannel) {
    if (this.holdsLease(claim)) return this.checkApproval(claim.operationKey, channel)?.source;
  }

  contentForUpload(claim: Claim, channel: LineChannel): DriveUpload | undefined {
    const source = this.sourceForUpload(claim, channel);
    if (!source) return;
    const attachment = attachmentMetadata(this.sql, source.sourceId);
    if (!attachment) return { kind: 'excerpt', source };
    const bytes = readAttachmentBytes(this.sql, attachment);
    if (bytes) return { kind: 'file', source, name: attachment.fileName, digest: attachment.digest, bytes };
  }

  settle(claim: Claim, outcome: DriveArchiveOutcome) {
    if (this.holdsLease(claim)) this.finish(claim.operationKey, outcome);
  }

  private finish(key: OperationKey, outcome: DriveArchiveOutcome) {
    this.sql.write('UPDATE operations SET state=?,receipt=?,detail=? WHERE operationKey=?',
      outcome.state, outcome.state === 'succeeded' ? outcome.receipt : null,
      outcome.state === 'succeeded' ? null : outcome.detail, key);
    this.sql.write('DELETE FROM drive_archive_jobs WHERE operationKey=?', key);
  }
}
