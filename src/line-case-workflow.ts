import { createHash, randomBytes } from 'node:crypto';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import { assess, assessRejection } from './agent.js';
import type { CaseLedger } from './case-ledger.js';
import { caseListPageSize, CaseRegistry, parseCaseCommand } from './case-registry.js';
import type { CaseSql } from './case-sql.js';
import { approval, archiveSelection, attachmentChoice, caseId, eventId, Rejected, request,
  type AttachmentChoice, type CaseId, type OperationKey, type Proposal, type ProposalId, type SourceId } from './domain.js';
import { attachmentMetadata } from './line-attachments.js';
import { groupBindingCommand, lineActionData, lineActionPrefix, type LineEventKey, type LineEventKind, type LineFileEvent,
  type LineInboxEvent, type LineTextEvent, type LinePostbackEvent } from './line-events.js';
import { groupCode, hasVisibleGroupCases, LineGroups, parseGroupCommand } from './line-groups.js';
import type { LineButton, LineReplyMessage, ReplyDraft } from './line-reply.js';
import { isArchiveCloseText, LineRejections, rejectionReason, rejectionReasonPrefix } from './line-rejections.js';

const command = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('confirm-group-binding'), code: groupCode, caseId }),
  z.object({ kind: z.literal('register-another-case'), requestId: eventId }),
  z.object({ kind: z.literal('case-list-next'), after: caseId }),
  archiveSelection.omit({ actorId: true, eventId: true, intent: true }).extend({ kind: z.literal('select') }),
  approval.omit({ actorId: true, eventId: true }).extend({
    kind: z.literal('approve'), driveExcerpt: z.literal(true).optional(), driveFile: z.literal(true).optional(),
  }),
  approval.omit({ actorId: true, eventId: true }).extend({ kind: z.literal('reject') }),
  attachmentChoice.extend({ kind: z.literal('select-attachment'), caseId }),
  attachmentChoice.extend({ kind: z.literal('attachment-next'), after: caseId }),
]);
type Command = z.infer<typeof command>;

export type LineChannel = {
  destination: string;
  providerId: string;
  actorsByLineUserId: ReadonlyMap<string, string>;
  caseFolderId?: string;
};

function requestId(key: LineEventKey) {
  return eventId.parse('line-request:' + createHash('sha256').update(JSON.stringify([key.destination, key.webhookEventId])).digest('hex'));
}

const operationText = {
  prepared: '已批准歸檔，正在等待處理。',
  blocked: '歸檔暫停，請重新檢查批准與權限。',
  dispatching: '歸檔正在處理。',
  succeeded: '歸檔已完成。',
  failed: '歸檔未完成。',
  unknown: '歸檔結果待核對。',
};

const caseHelp = {
  'register-usage': '請填寫案別、客戶及案由。例：//登記案號 民事 範例客戶甲 侵權行為。可在最後加「｜法院案號」和正式案號。',
  'list-usage': '請直接輸入 //已登記案號。',
  'folder-unavailable': '尚未設定案件的私人 Drive 資料夾，暫時無法登記。',
};

const reasonInstruction = '請直接回覆原因。';
const attachmentResend = '原附件已無法使用。請重新傳送附件，再選擇正確案件。';
const reasonInputText = {
  busy: '目前還有一張已拒絕的提案待填原因。請先回覆該提案的拒絕原因，再回來拒絕這張。',
  'no-pending': '目前沒有待填原因的提案。請先在要拒絕的案件卡按「拒絕」。',
  invalid: '請輸入 1 到 1000 字的拒絕原因。',
  processing: '上一則拒絕原因還在處理。請等候回覆後再補充。',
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
  file?(key: LineEventKey): LineFileEvent | undefined;
}

export class LineCaseWorkflow {
  private readonly channel: LineChannel;
  private readonly rejections: LineRejections;
  private readonly registry: CaseRegistry;
  private readonly groups: LineGroups;

