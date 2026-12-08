import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { diagnostic } from './runtime/diagnostics.ts';
import { mcpConfig } from './adapters/mcp.ts';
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
const mcp = mcpConfig();
const base = resolve(process.env.DATA_DIR || './data');
// A comparison run starts fresh: never forward the existing ChatGPT transcript to DeepSeek.
const dir = config.mode === 'deepseek' ? join(base, 'providers', 'deepseek') : base;
function revision() {
  try {
    const value = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (/^[a-f0-9]{7,40}$/u.test(value)) return value;
  } catch { /* A tarball does not need Git to start. */ }
  return 'unavailable';
}
diagnostic('service.starting', { version: revision(), pid: process.pid, mode: config.mode,
  model: config.model?.id ?? 'off', users: owners.size, data_dir: dir });

const channel = feishu({ appId: env('FEISHU_APP_ID'), appSecret: env('FEISHU_APP_SECRET') }, owners);
const users = await openUsers(dir, primary, owners, config, channel.send, mcp);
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
diagnostic('service.ready', { users: owners.size, model: config.model?.id ?? 'off', recap: '08:00 Asia/Shanghai', github_mcp: Number(!!mcp.github), firecrawl_mcp: Number(!!mcp.firecrawl) });
