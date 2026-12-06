import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { script } from '../examples/synthetic.js';
import { assess } from '../src/agent.js';
import { DriveArchiveQueue, driveArchiveSchema } from '../src/cloudflare/drive-archive-queue.js';
import { actorId, caseId, eventId, Rejected, request, type Archive, type Proposal } from '../src/domain.js';
import { storeLineAttachment } from '../src/line-attachments.js';
import { lineFileEvent, lineTextEvent } from '../src/line-events.js';
import { LineGroups } from '../src/line-groups.js';
import { LineRejections } from '../src/line-rejections.js';
import { nodeCaseSql } from '../src/node-case-sql.js';
import { click, propose, setup, startWorker, turn } from './helpers.js';

test('同一事件重開後取回不可變提案，批准後重播回操作狀態', async t => {
  const first = setup(t);
  const saved = await propose(first.service);
  first.close();
  const { service } = first.connect();
  const replayModel = script();
  const replay = await assess(service, turn, replayModel);
  assert.equal(replay.kind, 'pending');
  assert.deepEqual(replay.proposal, saved);
  assert.equal(replayModel.doGenerateCalls.length, 0);
  const changed = await assess(service, { ...turn, prompt: '不同訊息' }, script());
  assert.equal(changed.kind, 'unfinished');
  assert.match(changed.reason, /不同內容/);
  const approved = service.approve(click(saved));
  assert.equal(approved.state, 'prepared');
  const replayed = await assess(service, turn, script());
  assert.equal(replayed.kind, 'recorded');
  assert.deepEqual(replayed.operation, approved);
  assert.deepEqual(service.approve(click(saved)), approved);
  assert.throws(() => service.approve({ ...click(saved), revision: 2 }), /不同內容/);
});

test('他人、舊卡片版本、過期提案均不能批准', async t => {
  const { service, db, clock } = setup(t);
  const saved = await propose(service);
  assert.throws(() => service.approve({ ...click(saved), actorId: 'lawyer-b' }), Rejected);
  assert.throws(() => service.approve({ ...click(saved), revision: 2, eventId: 'old' }), Rejected);
  clock.now = saved.expiresAt;
  assert.throws(() => service.approve({ ...click(saved), eventId: 'expired' }), Rejected);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 0);
});

for (const [name, change] of Object.entries({
  '撤回來源': "UPDATE sources SET active=0 WHERE sourceId='source-a'",
  '來源版本變更': "UPDATE sources SET excerpt='新合成內容',version=2 WHERE sourceId='source-a'",
  '撤銷案件權限': "DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'",
  '撤銷來源權限': "DELETE FROM source_access WHERE actorId='lawyer-a' AND sourceId='source-a'",
  '固定目的地改變': "UPDATE cases SET destination='different' WHERE caseId='case-a'",
})) {
  test(name + '會阻擋批准與已入列操作的派送', async t => {
    const { service, db } = setup(t);
    const p1 = await propose(service);
    const p2 = await propose(service, 'request-2');
    const prepared = service.approve(click(p1));
    db.exec(change);
    assert.throws(() => service.approve({ ...click(p2), eventId: 'second-click' }), Rejected);
    let sends = 0;
    const result = await service.dispatch(prepared.operationKey, async () => {
      sends++; return { state: 'succeeded', receipt: 'unexpected' };
    });
    assert.equal(result.state, 'blocked');
    assert.equal(sends, 0);
  });
}

test('已拒絕事件重送維持原結果，新事件可在恢復授權後確認', async t => {
  const { service, db } = setup(t);
  const p = await propose(service);
  db.exec("UPDATE sources SET active=0 WHERE sourceId='source-a'");
  assert.throws(() => service.approve(click(p)), Rejected);
  db.exec("UPDATE sources SET active=1 WHERE sourceId='source-a'");
  assert.throws(() => service.approve(click(p)), Rejected);
  assert.equal(service.approve({ ...click(p), eventId: 'new-click' }).state, 'prepared');
});

