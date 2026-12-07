import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Input } from '../channels/feishu.ts';
import { chatService } from '../features/chat/service.ts';
import { ideaRepo } from '../features/ideas/repo.ts';
import { ideaService } from '../features/ideas/service.ts';
import { dailyTask } from '../features/ideas/task.ts';
import { memoryRepo, type Preference } from '../features/memory/repo.ts';
import { memoryService } from '../features/memory/service.ts';

export function createHost(opts: {
  dir: string; owner: string;
  send: (body: string, uuid: string) => Promise<void>;
  answer?: (question: string, requestId: string) => Promise<string>;
  modelSetupNotice?: string;
  summarize: (notes: string[], prefs: Preference[]) => Promise<string>;
}) {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(opts.dir, 'inbox.sqlite'));
  const memory = memoryService(memoryRepo(db, opts.owner));
  const ideas = ideaService(ideaRepo(db, opts.owner), opts.owner, memory.digestPreferences, opts.summarize, opts.send);
  const chat = chatService(db, opts.owner, opts.send, opts.answer, opts.modelSetupNotice);
  return {
    chat,
    daily: dailyTask(ideas),
    close: () => db.close(),
    async receive({ id, sentAt, text }: Input) {
      const command = memory.handle(id, text);
      if (!command) {
        if (/^问(?:\s|$)/u.test(text)) chat.enqueue(id, text.slice(1).trim());
        else ideas.add(id, sentAt, text);
        return;
      }
      if (command.reply) {
        const uuid = createHash('sha256').update('memory:' + opts.owner + ':' + id).digest('hex').slice(0, 40);
        try { await opts.send(command.reply, uuid); }
        catch { console.error('Memory command saved/processed; reply could not be confirmed.'); }
      }
    },
  };
}
