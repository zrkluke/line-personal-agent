import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { z } from 'zod';
import { isStorableText, lineActionPrefix, linePostbackEvent, lineTextEvent, type LineInbox, type LineInboxEvent } from './line-inbox.js';

const maxBodyBytes = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const { destination, providerId, userId, actorId } = lineTextEvent.shape;
const webhookConfig = z.object({
  destination,
  providerId,
  channelSecret: z.string().min(1).refine(isStorableText),
  actorsByLineUserId: z.map(userId, actorId),
});

type WebhookConfig = z.infer<typeof webhookConfig>;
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

const envelope = z.object({ destination, events: z.array(z.unknown()) });
const tag = z.string().min(1);
const eventHeader = z.object({
  type: tag,
  mode: z.unknown().optional(),
  source: z.unknown().optional(),
  message: z.unknown().optional(),
  postback: z.unknown().optional(),
  webhookEventId: z.unknown().optional(),
  timestamp: z.unknown().optional(),
});
const sourceHeader = z.object({ type: tag, userId: z.unknown().optional() });
const messageHeader = z.object({ type: tag, id: z.unknown().optional(), text: z.unknown().optional() });
const postbackHeader = z.object({ data: z.string() });

function parseEvents(body: Buffer, config: WebhookConfig): LineInboxEvent[] | 'invalid_body' | 'wrong_destination' {
  let decoded: unknown;
  try {
    decoded = JSON.parse(utf8.decode(body));
  } catch {
    return 'invalid_body';
  }
  const packet = envelope.safeParse(decoded);
  if (!packet.success) return 'invalid_body';
  if (packet.data.destination !== config.destination) return 'wrong_destination';

  const events: LineInboxEvent[] = [];
  for (const raw of packet.data.events) {
    const event = eventHeader.safeParse(raw);
    if (!event.success) return 'invalid_body';
    if (event.data.type !== 'message' && event.data.type !== 'postback') continue;

    const mode = tag.safeParse(event.data.mode);
    if (!mode.success) return 'invalid_body';
    if (mode.data !== 'active') continue;

    const source = sourceHeader.safeParse(event.data.source);
    if (!source.success) return 'invalid_body';
    if (source.data.type !== 'user') continue;

    const user = userId.safeParse(source.data.userId);
    if (!user.success) return 'invalid_body';
    const actor = config.actorsByLineUserId.get(user.data);
    if (actor === undefined) continue;

    const identity = {
      destination: config.destination,
      providerId: config.providerId,
      webhookEventId: event.data.webhookEventId,
      userId: user.data,
      actorId: actor,
      timestamp: event.data.timestamp,
    };
    if (event.data.type === 'postback') {
      const postback = postbackHeader.safeParse(event.data.postback);
      if (!postback.success) return 'invalid_body';
      if (!postback.data.data.startsWith(lineActionPrefix)) continue;
      const normalized = linePostbackEvent.safeParse({ ...identity, data: postback.data.data });
      if (!normalized.success) return 'invalid_body';
      events.push(normalized.data);
      continue;
    }
    const message = messageHeader.safeParse(event.data.message);
    if (!message.success) return 'invalid_body';
    if (message.data.type !== 'text') continue;
    const normalized = lineTextEvent.safeParse({ ...identity, messageId: message.data.id, text: message.data.text });
    if (!normalized.success) return 'invalid_body';
    events.push(normalized.data);
  }
  return events;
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
