import { z } from 'zod';
import { actorId } from './domain.js';

export function isStorableText(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

const identifier = z.string().min(1).refine(isStorableText);
export const lineGroupId = identifier.max(128).brand<'LineGroupId'>();
export const groupBindingCommand = '//群組綁定';

const lineEvent = z.object({
  destination: identifier.brand<'LineDestination'>(),
  webhookEventId: identifier.brand<'LineWebhookEventId'>(),
  providerId: identifier.brand<'LineProviderId'>(),
  userId: identifier.brand<'LineUserId'>(),
  actorId: actorId.refine(isStorableText),
  timestamp: z.int().nonnegative(),
  groupId: lineGroupId.optional(),
});

export const lineTextEvent = lineEvent.extend({
  messageId: identifier.brand<'LineMessageId'>(),
  text: z.string().min(1).refine(isStorableText),
});

export const lineActionPrefix = 'case-action:v1:';
export const lineActionData = z.string().regex(/^case-action:v1:[0-9a-f]{32}$/);
export const linePostbackEvent = lineEvent.extend({ data: lineActionData });
export const lineFileName = z.string().min(1).max(255).refine(value => isStorableText(value) && !/\p{Cc}/u.test(value));
export const lineFileEvent = lineEvent.extend({
  file: z.strictObject({ messageId: identifier.max(128), name: lineFileName, size: z.int().nonnegative() }),
});
export const lineUnsendEvent = lineEvent.extend({ unsentMessageId: identifier.max(128) });
const lineGroupUnsendEvent = lineUnsendEvent.omit({ userId: true, actorId: true }).extend({ groupId: lineGroupId }).strict();

export const lineInboxEvent = z.union([lineTextEvent.strict(), linePostbackEvent.strict(), lineFileEvent.strict(), lineUnsendEvent.strict()]);
export const lineReplyToken = z.string().regex(/^[!-~]+$/);
export const receivedLineEvent = z.object({
  event: z.union([lineInboxEvent, lineGroupUnsendEvent]), replyToken: lineReplyToken.optional(), isRedelivery: z.boolean(),
});

export type LineTextEvent = z.infer<typeof lineTextEvent>;
export type LinePostbackEvent = z.infer<typeof linePostbackEvent>;
export type LineFileEvent = z.infer<typeof lineFileEvent>;
export type LineUnsendEvent = z.infer<typeof lineUnsendEvent> | z.infer<typeof lineGroupUnsendEvent>;
export type LineInboxEvent = z.infer<typeof lineInboxEvent>;
export type LineEventKey = { destination: string; webhookEventId: string };
export type LineEventKind = 'text' | 'postback' | 'file';

export const maxBodyBytes = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const { destination, providerId, userId, actorId: actorSchema } = lineTextEvent.shape;
export const webhookConfig = z.object({
  destination,
  providerId,
  channelSecret: z.string().min(1).refine(isStorableText),
  actorsByLineUserId: z.map(userId, actorSchema),
});

type WebhookConfig = z.infer<typeof webhookConfig>;
const envelope = z.object({ destination, events: z.array(z.unknown()) });
const tag = z.string().min(1);
const eventHeader = z.object({
  type: tag,
  mode: z.unknown().optional(),
  source: z.unknown().optional(),
  message: z.unknown().optional(),
  postback: z.unknown().optional(),
  unsend: z.unknown().optional(),
  webhookEventId: z.unknown().optional(),
  timestamp: z.unknown().optional(),
  replyToken: z.unknown().optional(),
  deliveryContext: z.unknown().optional(),
});
const sourceHeader = z.object({ type: tag, userId: z.unknown().optional(), groupId: z.unknown().optional() });
const messageHeader = z.object({ type: tag, id: z.unknown().optional(), text: z.unknown().optional(),
  fileName: z.unknown().optional(), fileSize: z.unknown().optional() });
const postbackHeader = z.object({ data: z.string() });
const redeliveryContext = z.object({ isRedelivery: z.literal(true) });

export function parseEvents(body: Uint8Array, config: WebhookConfig) {
  const events = parseWebhookEvents(body, config);
  return typeof events === 'string' ? events : events.map(({ event }) => event)
    .filter((event): event is LineTextEvent | LinePostbackEvent => 'text' in event || 'data' in event);
}

export function parseWebhookEvents(body: Uint8Array, config: WebhookConfig, acceptFiles = false):
  z.infer<typeof receivedLineEvent>[] | 'invalid_body' | 'wrong_destination' {
  let decoded: unknown;
  try {
    decoded = JSON.parse(utf8.decode(body));
  } catch {
    return 'invalid_body';
  }
  const packet = envelope.safeParse(decoded);
  if (!packet.success) return 'invalid_body';
  if (packet.data.destination !== config.destination) return 'wrong_destination';

  const events: z.infer<typeof receivedLineEvent>[] = [];
  for (const raw of packet.data.events) {
    const event = eventHeader.safeParse(raw);
    if (!event.success) return 'invalid_body';
    if (event.data.type !== 'message' && event.data.type !== 'postback'
      && !(acceptFiles && event.data.type === 'unsend')) continue;

    const mode = tag.safeParse(event.data.mode);
    if (!mode.success) return 'invalid_body';
    if (mode.data !== 'active') continue;

    const source = sourceHeader.safeParse(event.data.source);
    if (!source.success) return 'invalid_body';
    const group = source.data.type === 'group';
    if (source.data.type !== 'user' && (!acceptFiles || !group)) continue;
    if (group && event.data.type === 'postback') continue;
    const groupId = group ? lineGroupId.safeParse(source.data.groupId).data : undefined;
    if (group && !groupId) return 'invalid_body';

    const isRedelivery = redeliveryContext.safeParse(event.data.deliveryContext).success;
    if (groupId && event.data.type === 'unsend') {
      const unsend = z.object({ messageId: identifier.max(128) }).safeParse(event.data.unsend);
      if (!unsend.success) return 'invalid_body';
      const normalized = lineGroupUnsendEvent.safeParse({
        destination: config.destination, providerId: config.providerId, groupId,
        timestamp: event.data.timestamp, webhookEventId: event.data.webhookEventId, unsentMessageId: unsend.data.messageId,
      });
      if (!normalized.success) return 'invalid_body';
      events.push({ event: normalized.data, isRedelivery });
      continue;
    }

    const user = userId.safeParse(source.data.userId);
    if (!user.success) {
      if (group && source.data.userId === undefined) continue;
      return 'invalid_body';
    }
    const actor = config.actorsByLineUserId.get(user.data);
    if (actor === undefined) continue;

    const replyToken = lineReplyToken.safeParse(event.data.replyToken).data;
    const identity = {
      destination: config.destination,
      providerId: config.providerId,
      webhookEventId: event.data.webhookEventId,
      userId: user.data,
      actorId: actor,
      timestamp: event.data.timestamp,
      ...(groupId ? { groupId } : {}),
    };
    if (event.data.type === 'unsend') {
      const unsend = z.object({ messageId: identifier.max(128) }).safeParse(event.data.unsend);
      if (!unsend.success) return 'invalid_body';
      const normalized = lineUnsendEvent.safeParse({ ...identity, unsentMessageId: unsend.data.messageId });
      if (!normalized.success) return 'invalid_body';
      events.push({ event: normalized.data, isRedelivery });
      continue;
    }
    if (event.data.type === 'postback') {
      const postback = postbackHeader.safeParse(event.data.postback);
      if (!postback.success) return 'invalid_body';
      if (!postback.data.data.startsWith(lineActionPrefix)) continue;
      const normalized = linePostbackEvent.safeParse({ ...identity, data: postback.data.data });
      if (!normalized.success) return 'invalid_body';
      events.push({ event: normalized.data, replyToken, isRedelivery });
      continue;
    }
    const message = messageHeader.safeParse(event.data.message);
    if (!message.success) return 'invalid_body';
    if (acceptFiles && message.data.type === 'file') {
      const normalized = lineFileEvent.safeParse({ ...identity, file: {
        messageId: message.data.id, name: message.data.fileName, size: message.data.fileSize,
      } });
      if (!normalized.success) return 'invalid_body';
      events.push({ event: normalized.data, replyToken, isRedelivery });
      continue;
    }
    if (message.data.type !== 'text') continue;
    if (group && (typeof message.data.text !== 'string' || message.data.text.trim() !== groupBindingCommand)) continue;
    const normalized = lineTextEvent.safeParse({ ...identity, messageId: message.data.id, text: message.data.text });
    if (!normalized.success) return 'invalid_body';
    events.push({ event: normalized.data, replyToken, isRedelivery });
  }
  return events;
}