  constructor(private readonly sql: CaseSql, readonly inbox: LineEventsReader, private readonly cases: CaseLedger,
    channel: LineChannel, private readonly assertCurrent?: () => void,
    private readonly queueDriveArchive?: (key: OperationKey, proposal: ProposalId, userId: string) => void,
    private readonly now = Date.now) {
    this.channel = { ...channel, actorsByLineUserId: new Map(channel.actorsByLineUserId) };
    this.rejections = new LineRejections(sql, cases, now, assertCurrent);
    this.registry = new CaseRegistry(sql, now, assertCurrent);
    this.groups = new LineGroups(sql, now, assertCurrent);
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
    const labels = {
      select: '選擇此案件與來源', approve: '批准歸檔', reject: '拒絕',
      'register-another-case': '確認另立一案', 'case-list-next': '下一頁案件', 'confirm-group-binding': '確認綁定',
      'select-attachment': '選這案', 'attachment-next': '更多案件',
    } satisfies Record<Command['kind'], string>;
    return {
      type: 'postback' as const,
      label: labels[kind],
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
    if (attachmentMetadata(this.sql, proposal.sourceId)) {
      return { kind: 'approve', proposalId: proposal.proposalId, revision: proposal.revision, driveFile: true };
    }
    return { kind: 'approve', proposalId: proposal.proposalId, revision: proposal.revision,
      driveExcerpt: this.queueDriveArchive ? true : undefined };
  }

  private rejectionAction(proposal: Proposal) {
    return { kind: 'reject' as const, proposalId: proposal.proposalId, revision: proposal.revision };
  }

  private proposalButtons(event: LineInboxEvent, proposal: Proposal) {
    return {
      button: this.button(event, this.approvalAction(proposal)),
      rejectButton: this.button(event, this.rejectionAction(proposal)),
    };
  }

  private buttonsForDelivery(event: LineInboxEvent, proposal: Proposal, draft: Extract<ReplyDraft, { kind: 'pending' }>) {
    const button = this.buttonForReply(event, draft.button, this.approvalAction(proposal));
    if (!draft.rejectButton) return { button };
    return { button, buttons: [button, this.buttonForReply(event, draft.rejectButton, this.rejectionAction(proposal))] };
  }

  private ownedAttachment(event: LineInboxEvent, id: SourceId) {
    const attachment = attachmentMetadata(this.sql, id);
    if (!attachment || attachment.userId !== event.userId || attachment.actorId !== event.actorId
      || attachment.destination !== event.destination || attachment.providerId !== event.providerId) {
      throw new Rejected('附件無法使用');
    }
    return attachment;
  }

  private requireAttachment(event: LineInboxEvent, id: SourceId) {
    const attachment = this.ownedAttachment(event, id);
    if (!attachment.available || attachment.expiresAt <= this.now()) throw new Rejected('附件無法使用');
    return attachment;
  }

  attachmentChoices(event: LineInboxEvent, target: AttachmentChoice, after: CaseId | null = null):
    Extract<ReplyDraft, { kind: 'attachment' }> {
    this.requireEvent(event);
    const attachment = this.requireAttachment(event, target.sourceId);
    const scope = attachment.groupId ? { ...attachment, groupId: attachment.groupId } : undefined;
    const prior = target.reselectionEventId
      ? this.cases.attachmentReselection(event.actorId, target.sourceId, target.reselectionEventId) : undefined;
    const cases = this.cases.attachmentCases(event.actorId, after, prior?.caseId ?? null, scope);
    const choices = cases.slice(0, 10).map(({ caseId }) => ({
      caseId, button: this.button(event, { kind: 'select-attachment', ...target, caseId }),
    }));
    const cursor = choices.at(-1)?.caseId;
    const next = cases.length > choices.length && cursor ? {
      after: cursor, button: this.button(event, { kind: 'attachment-next', ...target, after: cursor }),
    } : undefined;
    return { kind: 'attachment', ...target, choices, next };
  }

  permitsFileIntake(event: LineFileEvent) {
    this.requireEvent(event);
    return !event.groupId || hasVisibleGroupCases(this.sql, { ...event, groupId: event.groupId }, event.actorId);
  }

  processAttachment(event: LineFileEvent, id: SourceId): ReplyDraft {
    this.requireEvent(event);
    if (event.groupId) {
      if (!this.permitsFileIntake(event)) return { kind: 'group-file-unavailable' };
      this.requireAttachment(event, id);
      return { kind: 'group-handoff', code: this.groups.issue(event, requestId(event), id) };
    }
    const replacement = this.queueDriveArchive && this.cases.replaceAttachment(event);
    if (!replacement) return this.attachmentChoices(event, { sourceId: id });
    if (replacement.kind !== 'pending') return replacement;
    return { ...replacement, ...this.proposalButtons(event, replacement.proposal) };
  }

  private caseList(event: LineInboxEvent, after: CaseId | null = null): Extract<ReplyDraft, { kind: 'case-list' }> {
    const found = this.registry.list(event.actorId, after);
    const ids = found.slice(0, caseListPageSize);
    const cursor = ids.at(-1);
    const next = found.length > ids.length && cursor
      ? { after: cursor, button: this.button(event, { kind: 'case-list-next', after: cursor }) } : undefined;
    return { kind: 'case-list', ids, next };
  }

  private processCaseCommand(event: LineTextEvent, input: NonNullable<ReturnType<typeof parseCaseCommand>>):
    Extract<ReplyDraft, { kind: 'case-list' | 'case-command-help' | 'case-registered' | 'case-registration-confirm' }> {
    if (input.kind === 'list') return this.caseList(event);
    if (input.kind !== 'register') return { kind: 'case-command-help', issue: input.kind };
    const folder = this.channel.caseFolderId;
    if (!folder) return { kind: 'case-command-help', issue: 'folder-unavailable' };
    const result = this.registry.submit(requestId(event), event, input.details, folder);
    if (result.kind === 'case-registered') return result;
    return { ...result, button: this.button(event, { kind: 'register-another-case', requestId: result.requestId }) };
  }

  async processText(key: LineEventKey, model?: Exclude<LanguageModel, string>) {
    const event = this.requireEvent(this.inbox.text(key));
    if (event.groupId) {
      if (event.text.trim() !== groupBindingCommand) throw new Rejected('群組指令無法使用');
      return { kind: 'group-handoff' as const, code: this.groups.issue(event, requestId(event), null) };
    }
    const groupCommand = parseGroupCommand(event.text);
    if (groupCommand?.kind === 'usage') return { kind: 'group-command-help' as const };
    if (groupCommand?.kind === 'file') {
      return this.attachmentChoices(event, { sourceId: this.groups.file(event, groupCommand.code) });
    }
    if (groupCommand?.kind === 'bind') {
      const { code, caseId } = groupCommand;
      this.groups.bindingForReply(event, code, caseId);
      return { kind: 'group-binding-confirm' as const, code, caseId,
        button: this.button(event, { kind: 'confirm-group-binding', code, caseId }) };
    }
    const caseCommand = parseCaseCommand(event.text);
    if (caseCommand) return this.processCaseCommand(event, caseCommand);
    if (isArchiveCloseText(event.text)) {
      return this.rejections.close(event, requestId(event), event.text.trim())
        ? { kind: 'rejection-guidance' as const }
        : { kind: 'rejection-input' as const, issue: 'no-pending' as const };
    }
    if (this.isRejectionReason(event)) return this.processRejectionReason(event, model);
    const input = { actorId: event.actorId, eventId: requestId(event), prompt: event.text };
    const result = model === undefined ? this.restoreText(input) : await assess(this.cases, input, model);
    if (result.kind === 'pending') return { ...result, ...this.proposalButtons(event, result.proposal) };
    if (result.kind !== 'ask' || !result.archiveCandidate) return result;
    return { ...result, button: this.button(event, { kind: 'select', requestEventId: result.requestEventId,
      revision: result.revision, ...result.archiveCandidate }) };
  }

  handlesTextWithoutModel(event: LineTextEvent) {
    return event.groupId !== undefined || parseGroupCommand(event.text) !== undefined
      || parseCaseCommand(event.text) !== undefined || this.isRejectionReason(event);
  }

  private isRejectionReason(event: LineTextEvent) {
    return isArchiveCloseText(event.text) || rejectionReasonPrefix.test(event.text.trim())
      || this.rejections.acceptsReason(event, requestId(event));
  }

  private async processRejectionReason(event: LineTextEvent, model?: Exclude<LanguageModel, string>): Promise<
    Extract<ReplyDraft, { kind: 'rejection-guidance' | 'rejection-input' | 'attachment' }>
  > {
    const reason = rejectionReason.safeParse(event.text.trim().replace(rejectionReasonPrefix, '').trim());
    if (!reason.success) return { kind: 'rejection-input', issue: 'invalid' };
    const key = requestId(event);
    const saved = this.rejections.recordReason(event, key, reason.data);
    if (!saved) return { kind: 'rejection-input', issue: 'no-pending' };
    if (saved.kind === 'processing') return { kind: 'rejection-input', issue: 'processing' };
    if (!saved.decision) {
      const decision = model ? await assessRejection(model, saved.reasons) : 'clarify';
      this.rejections.saveDecision(event, key, decision);
    }
    const { proposal, decision } = this.rejections.decisionForReply(event, key);
    if (decision === 'reselect' && this.queueDriveArchive) {
      const file = attachmentMetadata(this.sql, proposal.sourceId);
      if (file?.available && file.expiresAt > this.now()) {
        return this.attachmentChoices(event, { sourceId: proposal.sourceId, reselectionEventId: key });
      }
    }
    return { kind: 'rejection-guidance' };
  }

  private restoreText(input: z.input<typeof request>) {
    const parsed = request.safeParse(input);
    const saved = parsed.success ? this.cases.begin(parsed.data) : undefined;
    return { ...(saved ?? { kind: 'unfinished' as const }), trace: [] };
  }

  processPostback(key: LineEventKey) {
    const event = this.requireEvent(this.inbox.postback(key));
    if (event.groupId) throw new Rejected('請在私訊處理案件');
    const action = this.loadCommand(event, event.data);
    if (action.kind === 'confirm-group-binding') {
      this.groups.confirm(event, action.code, action.caseId);
      return { kind: 'group-bound' as const, code: action.code, caseId: action.caseId };
    }
    if (action.kind === 'register-another-case') return this.registry.confirm(action.requestId, event, this.channel.caseFolderId);
    if (action.kind === 'case-list-next') return this.caseList(event, action.after);
    const identity = { actorId: event.actorId, eventId: event.data };
    if (action.kind === 'reject') {
      return this.rejections.start(event, action) === 'busy'
        ? { kind: 'rejection-input' as const, issue: 'busy' as const }
        : { kind: 'rejection-prompt' as const, proposalId: action.proposalId };
    }
    if (action.kind === 'approve') {
      const queue = this.queueDriveArchive;
      if ((action.driveFile && !queue) || action.driveExcerpt !== (queue && !action.driveFile ? true : undefined)) {
        throw new Rejected('批准方式已變更');
      }
      const operation = this.cases.approve({ ...identity, proposalId: action.proposalId, revision: action.revision },
        queue && ((key, proposal) => queue(key, proposal, event.userId)), action.driveFile ? 'file' : 'excerpt');
      return { kind: 'recorded' as const, operation };
    }
    if (action.kind === 'attachment-next' || action.kind === 'select-attachment') {
      const target = attachmentChoice.parse(action);
      if (target.reselectionEventId) {
        const file = this.ownedAttachment(event, target.sourceId);
        if (!file.available || file.expiresAt <= this.now()) {
          return { kind: 'attachment-unavailable' as const, reselection: true as const };
        }
      }
      if (action.kind === 'attachment-next') return this.attachmentChoices(event, target, action.after);
      if (!this.queueDriveArchive) throw new Rejected('Google Drive 歸檔尚未啟用');
      this.requireAttachment(event, action.sourceId);
      const selected = this.cases.selectAttachment({ ...identity, eventId: eventId.parse(identity.eventId),
        userId: event.userId, ...target, caseId: action.caseId });
      if (selected.kind !== 'pending') return selected;
      return { ...selected, ...this.proposalButtons(event, selected.proposal) };
    }
    const selected = this.cases.selectArchive({ ...identity, intent: 'propose-archive', requestEventId: action.requestEventId,
      revision: action.revision, caseId: action.caseId, sourceId: action.sourceId, sourceVersion: action.sourceVersion });
    if (selected.kind !== 'pending') return selected;
    return { ...selected, ...this.proposalButtons(event, selected.proposal) };
  }

  messageForDelivery(key: LineEventKey, kind: LineEventKind, userId: string, draft: ReplyDraft): LineReplyMessage {
    const event = this.requireEvent(kind === 'text' ? this.inbox.text(key)
      : kind === 'file' ? this.inbox.file?.(key) : this.inbox.postback(key));
    if (event.userId !== userId) throw new Rejected('收件者已失效');
    if (event.groupId) {
      if (draft.kind === 'group-handoff') return { text: this.groups.publicHint(event, requestId(event), draft.code) };
      if (draft.kind === 'group-file-unavailable') return { text: '此附件目前無法處理。可由有權限的律師在私訊重新提交。' };
      throw new Rejected('僅可在私訊顯示案件資料');
    }
    switch (draft.kind) {
      case 'group-handoff':
      case 'group-file-unavailable':
        throw new Rejected('群組回覆來源不符');
      case 'group-command-help':
        return { text: '請使用群組提供的代碼。\n綁定請輸入 //綁定群組 代碼 內部案件ID。\n處理附件請輸入 //群組附件 代碼。' };
      case 'group-binding-confirm': {
        const name = this.groups.bindingForReply(event, draft.code, draft.caseId);
        return { text: `要將代碼 ${draft.code} 所對應的群組綁定到案件「${name}」（${draft.caseId}）嗎？`,
          button: this.buttonForReply(event, draft.button, { kind: 'confirm-group-binding', code: draft.code, caseId: draft.caseId }) };
      }
      case 'group-bound': {
        const name = this.groups.bindingForReply(event, draft.code, draft.caseId, true);
        return { text: `群組已綁定案件「${name}」（${draft.caseId}）。` };
      }
      case 'case-command-help':
        return { text: caseHelp[draft.issue] };
      case 'case-registered': {
        const [entry] = this.registry.visibleEntries(event.actorId, [draft.caseId]);
        if (!entry) throw new Rejected('案件已無法查閱');
        return { text: `已登記案件 ${entry.name}\n內部案件 ID ${entry.caseId}\n法院案號 ${entry.courtNumber ?? '尚未登記'}` };
      }
      case 'case-registration-confirm': {
        const { category, client, matter, courtNumber } = this.registry.confirmation(draft.requestId, event, this.channel.caseFolderId);
        const fields = [category, client, matter].join('・');
        return { text: `請確認要另立一案。\n${fields}\n法院案號 ${courtNumber ?? '尚未登記'}`,
          button: this.buttonForReply(event, draft.button, { kind: 'register-another-case', requestId: draft.requestId }) };
      }
      case 'case-list': {
        const entries = this.registry.visibleEntries(event.actorId, draft.ids);
        const lines = entries.map(({ name, caseId, courtNumber }) => {
          const title = name.length > 200 ? name.slice(0, 199).toWellFormed() + '…' : name;
          return `${title}\n內部案件 ID ${caseId}\n法院案號 ${courtNumber ?? '尚未登記'}`;
        });
        const text = lines.join('\n\n') || '這一頁沒有可查閱的案件。';
        return draft.next ? { text, button: this.buttonForReply(event, draft.next.button,
          { kind: 'case-list-next', after: draft.next.after }) } : { text };
      }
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
        const attachment = attachmentMetadata(this.sql, p.sourceId);
        if (attachment) {
          this.requireAttachment(event, p.sourceId);
          return { text: `待批准歸檔｜將把原始 LINE 附件存入 Google Drive\n附件 ${attachment.fileName}（${attachment.byteCount} bytes）\n案件 ${p.caseId}\n目的地 ${p.destination}`,
            ...this.buttonsForDelivery(event, p, draft) };
        }
        const title = this.queueDriveArchive ? '待批准歸檔｜將把此版本的來源摘錄存成 Google Drive 文字檔' : '待批准歸檔';
        return { text: `${title}\n案件 ${p.caseId}，來源 ${p.sourceId} 第 ${p.sourceVersion} 版\n目的地 ${p.destination}`,
          ...this.buttonsForDelivery(event, p, draft) };
      }
      case 'rejection-prompt': {
        if (!('data' in event)) throw new Rejected('拒絕按鈕已失效');
        const action = this.loadCommand(event, event.data);
        if (action.kind !== 'reject' || action.proposalId !== draft.proposalId) throw new Rejected('拒絕按鈕已失效');
        const awaiting = this.rejections.shouldPrompt(event, draft.proposalId);
        return { text: awaiting ? '已拒絕這張歸檔提案。' + reasonInstruction : '這張歸檔提案已拒絕，原因已記錄。' };
      }
      case 'rejection-guidance':
        if (!('text' in event)) throw new Rejected('拒絕原因回覆已失效');
        return { text: this.rejectionGuidance(event) };
      case 'rejection-input':
        return { text: reasonInputText[draft.issue] };
      case 'recorded': {
        const current = this.cases.operationForReply(event.actorId, draft.operation.operationKey);
        if (this.queueDriveArchive && (current.state === 'prepared' || current.state === 'dispatching')) {
          return { text: operationText[current.state] + '可再次按「批准歸檔」查看進度。' };
        }
        return { text: operationText[current.state] };
      }
      case 'unfinished':
        return { text: '這次未能完成處理，請重新提出請求。' };
      case 'attachment-unavailable':
        return { text: draft.reselection ? attachmentResend : '無法取得附件。請重新傳送 1 MiB 以內的 LINE 檔案。' };
      case 'attachment':
        return this.attachmentMessage(event, draft);
    }
  }

