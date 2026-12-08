import { join } from 'node:path';
import { modelConfig } from './adapters/model.ts';
import { feishu } from './channels/feishu.ts';
import { allowedOwners, openUsers } from './runtime/users.ts';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw Error('Missing ' + name);
  return value;
};

const primary = env('FEISHU_OWNER_OPEN_ID').trim();
if (!primary) throw Error('Missing FEISHU_OWNER_OPEN_ID');
const owners = allowedOwners(primary, process.env.FEISHU_ADDITIONAL_OPEN_IDS);
const config = await modelConfig();
const base = process.env.DATA_DIR || './data';
// A comparison run starts fresh: never forward the existing ChatGPT transcript to DeepSeek.
const dir = config.mode === 'deepseek' ? join(base, 'providers', 'deepseek') : base;
const channel = feishu({ appId: env('FEISHU_APP_ID'), appSecret: env('FEISHU_APP_SECRET') }, owners);
const users = await openUsers(dir, primary, owners, config, channel.send);
try { await channel.start(users.receive); }
catch (error) { await users.close(); throw error; }
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  channel.stop();
  await users.close();
};
process.once('SIGINT', () => { void stop().catch(console.error); });
process.once('SIGTERM', () => { void stop().catch(console.error); });
users.start();
console.log('Listening for Feishu private text; users: ' + owners.size + '; model: ' +
  (config.model?.id ?? 'off') + '; recap at 08:00 Asia/Shanghai.');
