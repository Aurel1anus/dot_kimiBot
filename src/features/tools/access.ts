import { publicPage, type McpConfig } from '../../adapters/mcp.ts';
import { validPreferenceKey } from '../memory/service.ts';

type AccessOptions = {
  owner: string;
  web?: McpConfig['firecrawl'];
  readPreference: (key: string) => string | undefined;
  send: (body: string, uuid: string) => Promise<void>;
};
type ApprovedWebPlan = {
  owner: string;
  url: string;
  preferenceKey?: string;
};

/** Bound to the verified Feishu user. The background binding is host-only, never a model tool. */
export function createAccess({ owner, web, readPreference: load, send }: AccessOptions) {
  if (typeof owner !== 'string' || !owner.trim()) throw Error('A verified owner is required.');
  const readPreference = (key: string) => validPreferenceKey(key) ? load(key) : undefined;
  async function readPage(url: string, signal?: AbortSignal) {
    const target = publicPage(url);
    if (!web) throw Error('Firecrawl MCP 未启用。');
    const deadline = AbortSignal.timeout(25_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    combined.throwIfAborted();
    const result = await web.scrape(target, combined);
    combined.throwIfAborted();
    if (typeof result !== 'string' || !result.trim() || result.length > 16_384) throw Error('网页内容为空或超限。');
    return result;
  }
  return {
    webEnabled: !!web,
    readPage,
    readPreference,
    task(plan: ApprovedWebPlan) {
      if (!plan || plan.owner !== owner) throw Error('任务用户与授权不一致。');
      const url = publicPage(plan.url);
      const key = plan.preferenceKey;
      if (key !== undefined && !validPreferenceKey(key)) throw Error('任务偏好键无效。');
      return {
        readPage: (signal?: AbortSignal) => readPage(url, signal),
        readPreference: () => key === undefined ? undefined : readPreference(key),
        async notify(body: string, uuid: string) {
          if (typeof body !== 'string' || !body.trim() || body.length > 8_000 ||
              typeof uuid !== 'string' || !/^[A-Za-z0-9_-]{8,50}$/u.test(uuid)) throw Error('通知正文或去重 ID 无效。');
          return send(body, uuid);
        },
      };
    },
  };
}
