import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { codingEnvironment, codingTools } from '../src/features/tools/coding.ts';

test('native CodingTools are model-only, and their environment isolates workspace files and commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimibot-coding-'));
  try {
    assert.deepEqual(codingTools.tools?.map(tool => tool.name), ['read', 'write', 'edit', 'bash']);
    for (const tool of codingTools.tools!) assert.deepEqual(tool.callers, ['model']);
    const a = codingEnvironment(join(dir, 'a'))();
    const b = codingEnvironment(join(dir, 'b'))();
    const secret = join(dir, '.env');
    writeFileSync(secret, 'LEAVE ALONE');
    symlinkSync(secret, join(dir, 'a', 'workspace', 'shortcut'));
    linkSync(secret, join(dir, 'a', 'workspace', 'hardlink'));
    assert.notEqual(a.id, b.id);
    assert.equal((await a.writeFile('hello.txt', 'hello', ctx)).ok, true);
    assert.deepEqual(await a.readTextFile('hello.txt', ctx), { ok: true, value: 'hello' });
    assert.equal((await b.readTextFile('hello.txt', ctx)).ok, false);
    assert.equal((await a.writeFile('large', 'x'.repeat(256 * 1024 + 1), ctx)).ok, false);
    for (const path of ['shortcut', 'hardlink', '../.env', secret, '/workspace/../../.env']) {
      assert.equal((await a.openBinaryReader(path, undefined, ctx)).ok, false);
      assert.equal((await a.writeFile(path, 'changed', ctx)).ok, false);
    }
    let stdout = '';
    assert.equal((await a.exec('cat hello.txt', { onOutput: chunk => { stdout += chunk; } }, ctx)).ok, true);
    assert.equal(stdout, 'hello\n');
    for (const command of ['env', 'sh -c pwd', 'cat ../.env', 'cat hello.txt && pwd', 'cat shortcut', 'curl https://example.com']) {
      assert.equal((await a.exec(command, undefined, ctx)).ok, false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi tool calls can write, edit and read workspace data', { timeout: 5_000 }, async () => {
  const { createModels } = await import('@earendil-works/pi-ai/models');
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import('@earendil-works/pi-ai/providers/faux');
  const { createRegistry, Harness, MemoryStorage } = await import('@earendil-works/pi-durable');
  const dir = mkdtempSync(join(tmpdir(), 'kimibot-coding-loop-'));
  const registry = createRegistry();
  registry.install(codingTools);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry, env: codingEnvironment(dir) }, ctx);
  try {
    const conversation = await harness.root(ctx);
    await conversation.configure({ model: { provider: 'faux', modelId: 'faux-1' }, tools: codingTools.tools ?? [] }, ctx);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
      fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
    let output = '';
    faux.setResponses([
      call('write', { path: 'note.txt', content: 'before' }),
      call('edit', { path: 'note.txt', edits: [{ oldText: 'before', newText: 'after' }] }),
      call('read', { path: 'note.txt' }),
      context => {
        output = JSON.stringify(context.messages.findLast(message => message.role === 'toolResult'));
        return fauxAssistantMessage('ok');
      },
    ]);
    const submission = await conversation.submit({ type: 'input', content: 'update a workspace note', requestId: 'test-tools' }, ctx);
    assert.equal((await submission.wait(ctx)).status, 'done');
    assert.match(output, /after/);
  } finally {
    await harness.close(ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});
