import { z } from 'zod';
import { archiveSelection, eventId, operation, proposal, source } from './domain.js';
import { lineActionData } from './line-events.js';

const button = z.object({ type: z.literal('postback'), label: z.string(), data: lineActionData });
export type LineButton = z.infer<typeof button>;

export const replyDraft = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask'), question: z.string(), requestEventId: eventId, expiresAt: z.int(),
    archiveCandidate: archiveSelection.pick({ caseId: true, sourceId: true, sourceVersion: true }).optional(),
    button: button.optional() }),
  z.object({ kind: z.literal('answer'), source }),
  z.object({ kind: z.literal('pending'), proposal, button }),
  z.object({ kind: z.literal('recorded'), operation }),
  z.object({ kind: z.literal('unfinished') }),
]);
export type ReplyDraft = z.infer<typeof replyDraft>;

export type LineReplyMessage = { text: string; button?: LineButton };
