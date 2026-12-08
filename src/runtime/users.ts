import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { mcpConfig } from '../adapters/mcp.ts';
import { type modelConfig, modelText } from '../adapters/model.ts';
import { ModelError, modelFault, type ModelFault } from '../adapters/model-fault.ts';
import { summarize } from '../adapters/summarizer.ts';
import type { UserInput } from '../channels/feishu.ts';
import { openChat } from '../features/chat/model.ts';
import { releaseTask } from '../features/tasks/release.ts';
import { releaseWatches } from '../features/tasks/service.ts';
import { personalTools } from '../features/tasks/tools.ts';
import { createHost } from './host.ts';
import { openRuntime } from './pi.ts';

export function allowedOwners(primary: string, additional = '') {
  return new Set([primary, ...additional.split(',').map(id => id.trim()).filter(Boolean)]);
}

export function ownerDir(base: string, primary: string, owner: string) {
  // Keep the original owner's existing stores in place. Never use raw IDs as paths.
  return owner === primary ? base : join(base, 'users', createHash('sha256').update(owner).digest('hex'));
}

export async function openUsers(
  dir: string, primary: string, owners: ReadonlySet<string>, config: Awaited<ReturnType<typeof modelConfig>>,
  send: (owner: string, body: string, uuid: string) => Promise<void>,
  mcp: ReturnType<typeof mcpConfig> = {},
) {
  // A brief provider-wide cooldown prevents two users from pounding a known bad account.
  let outage: { kind: ModelFault; until: number } | undefined;
  async function useModel<T>(invoke: () => Promise<T>): Promise<T> {
    if (outage && outage.until > Date.now()) throw new ModelError(outage.kind);
    try { return await invoke(); }
    catch (error) {
      const kind = modelFault(error);
      if (kind === 'balance' || kind === 'auth' || kind === 'model') outage = { kind, until: Date.now() + 60_000 };
      throw error;
    }
  }
  const active = new Map<string, Awaited<ReturnType<typeof openUser>>>();
  async function openUser(owner: string) {
    const data = ownerDir(dir, primary, owner);
    mkdirSync(data, { recursive: true, mode: 0o700 });
    let chat: Awaited<ReturnType<typeof openChat>> | undefined;
    let runtime: Awaited<ReturnType<typeof openRuntime>> | undefined;
    let watch: ReturnType<typeof releaseWatches>;
    const deliver = (body: string, uuid: string) => send(owner, body, uuid);
    const generate = config.model
      ? (instructions: string, input: string) => useModel(() => modelText(config.models, config.model!, instructions, input))
      : undefined;
    const app = createHost({
      dir: data, owner, send: deliver,
      answer: config.model ? (question, id) => useModel(() => chat!.answer(question, id)) : undefined,
      modelSetupNotice: config.notice,
      async taskCommand(text) {
        if (text === '查看任务') return watch.list();
        const match = /^(确认任务|取消任务)\s+#?([a-f0-9]{10})$/u.exec(text);
        if (!match) return;
        return match[1] === '确认任务' ? watch.confirm(match[2]!) : watch.cancel(match[2]!);
      },
      summarize: (messages, prefs) => summarize(messages, prefs, generate),
    });
    try {
      const release = releaseTask(mcp.github?.latestRelease, deliver);
      const { pi, root } = runtime = await openRuntime(data, app.daily, false, false, release);
      watch = releaseWatches(pi, root, release, owner, !!mcp.github);
      if (config.model) {
        chat = await openChat(data, owner, config.models, {
          provider: config.model.provider, modelId: config.model.id,
        }, personalTools(mcp, watch));
      }
      return {
        receive: app.receive,
        start() { pi.resume(); app.chat.start(); },
        async close() {
          app.chat.stop();
          await Promise.all([pi.close(ctx), chat?.close()]);
          await app.chat.idle();
          app.close();
        },
      };
    } catch (error) {
      await Promise.allSettled([runtime?.pi.close(ctx), chat?.close()]);
      app.close();
      throw error;
    }
  }
  try {
    for (const owner of owners) active.set(owner, await openUser(owner));
  } catch (error) {
    await Promise.allSettled([...active.values()].map(user => user.close()));
    throw error;
  }
  return {
    async receive(input: UserInput) { await active.get(input.owner)?.receive(input); },
    start() { for (const user of active.values()) user.start(); },
    async close() { await Promise.all([...active.values()].map(user => user.close())); },
  };
}
