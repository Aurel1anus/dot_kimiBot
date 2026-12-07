import { randomUUID } from 'node:crypto';
import { mkdir, lstat, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Credential, CredentialStore, OAuthCredential } from '@earendil-works/pi-ai';
import lockfile from 'proper-lockfile';

export const PROVIDER = 'openai';
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const authDir = (env = process.env) => resolve(env.CHATGPT_AUTH_DIR || join(homedir(), '.config', 'dot-kimibot'));

export function isPlanCredential(value: unknown): value is OAuthCredential {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return c.type === 'oauth' && typeof c.access === 'string' && c.access.length > 0
    && typeof c.refresh === 'string' && c.refresh.length > 0
    && typeof c.expires === 'number' && Number.isFinite(c.expires)
    && typeof c.clientId === 'string' && c.clientId.length > 0 && c.clientId !== 'dynamic_agent_client'
    && Array.isArray(c.scopes) && c.scopes.includes(PLAN_SCOPE);
}

type AuthState = { hostId: string; credential?: OAuthCredential };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export function chatGptAuth(dir: string) {
  const path = join(dir, 'chatgpt-auth.json');
  async function read(): Promise<AuthState | undefined> {
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw Error('ChatGPT credentials must be a private regular file (0600 on Unix).');
      }
      const file = await open(path, 'r');
      try {
        const state: AuthState = JSON.parse(await file.readFile('utf8'));
        if (!state || typeof state.hostId !== 'string' || !uuid.test(state.hostId)
          || (state.credential !== undefined && !isPlanCredential(state.credential))) {
          throw Error('Invalid ChatGPT credential file.');
        }
        return state;
      } finally { await file.close(); }
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  async function write(state: AuthState) {
    const scratch = join(dir, '.chatgpt-auth-' + randomUUID());
    const file = await open(scratch, 'wx', 0o600);
    try {
      try { await file.writeFile(JSON.stringify(state)); await file.sync(); }
      finally { await file.close(); }
      await rename(scratch, path);
    } finally { await rm(scratch, { force: true }); }
  }

  async function locked<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw Error('ChatGPT credential directory must be private (0700 on Unix).');
    }
    const release = await lockfile.lock(dir, {
      lockfilePath: join(dir, '.chatgpt-auth.lock'),
      retries: { retries: 10, minTimeout: 50, maxTimeout: 400 },
    });
    try { signal?.throwIfAborted(); return await fn(); }
    finally { await release(); }
  }

  const credentials: CredentialStore = {
    async read(id) { return id === PROVIDER ? (await read())?.credential : undefined; },
    async list() { return (await read())?.credential ? [{ providerId: PROVIDER, type: 'oauth' }] : []; },
    async modify(id, fn, options) {
      if (id !== PROVIDER) throw Error('Unexpected credential provider.');
      return locked(async () => {
        const state = await read() ?? { hostId: randomUUID() };
        const next: Credential | undefined = await fn(state.credential);
        if (next === undefined) return state.credential;
        if (!isPlanCredential(next)) throw Error('ChatGPT plan permission is missing.');
        await write({ ...state, credential: next });
        return next;
      }, options?.signal);
    },
    async delete(id, options) {
      if (id !== PROVIDER) return;
      await locked(async () => {
        const state = await read();
        if (state?.credential) await write({ hostId: state.hostId });
      }, options?.signal);
    },
  };
  return {
    credentials,
    async hostId() {
      return locked(async () => {
        const state = await read();
        if (state) return state.hostId;
        const hostId = randomUUID();
        await write({ hostId });
        return hostId;
      });
    },
  };
}