  private rejectionGuidance(event: LineTextEvent) {
    const key = requestId(event);
    const { proposal, decision } = this.rejections.decisionForReply(event, key);
    const file = attachmentMetadata(this.sql, proposal.sourceId);
    const guidance = {
      clarify: '需要改選案件、補傳資料，還是結束這次歸檔？請直接補充。',
      reselect: file
        ? attachmentResend
        : '請提供正確的案件編號、來源及版本。新提案會請您另行批准。',
      replace: '請提供完整或更新後的來源 ID 及版本，再確認新提案。',
      close: '這次歸檔已結束。',
    };
    if (decision === 'replace' && file) {
      if (!this.queueDriveArchive) return '已記錄拒絕原因。Google Drive 歸檔尚未啟用。';
      if (file.groupId) return '已記錄拒絕原因。請在原群組傳送更新的附件，再到私訊選案並另行批准。';
      if (!this.rejections.waitingForAttachment(event, key, proposal.proposalId)) {
        return '已記錄拒絕原因。這張提案已無待補傳的附件。';
      }
      return `已記錄拒絕原因。請傳送更新後的附件。期限內收到的下一個有效附件會沿用案件 ${proposal.caseId}，新提案仍須另行批准。`;
    }
    return '已記錄拒絕原因。' + guidance[decision];
  }

