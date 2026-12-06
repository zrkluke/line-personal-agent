import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { CaseSql } from './case-sql.js';
import { actorId, caseId, eventId, Rejected, sourceId, type ActorId, type CaseId, type EventId, type SourceId } from './domain.js';
import type { LineInboxEvent } from './line-events.js';

export const groupCode = z.string().regex(/^[a-f0-9]{24}$/);
const lifetimeMs = 15 * 60_000;
const handoff = z.object({
  eventId, code: groupCode, destination: z.string(), providerId: z.string(), userId: z.string(), actorId,
  groupId: z.string(), expiresAt: z.int(), sourceId: sourceId.nullable(), confirmedCaseId: caseId.nullable(),
});

export const lineGroupSchema = `
  CREATE TABLE IF NOT EXISTS line_group_cases (
    destination TEXT NOT NULL, providerId TEXT NOT NULL, groupId TEXT NOT NULL,
    caseId TEXT NOT NULL REFERENCES cases, confirmedBy TEXT NOT NULL,
    PRIMARY KEY(destination,providerId,groupId,caseId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS line_group_handoffs (
    eventId TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, destination TEXT NOT NULL, providerId TEXT NOT NULL,
    userId TEXT NOT NULL, actorId TEXT NOT NULL, groupId TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    sourceId TEXT REFERENCES line_attachments, confirmedCaseId TEXT REFERENCES cases
  ) STRICT;
`;

export type GroupScope = { destination: string; providerId: string; groupId: string };

export function groupCaseLinked(sql: CaseSql, scope: GroupScope, id: CaseId) {
  return sql.one(`
    SELECT 1 FROM line_group_cases WHERE destination=? AND providerId=? AND groupId=? AND caseId=?
  `, scope.destination, scope.providerId, scope.groupId, id) !== undefined;
}

export function hasVisibleGroupCases(sql: CaseSql, scope: GroupScope, actor: ActorId) {
  return sql.one(`
    SELECT 1 FROM line_group_cases g JOIN case_access a USING(caseId)
    WHERE g.destination=? AND g.providerId=? AND g.groupId=? AND a.actorId=? LIMIT 1
  `, scope.destination, scope.providerId, scope.groupId, actor) !== undefined;
}

export function parseGroupCommand(text: string) {
  const [verb, code, id, ...extra] = text.trim().split(/\s+/u);
  if (verb !== '//綁定群組' && verb !== '//群組附件') return;
  const parsed = groupCode.safeParse(code);
  if (parsed.success && extra.length === 0) {
    if (verb === '//群組附件' && id === undefined) return { kind: 'file', code: parsed.data } as const;
    const target = caseId.safeParse(id);
    if (verb === '//綁定群組' && target.success) return { kind: 'bind', code: parsed.data, caseId: target.data } as const;
  }
  return { kind: 'usage' } as const;
}

export class LineGroups {
  constructor(private readonly sql: CaseSql, private readonly now: () => number, private readonly assertCurrent?: () => void) {}

  issue(event: LineInboxEvent, key: EventId, source: SourceId | null) {
    const group = event.groupId;
    if (!group) throw new Rejected('群組來源無效');
    return this.sql.transaction(() => {
      this.assertCurrent?.();
      this.sql.write(`
        INSERT INTO line_group_handoffs(eventId,code,destination,providerId,userId,actorId,groupId,expiresAt,sourceId)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(eventId) DO NOTHING
      `, key, randomBytes(12).toString('hex'), event.destination, event.providerId, event.userId, event.actorId,
      group, this.now() + lifetimeMs, source);
      const saved = handoff.parse(this.sql.one('SELECT * FROM line_group_handoffs WHERE eventId=?', key));
      if (saved.groupId !== event.groupId || saved.userId !== event.userId || saved.actorId !== event.actorId
        || saved.destination !== event.destination || saved.providerId !== event.providerId || saved.sourceId !== source) {
        throw new Rejected('群組交接已綁定其他請求');
      }
      return saved.code;
    });
  }

  private read(event: LineInboxEvent, code: string) {
    const row = this.sql.one(`
      SELECT * FROM line_group_handoffs WHERE code=? AND destination=? AND providerId=? AND userId=? AND actorId=? AND expiresAt>?
    `, code, event.destination, event.providerId, event.userId, event.actorId, this.now());
    if (!row) throw new Rejected('群組代碼無法使用');
    return handoff.parse(row);
  }

  publicHint(event: LineInboxEvent, key: EventId, code: string) {
    const saved = this.read(event, code);
    if (saved.groupId !== event.groupId || saved.eventId !== key) throw new Rejected('群組提示已失效');
    return saved.sourceId === null
      ? `請由原發起者到官方帳號私訊輸入 //綁定群組 ${code}，接著填入內部案件 ID。`
      : `請由原上傳者到官方帳號私訊輸入 //群組附件 ${code}，確認此附件的歸檔案件。`;
  }

  file(event: LineInboxEvent, code: string) {
    const saved = this.read(event, code);
    if (event.groupId || saved.sourceId === null) throw new Rejected('群組附件代碼無法使用');
    return saved.sourceId;
  }

  private binding(event: LineInboxEvent, code: string, id: CaseId) {
    const saved = this.read(event, code);
    if (event.groupId || saved.sourceId !== null || (saved.confirmedCaseId && saved.confirmedCaseId !== id)) {
      throw new Rejected('群組綁定代碼無法使用');
    }
    const target = this.sql.one(`
      SELECT name FROM cases JOIN case_access USING(caseId) WHERE caseId=? AND actorId=?
    `, id, event.actorId);
    if (!target) throw new Rejected('無權綁定這個案件');
    return { saved, name: z.string().parse(target.name) };
  }

  bindingForReply(event: LineInboxEvent, code: string, id: CaseId, confirmed = false) {
    const { saved, name } = this.binding(event, code, id);
    if (confirmed && (saved.confirmedCaseId !== id || !groupCaseLinked(this.sql, saved, id))) {
      throw new Rejected('群組綁定已失效');
    }
    return name;
  }

  confirm(event: LineInboxEvent, code: string, id: CaseId) {
    this.sql.transaction(() => {
      this.assertCurrent?.();
      const { saved } = this.binding(event, code, id);
      if (saved.confirmedCaseId === id) {
        if (!groupCaseLinked(this.sql, saved, id)) throw new Rejected('群組綁定已失效');
        return;
      }
      this.sql.write(`
        INSERT INTO line_group_cases(destination,providerId,groupId,caseId,confirmedBy) VALUES (?,?,?,?,?)
        ON CONFLICT(destination,providerId,groupId,caseId) DO NOTHING
      `, saved.destination, saved.providerId, saved.groupId, id, event.actorId);
      this.sql.write('UPDATE line_group_handoffs SET confirmedCaseId=? WHERE code=?', id, code);
    });
  }
}
