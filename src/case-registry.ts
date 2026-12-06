import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CaseSql } from './case-sql.js';
import { actorId, caseId, caseSummary, driveFileId, Rejected, type ActorId, type CaseId, type EventId } from './domain.js';

const caseField = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const details = z.object({
  category: caseField(24), client: caseField(60), matter: caseField(100), courtNumber: caseField(100).nullable(),
});
const entry = caseSummary.extend({ courtNumber: details.shape.courtNumber });
const registration = details.extend({
  actorId, userId: z.string(), folderId: driveFileId, expiresAt: z.int(), caseId: caseId.nullable(),
});
type Details = z.infer<typeof details>;
type Registration = z.infer<typeof registration>;
type Owner = { actorId: ActorId; userId: string };

export const caseRegistrySchema = `
  CREATE TABLE IF NOT EXISTS case_registrations (
    requestId TEXT PRIMARY KEY, actorId TEXT NOT NULL, userId TEXT NOT NULL, folderId TEXT NOT NULL,
    category TEXT NOT NULL, client TEXT NOT NULL, matter TEXT NOT NULL, courtNumber TEXT,
    expiresAt INTEGER NOT NULL, caseId TEXT UNIQUE REFERENCES cases
  ) STRICT;
`;

export const caseListPageSize = 10;

function displayName({ category, client, matter }: Details) {
  return [category, client, matter].join('・');
}

export function parseCaseCommand(text: string) {
  const [verb = '', rest = ''] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(text.trim())?.slice(1) ?? [];
  if (verb === '//已登記案號') return rest ? { kind: 'list-usage' as const } : { kind: 'list' as const };
  if (verb !== '//登記案號') return;
  if (rest.length > 400) return { kind: 'register-usage' as const };
  const match = /^([^\s|｜]+)\s+([^\s|｜]+)\s+([^|｜]+?)(?:\s*[|｜]\s*法院案號\s+([^|｜]+))?$/u.exec(rest);
  const parsed = match && details.safeParse({
    category: match[1], client: match[2], matter: match[3], courtNumber: match[4] ?? null,
  });
  if (!parsed?.success) return { kind: 'register-usage' as const };
  return { kind: 'register' as const, details: parsed.data };
}

export class CaseRegistry {
  constructor(private readonly sql: CaseSql, private readonly now: () => number, private readonly assertCurrent?: () => void) {}

  list(actor: ActorId, after: CaseId | null) {
    return this.sql.all(`
      SELECT c.caseId FROM cases c JOIN case_access a USING(caseId)
      WHERE a.actorId=? AND (? IS NULL OR c.caseId>?) ORDER BY c.caseId LIMIT ?
    `, actor, after, after, caseListPageSize + 1).map(row => caseId.parse(row.caseId));
  }

  visibleEntries(actor: ActorId, ids: readonly CaseId[]) {
    return this.sql.all(`
      SELECT c.caseId,c.name,r.courtNumber FROM json_each(?) wanted JOIN cases c ON c.caseId=wanted.value
      JOIN case_access access ON access.caseId=c.caseId LEFT JOIN case_registrations r ON r.caseId=c.caseId
      WHERE access.actorId=? ORDER BY wanted.key
    `, JSON.stringify(ids), actor).map(row => entry.parse(row));
  }

  private transaction<T>(run: () => T): T {
    return this.sql.transaction(() => {
      this.assertCurrent?.();
      return run();
    });
  }

  private load(request: EventId, owner: Owner) {
    const row = this.sql.one('SELECT * FROM case_registrations WHERE requestId=?', request);
    if (!row) return;
    const saved = registration.parse(row);
    if (saved.actorId !== owner.actorId || saved.userId !== owner.userId) throw new Rejected('無法使用這筆登記');
    return saved;
  }

  private create(request: EventId, saved: Registration) {
    const id = caseId.parse('case-' + randomUUID());
    this.sql.write('INSERT INTO cases(caseId,name,destination) VALUES (?,?,?)',
      id, displayName(saved), saved.folderId);
    this.sql.write('INSERT INTO case_access(actorId,caseId) VALUES (?,?)', saved.actorId, id);
    this.sql.write('UPDATE case_registrations SET caseId=? WHERE requestId=?', id, request);
    return { kind: 'case-registered', caseId: id } as const;
  }

  private registered(actor: ActorId, id: CaseId) {
    if (!this.visibleEntries(actor, [id]).length) throw new Rejected('案件已無法查閱');
    return { kind: 'case-registered', caseId: id } as const;
  }

  submit(request: EventId, owner: Owner, input: Details, folder: string) {
    return this.transaction(() => {
      const previous = this.load(request, owner);
      if (previous) {
        if (JSON.stringify(details.parse(previous)) !== JSON.stringify(input)) throw new Rejected('事件已綁定不同案件資料');
        if (previous.caseId !== null) return this.registered(owner.actorId, previous.caseId);
        this.confirmation(request, owner, folder);
        return { kind: 'case-registration-confirm', requestId: request } as const;
      }

      const { category, client, matter, courtNumber } = input;
      const saved = registration.parse({ ...owner, ...input, folderId: folder, expiresAt: this.now() + 15 * 60_000, caseId: null });
      const duplicate = this.sql.one(`
        SELECT 1 FROM case_access a JOIN cases c USING(caseId) LEFT JOIN case_registrations r USING(caseId)
        WHERE a.actorId=? AND ((r.caseId IS NULL AND c.name=?) OR
          (r.category=? AND r.client=? AND r.matter=? AND r.courtNumber IS ?))
        LIMIT 1
      `, owner.actorId, displayName(input), category, client, matter, courtNumber);
      this.sql.write(`
        INSERT INTO case_registrations(requestId,actorId,userId,folderId,category,client,matter,courtNumber,expiresAt)
        VALUES (?,?,?,?,?,?,?,?,?)
      `, request, owner.actorId, owner.userId, folder, category, client, matter, courtNumber, saved.expiresAt);
      if (duplicate) return { kind: 'case-registration-confirm', requestId: request } as const;
      return this.create(request, saved);
    });
  }

  confirmation(request: EventId, owner: Owner, folder: string | undefined) {
    const saved = this.load(request, owner);
    if (!saved || saved.caseId !== null || saved.expiresAt <= this.now() || saved.folderId !== folder) {
      throw new Rejected('另案確認已失效');
    }
    return details.parse(saved);
  }

  confirm(request: EventId, owner: Owner, folder: string | undefined) {
    return this.transaction(() => {
      const saved = this.load(request, owner);
      if (saved?.caseId) return this.registered(owner.actorId, saved.caseId);
      if (!saved || saved.expiresAt <= this.now() || saved.folderId !== folder) {
        throw new Rejected('另案確認已失效');
      }
      return this.create(request, saved);
    });
  }
}