test('已入列仍會檢查到期時間', async t => {
  const { service, clock } = setup(t);
  const p = await propose(service);
  const op = service.approve(click(p));
  clock.now = p.expiresAt;
  let sends = 0;
  const blocked = await service.dispatch(op.operationKey, async () => {
    sends++; return { state: 'succeeded', receipt: 'unexpected' };
  });
  assert.equal(blocked.state, 'blocked');
  assert.equal(sends, 0);
});

test('不同事件提出相同歸檔，批准仍共用一筆操作', async t => {
  const { service, db } = setup(t);
  const a = await propose(service);
  const b = await propose(service, 'request-2');
  assert.notEqual(a.proposalId, b.proposalId);
  const op = service.approve(click(a));
  const duplicate = service.approve({ ...click(b), eventId: 'approve-2' });
  assert.deepEqual(op, duplicate);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 1);
});

for (const disposition of ['succeeded', 'failed', 'unknown', 'throws'] as const) {
  test(disposition + '：重開連線或重複派送均不再呼叫歸檔端', async t => {
    const first = setup(t);
    const saved = await propose(first.service);
    const { operationKey } = first.service.approve(click(saved));
    const sent: Parameters<Archive>[0][] = [];
    const archive: Archive = async request => {
      sent.push(request);
      if (disposition === 'throws') throw new Error('外部連線中斷');
      if (disposition === 'succeeded') return { state: 'succeeded', receipt: '合成收據' };
      return { state: disposition, detail: '合成端回覆' };
    };
    const result = await first.service.dispatch(operationKey, archive);
    assert.equal(result.state, disposition === 'throws' ? 'unknown' : disposition);
    first.close();
    const reopened = first.connect().service;
    const other = await propose(reopened, 'request-b', 'lawyer-b');
    assert.deepEqual(reopened.approve({ ...click(other), eventId: 'approve-b' }), result);
    assert.deepEqual(await reopened.dispatch(operationKey, archive), result);
    assert.deepEqual(sent, [{
      operationKey, caseId: saved.caseId, sourceId: saved.sourceId,
      sourceVersion: saved.sourceVersion, destination: saved.destination,
    }]);
  });
}

test('第二條連線看見仍在派送的工作者，不搶領也不標記未知', async t => {
  const first = setup(t);
  const saved = await propose(first.service);
  const op = first.service.approve(click(saved));
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const archive: Archive = async () => {
    calls++;
    await gate.promise;
    return { state: 'succeeded', receipt: 'receipt' };
  };
  const running = first.service.dispatch(op.operationKey, archive);
  const other = first.connect().service;
  try {
    assert.equal((await other.dispatch(op.operationKey, archive)).state, 'dispatching');
  } finally {
    gate.resolve();
  }
  assert.equal((await running).state, 'succeeded');
  assert.equal(other.status(op.operationKey).state, 'succeeded');
  assert.equal(calls, 1);
});

test('兩個獨立行程同時批准，在 SQLite 最多建立一筆操作', { timeout: 15_000 }, async t => {
  const { service, file, db } = setup(t);
  const p = await propose(service);
  const workers = await Promise.all(['a','b'].map(eventId =>
    startWorker(t, { kind: 'approve', file, click: { ...click(p), eventId } })));
  const responses = workers.map(({ child }) => once(child, 'message'));
  for (const { child } of workers) child.send('go');
  const [a, b] = await Promise.all(responses);
  assert.deepEqual(a, b);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n, 1);
  for (const { exit } of workers) assert.equal((await exit)[0], 0);
});

