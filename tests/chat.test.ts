import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createHost } from '../src/runtime/host.ts';

test('waiting for a model does not block capturing a plain idea', { timeout: 5_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-chat-'));
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<string>();
  const sent: string[] = [];
  const app = createHost({
    dir, owner: 'test', send: async message => { sent.push(message); },
    summarize: async notes => notes.join('\n'),
    answer: async () => { started.resolve(); return result.promise; },
  });
  try {
    await app.receive({ id: 'q', sentAt: 1, text: '问 测试' });
    await started.promise;
    await app.receive({ id: 'note', sentAt: 2, text: '需要记住的灵感' });
    const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { readOnly: true });
    try { assert.deepEqual(db.prepare('SELECT text FROM ideas').all().map(row => row.text), ['需要记住的灵感']); }
    finally { db.close(); }
    assert.equal(sent.length, 0);
    result.resolve('回答完成。');
    await app.chat.idle();
    assert.deepEqual(sent, ['回答完成。']);
  } finally {
    result.resolve('done');
    app.chat.stop();
    await app.chat.idle();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without a model the bot replies with setup guidance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-no-model-'));
  const sent: string[] = [];
  const app = createHost({
    dir, owner: 'test', send: async message => { sent.push(message); },
    summarize: async notes => notes.join('\n'),
  });
  try {
    await app.receive({ id: 'q', sentAt: 1, text: '问 你好' });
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
