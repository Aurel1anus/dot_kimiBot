import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Input } from '../channels/feishu.ts';
import { chatService } from '../features/chat/service.ts';
import { recapRepo } from '../features/recap/repo.ts';
import { recapService } from '../features/recap/service.ts';
import { dailyTask } from '../features/recap/task.ts';
import { type RecapMessage, transcriptRepo } from '../features/recap/transcript.ts';
import { memoryRepo, type Preference } from '../features/memory/repo.ts';
import { memoryService } from '../features/memory/service.ts';
import { diagnostic, messageRef } from './diagnostics.ts';

export function createHost(opts: {
  dir: string; owner: string;
  send: (body: string, uuid: string) => Promise<void>;
  answer?: (question: string, requestId: string) => Promise<string>;
  modelSetupNotice?: string;
  taskCommand?: (text: string) => Promise<string | undefined>;
  summarize: (messages: RecapMessage[], prefs: Preference[]) => Promise<string>;
}) {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(opts.dir, 'inbox.sqlite'));
  db.exec('PRAGMA journal_mode = WAL');
  const memory = memoryService(memoryRepo(db, opts.owner));
  const transcript = transcriptRepo(db, opts.owner);
  const recap = recapService(recapRepo(db, opts.owner), transcript, opts.owner, memory.digestPreferences, opts.summarize, opts.send);
  const chat = chatService(db, opts.owner, transcript, opts.send, opts.answer, opts.modelSetupNotice);
  return {
    chat,
    readPreference: memory.readPreference,
    daily: dailyTask(recap),
    close: () => db.close(),
    async receive({ id, sentAt, text }: Input) {
      const taskReply = await opts.taskCommand?.(text);
      if (taskReply !== undefined) {
        const uuid = createHash('sha256').update('task-command:' + opts.owner + ':' + id).digest('hex').slice(0, 40);
        const ref = messageRef(id);
        try {
          await opts.send(taskReply, uuid);
          diagnostic('watch.command.accepted', { ref });
        } catch { diagnostic('watch.command.unconfirmed', { ref }); }
        return;
      }
      const command = memory.handle(id, text);
      if (!command) {
        chat.enqueue(id, text.replace(/^问\s+(?=\S)/u, ''), sentAt);
        return;
      }
      if (command.reply) {
        const uuid = createHash('sha256').update('memory:' + opts.owner + ':' + id).digest('hex').slice(0, 40);
        const ref = messageRef(id);
        try {
          await opts.send(command.reply, uuid);
          diagnostic('memory.send.accepted', { ref });
        } catch { diagnostic('memory.send.unconfirmed', { ref }); }
      }
    },
  };
}
