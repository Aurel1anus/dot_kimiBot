import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import { AssistantEntry, createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { ModelError, modelFault } from '../../adapters/model-fault.ts';
import { buildChatInstructions } from '../../prompts/builder.ts';
import { kimibotChatContext } from '../../prompts/kimibot.ts';

export async function openChat(dir: string, owner: string, models: Models, model: { provider: string; modelId: string }) {
  const scope = createHash('sha256').update(owner).digest('hex').slice(0, 20);
  const pi = await Harness.open(await openNodeSqliteStorage(join(dir, 'chat-' + scope + '.sqlite')),
    {
      models, registry: createRegistry(),
      settings: {
        // One retry layer: Pi Durable retries transient failures without re-admitting the user input.
        stream: { timeoutMs: 40_000, maxRetries: 0 },
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1_000, maxAgentDelayMs: 5_000 },
      },
    }, ctx);
  try {
    const conversation = await pi.root(ctx);
    await conversation.configure({
      model,
      instructions: buildChatInstructions(kimibotChatContext),
      tools: [],
    }, ctx);
    return {
      async answer(question: string, requestId: string) {
        const submission = await conversation.submit({ type: 'input', content: question, requestId }, ctx);
        const outcome = await submission.wait(ctx);
        if (outcome.status !== 'done' || outcome.type !== 'input') {
          throw new ModelError(modelFault(typeof outcome.detail === 'string' ? outcome.detail : outcome.reason));
        }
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
