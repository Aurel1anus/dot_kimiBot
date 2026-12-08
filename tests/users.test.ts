import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { authorizedInput } from '../src/channels/feishu.ts';
import { recapRepo } from '../src/features/recap/repo.ts';
import { recapService } from '../src/features/recap/service.ts';
import { DAY, HOUR, dayStart } from '../src/features/recap/time.ts';
import { transcriptRepo } from '../src/features/recap/transcript.ts';
import { allowedOwners, openUsers, ownerDir } from '../src/runtime/users.ts';

test('private messages, restored Pi context, memories and daily recaps stay with their owner', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-isolation-'));
  const owners = allowedOwners('a', 'b, b');
  assert.deepEqual([...owners], ['a', 'b']);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = models.getModel('faux', 'faux-1')!;
  const deliveries: Array<{ owner: string; body: string }> = [];
  const send = async (owner: string, body: string) => { deliveries.push({ owner, body }); };
  const cfg = { mode: 'api-key', models, model, notice: undefined } as const;
  let users = await openUsers(dir, 'a', owners, cfg, send);
  const submit = async (owner: string, id: string, text: string, type = 'p2p') => {
    const input = authorizedInput({
      sender: { sender_type: 'user', sender_id: { open_id: owner } },
      message: { chat_type: type, message_type: 'text', content: JSON.stringify({ text }),
        create_time: String(Date.now()), message_id: id },
    }, owners);
    if (input) await users.receive(input);
  };
  const waitFor = async (owner: string, body: string) => {
    for (let i = 0; i < 100; i++) {
      if (deliveries.some(d => d.owner === owner && d.body === body)) return;
      await delay(20);
    }
    assert.fail('Missing reply: ' + owner + ': ' + body);
  };

  try {
    faux.setResponses([
      ctx => {
        const payload = JSON.stringify(ctx.messages);
        assert.match(payload, /alpha-private/);
        assert.doesNotMatch(payload, /beta-private/);
        return fauxAssistantMessage('alpha-answer');
      },
      ctx => {
        const payload = JSON.stringify(ctx.messages);
        assert.match(payload, /beta-private/);
        assert.doesNotMatch(payload, /alpha-private|alpha-answer/);
        return fauxAssistantMessage('beta-answer');
      },
    ]);
    users.start();
    await submit('stranger', 'no', 'unauthorized-text');
    await submit('a', 'no', 'group-text', 'group');
    await submit('a', 'same', 'alpha-private');
    await waitFor('a', 'alpha-answer');
    await submit('b', 'same', 'beta-private');
    await waitFor('b', 'beta-answer');
    await submit('a', 'mem', '记住 日报/格式=alpha-memory');
    await submit('b', 'mem', '记住 日报/格式=beta-memory');
    await users.close();

    users = await openUsers(dir, 'a', owners, cfg, send);
    faux.setResponses([
      ctx => {
        const payload = JSON.stringify(ctx.messages);
        assert.match(payload, /beta-private[\s\S]*beta-answer/);
        assert.doesNotMatch(payload, /alpha-|beta-memory|unauthorized-text|group-text/);
        return fauxAssistantMessage('beta-follow-up');
      },
      ctx => {
        const payload = JSON.stringify(ctx.messages);
        assert.match(payload, /alpha-private[\s\S]*alpha-answer/);
        assert.doesNotMatch(payload, /beta-|alpha-memory|unauthorized-text|group-text/);
        return fauxAssistantMessage('alpha-follow-up');
      },
    ]);
    users.start();
    await submit('b', 'next', '继续');
    await waitFor('b', 'beta-follow-up');
    await submit('a', 'next', '继续');
    await waitFor('a', 'alpha-follow-up');
    await submit('a', 'list', '查看记忆');
    await submit('b', 'list', '查看记忆');
    assert.deepEqual(deliveries.slice(-2), [
      { owner: 'a', body: '日报/格式 = alpha-memory' },
      { owner: 'b', body: '日报/格式 = beta-memory' },
    ]);

    for (const owner of owners) {
      const db = new DatabaseSync(join(ownerDir(dir, 'a', owner), 'inbox.sqlite'));
      try {
        const recap = recapService(recapRepo(db, owner), transcriptRepo(db, owner), owner, () => [],
          async messages => JSON.stringify(messages), (body) => send(owner, body));
        await recap.deliver(dayStart(Date.now()) + DAY + 8 * HOUR);
      } finally { db.close(); }
    }
    assert.deepEqual(deliveries.slice(-2).map(x => x.owner), ['a', 'b']);
    assert.match(deliveries.at(-2)!.body, /alpha-private[\s\S]*alpha-answer/);
    assert.doesNotMatch(deliveries.at(-2)!.body, /beta-|unauthorized-text|group-text/);
    assert.match(deliveries.at(-1)!.body, /beta-private[\s\S]*beta-answer/);
    assert.doesNotMatch(deliveries.at(-1)!.body, /alpha-|unauthorized-text|group-text/);
  } finally { await users.close(); rmSync(dir, { recursive: true, force: true }); }
});
