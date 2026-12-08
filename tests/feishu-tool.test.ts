import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { createFeishuTools } from '../src/features/tools/feishu.ts';

test('Pi can draft a Feishu message, but only its owner can approve it once', { timeout: 5_000 }, async t => {
  const sent: { owner: string; text: string; uuid: string }[] = [];
  let block = false;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const send = async (owner: string, text: string, uuid: string) => {
    sent.push({ owner, text, uuid });
    if (block) await pending;
    if (text === '不确定') throw Error('transport secret must not escape');
  };
  const own = createFeishuTools('user-a', send);
  const other = createFeishuTools('user-b', send);
  const registry = createRegistry();
  registry.install(own.extension);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  const conversation = await harness.root(ctx);
  await conversation.configure({ model: { provider: 'faux', modelId: 'faux-1' }, tools: own.extension.tools ?? [] }, ctx);
  try {
    let question = 0;
    async function draft(text: string) {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall('feishu_prepare_send', { text }), { stopReason: 'toolUse' }),
        context => {
          const result = JSON.stringify(context.messages.findLast(message => message.role === 'toolResult'));
          assert.match(result, /尚未发送/);
          assert.doesNotMatch(result, /确认发送 [a-f0-9]{16}/);
          assert.doesNotMatch(result, new RegExp(text), 'model output does not contain the exact approval preview');
          return fauxAssistantMessage('草稿已准备');
        },
      ]);
      const submission = await conversation.submit({ type: 'input', content: '给我发一条消息', requestId: 'draft-' + ++question }, ctx);
      assert.equal((await submission.wait(ctx)).status, 'done');
    }
    function preview(expected: string) {
      const preview = own.takePreviews();
      assert.match(preview, new RegExp(expected));
      const token = preview.match(/确认发送 ([a-f0-9]{16})/)?.[1];
      assert.ok(token);
      assert.equal(own.takePreviews(), '');
      return token;
    }
    await draft('废弃预览');
    own.discardPreviews();
    assert.equal(own.takePreviews(), '');
    await draft('只发送给自己');
    const token = preview('只发送给自己');
    assert.equal(sent.length, 0);
    assert.match(await other.confirm(token), /没有找到/);
    assert.equal(sent.length, 0);
    block = true;
    const accepted = own.confirm(token);
    assert.match(await own.confirm(token.toUpperCase()), /没有找到/);
    release();
    assert.match(await accepted, /已发送/);
    assert.deepEqual(sent.map(({ owner, text }) => ({ owner, text })), [{ owner: 'user-a', text: '只发送给自己' }]);
    assert.match(sent[0].uuid, /^[a-f0-9]{40}$/);
    await draft('不确定');
    const uncertain = preview('不确定');
    assert.equal(sent.length, 1);
    assert.match(await own.confirm(uncertain), /发送结果未确认/);
    assert.match(await own.confirm(uncertain), /没有找到/);
    assert.equal(sent.length, 2, 'transport failure must not retry a side effect');
    await draft('旧草稿');
    const expired = preview('旧草稿');
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 5 * 60_000);
    assert.match(await own.confirm(expired), /已过期/);
    assert.equal(sent.length, 2);
  } finally {
    release();
    await harness.close(ctx);
  }
});
