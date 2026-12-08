import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { memoryRepo } from '../src/features/memory/repo.ts';
import { memoryService } from '../src/features/memory/service.ts';
import { createAccess } from '../src/features/tools/access.ts';

test('chat and approved background plans share page access but cannot enlarge a task grant', async () => {
  const reads: string[] = [];
  const keys: string[] = [];
  const notifications: [string, string][] = [];
  const access = createAccess({
    owner: 'alice',
    web: { search: async () => '', scrape: async url => { reads.push(url); return 'public jobs'; } },
    readPreference: key => { keys.push(key); return key === '岗位城市' ? '杭州' : undefined; },
    send: async (body, uuid) => { notifications.push([body, uuid]); },
  });
  assert.equal(access.webEnabled, true);
  assert.equal(await access.readPage('https://recruit.edu.cn/notice#top'), 'public jobs');
  const plan = { owner: 'alice', url: 'https://recruit.edu.cn/notice#other', preferenceKey: '岗位城市' };
  const task = access.task(plan);
  // The caller cannot retarget an already validated capability by mutating its input object.
  plan.url = 'https://not-authorized.edu.cn/';
  plan.preferenceKey = '别的偏好';
  assert.equal(await task.readPage(), 'public jobs');
  assert.deepEqual(reads, ['https://recruit.edu.cn/notice', 'https://recruit.edu.cn/notice']);
  assert.equal(access.readPreference('岗位城市'), '杭州');
  assert.equal(task.readPreference(), '杭州');
  assert.equal(access.task({ owner: 'alice', url: plan.url }).readPreference(), undefined);
  assert.deepEqual(keys, ['岗位城市', '岗位城市']);
  assert.throws(() => access.task({ ...plan, owner: 'bob' }), /授权/);
  assert.throws(() => access.task({ ...plan, preferenceKey: '日报/格式' }), /偏好键/);
  assert.throws(() => access.task({ ...plan, url: 'https://127.0.0.1/' }), /公开/);
  await assert.rejects(access.readPage('https://recruit.edu.cn/?token=abc'), /公开/);
  await assert.rejects(task.readPage(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(reads.length, 2);
  await assert.rejects(task.notify('', '0123456789'), /无效/);
  await task.notify('岗位有更新', '0123456789');
  assert.deepEqual(notifications, [['岗位有更新', '0123456789']]);
});

test('the shared preference API reads only the current owner’s explicitly saved global key', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const alice = memoryService(memoryRepo(db, 'alice'));
    const bob = memoryService(memoryRepo(db, 'bob'));
    alice.handle('one', '记住 日报/组织=按主题');
    alice.handle('two', '记住 岗位城市=杭州');
    bob.handle('one', '记住 岗位城市=苏州');
    assert.equal(alice.readPreference('岗位城市'), '杭州');
    assert.equal(bob.readPreference('岗位城市'), '苏州');
    assert.equal(alice.readPreference('组织'), undefined);
    assert.equal(alice.readPreference('日报/组织'), undefined);
    assert.equal(alice.readPreference('岗位城市 '), undefined);
    assert.match(alice.handle('three', '忘掉 岗位城市')?.reply ?? '', /已忘掉/);
    assert.equal(alice.readPreference('岗位城市'), undefined);
    assert.equal(bob.readPreference('岗位城市'), '苏州');
  } finally { db.close(); }
});
