import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { modelConfig, modelText } from '../src/adapters/model.ts';
import { summarize } from '../src/adapters/summarizer.ts';
import { openChat } from '../src/features/chat/model.ts';

test('DeepSeek is opt-in and requires its own key and a known model', async () => {
  assert.equal((await modelConfig({ DEEPSEEK_API_KEY: 'unused' })).mode, 'off');
  await assert.rejects(modelConfig({ MODEL_AUTH: 'deepseek', OPENAI_API_KEY: 'unused' }), /DEEPSEEK_API_KEY/);
  await assert.rejects(modelConfig({ MODEL_AUTH: 'deepseek', DEEPSEEK_API_KEY: 'fake-key', DEEPSEEK_MODEL: 'unknown-model' }), /DEEPSEEK_MODEL/);
  const config = await modelConfig({ MODEL_AUTH: 'deepseek', DEEPSEEK_API_KEY: 'fake-key', DEEPSEEK_MODEL: 'deepseek-v4-pro' });
  assert.equal(config.model?.id, 'deepseek-v4-pro');
});

test('DeepSeek answers through Pi and generates a separate recap through Chat Completions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kimibot-deepseek-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const fakeReply = '模拟 DeepSeek 答案';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push({ url: req.url, auth: req.headers.get('authorization'), body: await req.json() as Record<string, unknown> });
    const base = { id: 'chatcmpl_fake', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash' };
    const chunks = [
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: fakeReply }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ];
    return new Response(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const config = await modelConfig({ MODEL_AUTH: 'deepseek', DEEPSEEK_API_KEY: 'fake-deepseek', OPENAI_API_KEY: 'unused-openai' });
  if (!config.model) throw Error('Expected DeepSeek model');
  const { model, models } = config;
  assert.deepEqual(models.getProviders().map(p => p.id), ['deepseek']);
  const chat = await openChat(dir, 'owner', models, { provider: model.provider, modelId: model.id });
  try {
    assert.equal(await chat.answer('问答测试历史', 'question-1'), fakeReply);
    assert.equal(await chat.answer('追问测试', 'question-2'), fakeReply);
    assert.equal(await summarize([{ role: 'user', text: '晨报测试原文' }], [],
      (instructions, input) => modelText(models, model, instructions, input)), fakeReply);
  } finally { await chat.close(); }
  assert.equal(requests.length, 3);
  for (const { url, auth, body } of requests) {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(auth, 'Bearer fake-deepseek');
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.stream, true);
  }
  assert.match(JSON.stringify(requests[1].body), /问答测试历史/);
  assert.match(JSON.stringify(requests[1].body), /追问测试/);
  assert.match(JSON.stringify(requests[2].body), /晨报测试原文/);
  assert.doesNotMatch(JSON.stringify(requests[2].body), /问答测试历史|追问测试/);
});

test('Pi retries a transient failure once without re-admitting input; balance stops immediately', { timeout: 12_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kimi-pi-retry-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = await req.json() as { messages: Array<{ content: unknown }> };
    calls++;
    if (calls === 1) return Response.json({ error: { message: 'temporarily unavailable' } }, { status: 503 });
    if (calls === 3) return Response.json({ error: { message: 'Insufficient Balance' } }, { status: 402 });
    assert.equal(body.messages.filter(m => JSON.stringify(m.content).includes('一次性问题')).length, 1);
    const base = { id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash' };
    return new Response([
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '恢复' }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ].map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const cfg = await modelConfig({ MODEL_AUTH: 'deepseek', DEEPSEEK_API_KEY: 'fake' });
  assert.ok(cfg.model);
  const chat = await openChat(dir, 'demo', cfg.models, { provider: cfg.model.provider, modelId: cfg.model.id });
  try {
    assert.equal(await chat.answer('一次性问题', 'transient'), '恢复');
    assert.equal(calls, 2);
    await assert.rejects(chat.answer('测试欠费', 'balance'), { kind: 'balance' });
    assert.equal(calls, 3);
  } finally { await chat.close(); }
});

test('the model deadline aborts a stream that opened but never sent an answer', { timeout: 4_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kimi-stream-deadline-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const original = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 45_000) return original(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Deadline exceeded', 'TimeoutError')), 30);
    return controller.signal;
  });
  let closed = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { signal } = new Request(input, init);
    return new Response(new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => {
          closed = true;
          controller.error(new Error('Request was aborted'));
        }, { once: true });
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  const cfg = await modelConfig({ MODEL_AUTH: 'deepseek', DEEPSEEK_API_KEY: 'fake' });
  assert.ok(cfg.model);
  const chat = await openChat(dir, 'demo', cfg.models, { provider: cfg.model.provider, modelId: cfg.model.id });
  try {
    await assert.rejects(chat.answer('卡住的流', 'stalled'), { kind: 'timeout' });
    assert.equal(closed, true);
  } finally { await chat.close(); }
});
