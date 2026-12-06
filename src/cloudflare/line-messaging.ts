import { z } from 'zod';
import type { SendReply } from '../line-delivery-ledger.js';
import { lineReplyToken } from '../line-events.js';
import type { LineCard, LineReplyMessage } from '../line-reply.js';

const endpoint = 'https://api.line.me/v2/bot/message/reply';
const accessToken = z.string().regex(/^[!-~]+$/);
const receiptId = z.string().regex(/^[!-~]{1,256}$/);
const rejectedStatuses = new Set([400, 401, 403, 429]);
const maxTextLength = 5000;

export const replyCredential = z.object({ token: lineReplyToken, expiresAt: z.int() });
export type WorkerReplySender = (input: Parameters<SendReply>[0] & {
  reply: z.infer<typeof replyCredential> | undefined;
}) => ReturnType<SendReply>;

function cardBubble({ title, detail, button }: LineCard) {
  return {
    type: 'bubble',
    size: 'kilo',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        { type: 'text', text: title, weight: 'bold', wrap: true },
        ...(detail ? [{ type: 'text', text: detail, size: 'sm', wrap: true }] : []),
      ],
    },
    footer: {
      type: 'box', layout: 'vertical',
      contents: [{ type: 'button', style: 'secondary', height: 'sm', action: button }],
    },
  };
}

function lineMessages(message: LineReplyMessage) {
  if (message.cards) {
    const text = { type: 'text', text: message.text };
    const [first, ...rest] = message.cards.map(cardBubble);
    if (!first) return [text];
    return [text, {
      type: 'flex', altText: '選擇附件要歸檔的案件',
      contents: rest.length ? { type: 'carousel', contents: [first, ...rest] } : first,
    }];
  }
  const buttons = message.buttons ?? (message.button && [message.button]);
  const quickReply = buttons?.length ? { items: buttons.map(action => ({ type: 'action', action })) } : undefined;
  return [{ type: 'text', text: message.text, quickReply }];
}

export function createLineReplySender(secret: string | undefined): WorkerReplySender | undefined {
  const key = accessToken.safeParse(secret);
  if (!key.success) return;

  return async ({ message, reply, signal }) => {
    if (!reply || reply.expiresAt <= Date.now() || message.text.length > maxTextLength) return { kind: 'failed' };
    const response = await fetch(endpoint, {
      method: 'POST', signal, redirect: 'manual',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.data}` },
      body: JSON.stringify({ replyToken: reply.token, messages: lineMessages(message) }),
    });
    void response.body?.cancel().catch(() => {});
    const receipt = receiptId.safeParse(response.headers.get('x-line-request-id'));
    if (response.status === 200 && receipt.success) return { kind: 'sent', receipt: receipt.data };
    if (rejectedStatuses.has(response.status)) return { kind: 'failed' };
    throw new Error('LINE reply outcome is unknown');
  };
}
