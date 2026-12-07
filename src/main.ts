import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { mkdirSync } from 'node:fs';
import { modelConfig, modelText } from './adapters/model.ts';
import { openChat } from './features/chat/model.ts';
import { summarize } from './adapters/summarizer.ts';
import { feishu } from './channels/feishu.ts';
import { createHost } from './runtime/host.ts';
import { openRuntime } from './runtime/pi.ts';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw Error('Missing ' + name);
  return value;
};

const owner = env('FEISHU_OWNER_OPEN_ID');
const dir = process.env.DATA_DIR || './data';
const config = await modelConfig();
const channel = feishu({ appId: env('FEISHU_APP_ID'), appSecret: env('FEISHU_APP_SECRET') }, owner);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const chat = config.model ? await openChat(dir, owner, config.models, {
  provider: config.model.provider, modelId: config.model.id,
}) : undefined;
const generate = config.model
  ? (instructions: string, input: string) => modelText(config.models, config.model, instructions, input)
  : undefined;
const app = createHost({
  dir, owner, send: channel.send, answer: chat?.answer, modelSetupNotice: config.notice,
  summarize: (notes, prefs) => summarize(notes, prefs, generate, config.mode === 'chatgpt'),
});
const { pi } = await openRuntime(dir, app.daily, false);
await channel.start(app.receive);
const stop = async () => {
  channel.stop();
  app.chat.stop();
  await Promise.all([pi.close(ctx), chat?.close()]);
  await app.chat.idle();
  app.close();
};
process.once('SIGINT', () => { void stop().catch(console.error); });
process.once('SIGTERM', () => { void stop().catch(console.error); });
pi.resume();
app.chat.start();
console.log('Listening for Feishu private text messages; digest at 08:00 Asia/Shanghai.');
