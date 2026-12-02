import { appendFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { CaseService } from '../src/case-service.js';
import { approval, archiveSelection, operationKey, Rejected, request, sourceId } from '../src/domain.js';

const job = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approve'), file: z.string(), click: approval }),
  z.object({ kind: z.literal('select'), file: z.string(), selection: archiveSelection }),
  z.object({ kind: z.literal('ask'), file: z.string(), turn: request }),
  z.object({ kind: z.literal('propose'), file: z.string(), turn: request }),
  z.object({ kind: z.literal('crash'), file: z.string(), key: operationKey, receiptFile: z.string() }),
]).parse(JSON.parse(process.argv[2] ?? 'null'));
const db = new DatabaseSync(job.file);
const service = new CaseService(db, () => 100_000);
const observed = job.kind === 'propose' ? service.readSource(job.turn, sourceId.parse('source-a')) : undefined;
process.once('message', async () => {
  if (job.kind === 'crash') {
    await service.dispatch(job.key, async request => {
      appendFileSync(job.receiptFile, request.operationKey + '\n');
      process.exit(21);
    });
    throw new Error('工作者應在外部模擬端成功後退出');
  }
  try {
    switch (job.kind) {
      case 'approve': process.send?.(service.approve(job.click)); break;
      case 'select': process.send?.(service.selectArchive(job.selection)); break;
      case 'ask': process.send?.(service.saveAsk(job.turn, { kind: 'missing-context' })); break;
      case 'propose':
        if (!observed) throw new Error('缺少測試來源');
        process.send?.({ kind: 'pending', proposal: service.propose(job.turn, observed, observed.caseId, '競爭提案') });
        break;
    }
  } catch (error) {
    if (!(error instanceof Rejected)) throw error;
    process.send?.({ kind: 'rejected' });
  } finally {
    db.close();
    process.disconnect();
  }
});
process.send?.('ready');
