import { z } from 'zod';

const id = z.string().min(1).max(128);
export const actorId = id.brand<'ActorId'>();
export const caseId = id.brand<'CaseId'>();
export const sourceId = id.brand<'SourceId'>();
export const eventId = id.brand<'EventId'>();
export const proposalId = id.brand<'ProposalId'>();
export const operationKey = id.brand<'OperationKey'>();
export const driveFileId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const version = z.number().int().positive();
export type ActorId = z.infer<typeof actorId>;
export type CaseId = z.infer<typeof caseId>;
export type SourceId = z.infer<typeof sourceId>;
export type EventId = z.infer<typeof eventId>;
export type ProposalId = z.infer<typeof proposalId>;
export type OperationKey = z.infer<typeof operationKey>;

export const caseSummary = z.object({ caseId, name: z.string() });
export const source = z.object({ sourceId, caseId, version, excerpt: z.string() });
export type Source = z.infer<typeof source>;
export const proposal = z.object({
  proposalId, actorId, caseId, sourceId, sourceVersion: version, revision: version,
  destination: id, reason: z.string(), expiresAt: z.number().int(),
});
export type Proposal = z.infer<typeof proposal>;
export const approval = z.strictObject({ actorId, eventId, proposalId, revision: version });
export const rejectionDecision = z.enum(['clarify', 'reselect', 'replace', 'close']);
export type RejectionDecision = z.infer<typeof rejectionDecision>;
export const request = z.strictObject({ actorId, eventId, prompt: z.string().min(1).max(2000) });
export type Request = z.infer<typeof request>;
export const archiveSelection = z.strictObject({
  intent: z.literal('propose-archive'), actorId, eventId, requestEventId: eventId,
  revision: z.literal(1), caseId, sourceId, sourceVersion: version,
});
export const attachmentChoice = z.object({ sourceId, reselectionEventId: eventId.optional() });
export type AttachmentChoice = z.infer<typeof attachmentChoice>;

export type Ask = {
  kind: 'ask'; question: string; requestEventId: EventId; revision: 1; expiresAt: number;
  archiveCandidate?: { caseId: CaseId; sourceId: SourceId; sourceVersion: number };
};

const op = z.object({ operationKey });
export const operation = z.discriminatedUnion('state', [
  op.extend({ state: z.literal('prepared') }),
  op.extend({ state: z.literal('blocked'), detail: z.string().min(1) }),
  op.extend({ state: z.literal('dispatching'), ownerPid: z.number().int().positive().nullable() }),
  op.extend({ state: z.literal('succeeded'), receipt: z.string().min(1) }),
  op.extend({ state: z.literal('failed'), detail: z.string().min(1) }),
  op.extend({ state: z.literal('unknown'), detail: z.string().min(1) }),
]);
export type Operation = z.infer<typeof operation>;
export const archiveResult = z.discriminatedUnion('state', [
  z.object({ state: z.literal('succeeded'), receipt: z.string().min(1) }),
  z.object({ state: z.literal('failed'), detail: z.string().min(1) }),
  z.object({ state: z.literal('unknown'), detail: z.string().min(1) }),
]);
export type Archive = (request: {
  operationKey: OperationKey; caseId: CaseId; sourceId: SourceId; sourceVersion: number; destination: string;
}) => Promise<z.infer<typeof archiveResult>>;

export class Rejected extends Error {}