test('歸檔端已有收據但工作者死亡，重開後保留待核對且不再派送', { timeout: 15_000 }, async t => {
  const first = setup(t);
  const p = await propose(first.service);
  const op = first.service.approve(click(p));
  first.close();
  const receiptFile = join(first.folder, 'external-receipts.txt');
  const { child, exit } = await startWorker(t, { kind: 'crash', file: first.file, key: op.operationKey, receiptFile });
  child.send('go');
  assert.equal((await exit)[0], 21);
  const recovered = first.connect().service;
  let calls = 0;
  const archive: Archive = async () => { calls++; return { state: 'succeeded', receipt: 'unexpected' }; };
  assert.equal((await recovered.dispatch(op.operationKey, archive)).state, 'unknown');
  assert.equal((await recovered.dispatch(op.operationKey, archive)).state, 'unknown');
  assert.equal(calls, 0);
  assert.equal(readFileSync(receiptFile, 'utf8'), op.operationKey + '\n');
});

for (const reason of ['撤權', '過期']) {
  test('同一操作有兩位批准人，第一位' + reason + '後仍可派送', async t => {
    const { db, service, clock } = setup(t);
    const a = await propose(service);
    const op = service.approve(click(a));
    clock.now += 1_000;
    const b = await propose(service, 'request-b', 'lawyer-b');
    assert.deepEqual(service.approve({ ...click(b), eventId: 'approve-b' }), op);
    if (reason === '過期') clock.now = a.expiresAt;
    else db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'");

    const sent: Parameters<Archive>[0][] = [];
    const result = await service.dispatch(op.operationKey, async request => {
      sent.push(request);
      return { state: 'succeeded', receipt: '合成收據' };
    });
    assert.equal(result.state, 'succeeded');
    assert.deepEqual(sent, [{
      operationKey: op.operationKey, caseId: b.caseId, sourceId: b.sourceId,
      sourceVersion: b.sourceVersion, destination: b.destination,
    }]);
  });
}

test('Drive 送出前可採另一個仍有效的 Drive 批准，舊批准無法代用', async t => {
  const { db, service, clock } = setup(t);
  clock.now = Date.now();
  db.exec(driveArchiveSchema);
  const sql = nodeCaseSql(db);
  const queue = new DriveArchiveQueue(sql);
  const channel = {
    destination: 'fixture-bot', providerId: 'fixture-provider',
    actorsByLineUserId: new Map([['user-a', actorId.parse('lawyer-a')], ['user-b', actorId.parse('lawyer-b')]]),
  };

  const legacy = await propose(service);
  const operation = service.approve(click(legacy));
  assert.equal(sql.transaction(() => queue.claimNext(channel)), undefined);
  const first = await propose(service, 'drive-first', 'lawyer-b');
  service.approve({ ...click(first), eventId: 'drive-approve-b' }, (key, p) => queue.enqueue(key, p, 'user-b'));
  const claim = sql.transaction(() => queue.claimNext(channel));
  assert.ok(claim);
  assert.equal(claim.operationKey, operation.operationKey);
  db.exec("DELETE FROM case_access WHERE actorId='lawyer-b' AND caseId='case-a'");
  assert.equal(queue.sourceForUpload(claim, channel), undefined);

  const second = await propose(service, 'drive-second', 'lawyer-a');
  service.approve({ ...click(second), eventId: 'drive-approve-a' }, (key, p) => queue.enqueue(key, p, 'user-a'));
  assert.equal(queue.sourceForUpload(claim, channel)?.version, second.sourceVersion);
  assert.equal(sql.transaction(() => queue.claimNext(channel)), undefined);
});

