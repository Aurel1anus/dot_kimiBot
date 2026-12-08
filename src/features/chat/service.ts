import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { modelFault, modelNotice } from '../../adapters/model-fault.ts';
import { DeliveryRejected } from '../../channels/delivery.ts';
import { diagnostic, messageRef } from '../../runtime/diagnostics.ts';
import type { transcriptRepo } from '../recap/transcript.ts';

const backlogWindow = 86_400_000;
const isBacklogCommand = (text: string) => text === '查看待答' || text === '继续待答';

export function chatService(
  db: DatabaseSync,
  owner: string,
  transcript: ReturnType<typeof transcriptRepo>,
  send: (body: string, uuid: string) => Promise<void>,
  answer?: (question: string, requestId: string) => Promise<string>,
  modelSetupNotice = '还没配置模型。可连接 ChatGPT 订阅，或配置 OpenAI API Key。',
) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_jobs (
    owner TEXT NOT NULL, id TEXT NOT NULL, question TEXT NOT NULL, reply TEXT,
    first_attempt INTEGER, status TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY(owner, id)
  )`);
  // Upgrades leave existing meanings, rows and UUIDs intact.
  const columns = db.prepare('PRAGMA table_info(chat_jobs)').all();
  for (const [name, definition] of [
    ['failed_at', 'INTEGER'], ['replay', 'INTEGER NOT NULL DEFAULT 0'], ['reported', 'INTEGER NOT NULL DEFAULT 0'],
  ]) {
    if (!columns.some(column => column.name === name)) db.exec('ALTER TABLE chat_jobs ADD COLUMN ' + name + ' ' + definition);
  }
  db.exec("CREATE INDEX IF NOT EXISTS chat_held ON chat_jobs(owner,failed_at) WHERE status='held'");
  type Job = { id: string; question: string; reply: string | null; first_attempt: number | null; failed_at: number | null; replay: number };
  const cutoff = () => Date.now() - backlogWindow;
  const count = db.prepare("SELECT count(*) AS count FROM chat_jobs WHERE owner=? AND status='held' AND failed_at >= ?");
  const unreported = db.prepare("SELECT 1 FROM chat_jobs WHERE owner=? AND status='held' AND reported=0 AND failed_at >= ? LIMIT 1");
  const report = db.prepare("UPDATE chat_jobs SET reported=1 WHERE owner=? AND status='held'");
  const replay = db.prepare(`UPDATE chat_jobs SET status='pending', failed_at=NULL, replay=replay+1, first_attempt=NULL
    WHERE rowid IN (SELECT rowid FROM chat_jobs WHERE owner=? AND status='held' AND failed_at>=? ORDER BY rowid LIMIT 10)`);
  const expire = db.prepare("UPDATE chat_jobs SET status='expired', question='' WHERE owner=? AND status='held' AND failed_at < ?");
  const hold = db.prepare("UPDATE chat_jobs SET status='held', reply=NULL, reported=0 WHERE owner=? AND id=?");
  const insert = db.prepare('INSERT OR IGNORE INTO chat_jobs(owner,id,question) VALUES (?,?,?)');
  const next = db.prepare("SELECT id,question,reply,first_attempt,failed_at,replay FROM chat_jobs WHERE owner=? AND status='pending' ORDER BY rowid LIMIT 1");
  const saveReply = db.prepare('UPDATE chat_jobs SET reply=?,failed_at=? WHERE owner=? AND id=?');
  const markAttempt = db.prepare('UPDATE chat_jobs SET first_attempt=coalesce(first_attempt,?) WHERE owner=? AND id=?');
  const finish = db.prepare("UPDATE chat_jobs SET status=?,question='',reply=NULL WHERE owner=? AND id=?");
  function transaction(action: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try { action(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function complete(job: Job, status: 'sent' | 'unknown' | 'rejected') {
    transaction(() => {
      if (job.failed_at !== null) {
        hold.run(owner, job.id);

      } else {
        if (status === 'sent') transcript.confirm(job.id, Date.now());
        else transcript.discard(job.id);
        finish.run(status, owner, job.id);
      }
    });
    if (job.failed_at !== null) diagnostic('chat.held', { ref: messageRef(job.id) });
  }

  let active: Promise<void> | undefined;
  let stopping = false;
  let queuedWhileActive = false;

  async function drain() {
    while (!stopping) {
      expire.run(owner, cutoff());
      const job = next.get(owner) as Job | undefined;
      if (!job) break;
      const ref = messageRef(job.id);
      const key = createHash('sha256').update('chat:' + owner + ':' + job.id + (job.replay ? ':replay:' + job.replay : '')).digest('hex').slice(0, 40);
      let reply = job.reply;
      if (reply === null) {
        let modelReply = false;
        let reportRecovery = false;
        if (job.question === '查看待答') {
          reply = '最近 24 小时还有 ' + count.get(owner, cutoff())!.count + ' 条问题未答。发送「继续待答」可补答最多 10 条。';
        } else if (job.question === '继续待答') {
          transaction(() => {
            const n = replay.run(owner, cutoff()).changes;
            reply = n ? '已将 ' + n + ' 条待答问题重新入队。' : '最近 24 小时没有需要补答的问题。';
            saveReply.run(reply, null, owner, job.id);
          });
        } else if (!job.question) reply = '请发一条你想聊的内容。';
        else if (job.question.length > 8_000) reply = '消息太长了，请拆成几条再发。';
        else if (!answer) reply = modelSetupNotice;
        else {
          const started = performance.now();
          diagnostic('chat.model.start', { ref, replay: job.replay });
          try {
            reply = await answer(job.question, key);
            modelReply = true;
            reportRecovery = job.replay === 0 && !!unreported.get(owner, cutoff());
            diagnostic('chat.model.ok', { ref, ms: Math.round(performance.now() - started) });
          } catch (error) {
            if (stopping) return;
            const kind = modelFault(error);
            diagnostic('chat.model.failed', { ref, kind, ms: Math.round(performance.now() - started) });
            job.failed_at = Date.now();
            reply = modelNotice[kind] + ' 这条已加入待答，恢复后可发「继续待答」。';
          }
        }
        if (stopping) return;
        const body = reply!;
        reply = reportRecovery
          ? body + '\n\n模型已能回答。还有 ' + count.get(owner, cutoff())!.count + ' 条待答，发「继续待答」才会补答。'
          : body;
        if (job.question !== '继续待答') transaction(() => {
          saveReply.run(reply, job.failed_at, owner, job.id);
          if (modelReply) transcript.stage(job.id, body);
          if (reportRecovery) report.run(owner);
        });
      }
      if (job.first_attempt !== null && Date.now() - job.first_attempt >= 55 * 60_000) {
        complete(job, 'unknown');
        diagnostic('chat.send.unknown', { ref, reason: 'window_expired' });
        continue;
      }
      markAttempt.run(Date.now(), owner, job.id);
      try { await send(reply!, key); }
      catch (error) {
        const rejected = error instanceof DeliveryRejected;
        complete(job, rejected ? 'rejected' : 'unknown');
        diagnostic(rejected ? 'chat.send.rejected' : 'chat.send.unknown', { ref, ...(rejected ? { code: error.code } : {}) });
        continue;
      }
      complete(job, 'sent');
      diagnostic('chat.send.accepted', { ref });
    }
  }

  function start() {
    if (stopping) return;
    if (active) { queuedWhileActive = true; return; }
    // Defer model work until after the Feishu handler has stored the message.
    active = new Promise<void>(resolve => setImmediate(resolve)).then(drain)
      .catch(() => { diagnostic('chat.queue.failed'); })
      .finally(() => {
        active = undefined;
        if (queuedWhileActive) { queuedWhileActive = false; start(); }
      });
  }
  return {
    enqueue(id: string, question: string, sentAt: number) {
      let inserted = false;
      transaction(() => {
        inserted = Boolean(insert.run(owner, id, question).changes);
        if (inserted && !isBacklogCommand(question)) transcript.receive(id, sentAt, question);
      });
      diagnostic(inserted ? 'chat.queued' : 'chat.duplicate', { ref: messageRef(id) });
      start();
    },
    start,
    async idle() { while (active) await active; },
    stop() { stopping = true; },
  };
}
