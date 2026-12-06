import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CaseSql } from './case-sql.js';
import { actorId, sourceId, type SourceId } from './domain.js';
import { lineFileName, type LineFileEvent, type LineUnsendEvent } from './line-events.js';

export const lineAttachmentSchema = `
  CREATE TABLE IF NOT EXISTS line_attachments (
    sourceId TEXT PRIMARY KEY, actorId TEXT NOT NULL, userId TEXT NOT NULL, destination TEXT NOT NULL,
    providerId TEXT NOT NULL, fileName TEXT NOT NULL,
    byteCount INTEGER NOT NULL, digest TEXT NOT NULL, expiresAt INTEGER NOT NULL, payload TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pending_line_attachment_expiry ON line_attachments(expiresAt) WHERE payload IS NOT NULL;
  CREATE TABLE IF NOT EXISTS line_file_unsends (
    sourceId TEXT NOT NULL, userId TEXT NOT NULL, PRIMARY KEY (sourceId,userId)
  ) STRICT;
`;

const metadata = z.object({
  sourceId, actorId, userId: z.string(), destination: z.string(), providerId: z.string(),
  fileName: lineFileName, byteCount: z.int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.int(), available: z.union([z.literal(0), z.literal(1)]),
});

export function lineFileSource(event: LineFileEvent) {
  return lineMessageSource(event, event.file.messageId);
}

function lineMessageSource(event: Pick<LineFileEvent, 'destination' | 'providerId'>, messageId: string) {
  return sourceId.parse('line-file:' + createHash('sha256')
    .update(JSON.stringify([event.destination, event.providerId, messageId])).digest('hex'));
}

export function isLineFileUnsent(sql: CaseSql, event: LineFileEvent) {
  return Boolean(sql.one('SELECT 1 FROM line_file_unsends WHERE sourceId=? AND userId=?', lineFileSource(event), event.userId));
}

export function recordLineFileUnsend(sql: CaseSql, event: LineUnsendEvent) {
  const id = lineMessageSource(event, event.unsentMessageId);
  sql.write('INSERT INTO line_file_unsends VALUES (?,?) ON CONFLICT DO NOTHING', id, event.userId);
  sql.write('UPDATE line_attachments SET payload=NULL WHERE sourceId=? AND userId=?', id, event.userId);
  sql.write(`
    UPDATE sources SET active=0 WHERE sourceId=?
      AND EXISTS (SELECT 1 FROM line_attachments WHERE sourceId=? AND userId=?)
  `, id, id, event.userId);
}

export function attachmentMetadata(sql: CaseSql, id: SourceId) {
  const row = sql.one(`
    SELECT sourceId,actorId,userId,destination,providerId,fileName,byteCount,digest,expiresAt,payload IS NOT NULL AS available
    FROM line_attachments WHERE sourceId=?
  `, id);
  return row && metadata.parse(row);
}

export function storeLineAttachment(sql: CaseSql, event: LineFileEvent, bytes: Uint8Array, now: number) {
  const id = lineFileSource(event);
  const digest = createHash('sha256').update(bytes).digest('hex');
  sql.write(`
    INSERT INTO line_attachments(sourceId,actorId,userId,destination,providerId,fileName,byteCount,digest,expiresAt,payload)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(sourceId) DO NOTHING
  `, id, event.actorId, event.userId, event.destination, event.providerId, event.file.name, bytes.length, digest, now + 15 * 60_000,
  Buffer.from(bytes).toString('base64'));
  const saved = attachmentMetadata(sql, id);
  if (saved?.digest !== digest || saved.fileName !== event.file.name || saved.byteCount !== event.file.size
    || saved.userId !== event.userId || saved.actorId !== event.actorId || !saved.available || saved.expiresAt <= now) return;
  return id;
}

export function readAttachmentBytes(sql: CaseSql, item: z.infer<typeof metadata>) {
  const row = sql.one('SELECT payload FROM line_attachments WHERE sourceId=?', item.sourceId);
  if (typeof row?.payload !== 'string') return;
  const bytes = Buffer.from(row.payload, 'base64');
  if (bytes.length !== item.byteCount || createHash('sha256').update(bytes).digest('hex') !== item.digest) return;
  return bytes;
}
