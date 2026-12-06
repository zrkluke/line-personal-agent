import { createHash, randomBytes } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { assess } from './agent.js';
import type { CaseLedger } from './case-ledger.js';
import type { CaseSql } from './case-sql.js';
import { approval, archiveSelection, Rejected, request, type OperationKey, type Proposal, type ProposalId } from './domain.js';
import { lineActionData, lineActionPrefix, type LineEventKey, type LineEventKind, type LineInboxEvent, type LineTextEvent, type LinePostbackEvent } from './line-events.js';
import type { LineButton, LineReplyMessage, ReplyDraft } from './line-reply.js';

const command = z.discriminatedUnion('kind', [
  archiveSelection.omit({ actorId: true, eventId: true, intent: true }).extend({ kind: z.literal('select') }),
  approval.omit({ actorId: true, eventId: true }).extend({ kind: z.literal('approve'), driveExcerpt: z.literal(true).optional() }),
]);
type Command = z.infer<typeof command>;

export type LineChannel = {
  destination: string;
  providerId: string;
  actorsByLineUserId: ReadonlyMap<string, string>;
};

function requestId(key: LineEventKey): string {
  return 'line-request:' + createHash('sha256').update(JSON.stringify([key.destination, key.webhookEventId])).digest('hex');
}

const operationText = {
  prepared: '已批准歸檔，正在等待處理。',
  blocked: '歸檔暫停，請重新檢查批准與權限。',
  dispatching: '歸檔正在處理。',
  succeeded: '歸檔已完成。',
  failed: '歸檔未完成。',
  unknown: '歸檔結果待核對。',
};

export const lineCommandSchema = `
  CREATE TABLE IF NOT EXISTS line_case_actions (
    data TEXT PRIMARY KEY, destination TEXT NOT NULL, providerId TEXT NOT NULL,
    userId TEXT NOT NULL, actorId TEXT NOT NULL, command TEXT NOT NULL,
    UNIQUE(destination, providerId, userId, actorId, command)
  ) STRICT;
`;

export interface LineEventsReader {
  text(key: LineEventKey): LineTextEvent | undefined;
  postback(key: LineEventKey): LinePostbackEvent | undefined;
}

export class LineCaseWorkflow {
  private readonly channel: LineChannel;

  constructor(private readonly sql: CaseSql, readonly inbox: LineEventsReader, private readonly cases: CaseLedger,
    channel: LineChannel, private readonly assertCurrent?: () => void,
    private readonly queueDriveArchive?: (key: OperationKey, proposal: ProposalId, userId: string) => void) {
    this.channel = { ...channel, actorsByLineUserId: new Map(channel.actorsByLineUserId) };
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
    const data = this.sql.transaction(() => {
      this.assertCurrent?.();
      this.sql.write(`
        INSERT INTO line_case_actions (destination,providerId,userId,actorId,command,data) VALUES (?,?,?,?,?,?)
        ON CONFLICT (destination,providerId,userId,actorId,command) DO NOTHING
      `, ...scope, token);
      const row = this.sql.one(`
        SELECT data FROM line_case_actions WHERE destination=? AND providerId=? AND userId=? AND actorId=? AND command=?
      `, ...scope);
      return lineActionData.parse(row?.data);
    });
    return this.buttonData(data, action.kind);
  }

  private buttonData(data: string, kind: Command['kind']): LineButton {
    return {
      type: 'postback' as const,
      label: kind === 'select' ? '選擇此案件與來源' : '批准歸檔',
      data,
    };
  }

  private loadCommand(event: LineInboxEvent, data: string) {
    const row = this.sql.one(`
      SELECT command FROM line_case_actions WHERE data=? AND destination=? AND providerId=? AND userId=? AND actorId=?
    `, data, event.destination, event.providerId, event.userId, event.actorId);
    if (typeof row?.command !== 'string') throw new Rejected('按鈕無法使用');
    return command.parse(JSON.parse(row.command));
  }

  private buttonForReply(event: LineInboxEvent, button: LineButton, intended: Command) {
    const stored = this.loadCommand(event, button.data);
    if (JSON.stringify(stored) !== JSON.stringify(command.parse(intended))) throw new Rejected('按鈕已失效');
    return this.buttonData(button.data, intended.kind);
  }

