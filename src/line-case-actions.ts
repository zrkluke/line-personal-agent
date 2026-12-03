import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { assess } from './agent.js';
import { CaseService } from './case-service.js';
import { approval, archiveSelection, Rejected, type Proposal } from './domain.js';
import { LineInbox, lineActionData, lineActionPrefix, type LineEventKey, type LineInboxEvent } from './line-inbox.js';

const command = z.discriminatedUnion('kind', [
  archiveSelection.omit({ actorId: true, eventId: true, intent: true }).extend({ kind: z.literal('select') }),
  approval.omit({ actorId: true, eventId: true }).extend({ kind: z.literal('approve') }),
]);
type Command = z.infer<typeof command>;

type Channel = {
  destination: string;
  providerId: string;
  actorsByLineUserId: ReadonlyMap<string, string>;
};

function requestId(key: LineEventKey): string {
  return 'line-request:' + createHash('sha256').update(JSON.stringify([key.destination, key.webhookEventId])).digest('hex');
}

export class LineCaseActions {
  readonly inbox: LineInbox;
  private readonly cases: CaseService;
  private readonly channel: Channel;

  constructor(private readonly db: DatabaseSync, channel: Channel, now = Date.now) {
    this.channel = { ...channel, actorsByLineUserId: new Map(channel.actorsByLineUserId) };
    this.inbox = new LineInbox(db);
    this.cases = new CaseService(db, now);
    db.exec(`
      CREATE TABLE IF NOT EXISTS line_case_actions (
        data TEXT PRIMARY KEY, destination TEXT NOT NULL, providerId TEXT NOT NULL,
        userId TEXT NOT NULL, actorId TEXT NOT NULL, command TEXT NOT NULL,
        UNIQUE(destination, providerId, userId, actorId, command)
      ) STRICT;
    `);
  }

  private requireEvent<T extends LineInboxEvent>(event: T | undefined): T {
    if (!event || event.destination !== this.channel.destination || event.providerId !== this.channel.providerId
      || this.channel.actorsByLineUserId.get(event.userId) !== event.actorId) {
      throw new Rejected('無法處理這個 LINE 事件');
    }
    return event;
  }

  private button(event: LineInboxEvent, action: Command) {
    const scope = [event.destination, event.providerId, event.userId, event.actorId, JSON.stringify(action)] as const;
    const token = lineActionPrefix + randomBytes(16).toString('hex');
    this.db.prepare(`
      INSERT INTO line_case_actions (destination,providerId,userId,actorId,command,data) VALUES (?,?,?,?,?,?)
      ON CONFLICT (destination,providerId,userId,actorId,command) DO NOTHING
    `).run(...scope, token);
    const row = this.db.prepare(`
      SELECT data FROM line_case_actions WHERE destination=? AND providerId=? AND userId=? AND actorId=? AND command=?
    `).get(...scope);
    return {
      type: 'postback' as const,
      label: action.kind === 'select' ? '選擇此案件與來源' : '批准歸檔',
      data: lineActionData.parse(row?.data),
    };
  }

  private approvalButton(event: LineInboxEvent, proposal: Proposal) {
    return this.button(event, { kind: 'approve', proposalId: proposal.proposalId, revision: proposal.revision });
  }

  async processText(key: LineEventKey, model: Exclude<LanguageModel, string>) {
    const event = this.requireEvent(this.inbox.text(key));
    const result = await assess(this.cases, { actorId: event.actorId, eventId: requestId(event), prompt: event.text }, model);
    if (result.kind === 'pending') return { ...result, button: this.approvalButton(event, result.proposal) };
    if (result.kind !== 'ask' || !result.archiveCandidate) return result;
    return { ...result, button: this.button(event, { kind: 'select', requestEventId: result.requestEventId,
      revision: result.revision, ...result.archiveCandidate }) };
  }

  processPostback(key: LineEventKey) {
    const event = this.requireEvent(this.inbox.postback(key));
    const row = this.db.prepare(`
      SELECT command FROM line_case_actions WHERE data=? AND destination=? AND providerId=? AND userId=? AND actorId=?
    `).get(event.data, event.destination, event.providerId, event.userId, event.actorId);
    if (typeof row?.command !== 'string') throw new Rejected('按鈕無法使用');
    const action = command.parse(JSON.parse(row.command));
    const identity = { actorId: event.actorId, eventId: event.data };
    if (action.kind === 'approve') {
      const operation = this.cases.approve({ ...identity, proposalId: action.proposalId, revision: action.revision });
      return { kind: 'recorded' as const, operation };
    }
    const selected = this.cases.selectArchive({ ...identity, intent: 'propose-archive', requestEventId: action.requestEventId,
      revision: action.revision, caseId: action.caseId, sourceId: action.sourceId, sourceVersion: action.sourceVersion });
    if (selected.kind !== 'pending') return selected;
    return { ...selected, button: this.approvalButton(event, selected.proposal) };
  }
}
