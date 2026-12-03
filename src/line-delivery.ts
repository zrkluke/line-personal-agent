import type { DatabaseSync } from 'node:sqlite';
import type { CaseSql } from './case-sql.js';
import { LineCaseActions, type LineChannel } from './line-case-actions.js';
import { LineDeliveryLedger, type SendReply } from './line-delivery-ledger.js';
import type { LineEventKey } from './line-events.js';
import { LineInbox } from './line-inbox.js';
import { nodeCaseSql } from './node-case-sql.js';

export class LineDelivery {
  private readonly channel: LineChannel;
  private readonly sql: CaseSql;
  private readonly ledger: LineDeliveryLedger;

  constructor(private readonly db: DatabaseSync, channel: LineChannel,
    private readonly send: SendReply, private readonly now = Date.now) {
    this.channel = { ...channel };
    new LineInbox(db);
    this.sql = nodeCaseSql(db);
    this.ledger = new LineDeliveryLedger(this.sql, this.channel, now);
  }

  async sendNext() {
    const actions = new LineCaseActions(this.db, this.channel, this.now);
    const prepared = this.sql.transaction(() => this.ledger.prepareNext(actions));
    if (!prepared) return;
    if (prepared.kind === 'send') {
      const outcome = await this.ledger.send(prepared, this.send);
      this.sql.transaction(() => this.ledger.settle(prepared, outcome));
    }
    return this.record(prepared.candidate);
  }

  record(key: LineEventKey) {
    return this.ledger.record(key);
  }
}
