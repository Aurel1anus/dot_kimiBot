import { mcpConfig } from './adapters/mcp.ts';

const cfg = mcpConfig();
if (!cfg.github && !cfg.firecrawl) {
  console.log('没有启用 MCP，请检查 GITHUB_MCP_TOKEN 和 FIRECRAWL_API_KEY。');
  process.exitCode = 1;
}
const checks = [
  { name: 'GitHub', run: cfg.github ? () => cfg.github!.latestRelease('earendil-works/pi') : undefined },
  { name: 'Firecrawl', run: cfg.firecrawl ? () => cfg.firecrawl!.search('Pi Durable official repository') : undefined },
];
await Promise.all(checks.map(async ({ name, run }) => {
  if (!run) { console.log(name + ' MCP：未启用'); return; }
  const start = performance.now();
  try {
    await run();
    console.log(name + ' MCP：成功（' + Math.round(performance.now() - start) + ' ms）');
  } catch {
    console.error(name + ' MCP：失败，请检查 ECS 出网和凭据 / 额度。');
    process.exitCode = 1;
  }
}));
