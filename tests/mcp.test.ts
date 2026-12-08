import assert from 'node:assert/strict';
import test from 'node:test';
import { mcpConfig, validRepository } from '../src/adapters/mcp.ts';

const githubHost = 'https://api.githubcopilot.com/mcp/';
const firecrawlHost = 'https://mcp.firecrawl.dev/v2/mcp';
const rest = 'https://api.github.com/repos/octocat/Hello-World/releases/latest';
const release = {
  tag_name: 'v1.2.3',
  html_url: 'https://github.com/octocat/Hello-World/releases/tag/v1.2.3',
  body: 'must never use the authenticated notes',
};
type Rpc = { id?: number; method: string; params?: { name?: string; arguments?: unknown } };
type ToolHandler = (rpc: Rpc, request: Request) => object;

function rpcReply(rpc: Rpc, request: Request, onCall: ToolHandler) {
  assert.match(request.headers.get('accept')!, /application\/json/);
  if (rpc.method === 'initialize') {
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'test-mcp', version: '1' },
    } });
  }
  if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
  assert.equal(rpc.method, 'tools/call');
  return Response.json({ jsonrpc: '2.0', id: rpc.id, result: onCall(rpc, request) });
}

test('MCP providers are opt-in and repository argument is data, not a URL', () => {
  const enabled = mcpConfig({});
  assert.equal(enabled.github, undefined);
  assert.equal(enabled.firecrawl, undefined);
  assert.equal(validRepository('octocat/Hello-World'), true);
  for (const value of ['https://github.com/a/b', 'x/..', 'x/y/f', 'x/f?token=test', 'x/f#hash', 'x/a%2fy']) {
    assert.equal(validRepository(value), false);
  }
});

test('read-only GitHub MCP only returns public, anonymously verified releases', async t => {
  let publicStatus = 200;
  let external = { ...release, body: '  verified public notes  ' };
  let calls = 0;
  let restReads = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.redirect, 'error');
    if (request.url === rest) {
      restReads++;
      assert.equal(request.headers.get('authorization'), null);
      return Response.json(external, { status: publicStatus });
    }
    assert.equal(request.url, githubHost);
    assert.equal(request.headers.get('authorization'), 'Bearer test-github-token');
    assert.equal(request.headers.get('x-mcp-readonly'), 'true');
    assert.equal(request.headers.get('x-mcp-tools'), 'get_latest_release');
    return rpcReply(await request.json() as Rpc, request, rpc => {
      calls++;
      assert.deepEqual(rpc.params, { name: 'get_latest_release', arguments: { owner: 'octocat', repo: 'Hello-World' } });
      return { content: [{ type: 'text', text: JSON.stringify(release) }] };
    });
  });
  const github = mcpConfig({ GITHUB_MCP_TOKEN: 'test-github-token' }).github!;
  assert.deepEqual(await github.latestRelease('octocat/Hello-World'), {
    tag: release.tag_name, url: release.html_url, notes: 'verified public notes',
  });
  external.body = 'A'.repeat(13_000);
  assert.equal((await github.latestRelease('octocat/Hello-World')).notes, 'A'.repeat(12_000));
  external.body = '   ';
  assert.deepEqual(await github.latestRelease('octocat/Hello-World'), { tag: release.tag_name, url: release.html_url });
  publicStatus = 404;
  await assert.rejects(github.latestRelease('octocat/Hello-World'), /无法验证.*公开正式 Release/);
  publicStatus = 200;
  external = { ...release, tag_name: 'v1.2.4' };
  await assert.rejects(github.latestRelease('octocat/Hello-World'), /无法验证.*公开正式 Release/);
  assert.equal(calls, 5);
  assert.equal(restReads, 5);
});

test('Firecrawl allows only bounded public search and scrape; credentials and errors stay private', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, firecrawlHost);
    assert.equal(request.headers.get('authorization'), 'Bearer fake-firecrawl-key');
    assert.equal(request.headers.get('cookie'), null);
    return rpcReply(await request.json() as Rpc, request, rpc => {
      calls++;
      if (calls === 1) {
        assert.deepEqual(rpc.params, { name: 'firecrawl_search', arguments: { query: 'public query', limit: 5 } });
        return { content: [{ type: 'text', text: 'small result fake-firecrawl-key' }] };
      }
      if (calls === 2) {
        assert.deepEqual(rpc.params, { name: 'firecrawl_scrape', arguments: {
          url: 'https://docs.github.com/', formats: ['markdown'], onlyMainContent: true,
        } });
        return { structuredContent: { markdown: 'a'.repeat(20_000) }, content: [] };
      }
      return { isError: true, content: [{ type: 'text', text: 'secret backend error fake-firecrawl-key' }] };
    });
  });
  const fc = mcpConfig({ FIRECRAWL_API_KEY: 'fake-firecrawl-key' }).firecrawl!;
  await assert.rejects(fc.scrape('https://127.0.0.1'), /只支持/);
  await assert.rejects(fc.scrape('https://[::1]'), /只支持/);
  await assert.rejects(fc.scrape('https://dev.internal'), /只支持/);
  await assert.rejects(fc.scrape('https://docs.github.com/?access_token=abc'), /只支持/);
  await assert.rejects(fc.search('password=do-not-send'), /不含凭证/);
  assert.equal(await fc.search(' public query '), 'small result [已隐藏]');
  const body = await fc.scrape('https://docs.github.com/#section');
  assert.ok(body.endsWith('（结果已截断）'));
  assert.ok(body.length < 12_020);
  await assert.rejects(fc.search('fault'), error => error instanceof Error && error.message === 'Firecrawl MCP 查询失败，请检查账户额度和服务网络。');
  assert.equal(calls, 3);
});
