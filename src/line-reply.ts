import { z } from 'zod';
import { caseListPageSize } from './case-registry.js';
import { archiveSelection, attachmentChoice, caseId, eventId, operation, proposal, source } from './domain.js';
import { lineActionData } from './line-events.js';
import { groupCode } from './line-groups.js';

const button = z.object({ type: z.literal('postback'), label: z.string(), data: lineActionData });
export type LineButton = z.infer<typeof button>;

export const replyDraft = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask'), question: z.string(), requestEventId: eventId, expiresAt: z.int(),
    archiveCandidate: archiveSelection.pick({ caseId: true, sourceId: true, sourceVersion: true }).optional(),
    button: button.optional() }),
  z.object({ kind: z.literal('answer'), source }),
  z.object({ kind: z.literal('group-handoff'), code: groupCode }),
  z.object({ kind: z.literal('group-file-unavailable') }),
  z.object({ kind: z.literal('group-command-help') }),
  z.object({ kind: z.literal('group-binding-confirm'), code: groupCode, caseId, button }),
  z.object({ kind: z.literal('group-bound'), code: groupCode, caseId }),
  z.object({ kind: z.literal('case-command-help'), issue: z.enum(['register-usage', 'list-usage', 'folder-unavailable']) }),
  z.object({ kind: z.literal('case-registered'), caseId }),
  z.object({ kind: z.literal('case-registration-confirm'), requestId: eventId, button }),
  z.object({ kind: z.literal('case-list'), ids: z.array(caseId).max(caseListPageSize),
    next: z.object({ after: caseId, button }).optional() }),
  attachmentChoice.extend({ kind: z.literal('attachment'), choices: z.array(z.object({ caseId, button })).max(10),
    next: z.object({ after: caseId, button }).optional() }),
  z.object({ kind: z.literal('attachment-unavailable'), reselection: z.literal(true).optional() }),
  z.object({ kind: z.literal('pending'), proposal, button, rejectButton: button.optional() }),
  z.object({ kind: z.literal('rejection-prompt'), proposalId: proposal.shape.proposalId }),
  z.object({ kind: z.literal('rejection-guidance') }),
  z.object({ kind: z.literal('rejection-input'), issue: z.enum(['busy', 'no-pending', 'invalid', 'processing']) }),
  z.object({ kind: z.literal('recorded'), operation }),
  z.object({ kind: z.literal('unfinished') }),
]);
export type ReplyDraft = z.infer<typeof replyDraft>;

export type LineCard = { title: string; detail?: string; button: LineButton };

export type LineReplyMessage = { text: string } & (
  | { cards: LineCard[]; button?: never; buttons?: never }
  | { cards?: never; button?: LineButton; buttons?: LineButton[] }
);