test('群組綁定確認限原帳號、原群組及仍有權限的案件', t => {
  const { db, service, clock } = setup(t);
  const sql = nodeCaseSql(db);
  const groups = new LineGroups(sql, () => clock.now);
  const root = {
    destination: 'fixture-bot', providerId: 'fixture-provider', userId: 'user-a', actorId: 'lawyer-a',
    webhookEventId: 'group-bind', messageId: 'group-message', timestamp: clock.now, text: '//群組綁定',
  };
  const publicEvent = lineTextEvent.parse({ ...root, groupId: 'group-a' });
  const direct = lineTextEvent.parse(root);
  const caseA = caseId.parse('case-a');
  const caseB = caseId.parse('case-b');
  const request = eventId.parse('group-bind-event');
  const code = groups.issue(publicEvent, request, null);
  assert.equal(groups.issue(publicEvent, request, null), code);
  const wrongGroup = lineTextEvent.parse({ ...root, groupId: 'group-b' });
  assert.throws(() => groups.publicHint(wrongGroup, request, code), Rejected);
  assert.throws(() => groups.confirm(publicEvent, code, caseA), Rejected);
  const sameActorOtherUser = lineTextEvent.parse({ ...root, userId: 'other-user' });
  assert.throws(() => groups.confirm(sameActorOtherUser, code, caseA), Rejected);
  assert.throws(() => groups.confirm(direct, code, caseId.parse('case-private')), /無權/);

  assert.ok(groups.bindingForReply(direct, code, caseA));
  db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'");
  assert.throws(() => groups.confirm(direct, code, caseA), /無權/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM line_group_cases').get()?.n, 0);
  db.exec("INSERT INTO case_access VALUES ('lawyer-a','case-a')");
  groups.confirm(direct, code, caseA);
  groups.confirm(direct, code, caseA);
  assert.throws(() => groups.confirm(direct, code, caseB), Rejected);
  assert.equal(db.prepare('SELECT count(*) AS n FROM line_group_cases').get()?.n, 1);

  const fileEvent = lineFileEvent.parse({ ...publicEvent, webhookEventId: 'group-file',
    file: { messageId: 'group-file-message', name: '測試群組附件.pdf', size: 1 } });
  const file = storeLineAttachment(sql, fileEvent, new Uint8Array([42]), clock.now);
  assert.ok(file);
  const choice = { actorId: fileEvent.actorId, userId: fileEvent.userId, sourceId: file };
  assert.throws(() => service.selectAttachment({ ...choice, caseId: caseB, eventId: eventId.parse('wrong-group-case') }),
    /已不在這個群組/);
  const selected = service.selectAttachment({ ...choice, caseId: caseA, eventId: eventId.parse('select-group-case') });
  assert.equal(selected.kind, 'pending');
  db.exec("DELETE FROM line_group_cases WHERE caseId='case-a'");
  assert.throws(() => service.approve({ ...click(selected.proposal), eventId: 'group-link-revoked' }), Rejected);
  assert.equal(db.prepare('SELECT count(*) AS count FROM operations').get()?.count, 0);
  db.exec("INSERT INTO line_group_cases VALUES ('fixture-bot','fixture-provider','group-a','case-a','lawyer-a')");

  const nextCode = groups.issue(publicEvent, eventId.parse('group-another-binding'), null);
  clock.now += 15 * 60_000;
  assert.throws(() => groups.confirm(direct, nextCode, caseB), Rejected);
  assert.equal(db.prepare('SELECT count(*) AS n FROM line_group_cases').get()?.n, 1);
});

test('已批准的 LINE 附件只可在原頻道與 provider 派送', t => {
  const { db, service, clock } = setup(t);
  clock.now = Date.now();
  db.exec(driveArchiveSchema);
  const sql = nodeCaseSql(db);
  const queue = new DriveArchiveQueue(sql);
  const event = lineFileEvent.parse({
    destination: 'fixture-bot', providerId: 'fixture-provider', webhookEventId: 'file-event',
    userId: 'user-a', actorId: 'lawyer-a', timestamp: clock.now,
    file: { messageId: 'fixture-file', name: '合成附件.pdf', size: 2 },
  });
  const file = storeLineAttachment(sql, event, new Uint8Array([0, 255]), clock.now);
  assert.ok(file);
  const selected = service.selectAttachment({ eventId: eventId.parse('choose-file-case'), actorId: event.actorId,
    userId: event.userId, sourceId: file, caseId: caseId.parse('case-a') });
  assert.equal(selected.kind, 'pending');
  const channel = { destination: event.destination, providerId: event.providerId,
    actorsByLineUserId: new Map([[event.userId, event.actorId]]) };
  assert.throws(() => service.approve({ ...click(selected.proposal), eventId: 'wrong-medium' }, undefined, 'excerpt'), Rejected);
  service.approve(click(selected.proposal), (key, proposal) => queue.enqueue(key, proposal, event.userId), 'file');
  const claim = sql.transaction(() => queue.claimNext(channel));
  assert.ok(claim);
  assert.equal(queue.contentForUpload(claim, { ...channel, providerId: 'other-provider' }), undefined);
  assert.equal(queue.contentForUpload(claim, { ...channel, destination: 'other-bot' }), undefined);
  assert.equal(queue.contentForUpload(claim, channel)?.kind, 'file');
});

test('同一原附件可改案再選回，重選卡只對應它所拒絕的版本', t => {
  const { db, service, clock } = setup(t);
  const sql = nodeCaseSql(db);
  const event = lineFileEvent.parse({
    destination: 'fixture-bot', providerId: 'fixture-provider', webhookEventId: 'file-reselect',
    userId: 'user-a', actorId: 'lawyer-a', timestamp: clock.now,
    file: { messageId: 'reselect-file', name: '合成附件.pdf', size: 2 },
  });
  const file = storeLineAttachment(sql, event, new Uint8Array([0, 255]), clock.now);
  assert.ok(file);
  const rejections = new LineRejections(sql, service, () => clock.now);
  const target = { actorId: event.actorId, userId: event.userId, sourceId: file };
  const original = service.selectAttachment({ ...target, eventId: eventId.parse('pick-a'), caseId: caseId.parse('case-a') });
  assert.equal(original.kind, 'pending');
  function reject(proposal: Proposal, key: string) {
    assert.equal(rejections.start(event, proposal), 'rejected');
    const id = eventId.parse(key);
    assert.ok(rejections.recordReason(event, id, '選錯案件了'));
    rejections.saveDecision(event, id, 'reselect');
    return id;
  }
  const firstReason = reject(original.proposal, 'reason-a');
  const pickB = { ...target, eventId: eventId.parse('pick-b'), caseId: caseId.parse('case-b'), reselectionEventId: firstReason };
  assert.throws(() => service.approve({ ...click(original.proposal), eventId: 'approve-original' }), /提案已拒絕/);
  assert.throws(() => service.selectAttachment({ ...pickB, userId: 'another-line-user' }), Rejected);
  assert.throws(() => service.selectAttachment({ ...pickB, caseId: caseId.parse('case-private') }), Rejected);
  db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'");
  assert.throws(() => service.selectAttachment(pickB), Rejected);
  db.exec("INSERT INTO case_access VALUES ('lawyer-a','case-a')");
  const corrected = service.selectAttachment(pickB);
  assert.equal(corrected.kind, 'pending');
  assert.deepEqual(service.selectAttachment(pickB), corrected);
  assert.equal(corrected.proposal.sourceVersion, 2);
  assert.throws(() => service.selectAttachment({ ...pickB, eventId: eventId.parse('stale-b') }), Rejected);

  const secondReason = reject(corrected.proposal, 'reason-b');
  const pickAAgain = { ...target, eventId: eventId.parse('pick-a-again'), caseId: caseId.parse('case-a'),
    reselectionEventId: secondReason };
  const selectedAgain = service.selectAttachment(pickAAgain);
  assert.equal(selectedAgain.kind, 'pending');
  assert.equal(selectedAgain.proposal.sourceId, file);
  assert.equal(selectedAgain.proposal.sourceVersion, 3);
  assert.throws(() => service.approve({ ...click(corrected.proposal), eventId: 'approve-corrected' }), /提案已拒絕/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM operations').get()?.count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM line_attachments').get()?.count, 1);
  clock.now += 15 * 60_000;
  assert.throws(() => service.approve({ ...click(selectedAgain.proposal), eventId: 'approve-expired' }), /提案已過期/);
});

