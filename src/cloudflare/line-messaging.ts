import { z } from 'zod';
import type { SendReply } from '../line-delivery-ledger.js';
import { lineReplyToken } from '../line-events.js';

const endpoint = 'https://api.line.me/v2/bot/message/reply';
const accessToken = z.string().regex(/^[!-~]+$/);
const receiptId = z.string().regex(/^[!-~]{1,256}$/);
const rejectedStatuses = new Set([400, 401, 403, 429]);
const maxTextLength = 5000;

export const replyCredential = z.object({ token: lineReplyToken, expiresAt: z.int() });
export type WorkerReplySender = (input: Parameters<SendReply>[0] & {
  reply: z.infer<typeof replyCredential> | undefined;
}) => ReturnType<SendReply>;

export function createLineReplySender(secret: string | undefined): WorkerReplySender | undefined {
  const key = accessToken.safeParse(secret);
  if (!key.success) return;

  return async ({ message, reply, signal }) => {
    if (!reply || reply.expiresAt <= Date.now() || message.text.length > maxTextLength) return { kind: 'failed' };
    const buttons = message.buttons ?? (message.button && [message.button]);
    const quickReply = buttons?.length ? { items: buttons.map(action => ({ type: 'action', action })) } : undefined;
    const response = await fetch(endpoint, {
      method: 'POST', signal, redirect: 'manual',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.data}` },
      body: JSON.stringify({ replyToken: reply.token, messages: [{ type: 'text', text: message.text, quickReply }] }),
    });
    void response.body?.cancel().catch(() => {});
    const receipt = receiptId.safeParse(response.headers.get('x-line-request-id'));
    if (response.status === 200 && receipt.success) return { kind: 'sent', receipt: receipt.data };
    if (rejectedStatuses.has(response.status)) return { kind: 'failed' };
    throw new Error('LINE reply outcome is unknown');
  };
}
