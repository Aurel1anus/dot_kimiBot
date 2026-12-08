import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { authorizedInput } from '../src/channels/feishu.ts';
import { openUsers } from '../src/runtime/users.ts';

test('Feishu creates a confirmed, isolated Release watch and the scheduler resumes and deduplicates notifications', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 8, 5);
  t.mock.method(Date, 'now', () => now);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const config = { mode: 'api-key', models, model: models.getModel('faux', 'faux-1')!, notice: undefined } as const;
  const owners = new Set(['owner-a', 'owner-b']);
  let calls = 0;
  let fail = false;
  let attempt = 0;
  let tag = 'v1.0.0';
  const deliveries: { owner: string; body: string; uuid: string }[] = [];
  const pushes: { owner: string; body: string; uuid: string }[] = [];
  const mcp = {
    github: {
      latestRelease: async (repo: string) => {
        assert.equal(repo, 'org/example');
        calls++;
        if (fail) throw Error('network outage');
        return { tag, url: 'https://github.com/org/example/releases/tag/' + tag };
      },
    },
  };
  const send = async (owner: string, body: string, uuid: string) => {
    if (body.includes('发布了新版本')) {
      pushes.push({ owner, body, uuid });
      if (++attempt === 1) throw Error('ambiguous send');
    }
    deliveries.push({ owner, body, uuid });
  };
  let users = await openUsers(dir, 'owner-a', owners, config, send, mcp);
  users.start();
  let id = 0;
  async function say(owner: string, text: string, messageId = 'message-' + ++id) {
    const input = authorizedInput({
      sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { message_id: messageId, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }), create_time: String(now) },
    }, owners);
    if (input) await users.receive(input);
  }
  async function until(pred: () => boolean) {
    for (let i = 0; i < 200; i++) {
      if (pred()) return;
      await wait(10);
    }
    assert.fail('Expected output not observed: ' + JSON.stringify(deliveries));
  }
  async function reboot(minutes: number) {
    // Allow the durable task to commit its outcome before closing storage.
    await wait(30);
    await users.close();
    now += minutes * 60_000;
    users = await openUsers(dir, 'owner-a', owners, config, send, mcp);
    users.start();
  }
  try {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('prepare_release_watch', { repo: 'org/example', minutes: 5 }), { stopReason: 'toolUse' }),
      context => {
        const result = JSON.stringify(context.messages.findLast(x => x.role === 'toolResult'));
        const code = result.match(/确认任务 ([a-f0-9]{10})/)?.[1];
        assert.ok(code, result);
        return fauxAssistantMessage('请发确认任务 ' + code);
      },
    ]);
    await say('owner-a', '每五分钟看 org/example 的正式版，有新版通知我');
    await until(() => deliveries.some(d => /请发确认任务/.test(d.body)));
    const code = deliveries.find(d => /请发确认任务/.test(d.body))!.body.match(/[a-f0-9]{10}$/)![0];
    assert.equal(calls, 0, 'a tool call is only a draft; no query before confirmation');
    await say('owner-b', '确认任务 ' + code);
    assert.match(deliveries.at(-1)!.body, /没有找到/);
    await say('owner-a', '确认任务 ' + code);
    await say('owner-a', '确认任务 ' + code);
    assert.match(deliveries.at(-1)!.body, /无需重复确认/);
    await until(() => calls === 1);
    assert.equal(pushes.length, 0, 'first observation is a baseline');
    fail = true;
    await reboot(5);
    await until(() => calls === 2);
    await untilAfterList('连续检查失败');
    assert.equal(pushes.length, 0);
    fail = false;
    await reboot(5);
    await until(() => calls === 3);
    assert.equal(pushes.length, 0);
    tag = 'v1.1.0';
    await reboot(5);
    await until(() => pushes.length === 1);
    await reboot(1);
    await until(() => pushes.length === 2);
    assert.equal(pushes[0]!.uuid, pushes[1]!.uuid);
    assert.deepEqual(pushes.map(p => p.owner), ['owner-a', 'owner-a']);
    await reboot(5);
    await until(() => calls === 5);
    assert.equal(pushes.length, 2, 'unchanged release does not send another notification');
    await say('owner-b', '取消任务 ' + code);
    assert.match(deliveries.at(-1)!.body, /不存在/);
    await say('owner-a', '取消任务 ' + code);
    assert.match(deliveries.at(-1)!.body, /已取消/);
    await reboot(5);
    await say('owner-a', '查看任务');
    assert.match(deliveries.at(-1)!.body, /没有任务/);
    assert.equal(calls, 5);
  } finally { await users.close(); }

  async function untilAfterList(word: string) {
    for (let i = 0; i < 10; i++) {
      await say('owner-a', '查看任务');
      if (deliveries.at(-1)!.body.includes(word)) return;
      await wait(10);
    }
    assert.fail('Missing watch status: ' + word);
  }
});
