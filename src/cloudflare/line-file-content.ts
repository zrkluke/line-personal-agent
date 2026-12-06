import { lineReplyToken, type LineFileEvent } from '../line-events.js';

export const maxLineFileBytes = 1024 * 1024;

export function createLineFileReader(secret: string | undefined) {
  const credential = lineReplyToken.safeParse(secret);
  if (!credential.success) return;
  return async (file: LineFileEvent['file']) => {
    if (file.size < 1 || file.size > maxLineFileBytes) return;
    try {
      const response = await fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(file.messageId)}/content`, {
        headers: { authorization: `Bearer ${credential.data}` }, signal: AbortSignal.timeout(8_000), redirect: 'manual',
      });
      if (response.status !== 200 || !response.body) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      const reader = response.body.getReader();
      const bytes = new Uint8Array(file.size);
      let offset = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) return offset === bytes.length ? bytes : undefined;
          if (offset + part.value.length > bytes.length) {
            void reader.cancel().catch(() => {});
            return;
          }
          bytes.set(part.value, offset);
          offset += part.value.length;
        }
      } finally {
        reader.releaseLock();
      }
    } catch {
      return;
    }
  };
}
