import type { DatabaseSync } from 'node:sqlite';
import { CaseService } from './case-service.js';
import { LineInbox } from './line-inbox.js';
import { LineCaseWorkflow, lineCommandSchema, type LineChannel } from './line-case-workflow.js';
import { nodeCaseSql } from './node-case-sql.js';

export type { LineChannel } from './line-case-workflow.js';

export class LineCaseActions extends LineCaseWorkflow {
  constructor(db: DatabaseSync, channel: LineChannel, now = Date.now, assertCurrent?: () => void) {
    super(nodeCaseSql(db), new LineInbox(db), new CaseService(db, now, assertCurrent), channel, assertCurrent, undefined, now);
    db.exec(lineCommandSchema);
  }
}
