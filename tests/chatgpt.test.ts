import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chatGptAuth, PLAN_SCOPE, PROVIDER } from '../src/adapters/chatgpt-auth.ts';
import { modelConfig, modelText } from '../src/adapters/model.ts';
import { summarize } from '../src/adapters/summarizer.ts';
import { openChat } from '../src/features/chat/model.ts';

test('subscription mode never falls back to an API key and retains one host ID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kimibot-oauth-'));
  try {
    const config = await modelConfig({ MODEL_AUTH: 'chatgpt', OPENAI_API_KEY: 'sk-do-not-use', CHATGPT_AUTH_DIR: dir });
    assert.equal(config.mode, 'chatgpt');
    assert.match(config.notice || '', /还没连接/);
    const first = await chatGptAuth(dir).hostId();
    assert.equal(await chatGptAuth(dir).hostId(), first);
    assert.equal((await stat(join(dir, 'chatgpt-auth.json'))).mode & 0o777, 0o600);
    await assert.rejects(chatGptAuth(dir).credentials.modify(PROVIDER, async () => ({ type: 'api_key', key: 'sk-do-not-save' })));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('persisted subscription refreshes once across two stores; Q&A and digest use Responses', { timeout: 15_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kimibot-oauth-'));
  const auth = chatGptAuth(dir);
  const requests: Array<{ bearer: string | null; body: Record<string, unknown> }> = [];
  let refreshes = 0;
  const fakeText = '模拟的模型回复';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.url === 'https://auth.openai.com/api/accounts/oauth/token') {
      refreshes++;
      const form = await req.text();
      assert.match(form, /grant_type=refresh_token/);
      assert.match(form, /client_id=oaiapp_fake/);
      assert.match(form, /refresh_token=fake-expired-refresh/);
      return Response.json({ access_token: 'fake-renewed-access', refresh_token: 'fake-new-refresh', expires_in: 3600, scope: PLAN_SCOPE });
    }
    assert.equal(req.url, 'https://api.openai.com/v1/responses');
    requests.push({ bearer: req.headers.get('authorization'), body: await req.json() as Record<string, unknown> });
    const item = { type: 'message', role: 'assistant', id: 'msg_fake', status: 'completed',
      content: [{ type: 'output_text', text: fakeText, annotations: [] }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: fakeText },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_fake', status: 'completed', output: [item] } },
    ];
    return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  try {
    await auth.credentials.modify(PROVIDER, async () => ({
      type: 'oauth', access: 'fake-expired-access', refresh: 'fake-expired-refresh', expires: 1,
      clientId: 'oaiapp_fake', scopes: [PLAN_SCOPE],
    }));
    const env = { MODEL_AUTH: 'chatgpt', CHATGPT_AUTH_DIR: dir };
    const a = await modelConfig(env);
    const b = await modelConfig(env);
    if (!a.model || !b.model) throw Error('Expected subscription models');
    const chat = await openChat(dir, 'owner', a.models, { provider: a.model.provider, modelId: a.model.id });
    try {
      const [answer, digest] = await Promise.all([
        chat.answer('问答专用', 'test-question'),
        summarize([{ role: 'user', text: '日报专用' }], [], (instructions, input) => modelText(b.models, b.model, instructions, input)),
      ]);
      assert.equal(answer, fakeText);
      assert.equal(digest, fakeText);
    } finally { await chat.close(); }
    assert.equal(refreshes, 1);
    assert.equal((await chatGptAuth(dir).credentials.read(PROVIDER) as { refresh: string }).refresh, 'fake-new-refresh');
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.bearer, 'Bearer fake-renewed-access');
      assert.equal(request.body.store, false);
      assert.equal(request.body.stream, true);
      assert.ok(!request.body.tools || (Array.isArray(request.body.tools) && request.body.tools.length === 0));
      const payload = JSON.stringify(request.body);
      assert.notEqual(payload.includes('问答专用'), payload.includes('日报专用'));
      if (payload.includes('问答专用')) {
        assert.match(payload, /你是 Kimibot/);
        assert.match(payload, /北京时间 08:00/);
        assert.match(payload, /没有联网搜索/);
        assert.match(payload, /没有明确的工具结果就不要声称已保存/);
      } else {
        assert.doesNotMatch(payload, /你是 Kimibot/);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('long recaps include the last turns and do not substitute original text on failure', async () => {
  const input = [
    { role: 'user', text: 'a'.repeat(24_000) },
    { role: 'assistant', text: '最后的决定' },
  ] as const;
  const requests: string[] = [];
  const content = await summarize(input, [], async (_instructions, json) => {
    requests.push(json);
    return '简短回顾';
  });
  assert.equal(content, '简短回顾');
  assert.ok(requests.length >= 3);
  assert.ok(requests.at(-2)?.includes('最后的决定'));
  await assert.rejects(summarize(input, [], async () => { throw Error('unavailable'); }), /unavailable/);
});
