import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { authorizedInput } from '../src/channels/feishu.ts';
import { openUsers } from '../src/runtime/users.ts';

test('Feishu trial and background use the same reader and only the approved page, preference and recipient', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kimibot-shared-web-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.UTC(2026, 11, 8, 5);
  t.mock.method(Date, 'now', () => now);
  const url = 'https://jobs.example.com/notices';
  const initial = '运营实习生 | 杭州 | 2026 届';
  const added = '产品运营 | 杭州 | 2027 届';
  let page = initial;
  const fetches: string[] = [];
  const deliveries: { owner: string; body: string; uuid: string }[] = [];
  let extractions = 0;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const cfg = { mode: 'api-key', models, model: models.getModel('faux', 'faux-1')!, notice: undefined } as const;
  const owners = new Set(['owner-a', 'owner-b']);
  const obtain = async () => {
    const users = await openUsers(dir, 'owner-a', owners, cfg, async (owner, body, uuid) => {
      deliveries.push({ owner, body, uuid });
    }, { firecrawl: {
      search: async () => { throw Error('No search is needed'); },
      scrape: async input => {
        assert.equal(input, url);
        fetches.push(input);
        return page;
      },
    } });
    users.start();
    return users;
  };
  let users = await obtain();
  let msg = 0;
  const say = async (owner: string, text: string) => {
    const event = authorizedInput({
      sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { chat_type: 'p2p', message_type: 'text', message_id: 'msg' + ++msg, create_time: String(now), content: JSON.stringify({ text }) },
    }, owners);
    await users.receive(event!);
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 150; i++) { if (check()) return; await wait(10); }
    assert.fail(JSON.stringify(deliveries));
  };
  const reboot = async (minutes: number) => {
    await wait(30);
    await users.close();
    now += minutes * 60_000;
    users = await obtain();
  };
  const thenRead = () => fauxAssistantMessage(fauxToolCall('web_read', { url }), { stopReason: 'toolUse' });
  const spec = {
    type: 'monitor', source: 'firecrawl', name: '招聘页', target: url,
    condition: 'new_matching_entries', interval_seconds: 300, keyword: '南京', preference_key: '求职城市', notify: 'feishu',
  };
  const propose = (patch?: Record<string, string>) =>
    fauxAssistantMessage(fauxToolCall('create_task', { ...spec, ...patch }), { stopReason: 'toolUse' });
  const extraction = (includeNew = false) => (context: TranscriptContext) => {
    extractions++;
    const messages = JSON.stringify(context.messages);
    const data = context.messages.findLast(x => x.role === 'user');
    assert.ok(data && typeof data.content === 'string', messages);
    assert.equal(JSON.parse(data.content).keyword, '杭州', messages);
    assert.doesNotMatch(messages, /private-value|private-history|苏州|owner-b/);
    return fauxAssistantMessage(JSON.stringify([
      { title: '运营实习生', evidence: initial },
      ...(includeNew ? [{ title: '产品运营', evidence: added }] : []),
    ]));
  };

  try {
    await say('owner-a', '记住 求职城市=杭州');
    await say('owner-a', '记住 不相关=private-value');
    await say('owner-b', '记住 求职城市=苏州');
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('memory_read_preference', { key: '求职城市' }), { stopReason: 'toolUse' }),
      context => {
        const result = JSON.stringify(context.messages.findLast(x => x.role === 'toolResult'));
        assert.match(result, /杭州/);
        assert.doesNotMatch(result, /苏州|private-value/);
        return fauxAssistantMessage('偏好读取成功');
      },
    ]);
    await say('owner-a', '读取我保存的求职城市偏好');
    await until(() => deliveries.some(x => x.body === '偏好读取成功'));
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('tool_search', { query: 'web_read' }), { stopReason: 'toolUse' }),
      thenRead(),
      context => {
        assert.match(JSON.stringify(context.messages.findLast(x => x.role === 'toolResult')), /运营实习生/);
        return fauxAssistantMessage('我读到了公开网页');
      },
    ]);
    await say('owner-a', '读一下 ' + url + ' private-history');
    await until(() => deliveries.some(x => x.body === '我读到了公开网页'));
    assert.equal(fetches.length, 1);

    faux.setResponses([
      propose({ target: 'https://other.example.com/bad' }),
      context => {
        assert.match(JSON.stringify(context.messages.at(-1)), /同一条飞书消息/);
        return fauxAssistantMessage('拒绝替换网址');
      },
    ]);
    await say('owner-a', '每5分钟盯 ' + url + ' 的南京岗位，用求职城市偏好');
    await until(() => deliveries.some(x => x.body === '拒绝替换网址'));
    assert.equal(fetches.length, 1);

    faux.setResponses([
      propose(), extraction(), context => {
        const tool = JSON.stringify(context.messages.findLast(x => x.role === 'toolResult'));
        assert.match(tool, /试跑完成/);
        assert.doesNotMatch(tool, /确认任务 [a-f0-9]{10}/);
        return fauxAssistantMessage('请核对系统预览');
      },
    ]);
    await say('owner-a', '每5分钟盯 ' + url + ' 的南京岗位，用求职城市偏好');
    await until(() => deliveries.some(x => x.body.includes('网页监控预览')));
    const preview = deliveries.find(x => x.body.includes('网页监控预览'))!.body;
    assert.match(preview, /尚未启动/);
    assert.ok(preview.includes(url));
    assert.match(preview, /求职城市/);
    assert.match(preview, /找到 1 条/);
    const id = preview.match(/确认任务 ([a-f0-9]{10})/)?.[1];
    assert.ok(id);
    assert.equal(fetches.length, 2);
    assert.equal(extractions, 1);

    await reboot(0);
    await say('owner-b', '确认任务 ' + id);
    assert.match(deliveries.at(-1)!.body, /没有找到/);
    assert.equal(fetches.length, 2);
    faux.setResponses([extraction()]);
    await say('owner-a', '确认任务 ' + id);
    await until(() => extractions === 2);
    assert.equal(fetches.length, 3);
    assert.ok(!deliveries.some(x => x.body.startsWith('网页监控：发现')));

    faux.setResponses([]);
    await reboot(5);
    await until(() => fetches.length === 4);
    assert.equal(extractions, 2, 'unchanged page spends no extra LLM calls');
    page += '\n' + added;
    faux.setResponses([extraction(true)]);
    await reboot(5);
    await until(() => deliveries.some(x => x.body.startsWith('网页监控：发现')));
    const alerts = deliveries.filter(x => x.body.startsWith('网页监控：发现'));
    assert.deepEqual(alerts.map(x => x.owner), ['owner-a']);
    assert.match(alerts[0]!.body, /产品运营/);
    assert.doesNotMatch(alerts[0]!.body, /运营实习生/);
    assert.ok(alerts[0]!.body.includes(url));
    await reboot(5);
    await until(() => fetches.length === 6);
    assert.equal(deliveries.filter(x => x.body.startsWith('网页监控：发现')).length, 1);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('update_task', { id, interval_seconds: 600 }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已降低频率'),
      fauxAssistantMessage(fauxToolCall('update_task', { id, interval_seconds: 300 }), { stopReason: 'toolUse' }),
      context => {
        assert.match(JSON.stringify(context.messages.findLast(x => x.role === 'toolResult')), /重新试跑并确认/);
        return fauxAssistantMessage('提高频率需要确认');
      },
    ]);
    await say('owner-a', '改成每10分钟检查');
    await until(() => deliveries.some(x => x.body === '已降低频率'));
    await say('owner-a', '改成每5分钟检查');
    await until(() => deliveries.some(x => x.body === '提高频率需要确认'));
    await say('owner-a', '取消任务 ' + id);
    assert.match(deliveries.at(-1)!.body, /已取消/);
  } finally { await users.close(); }
});
