import assert from 'node:assert/strict';
import test from 'node:test';
import { actorId } from '../src/domain.js';
import { setup, turn } from './helpers.js';

const actor = actorId.parse(turn.actorId);

test('可見案件以完整 ID 查詢時只回該案', t => {
  const { db, service } = setup(t);
  const find = () => service.findCases(actor, 'case-a').map(row => row.caseId);
  assert.deepEqual(find(), ['case-a']);
  db.exec("UPDATE cases SET name='參照 case-a' WHERE caseId='case-b'");
  assert.deepEqual(find(), ['case-a']);
});

test('不可見與不存在的 ID 均沿用可見名稱搜尋', t => {
  const { db, service } = setup(t);
  const find = (query: string) => service.findCases(actor, query).map(row => row.caseId);
  assert.deepEqual(find('case-private'), []);
  assert.deepEqual(find('case-missing'), []);
  db.exec("UPDATE cases SET name='case-private 和 case-missing' WHERE caseId='case-b'");
  assert.deepEqual(find('case-private'), ['case-b']);
  assert.deepEqual(find('case-missing'), ['case-b']);
});

test('名稱保留字面片段搜尋，空查詢依 ID 排序並限十筆', t => {
  const { db, service } = setup(t);
  const find = (query: string) => service.findCases(actor, query).map(row => row.caseId);
  assert.deepEqual(find('範例客戶甲'), ['case-a', 'case-b']);
  db.exec("UPDATE cases SET name='100%_ 完成' WHERE caseId='case-b'");
  assert.deepEqual(find('%_'), ['case-b']);
  assert.deepEqual(find(' 完成'), ['case-b']);
  assert.deepEqual(find(' 完成 '), []);
  for (let i = 9; i >= 0; i--) {
    db.prepare('INSERT INTO cases VALUES (?, ?, ?)').run('item-' + i, '其他', 'folder');
    db.prepare('INSERT INTO case_access VALUES (?, ?)').run(actor, 'item-' + i);
  }
  assert.deepEqual(find(''), ['case-a', 'case-b', ...Array.from({ length: 8 }, (_, i) => 'item-' + i)]);
});
