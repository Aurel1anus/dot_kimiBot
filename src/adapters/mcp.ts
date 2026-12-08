import { isIP } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const githubEndpoint = 'https://api.githubcopilot.com/mcp/';
const firecrawlEndpoint = 'https://mcp.firecrawl.dev/v2/mcp';
const secret = /(?:github_pat_|gh[pousr]_|(?:sk|fc)-(?:proj-|live-)?)[a-z\d_-]{12,}|(?:bearer|password|api[_ -]?key|secret|token)\s*[=:]\s*\S+/i;
const requestDeadline = 25_000;
const maxResponseBytes = 1_000_000;
const maxVisibleText = 12_000;

export type PublicRelease = { tag: string; url: string; notes?: string };
export type McpConfig = {
  github?: { latestRelease(repo: string, signal?: AbortSignal): Promise<PublicRelease> };
  firecrawl?: { search(query: string, signal?: AbortSignal): Promise<string>; scrape(url: string, signal?: AbortSignal): Promise<string> };
};

export function validRepository(repo: string) {
  const match = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/([a-z0-9._-]{1,100})$/i.exec(repo);
  return !!match && match[1] !== '.' && match[1] !== '..';
}

export function publicPage(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw Error('请输入公开网页的 HTTPS 地址。'); }
  const name = url.hostname.replace(/\.$/, '');
  if (value.length > 2_048 || url.protocol !== 'https:' || url.username || url.password ||
      url.port || !name.includes('.') || isIP(name) ||
      /\.(?:localhost|local|internal|intranet|lan|home|arpa|test|invalid|example)$/i.test(name) ||
      secret.test(value) || [...url.searchParams.keys()].some(key => /token|auth|pass|secret|signature|credential|session|key/i.test(key))) {
    throw Error('只支持不含凭证的公开 HTTPS 网页。');
  }
  url.hash = '';
  return url.href;
}

function requestSignal(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(requestDeadline);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function boundedFetch(endpoint: string, deadline: AbortSignal): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== endpoint) throw Error('Unexpected MCP endpoint');
    const signal = init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
    const response = await fetch(input, { ...init, signal, redirect: 'error' });
    if (!response.body) return response;
    // Bound the actual JSON/SSE body, not only whatever text gets shown to the model.
    let bytes = 0;
    const body = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxResponseBytes) throw Error('MCP response exceeded byte limit');
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

type AllowedTool = 'get_latest_release' | 'firecrawl_search' | 'firecrawl_scrape';

async function callTool(endpoint: string, token: string, name: AllowedTool, args: Record<string, unknown>, deadline: AbortSignal) {
  const headers: Record<string, string> = { authorization: 'Bearer ' + token };
  if (endpoint === githubEndpoint) {
    headers['X-MCP-Readonly'] = 'true';
    headers['X-MCP-Tools'] = 'get_latest_release';
  }
  const client = new Client({ name: 'kimibot', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers },
    fetch: boundedFetch(endpoint, deadline),
  });
  try {
    await client.connect(transport, { signal: deadline, timeout: requestDeadline });
    const result = await client.callTool({ name, arguments: args }, undefined, { signal: deadline, timeout: requestDeadline });
    if (result.isError) throw Error('MCP tool rejected request');
    return result;
  } finally {
    if (transport.sessionId) await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function textResult(result: Awaited<ReturnType<typeof callTool>>): string {
  return Array.isArray(result.content) ? result.content.flatMap(item => {
    const entry = asObject(item);
    return entry?.type === 'text' && typeof entry.text === 'string' ? [entry.text] : [];
  }).join('\n') : '';
}
function releaseFields(value: unknown) {
  const r = asObject(value);
  return typeof r?.tag_name === 'string' && typeof r.html_url === 'string' ? { tag: r.tag_name, url: r.html_url } : undefined;
}

async function githubLatest(repo: string, token: string, signal?: AbortSignal): Promise<PublicRelease> {
  if (!validRepository(repo)) throw Error('仓库请使用 owner/repo 格式。');
  const [owner, name] = repo.split('/');
  const deadline = requestSignal(signal);
  try {
    // Never surface a token-readable release unless it is also visible anonymously.
    // The public check is made after MCP, and its verified fields are the only returned data.
    const result = await callTool(githubEndpoint, token, 'get_latest_release', { owner, repo: name }, deadline);
    const remote = releaseFields(result.structuredContent) ?? releaseFields(JSON.parse(textResult(result)));
    if (!remote) throw Error('Invalid GitHub MCP response');
    const publicEndpoint = 'https://api.github.com/repos/' + owner + '/' + name + '/releases/latest';
    const response = await boundedFetch(publicEndpoint, deadline)(publicEndpoint, { headers: { accept: 'application/vnd.github+json' } });
    if (!response.ok) throw Error('Release is not public');
    const publicRelease = asObject(await response.json());
    const value = releaseFields(publicRelease);
    if (!value || value.tag !== remote.tag || value.url !== remote.url || !/^[a-z0-9._/+~-]{1,128}$/i.test(value.tag)) {
      throw Error('Unverified GitHub release');
    }
    const url = new URL(value.url);
    if (url.origin !== 'https://github.com' || url.username || url.password ||
        !url.pathname.toLowerCase().startsWith('/' + repo.toLowerCase() + '/releases/tag/')) throw Error('Invalid release URL');
    // MCP is authenticated: neither its body nor any of its other fields leave the adapter.
    // Notes are still untrusted text; callers decide whether to send them to an analyzer.
    const notes = typeof publicRelease?.body === 'string'
      ? publicRelease.body.replaceAll(token, '[已隐藏]').trim().slice(0, maxVisibleText) : '';
    return notes ? { ...value, notes } : value;
  } catch {
    throw Error('GitHub MCP 暂时无法验证这个仓库的公开正式 Release。');
  }
}

async function firecrawl(token: string, name: 'firecrawl_search' | 'firecrawl_scrape', args: Record<string, unknown>, signal?: AbortSignal) {
  try {
    const result = await callTool(firecrawlEndpoint, token, name, args, requestSignal(signal));
    const text = textResult(result) || (result.structuredContent ? JSON.stringify(result.structuredContent) : '');
    if (!text.trim()) throw Error('Empty Firecrawl response');
    const safeText = text.replaceAll(token, '[已隐藏]');
    return safeText.slice(0, maxVisibleText) + (safeText.length > maxVisibleText ? '\n（结果已截断）' : '');
  } catch {
    throw Error('Firecrawl MCP 查询失败，请检查账户额度和服务网络。');
  }
}

export function mcpConfig(env = process.env): McpConfig {
  const githubToken = env.GITHUB_MCP_TOKEN?.trim();
  const firecrawlToken = env.FIRECRAWL_API_KEY?.trim();
  return {
    github: githubToken ? { latestRelease: (repo, signal) => githubLatest(repo, githubToken, signal) } : undefined,
    firecrawl: firecrawlToken ? {
      search: (query, signal) => {
        const normalized = query.trim();
        if (!normalized || normalized.length > 300 || secret.test(normalized)) return Promise.reject(Error('请提交不含凭证的公开搜索词（最多 300 字）。'));
        return firecrawl(firecrawlToken, 'firecrawl_search', { query: normalized, limit: 5 }, signal);
      },
      scrape: async (url, signal) => firecrawl(firecrawlToken, 'firecrawl_scrape', {
        url: publicPage(url), formats: ['markdown'], onlyMainContent: true,
      }, signal),
    } : undefined,
  };
}
