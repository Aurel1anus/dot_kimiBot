import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import { AssistantEntry, createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

export async function openChat(dir: string, owner: string, models: Models, model: { provider: string; modelId: string }) {
  const scope = createHash('sha256').update(owner).digest('hex').slice(0, 20);
  const pi = await Harness.open(await openNodeSqliteStorage(join(dir, 'chat-' + scope + '.sqlite')),
    { models, registry: createRegistry() }, ctx);
  try {
    const conversation = await pi.root(ctx);
    await conversation.configure({
      model,
      instructions: '你是飞书私聊问答助手。优先用用户使用的语言直接回答，拿不准就说明。不声称查过外部资料或执行了操作。',
      tools: [],
    }, ctx);
    return {
      async answer(question: string, requestId: string) {
        const submission = await conversation.submit({ type: 'input', content: question, requestId }, ctx);
        const outcome = await submission.wait(ctx);
        if (outcome.status !== 'done' || outcome.type !== 'input') throw Error('Model did not answer');
        const entry = await conversation.commit(tx => tx.entry(AssistantEntry, outcome.answer), ctx);
        const reply = entry?.model?.[0];
        const text = reply?.role === 'assistant'
          ? reply.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim() : '';
        if (!text) throw Error('Empty answer');
        return text.slice(0, 8_000) + (text.length > 8_000 ? '\n（回复已截断。）' : '');
      },
      close: () => pi.close(ctx),
    };
  } catch (error) {
    await pi.close(ctx);
    throw error;
  }
}
