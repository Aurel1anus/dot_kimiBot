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
import { matchingEntries, webPageText, webWatchTask, type WebWatchPlan } from '../src/features/tasks/web-watch.ts';
import { MonitorSettings } from '../src/features/tasks/spec.ts';

const owner = 'test-owner';
const url = 'https://careers.test-company.com/list';
const background = { ownership: { kind: 'conversation' }, background: true } as const;
const plan: WebWatchPlan = { owner, url, intervalSeconds: 300, notificationScope: 'reference', keyword: '杭州', condition: 'new_matching_entries' };

async function parked(pi: Harness, id: TaskId, until: number) {
  for (let i = 0; i < 200; i++) {
    const state = (await pi.getTask(id, ctx))?.state;
    if (state?.status === 'sleeping' && state.until === until) return state;
    await delay(10);
  }
  assert.fail('Unexpected task state: ' + JSON.stringify(await pi.getTask(id, ctx)));
}

function extract(page: string, keyword: string) {
  return JSON.stringify(page.split('\n').filter(line => line.startsWith('- ') && line.includes(' | ' + keyword)).map(line => ({
    title: line.slice(2).split(' | ')[0], evidence: line,
  })));
}

test('page evidence must quote the source and place title and keyword in the same visible line', () => {
  const raw = '列表\r\n- 软件开发 | 杭州  \r\n- 财务 | 苏州\r\n';
  const page = webPageText(JSON.stringify({ data: { markdown: raw } }));
  assert.equal(page, '列表\n- 软件开发 | 杭州\n- 财务 | 苏州');
  assert.deepEqual([...matchingEntries(page, '杭州', '[{"title":"软件开发","evidence":"- 软件开发 | 杭州"}]').values()], ['软件开发']);
  assert.throws(() => matchingEntries(page, '杭州', '[{"title":"财务","evidence":"- 财务 | 杭州"}]'), /Unverified/);
  assert.throws(() => matchingEntries(page, '杭州', JSON.stringify([{ title: '财务', evidence: '杭州\n- 财务' }])), /Unverified/);
  assert.throws(() => matchingEntries('[财务](https://careers.test-company.com/杭州)', '杭州',
    '[{"title":"财务","evidence":"[财务](https://careers.test-company.com/杭州)"}]'), /Unverified/);
  assert.throws(() => webPageText('列表\n（结果已截断）'), /Incomplete/);
});

