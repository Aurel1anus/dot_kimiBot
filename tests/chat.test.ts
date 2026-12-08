import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { recapRepo } from '../src/features/recap/repo.ts';
import { recapService } from '../src/features/recap/service.ts';
import { DAY, HOUR, dayStart } from '../src/features/recap/time.ts';
import { transcriptRepo } from '../src/features/recap/transcript.ts';
import { createHost } from '../src/runtime/host.ts';

test('ordinary conversation survives a slow answer; recap uses Beijing dates and confirmed replies', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-chat-'));
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<string>();
  const sent: string[] = [];
  const midnight = dayStart(Date.UTC(2026, 11, 8));
  let now = midnight - 60_000;
  t.mock.method(Date, 'now', () => now);
  const app = createHost({
    dir, owner: 'test',
    send: async body => { if (body === '未确认送达的回复') throw Error('Fake delivery failure'); sent.push(body); },
    summarize: async () => '不在这里运行定时任务',
    answer: async question => {
      if (question === '另一条消息') return '未确认送达的回复';
      if (question === '午夜前的问题') { started.resolve(); return result.promise; }
      return '先完成概念验证';
    },
  });
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'));
  try {
    await app.receive({ id: 'early', sentAt: now - 5_000, text: '帮我定个方案' });
    await app.chat.idle();
    await app.receive({ id: 'q', sentAt: now, text: '午夜前的问题' });
    await started.promise;
    await app.receive({ id: 'q', sentAt: now, text: '重投不覆盖' });
    await app.receive({ id: 'q2', sentAt: now + 10_000, text: '另一条消息' });
    const transcript = transcriptRepo(db, 'test');
    assert.deepEqual(transcript.read(midnight - DAY, midnight), [
      { role: 'user', text: '帮我定个方案' },
      { role: 'user', text: '午夜前的问题' },
      { role: 'assistant', text: '先完成概念验证' },
      { role: 'user', text: '另一条消息' },
    ]);
    assert.deepEqual(sent, ['先完成概念验证']);
    now = midnight + 60_000;
    result.resolve('午夜后回答');
    await app.chat.idle();
    await app.receive({ id: 'pref', sentAt: now + 1, text: '记住 日报/格式=按主题分组' });
    assert.deepEqual(transcript.read(midnight, midnight + DAY), [{ role: 'assistant', text: '午夜后回答' }]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM memories").get()?.n, 1);
    assert.equal(db.prepare("SELECT reply FROM recap_turns WHERE id='q2'").get()?.reply, null);

    const deliveries: Array<{ body: string; key: string }> = [];
    const repo = recapRepo(db, 'test');
    let syntheses = 0;
    const recap = recapService(repo, transcript, 'test', () => [], async messages => {
      syntheses++;
      return JSON.stringify(messages);
    }, async (body, key) => { deliveries.push({ body, key }); });
    const at = midnight + 8 * HOUR;
    await recap.deliver(at);
    await recap.deliver(at);
    assert.equal(syntheses, 1);
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].body, /2026-12-07 对话回顾[\s\S]*先完成概念验证/);
    assert.doesNotMatch(deliveries[0].body, /午夜后回答|未确认送达|按主题分组|重投不覆盖/);
    await recap.deliver(at + 2 * DAY);
    assert.equal(deliveries.length, 1, 'nothing was sent for an empty day');

    repo.insert('2026-12-08', '升级前已经准备好的内容');
    await recap.deliver(at + DAY);
    assert.deepEqual(deliveries[1], {
      body: '升级前已经准备好的内容',
      key: createHash('sha256').update('test:2026-12-08').digest('hex').slice(0, 40),
    });
    assert.equal(syntheses, 1, 'pending old delivery was not overwritten or summarized again');

    const offlineTranscript = transcriptRepo(db, 'broken');
    offlineTranscript.receive('seed', midnight - 1000, '不能外发的测试聊天原文');
    const offline = recapService(recapRepo(db, 'broken'), offlineTranscript, 'broken', () => [], async () => {
      throw Error('Fake model failure');
    }, async (body, key) => { deliveries.push({ body, key }); });
    await assert.rejects(offline.deliver(at), /Fake model failure/);
    assert.equal(deliveries.length, 2);
    await offline.deliver(at, true);
    assert.match(deliveries[2].body, /没能生成对话回顾/);
    assert.doesNotMatch(deliveries[2].body, /不能外发的测试聊天原文/);
  } finally {
    result.resolve('done');
    app.chat.stop();
    await app.chat.idle();
    db.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without a model the bot replies with setup guidance, not a fabricated answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-no-model-'));
  const sent: string[] = [];
  const app = createHost({
    dir, owner: 'test', send: async message => { sent.push(message); },
    summarize: async () => 'unused',
  });
  try {
    await app.receive({ id: 'q', sentAt: 1, text: '你好' });
    await app.chat.idle();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /还没配置模型/);
  } finally {
    app.chat.stop();
    await app.chat.idle();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
