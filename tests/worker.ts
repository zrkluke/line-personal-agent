import { appendFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { CaseService } from '../src/case-service.js';
import { approval, operationKey } from '../src/domain.js';

const job = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approve'), file: z.string(), click: approval }),
  z.object({ kind: z.literal('crash'), file: z.string(), key: operationKey, receiptFile: z.string() }),
]).parse(JSON.parse(process.argv[2] ?? 'null'));
const db = new DatabaseSync(job.file);
const service = new CaseService(db, () => 100_000);
process.once('message', async () => {
  if (job.kind === 'approve') {
    process.send?.(service.approve(job.click));
    db.close();
    process.disconnect();
  } else {
    await service.dispatch(job.key, async request => {
      appendFileSync(job.receiptFile, request.operationKey + '\n');
      process.exit(21);
    });
    throw new Error('工作者應在外部模擬端成功後退出');
  }
});
process.send?.('ready');
