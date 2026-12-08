import { createModels, type Models, type Provider } from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { ModelError, modelFault } from './model-fault.ts';
import { authDir, chatGptAuth, PROVIDER } from './chatgpt-auth.ts';

export const DEFAULT_CHATGPT_MODEL = 'gpt-5.4-mini';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash';

// The SDK request timeout alone may end once headers arrive. Bound streaming too.
function bounded(provider: Provider): Provider {
  return {
    ...provider,
    streamSimple(model, context, options) {
      const deadline = AbortSignal.timeout(45_000);
      const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      return provider.streamSimple(model, context, { ...options, signal });
    },
  };
}

export function subscriptionModels(auth: ReturnType<typeof chatGptAuth>) {
  const models = createModels({ credentials: auth.credentials });
  const provider = openaiProvider();
  if (!provider.auth.oauth) throw Error('The installed Pi version does not support ChatGPT sign-in.');
  // In subscription mode, never use an ambient API key (even if one exists).
  models.setProvider(bounded({ ...provider, auth: { oauth: provider.auth.oauth } }));
  return models;
}

export function selectModel(models: Models, id: string) {
  const model = models.getModel(PROVIDER, id);
  if (!model) throw Error('OPENAI_MODEL is not available in the installed Pi catalog.');
  return model;
}

export async function modelConfig(env = process.env) {
  const mode = env.MODEL_AUTH || (env.OPENAI_API_KEY ? 'api-key' : 'off');
  if (mode === 'off') return { mode, notice: undefined } as const;
  if (mode === 'chatgpt') {
    const auth = chatGptAuth(authDir(env));
    const models = subscriptionModels(auth);
    if (!(await auth.credentials.read(PROVIDER))) {
      return { mode, notice: '还没连接 ChatGPT 订阅。请在终端完成 ChatGPT 登录后重启。' } as const;
    }
    return { mode, models, model: selectModel(models, env.OPENAI_MODEL || DEFAULT_CHATGPT_MODEL), notice: undefined } as const;
  }
  if (mode === 'deepseek') {
    const key = env.DEEPSEEK_API_KEY?.trim();
    if (!key) throw Error('DeepSeek mode needs DEEPSEEK_API_KEY.');
    const models = createModels({ authContext: {
      env: async name => name === 'DEEPSEEK_API_KEY' ? key : undefined,
      fileExists: async () => false,
    } });
    const provider = deepseekProvider();
    models.setProvider(bounded(provider));
    const model = models.getModel(provider.id, env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL);
    if (!model) throw Error('DEEPSEEK_MODEL is not available in the installed Pi catalog.');
    return { mode, models, model, notice: undefined } as const;
  }
  if (mode !== 'api-key') throw Error('MODEL_AUTH must be off, api-key, chatgpt, or deepseek.');
  if (!env.OPENAI_API_KEY || !env.OPENAI_MODEL) throw Error('API-key mode needs OPENAI_API_KEY and OPENAI_MODEL.');
  const models = createModels();
  models.setProvider(bounded(openaiProvider()));
  return { mode, models, model: selectModel(models, env.OPENAI_MODEL), notice: undefined } as const;
}

export async function modelText(models: Models, model: ReturnType<typeof selectModel>, instructions: string, input: string, parent?: AbortSignal) {
  const timeout = AbortSignal.timeout(40_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const answer = await models.completeSimple(model, {
    systemPrompt: instructions,
    messages: [{ role: 'user', content: input, timestamp: Date.now() }],
  }, { signal });
  if (answer.stopReason === 'error' || answer.stopReason === 'aborted') throw new ModelError(signal.aborted ? 'timeout' : modelFault(answer.errorMessage));
  const text = answer.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim();
  if (!text) throw Error('Empty model response.');
  return text;
}
