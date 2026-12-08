import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { modelFault, ModelError } from '../src/adapters/model-fault.ts';
import { DeliveryRejected } from '../src/channels/delivery.ts';
import { createHost } from '../src/runtime/host.ts';

test('legacy queue upgrades, failed questions survive backup/restore, and replay is explicit and deduplicated', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kimi-stability-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const source = join(root, 'source');
  const backup = join(root, 'backup');
  const parts: Array<{ body: string; uuid: string }> = [];
  let blocked = true;
  let calls = 0;
  const log: string[] = [];
  t.mock.method(console, 'log', (line: string) => { log.push(line); });
  const options = {
    owner: 'private-open-id',
    answer: async (question: string) => {
      calls++;
      if (blocked) throw new ModelError('balance');
      return '合成答案 ' + question;
    },
    send: async (body: string, uuid: string) => {
      if (body === '合成答案 送不出去') throw new DeliveryRejected(230001);
      if (body === '合成答案 结果不明') throw Error('synthetic private delivery detail');
      parts.push({ body, uuid });
    },
    summarize: async () => 'unused',
  };
  // Old service creates this exact schema. Keep its primary key and pending job.
  const seed = new DatabaseSync(join(root, 'seed.sqlite'));
  seed.exec(`CREATE TABLE chat_jobs (
    owner TEXT NOT NULL, id TEXT NOT NULL, question TEXT NOT NULL, reply TEXT,
    first_attempt INTEGER, status TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY(owner,id)
  )`);
  seed.prepare("INSERT INTO chat_jobs(owner,id,question,status) VALUES(?,?,?,'sent')").run(options.owner, 'dedup', '');
  seed.close();
  const { mkdirSync, renameSync } = await import('node:fs');
  mkdirSync(source);
  renameSync(join(root, 'seed.sqlite'), join(source, 'inbox.sqlite'));

  let app = createHost({ ...options, dir: source });
  async function input(id: string, text: string) {
    await app.receive({ id, text, sentAt: Date.now() });
    await app.chat.idle();
  }
  try {
    await input('dedup', '不要重复处理');
    assert.equal(calls, 0);
    await input('old', '测试私聊原文');
    assert.match(parts[0]!.body, /额度或余额不足/);
    assert.equal(calls, 1);
  } finally { app.close(); }

  cpSync(source, backup, { recursive: true });
  blocked = false;
  app = createHost({ ...options, dir: backup });
  try {
    await input('count', '查看待答');
    assert.match(parts.at(-1)!.body, /还有 1 条/);
    await input('new', '新问题');
    assert.match(parts.at(-1)!.body, /模型已能回答。还有 1 条/);
    assert.equal(calls, 2, 'the old question must not be answered without consent');
    await input('continue', '继续待答');
    const firstReply = parts.find(x => x.body === '合成答案 测试私聊原文')!;
    assert.ok(firstReply);
    assert.notEqual(firstReply.uuid, parts[0]!.uuid);
    await input('continue', '继续待答');
    assert.equal(calls, 3);
    await input('reject', '送不出去');
    await input('unknown', '结果不明');
    await input('count2', '查看待答');
    assert.match(parts.at(-1)!.body, /还有 0 条/);
    const db = new DatabaseSync(join(backup, 'inbox.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT status FROM chat_jobs WHERE id='reject'").get()!.status, 'rejected');
      assert.equal(db.prepare("SELECT status FROM chat_jobs WHERE id='unknown'").get()!.status, 'unknown');
      assert.equal(db.prepare("SELECT count(*) AS n FROM recap_turns WHERE question IN ('查看待答','继续待答')").get()!.n, 0);
    } finally { db.close(); }
    const logs = log.join('\n');
    assert.match(logs, /chat\.held/);
    assert.match(logs, /chat\.send\.rejected/);
    assert.match(logs, /chat\.send\.unknown/);
    assert.doesNotMatch(logs, /测试私聊原文|private-open-id|synthetic private delivery detail/);
  } finally { app.close(); }
});

test('fault classifier distinguishes account problems from temporary provider faults', () => {
  assert.equal(modelFault('429 {"code":"insufficient_quota"}'), 'balance');
  assert.equal(modelFault('402 Insufficient Balance'), 'balance');
  assert.equal(modelFault('401 Invalid API Key'), 'auth');
  assert.equal(modelFault('404 model_not_found'), 'model');
  assert.equal(modelFault('429 too many requests'), 'rate_limit');
  assert.equal(modelFault('Request timed out.'), 'timeout');
  assert.equal(modelFault('read ECONNRESET'), 'network');
  assert.equal(modelFault('503 overloaded'), 'upstream');
});
