import worker, { type WorkerEnv } from '../src/cloudflare/worker.js';
import { LineInboxObject as Inbox } from '../src/cloudflare/line-inbox-object.js';

export class LineInboxObject extends Inbox {
  override async fetch(request: Request) {
    if (new URL(request.url).pathname !== '/test-state') return super.fetch(request);
    return Response.json({
      rows: this.storage.sql.exec('SELECT webhookEventId,completedAt FROM inbox ORDER BY id').toArray(),
      alarm: await this.storage.getAlarm(),
    });
  }

  override async alarm() {
    await super.alarm();
    console.log('TEST_ALARM_COMPLETED');
  }
}

export default {
  fetch(request: Request, env: WorkerEnv) {
    switch (new URL(request.url).pathname) {
      case '/__verify-inbox':
        return env.LINE_INBOX.get(env.LINE_INBOX.idFromName(env.LINE_DESTINATION))
          .fetch(new Request('https://line-inbox.internal/test-state'));
      case '/__verify-egress':
        return fetch('https://external.invalid/test');
      default:
        return worker.fetch(request, env);
    }
  },
};