  private approvalAction(proposal: Proposal): Command {
    return { kind: 'approve', proposalId: proposal.proposalId, revision: proposal.revision,
      driveExcerpt: this.queueDriveArchive ? true : undefined };
  }

  private approvalButton(event: LineInboxEvent, proposal: Proposal) {
    return this.button(event, this.approvalAction(proposal));
  }

  async processText(key: LineEventKey, model?: Exclude<LanguageModel, string>) {
    const event = this.requireEvent(this.inbox.text(key));
    const input = { actorId: event.actorId, eventId: requestId(event), prompt: event.text };
    const result = model === undefined ? this.restoreText(input) : await assess(this.cases, input, model);
    if (result.kind === 'pending') return { ...result, button: this.approvalButton(event, result.proposal) };
    if (result.kind !== 'ask' || !result.archiveCandidate) return result;
    return { ...result, button: this.button(event, { kind: 'select', requestEventId: result.requestEventId,
      revision: result.revision, ...result.archiveCandidate }) };
  }

  private restoreText(input: z.input<typeof request>) {
    const parsed = request.safeParse(input);
    const saved = parsed.success ? this.cases.begin(parsed.data) : undefined;
    return { ...(saved ?? { kind: 'unfinished' as const }), trace: [] };
  }

  processPostback(key: LineEventKey) {
    const event = this.requireEvent(this.inbox.postback(key));
    const action = this.loadCommand(event, event.data);
    const identity = { actorId: event.actorId, eventId: event.data };
    if (action.kind === 'approve') {
      const queue = this.queueDriveArchive;
      if (action.driveExcerpt !== (queue ? true : undefined)) throw new Rejected('批准方式已變更');
      const operation = this.cases.approve({ ...identity, proposalId: action.proposalId, revision: action.revision },
        queue && ((key, proposal) => queue(key, proposal, event.userId)));
      return { kind: 'recorded' as const, operation };
    }
    const selected = this.cases.selectArchive({ ...identity, intent: 'propose-archive', requestEventId: action.requestEventId,
      revision: action.revision, caseId: action.caseId, sourceId: action.sourceId, sourceVersion: action.sourceVersion });
    if (selected.kind !== 'pending') return selected;
    return { ...selected, button: this.approvalButton(event, selected.proposal) };
  }

  messageForDelivery(key: LineEventKey, kind: LineEventKind, userId: string, draft: ReplyDraft): LineReplyMessage {
    const event = this.requireEvent(kind === 'text' ? this.inbox.text(key) : this.inbox.postback(key));
    if (event.userId !== userId) throw new Rejected('收件者已失效');
    switch (draft.kind) {
      case 'answer': {
        const current = this.cases.sourceForReply(event.actorId, draft.source);
        return { text: `${current.excerpt}\n來源 ${current.sourceId} 第 ${current.version} 版` };
      }
      case 'ask': {
        if (!('text' in event) || draft.requestEventId !== requestId(event)) throw new Rejected('補問已失效');
        const ask = this.cases.askForReply(request.parse({ actorId: event.actorId,
          eventId: draft.requestEventId, prompt: event.text }));
        if (!ask.archiveCandidate || !draft.button) return { text: ask.question };
        return { text: ask.question, button: this.buttonForReply(event, draft.button, { kind: 'select',
          requestEventId: ask.requestEventId, revision: ask.revision, ...ask.archiveCandidate }) };
      }
      case 'pending': {
        const p = this.cases.proposalForReply(event.actorId, draft.proposal);
        const title = this.queueDriveArchive ? '待批准歸檔｜將把此版本的來源摘錄存成 Google Drive 文字檔' : '待批准歸檔';
        return { text: `${title}\n案件 ${p.caseId}，來源 ${p.sourceId} 第 ${p.sourceVersion} 版\n目的地 ${p.destination}`,
          button: this.buttonForReply(event, draft.button, this.approvalAction(p)) };
      }
      case 'recorded': {
        const current = this.cases.operationForReply(event.actorId, draft.operation.operationKey);
        if (this.queueDriveArchive && (current.state === 'prepared' || current.state === 'dispatching')) {
          return { text: operationText[current.state] + '可再次按「批准歸檔」查看進度。' };
        }
        return { text: operationText[current.state] };
      }
      case 'unfinished':
        return { text: '這次未能完成處理，請重新提出請求。' };
    }
  }
}
