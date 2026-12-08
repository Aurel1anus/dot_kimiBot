import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createRegistry, defineDoc, defineExtension, defineTask, Harness, type TaskId } from '@earendil-works/pi-durable';
import { createModels } from '@earendil-works/pi-ai/models';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { oneShotTasks } from '../src/features/tasks/one-shot.ts';
import { releaseTask, type ReleaseSpec } from '../src/features/tasks/release.ts';
import { taskService } from '../src/features/tasks/service.ts';
import { parseSpec } from '../src/features/tasks/spec.ts';

test('task configs are bounded and require an absolute time or a registered source', () => {
  const now = Date.parse('2026-12-08T06:00:00Z');
  const spec = { type: 'reminder', at: '2026-12-09T08:00:00+08:00', name: '交材料', text: '交材料' };
  assert.deepEqual(parseSpec(spec, now), { ...spec, at: Date.parse(spec.at), notify: 'feishu' });
  for (const at of ['2026-12-09T08:00:00', '2026-12-32T08:00:00+08:00', '2026-12-08T08:00:00+08:00'])
    assert.throws(() => parseSpec({ ...spec, at }, now));
  assert.throws(() => parseSpec({ type: 'monitor', name: '公网', source: 'firecrawl', target: 'https://example.com' }, now));
  assert.throws(() => parseSpec({ type: 'event_wait', name: '事件', event_key: 'bad/path', text: '通知我' }, now));
});

test('an old monitor and its draft stay addressable after upgrade; one-shot history is queryable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kimibot-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'pi.sqlite');
  const catalogV1 = defineDoc<{ entries: Record<string, { taskId?: TaskId; repo: string; minutes: number; expiresAt: number }> }>({
    kind: 'kimibot.release-watches', version: 1, scope: 'conversation',
    history: 'latest', fork: 'initial', initial: () => ({ entries: {} }), checkpointWhen: () => false,
  });
  const oldTask = defineTask<ReleaseSpec, { phase: 'check'; seen: string[]; failures: number }, null>({
    name: 'kimibot.release-watch', version: 1, initial: () => ({ phase: 'check', seen: ['v1.0'], failures: 0 }),
    phases: { check: (task, rt, ctx) => rt.sleepUntil(rt.now() + 10_000_000, task.state.checkpoint, ctx) },
    abort: (_task, rt, ctx) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
  const open = async (...extensions: Parameters<typeof defineExtension>[0][]) => {
    const registry = createRegistry();
    for (const e of extensions) registry.install(defineExtension(e));
    return Harness.open(await openNodeSqliteStorage(store), { models: createModels(), registry }, ctx);
  };
  let pi = await open({ name: 'old', tasks: [oldTask] });
  try {
    const root = await pi.root(ctx);
    const old = await root.commit(async tx => {
      const doc = await tx.doc(catalogV1, root.id);
      const id = await tx.createTask(oldTask, { repo: 'org/old', minutes: 60, notificationScope: 'old-ref' },
        { ownership: { kind: 'conversation' }, background: true });
      doc.entries['0123456789'] = { taskId: id, repo: 'org/old', minutes: 60, expiresAt: 0 };
      doc.entries['1234567890'] = { repo: 'org/draft', minutes: 10, expiresAt: Date.now() + 60_000 };
      return id;
    }, ctx);
    pi.resume();
    for (let i = 0; i < 50 && (await pi.getTask(old, ctx))?.state.status !== 'sleeping'; i++) await wait(10);
    assert.equal((await pi.getTask(old, ctx))?.state.status, 'sleeping');
  } finally { await pi.close(ctx); }

  const receipts: string[] = [];
  const send = async (body: string) => { receipts.push(body); };
  const monitor = releaseTask(async repo => ({ tag: 'v1.0', url: 'https://github.com/' + repo + '/releases/tag/v1.0' }), send);
  const shots = oneShotTasks(send);
  pi = await open({ name: 'new', tasks: [monitor, shots.reminder, shots.event] });
  try {
    const task = taskService(pi, await pi.root(ctx), monitor, shots, 'owner', true);
    pi.resume();
    assert.match(await task.get('0123456789'), /org\/old[\s\S]*最近观察版本：v1.0/);
    assert.match(await task.get('1234567890'), /待确认/);
    assert.match(await task.confirm('1234567890'), /已创建任务 1234567890/);
    const args = { type: 'event_wait', name: '部署完成', event_key: 'deploy.done', text: '部署完成了' };
    const id = (await task.create(args, 'first')).match(/已创建任务 ([a-f0-9]{10})/)?.[1];
    assert.ok(id);
    assert.match(await task.create(args, 'first'), new RegExp('已经创建过任务 ' + id));
    assert.match(await task.signal(id, 'other'), /没有找到/);
    assert.match(await task.signal(id, 'deploy.done'), /已记录/);
    for (let i = 0; i < 50 && !(await task.get(id)).includes('已完成'); i++) await wait(10);
    assert.match(await task.get(id), /已完成.*已提交飞书/);
    assert.doesNotMatch(await task.list(), new RegExp(id));
    assert.match(await task.list(true), new RegExp(id + '.*已完成'));
    assert.equal(receipts.filter(x => x.includes('部署完成了')).length, 1);
  } finally { await pi.close(ctx); }
});
