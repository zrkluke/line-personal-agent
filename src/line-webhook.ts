import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { z } from 'zod';
import { maxBodyBytes, parseEvents, webhookConfig } from './line-events.js';
import type { LineInbox } from './line-inbox.js';

type LineWebhookErrorCode = 'invalid_signature' | 'storage_unavailable';
type LineWebhookOptions = Omit<z.input<typeof webhookConfig>, 'actorsByLineUserId'> & {
  actorsByLineUserId: ReadonlyMap<string, string>;
  inbox: LineInbox;
  onError?: (code: LineWebhookErrorCode) => void | Promise<void>;
};

const status = {
  ok: 200,
  invalid_body: 400,
  invalid_signature: 401,
  wrong_destination: 403,
  not_found: 404,
  method_not_allowed: 405,
  event_conflict: 409,
  body_too_large: 413,
  storage_unavailable: 503,
};

function respond(response: ServerResponse, code: keyof typeof status): void {
  response.writeHead(status[code], { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ code }));
}

async function readBody(request: IncomingMessage): Promise<Buffer | 'invalid_body' | 'body_too_large'> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) return 'invalid_body';
      size += chunk.length;
      if (size > maxBodyBytes) return 'body_too_large';
      parts.push(chunk);
    }
  } catch {
    return 'invalid_body';
  }
  return Buffer.concat(parts, size);
}

function hasValidSignature(signatures: string[] | undefined, body: Buffer, secret: string): boolean {
  const signature = signatures?.[0];
  if (signatures?.length !== 1 || !signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest('base64');
  return timingSafeEqual(Buffer.from(signature, 'ascii'), Buffer.from(expected, 'ascii'));
}

export function createLineWebhookHandler(options: LineWebhookOptions): RequestListener {
  const { inbox, onError = code => console.error(code) } = options;
  const config = webhookConfig.parse({
    destination: options.destination,
    providerId: options.providerId,
    channelSecret: options.channelSecret,
    actorsByLineUserId: new Map(options.actorsByLineUserId),
  });

  async function respondWithError(response: ServerResponse, code: LineWebhookErrorCode): Promise<void> {
    respond(response, code);
    try {
      await onError(code);
    } catch {}
  }

  return async (request, response) => {
    if (request.url !== '/webhook') return respond(response, 'not_found');
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      return respond(response, 'method_not_allowed');
    }

    const body = await readBody(request);
    if (body === 'body_too_large') response.setHeader('connection', 'close');
    if (!Buffer.isBuffer(body)) return respond(response, body);
    if (!hasValidSignature(request.headersDistinct['x-line-signature'], body, config.channelSecret)) {
      return respondWithError(response, 'invalid_signature');
    }

    const events = parseEvents(body, config);
    if (!Array.isArray(events)) return respond(response, events);
    let result: ReturnType<LineInbox['store']>;
    try {
      result = inbox.store(events);
    } catch {
      return respondWithError(response, 'storage_unavailable');
    }
    respond(response, result === 'saved' ? 'ok' : 'event_conflict');
  };
}
