import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { assess } from '../src/agent.js';
import { CaseService } from '../src/case-service.js';
import { check, find, read, script, seed } from '../examples/synthetic.js';

export const turn = { actorId: 'lawyer-a', eventId: 'request-1', prompt: '請整理合成補件 source-a。' };

export function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'agent-test-'));
  const file = join(folder, 'case.sqlite');
  const connections = new Set<DatabaseSync>();
  const clock = { now: 100_000 };
  function connect() {
    const db = new DatabaseSync(file);
    connections.add(db);
    const service = new CaseService(db, () => clock.now);
    return { db, service, close: () => { db.close(); connections.delete(db); } };
  }
  const opened = connect();
  seed(opened.db);
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return { ...opened, folder, file, clock, connect };
}

export async function propose(service: CaseService, eventId = turn.eventId, actorId = turn.actorId) {
  const ask = await assess(service, { ...turn, eventId, actorId }, script(find(), read(), check()));
  assert.equal(ask.kind, 'ask', JSON.stringify(ask));
  assert.ok(ask.archiveCandidate);
  const result = service.selectArchive({ intent: 'propose-archive', actorId, eventId: `choice-${eventId}`,
    requestEventId: ask.requestEventId, revision: ask.revision, ...ask.archiveCandidate });
  assert.equal(result.kind, 'pending', JSON.stringify(result));
  return result.proposal;
}

export const click = (p: Awaited<ReturnType<typeof propose>>) => ({
  actorId: p.actorId, eventId: 'approve-1', proposalId: p.proposalId, revision: p.revision,
});

export async function startWorker(t: TestContext, job: unknown) {
  const child = fork(new URL('./worker.ts', import.meta.url), [JSON.stringify(job)], {
    execArgv: ['--import','tsx'], stdio: ['ignore','ignore','inherit','ipc'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exit = once(child, 'exit');
  const ready = await Promise.race([once(child, 'message'), exit]);
  assert.equal(ready[0], 'ready');
  return { child, exit };
}
