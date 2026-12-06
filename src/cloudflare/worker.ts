import { maxBodyBytes, parseWebhookEvents } from '../line-events.js';
import { readChannel, type WorkerEnv } from './config.js';

export { LineInboxObject } from './line-inbox-object.js';

export type { WorkerEnv } from './config.js';

const encoder = new TextEncoder();
type LineConfig = ReturnType<typeof readChannel>;
const settings = new WeakMap<WorkerEnv, Promise<{ config: LineConfig; key: CryptoKey }>>();

function loadSettings(env: WorkerEnv) {
  const previous = settings.get(env);
  if (previous) return previous;
  const loading = (async () => {
    const config = readChannel(env);
    const key = await crypto.subtle.importKey('raw', encoder.encode(config.channelSecret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return { config, key };
  })();
  settings.set(env, loading);
  return loading;
}

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const body = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return body.subarray(0, length);
      if (length + part.value.byteLength > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        return 'body_too_large';
      }
      body.set(part.value, length);
      length += part.value.byteLength;
    }
  } catch {
    return 'invalid_body';
  } finally {
    reader.releaseLock();
  }
}

const status = {
  ok: 200, invalid_body: 400, invalid_signature: 401, wrong_destination: 403, not_found: 404,
  method_not_allowed: 405, event_conflict: 409, body_too_large: 413, storage_unavailable: 503,
};

function respond(code: keyof typeof status) {
  return Response.json({ code }, {
    status: status[code], headers: code === 'method_not_allowed' ? { allow: 'POST' } : {},
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/webhook' || url.search) return respond('not_found');
    if (request.method !== 'POST') return respond('method_not_allowed');
    const receivedAt = Date.now();
    const body = await readBody(request);
    if (typeof body === 'string') return respond(body);
    const signature = request.headers.get('x-line-signature');
    if (!signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return respond('invalid_signature');
    try {
      const { config, key } = await loadSettings(env);
      const bytes = Uint8Array.from(atob(signature), char => char.charCodeAt(0));
      if (btoa(String.fromCharCode(...bytes)) !== signature || !await crypto.subtle.verify('HMAC', key, bytes, body)) {
        return respond('invalid_signature');
      }
      const events = parseWebhookEvents(body, config, true);
      if (typeof events === 'string') return respond(events);
      if (events.length === 0) return respond('ok');
      const inbox = env.LINE_INBOX.get(env.LINE_INBOX.idFromName(config.destination));
      const result = await inbox.fetch(new Request('https://line-inbox.internal/events', {
        method: 'POST', body: JSON.stringify({ receivedAt, events }),
      }));
      if (result.status === 200) return respond('ok');
      if (result.status === 409) return respond('event_conflict');
      return respond('storage_unavailable');
    } catch {
      return respond('storage_unavailable');
    }
  },
};