  private attachmentMessage(event: LineInboxEvent, draft: Extract<ReplyDraft, { kind: 'attachment' }>): LineReplyMessage {
    const target = attachmentChoice.parse(draft);
    if (target.reselectionEventId && 'text' in event && target.reselectionEventId !== requestId(event)) {
      throw new Rejected('附件重選已失效');
    }
    const file = this.ownedAttachment(event, target.sourceId);
    if (!file.available || file.expiresAt <= this.now()) {
      if (target.reselectionEventId) return { text: attachmentResend };
      throw new Rejected('附件無法使用');
    }
    const received = target.reselectionEventId
      ? `使用原附件 ${file.fileName} 重新選案。`
      : `已接收附件 ${file.fileName}。`;
    if (!this.queueDriveArchive) return { text: received + 'Google Drive 歸檔尚未啟用。' };
    if (target.reselectionEventId) {
      this.cases.attachmentReselection(event.actorId, target.sourceId, target.reselectionEventId);
    }
    const choices = new Map(draft.choices.map(choice => [choice.caseId, choice.button]));
    const scope = file.groupId ? { ...file, groupId: file.groupId } : undefined;
    const visible = this.cases.attachmentCasesForReply(event.actorId, [...choices.keys()], scope);
    const cards = visible.map(({ caseId, name, sameName }) => {
      const button = choices.get(caseId);
      if (!button) throw new Rejected('選案按鈕已失效');
      const displayName = name.trim() || caseId;
      const characters = [...displayName];
      const shortened = characters.length > 100;
      const title = shortened ? characters.slice(0, 99).join('') + '…' : displayName;
      return {
        title,
        ...((sameName || shortened) && title !== caseId ? { detail: `案號 ${caseId}` } : {}),
        button: this.buttonForReply(event, button, { kind: 'select-attachment', ...target, caseId }),
      };
    });
    if (draft.next) cards.push({
      title: '還有其他案件',
      button: this.buttonForReply(event, draft.next.button,
        { kind: 'attachment-next', ...target, after: draft.next.after }),
    });
    if (cards.length === 0) return { text: received + '目前沒有可選擇的案件。' };
    const instruction = scope ? '請選擇這份群組附件要歸到哪個案件，再另行批准。' : '選案後，再另行批准歸檔。';
    return { text: received + instruction, cards };
  }
}
