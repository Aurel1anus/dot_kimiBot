import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createModels } from '@earendil-works/pi-ai/models';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createRegistry, defineExtension, Harness, type TaskId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { DeliveryRejected } from '../src/channels/delivery.ts';
import { oneShotTasks, TaskEvent } from '../src/features/tasks/one-shot.ts';

const background = { ownership: { kind: 'conversation' }, background: true } as const;

async function parked(pi: Harness, id: TaskId, until?: number) {
  for (let i = 0; i < 200; i++) {
    const state = (await pi.getTask(id, ctx))?.state;
    if (state?.status === 'sleeping' && state.until === until) return state;
    await delay(10);
  }
  assert.fail('Expected the task to sleep; state: ' + JSON.stringify(await pi.getTask(id, ctx)));
}

async function fixture(send: (body: string, key: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-oneshot-'));
  const file = join(dir, 'pi.sqlite');
  const clock = { now: Date.now() };
  const definitions = oneShotTasks(send);
  async function open() {
    const registry = createRegistry();
    registry.install(defineExtension({ name: 'one-shot-tests', tasks: [definitions.reminder, definitions.event] }));
    return Harness.open(await openNodeSqliteStorage(file), { models: createModels(), registry, now: () => clock.now }, ctx);
  }
  return { clock, definitions, open, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('reminder survives restart and retries the same Feishu notice after ambiguous delivery', { timeout: 8_000 }, async () => {
  const sends: { body: string; key: string }[] = [];
  const f = await fixture(async (body, key) => {
    sends.push({ body, key });
    if (sends.length === 1) throw Error('simulated ambiguity');
  });
  let pi = await f.open();
  try {
    const root = await pi.root(ctx);
    const due = f.clock.now + 60_000;
    const id = await root.commit(tx => tx.createTask(f.definitions.reminder, {
      at: due, notificationScope: 'reminder-scope', text: '提交材料',
    }, background), ctx);
    pi.resume();
    await parked(pi, id, due);
    assert.equal(sends.length, 0);
    await pi.close(ctx);

    f.clock.now = due + 9_000;
    pi = await f.open();
    pi.resume();
    await parked(pi, id, f.clock.now + 60_000);
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.body, '提醒：提交材料');
    await pi.close(ctx);

    f.clock.now += 60_000;
    pi = await f.open();
    pi.resume();
    assert.deepEqual((await pi.waitForTask(id, ctx)).state.outcome,
      { status: 'completed', result: { delivery: 'accepted', at: f.clock.now } });
    assert.deepEqual(sends, [sends[0], sends[0]], 'retry must not regenerate the body or the delivery UUID');
  } finally { await pi.close(ctx); f.cleanup(); }
});

test('pre-wait event is retained across reopening; cancellation and explicit rejection do not resend', { timeout: 8_000 }, async () => {
  const sends: string[] = [];
  const f = await fixture(async body => { sends.push(body); throw new DeliveryRejected(123); });
  let pi = await f.open();
  try {
    const root = await pi.root(ctx);
    const [first, cancel] = await root.commit(async tx => {
      const first = await tx.createTask(f.definitions.event, {
        key: 'review-ready', notificationScope: 'event-1', text: '去看评审',
      }, background);
      const cancel = await tx.createTask(f.definitions.event, {
        key: 'review-ready', notificationScope: 'event-2', text: '这条不发送',
      }, background);
      return [first, cancel] as const;
    }, ctx);
    assert.equal(await pi.signal(first, TaskEvent, 'review-ready', true, ctx), 'delivered');
    assert.equal(await pi.signal(first, TaskEvent, 'review-ready', true, ctx), 'duplicate');
    await pi.close(ctx);

    pi = await f.open();
    pi.resume();
    await parked(pi, cancel);
    assert.deepEqual((await pi.waitForTask(first, ctx)).state.outcome,
      { status: 'completed', result: { delivery: 'rejected', at: f.clock.now } });
    await pi.abortTask(cancel, ctx);
    assert.deepEqual((await pi.waitForTask(cancel, ctx)).state.outcome, { status: 'aborted' });
    assert.equal(await pi.signal(cancel, TaskEvent, 'review-ready', true, ctx), 'closed');
    assert.deepEqual(sends, ['事件提醒：去看评审']);
  } finally { await pi.close(ctx); f.cleanup(); }
});