test('web monitor baselines silently, persists and deduplicates a confirmed page across reopen and retry', { timeout: 9000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-webwatch-'));
  const file = join(dir, 'pi.sqlite');
  let clock = Date.now(), checks = 0, analyses = 0;
  let page = '- 软件开发 | 杭州\n- 财务 | 苏州';
  let rejectEvidence = false;
  const notices: Array<{ body: string; key: string }> = [];
  const definition = webWatchTask({
    access(approved) {
      assert.deepEqual(approved, plan);
      return {
        async readPage() { checks++; return page; },
        readPreference: () => undefined,
        async notify(body, key) {
          notices.push({ body, key });
          if (notices.length === 1) throw Error('Ambiguous send');
        },
      };
    },
    async analyze(input) {
      analyses++;
      assert.equal(input.url, url);
      assert.equal(input.keyword, '杭州');
      return rejectEvidence ? '[{"title":"假职位","evidence":"不是网页里的行"}]' : extract(input.page, input.keyword);
    },
  });
  async function open() {
    const registry = createRegistry();
    registry.install(defineExtension({ name: 'web-monitor-test', tasks: [definition] }));
    return Harness.open(await openNodeSqliteStorage(file), { models: createModels(), registry, now: () => clock }, ctx);
  }
  let pi = await open();
  try {
    const root = await pi.root(ctx);
    const id = await root.commit(tx => tx.createTask(definition, plan, background), ctx);
    async function restart(ms: number) {
      await pi.close(ctx);
      clock += ms;
      pi = await open();
      pi.resume();
    }
    pi.resume();
    await parked(pi, id, clock + 300_000);
    assert.equal(checks, 1);
    assert.equal(analyses, 1);
    assert.equal(notices.length, 0);

    await restart(300_000);
    await parked(pi, id, clock + 300_000);
    assert.equal(checks, 2);
    assert.equal(analyses, 1, 'unchanged content must not call model');

    page += '\n- 行政 | 苏州';
    await restart(300_000);
    const irrelevant = await parked(pi, id, clock + 300_000);
    assert.equal(analyses, 2);
    assert.equal(notices.length, 0);

    page += '\n- 人力专员 | 杭州';
    rejectEvidence = true;
    await restart(300_000);
    const failed = await parked(pi, id, clock + 300_000);
    assert.equal((failed.checkpoint as { failures: number }).failures, 1);
    assert.equal((failed.checkpoint as { digest: string }).digest, (irrelevant.checkpoint as { digest: string }).digest);
    assert.equal(notices.length, 0);

    rejectEvidence = false;
    await restart(300_000);
    await parked(pi, id, clock + 60_000);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.body, /人力专员/);
    assert.doesNotMatch(notices[0]!.body, /软件开发|行政/);
    assert.ok(notices[0]!.body.endsWith(url));
    const analysesBeforeRetry = analyses, checksBeforeRetry = checks;

    await restart(60_000);
    await parked(pi, id, clock + 300_000);
    assert.equal(analyses, analysesBeforeRetry);
    assert.equal(checks, checksBeforeRetry);
    assert.deepEqual(notices, [notices[0], notices[0]]);

    page += '\n- 前台 | 苏州';
    await restart(300_000);
    await parked(pi, id, clock + 300_000);
    assert.equal(notices.length, 2, 'unchanged titles are not re-notified after reopen or content movement');
    await pi.abortTask(id, ctx);
    assert.deepEqual((await pi.waitForTask(id, ctx)).state.outcome, { status: 'aborted' });
  } finally { await pi.close(ctx); rmSync(dir, { recursive: true, force: true }); }
});

test('web monitor rebaselines when an approved memory key changes and respects saved interval edits', { timeout: 9000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-webwatch-pref-'));
  const file = join(dir, 'pi.sqlite');
  const approved = { ...plan, preferenceKey: '求职城市' };
  let clock = Date.now(), preference = '杭州';
  let page = '- 软件开发 | 杭州\n- 财务 | 苏州';
  const notices: string[] = [];
  const definition = webWatchTask({
    access(input) {
      assert.equal(input.preferenceKey, '求职城市');
      return { readPage: async () => page, readPreference: () => preference, notify: async body => { notices.push(body); } };
    },
    async analyze({ page, keyword }) { return extract(page, keyword); },
  });
  async function open() {
    const registry = createRegistry();
    registry.install(defineExtension({ name: 'web-monitor-pref-test', tasks: [definition] }));
    return Harness.open(await openNodeSqliteStorage(file), { models: createModels(), registry, now: () => clock }, ctx);
  }
  let pi = await open();
  try {
    const root = await pi.root(ctx);
    const id = await root.commit(tx => tx.createTask(definition, approved, background), ctx);
    pi.resume();
    await parked(pi, id, clock + 300_000);
    await root.commit(async tx => { (await tx.doc(MonitorSettings, id)).seconds = 600; }, ctx);
    preference = '苏州';
    async function restart(ms: number) {
      await pi.close(ctx);
      clock += ms;
      pi = await open();
      pi.resume();
    }
    await restart(300_000);
    await parked(pi, id, clock + 300_000);
    await restart(300_000);
    await parked(pi, id, clock + 600_000);
    assert.deepEqual(notices, [], 'new preference must not announce preexisting matching jobs');
    page += '\n- 教务 | 苏州\n- 人力专员 | 杭州';
    await restart(600_000);
    await parked(pi, id, clock + 600_000);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /教务/);
    assert.doesNotMatch(notices[0]!, /财务|软件开发|人力专员/);
  } finally { await pi.close(ctx); rmSync(dir, { recursive: true, force: true }); }
});