test('補傳同一份附件只產生一張原案件提案，失效或無權的補傳不會自動選案', t => {
  const { db, service, clock, connect } = setup(t);
  const sql = nodeCaseSql(db);
  const rejections = new LineRejections(sql, service, () => clock.now);
  const scope = { destination: 'fixture-bot', providerId: 'fixture-provider', userId: 'user-a', actorId: 'lawyer-a' };
  const target = caseId.parse('case-b');
  function file(id: string, options: Partial<typeof scope> = {}, timestamp = clock.now) {
    const event = lineFileEvent.parse({ ...scope, ...options, webhookEventId: id, timestamp,
      file: { messageId: id, name: id + '.pdf', size: 1 } });
    const sourceId = storeLineAttachment(sql, event, new Uint8Array([42]), clock.now);
    assert.ok(sourceId);
    return { event, sourceId };
  }
  function requestReplacement(id: string) {
    const original = file(id);
    const initial = service.selectAttachment({ eventId: eventId.parse('pick-' + id),
      actorId: original.event.actorId, userId: original.event.userId, sourceId: original.sourceId, caseId: target });
    assert.equal(initial.kind, 'pending');
    assert.equal(rejections.start(original.event, initial.proposal), 'rejected');
    const reason = eventId.parse('reason-' + id);
    const sent = { ...original.event, timestamp: ++clock.now };
    assert.equal(rejections.recordReason(sent, reason, '附件缺頁，我會補傳完整版')?.kind, 'recorded');
    rejections.saveDecision(sent, reason, 'replace');
    return { original, proposal: initial.proposal };
  }
  const { original, proposal } = requestReplacement('original');
  const tooEarly = file('old-event', {}, clock.now - 1);
  assert.equal(service.replaceAttachment(tooEarly.event), undefined);
  const otherUser = file('other-user', { userId: 'another-user' });
  const otherChannel = file('other-channel', { destination: 'another-bot' });
  const otherProvider = file('other-provider', { providerId: 'another-provider' });
  for (const foreign of [otherUser, otherChannel, otherProvider]) {
    assert.equal(service.replaceAttachment(foreign.event), undefined);
  }
  const corrected = file('corrected');
  db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-b'");
  assert.equal(service.replaceAttachment(corrected.event), undefined);
  db.exec("INSERT INTO case_access VALUES ('lawyer-a','case-b')");
  const destination = proposal.destination;
  db.prepare("UPDATE cases SET destination='changed-folder' WHERE caseId='case-b'").run();
  assert.equal(service.replaceAttachment(corrected.event), undefined);
  db.prepare("UPDATE cases SET destination=? WHERE caseId='case-b'").run(destination);
  db.prepare('UPDATE line_attachments SET payload=NULL WHERE sourceId=?').run(original.sourceId);

  const saved = service.replaceAttachment(corrected.event);
  assert.equal(saved?.kind, 'pending');
  assert.equal(saved.proposal.caseId, proposal.caseId);
  assert.equal(saved.proposal.sourceId, corrected.sourceId);
  assert.notEqual(saved.proposal.proposalId, proposal.proposalId);
  const secondConnection = connect();
  assert.deepEqual(secondConnection.service.replaceAttachment(lineFileEvent.parse({
    ...corrected.event, webhookEventId: 'different-webhook-for-same-file',
  })), saved);
  assert.equal(service.replaceAttachment(file('second-file').event), undefined);
  assert.throws(() => service.approve({ ...click(proposal), eventId: 'old-approval' }), /提案已拒絕/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM operations').get()?.count, 0);

  requestReplacement('superseded');
  const later = requestReplacement('newest');
  const newest = service.replaceAttachment(file('newest-corrected').event);
  assert.equal(newest?.kind, 'pending');
  assert.equal(newest.proposal.caseId, later.proposal.caseId);
  assert.equal(service.replaceAttachment(file('no-fallback-to-older').event), undefined);

  requestReplacement('will-expire');
  const sentBeforeExpiry = file('sent-before-expiry');
  clock.now += 15 * 60_000;
  assert.equal(service.replaceAttachment(file('after-expiry').event), undefined);
  const restaged = file('delayed-file', {}, sentBeforeExpiry.event.timestamp);
  assert.equal(service.replaceAttachment(restaged.event), undefined);
});

test('拒絕後結束歸檔會讓已發出的重選卡失效', t => {
  const { db, service, clock } = setup(t);
  const sql = nodeCaseSql(db);
  const event = lineFileEvent.parse({
    destination: 'fixture-bot', providerId: 'fixture-provider', webhookEventId: 'file-close',
    userId: 'user-a', actorId: 'lawyer-a', timestamp: clock.now,
    file: { messageId: 'close-file', name: '合成附件.pdf', size: 1 },
  });
  const file = storeLineAttachment(sql, event, new Uint8Array([42]), clock.now);
  assert.ok(file);
  const rejections = new LineRejections(sql, service, () => clock.now);
  const choice = { actorId: event.actorId, userId: event.userId, sourceId: file };
  const original = service.selectAttachment({ ...choice, eventId: eventId.parse('close-pick-a'), caseId: caseId.parse('case-a') });
  assert.equal(original.kind, 'pending');
  assert.equal(rejections.start(event, original.proposal), 'rejected');
  const reason = eventId.parse('close-reselect-reason');
  rejections.recordReason(event, reason, '選錯案件了');
  rejections.saveDecision(event, reason, 'reselect');
  assert.equal(service.attachmentReselection(event.actorId, file, reason).caseId, 'case-a');

  const close = eventId.parse('close-cancel-reselection');
  assert.equal(rejections.close(event, close, '不用歸檔了'), true);
  assert.equal(rejections.close(event, close, '不用歸檔了'), true);
  assert.throws(() => rejections.decisionForReply(event, reason), Rejected);
  assert.throws(() => service.selectAttachment({ ...choice, eventId: eventId.parse('close-pick-b'),
    caseId: caseId.parse('case-b'), reselectionEventId: reason }), /這次歸檔已結束/);
  assert.throws(() => service.approve({ ...click(original.proposal), eventId: 'close-stale-approval' }), /提案已拒絕/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM operations').get()?.count, 0);
});

test('派送被擋後，只有新的有效批准事件可重新排入', async t => {
  const { db, service } = setup(t);
  const a = await propose(service);
  const op = service.approve(click(a));
  db.exec("DELETE FROM case_access WHERE actorId='lawyer-a' AND caseId='case-a'");
  let calls = 0;
  const archive: Archive = async () => {
    calls++;
    return { state: 'succeeded', receipt: '合成收據' };
  };
  assert.equal((await service.dispatch(op.operationKey, archive)).state, 'blocked');
  db.exec("INSERT INTO case_access VALUES ('lawyer-a','case-a')");
  assert.equal(service.approve(click(a)).state, 'blocked');
  assert.equal((await service.dispatch(op.operationKey, archive)).state, 'blocked');
  assert.equal(calls, 0);
  assert.equal(service.approve({ ...click(a), eventId: 'new-click' }).state, 'prepared');
  assert.equal((await service.dispatch(op.operationKey, archive)).state, 'succeeded');
  assert.equal(calls, 1);
});

test('重播前辨識保存提案與事件的操作者不一致', async t => {
  const { service, db } = setup(t);
  const saved = await propose(service);
  db.prepare('UPDATE proposals SET actorId=? WHERE proposalId=?').run('lawyer-b', saved.proposalId);
  assert.throws(() => service.begin(request.parse(turn)), Rejected);
});
