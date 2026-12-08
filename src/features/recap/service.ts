import { createHash } from 'node:crypto';
import { modelFault } from '../../adapters/model-fault.ts';
import { DeliveryRejected } from '../../channels/delivery.ts';
import { diagnostic, messageRef } from '../../runtime/diagnostics.ts';
import { DAY, dateLabel, dayStart } from './time.ts';
import type { recapRepo } from './repo.ts';
import type { RecapMessage, transcriptRepo } from './transcript.ts';
import type { Preference } from '../memory/repo.ts';

export function recapService(
  repo: ReturnType<typeof recapRepo>,
  transcript: ReturnType<typeof transcriptRepo>,
  owner: string,
  preferences: () => Preference[],
  summarize: (messages: RecapMessage[], prefs: Preference[]) => Promise<string>,
  send: (body: string, uuid: string) => Promise<void>,
) {
  const dateFor = (at: number) => dateLabel(dayStart(at) - DAY);
  const recapRef = (day: string) => messageRef('recap:' + owner + ':' + day);
  return {
    dateFor,
    recapRef,
    markUncertain(at: number) {
      const day = dateFor(at);
      if (repo.delivery(day)?.first_attempt != null) {
        repo.status(day, 'unknown');
        diagnostic('recap.send.unknown', { day, ref: recapRef(day), reason: 'retry_limit' });
      }
    },
    async deliver(at: number, lastAttempt = false) {
      const end = dayStart(at);
      const day = dateFor(at);
      transcript.prune(end - 30 * DAY);
      let delivery = repo.delivery(day);
      if (delivery && delivery.status !== 'pending') return;
      if (!delivery) {
        const messages = transcript.read(end - DAY, end);
        if (!messages.length) { diagnostic('recap.empty', { day, ref: recapRef(day) }); return; }
        let summary: string;
        try { summary = await summarize(messages, preferences()); }
        catch (error) {
          diagnostic('recap.model.failed', { day, ref: recapRef(day), kind: modelFault(error), final: Number(lastAttempt) });
          if (!lastAttempt) throw error;
          summary = '今天没能生成对话回顾。不会把聊天原文直接推送。';
        }
        repo.insert(day, day + ' 对话回顾\n\n' + summary);
        delivery = repo.delivery(day)!;
      }
      if (delivery.first_attempt !== null && Date.now() - delivery.first_attempt >= 55 * 60_000) {
        repo.status(day, 'unknown');
        diagnostic('recap.send.unknown', { day, ref: recapRef(day), reason: 'window_expired' });
        return;
      }
      repo.attempt(day);
      // Maintain the same UUID as v1 for pending attempts across an upgrade.
      const uuid = createHash('sha256').update(owner + ':' + day).digest('hex').slice(0, 40);
      try { await send(delivery.body, uuid); }
      catch (error) {
        diagnostic(error instanceof DeliveryRejected ? 'recap.send.rejected' : 'recap.send.unconfirmed', { day, ref: recapRef(day) });
        throw error;
      }
      repo.status(day, 'sent');
      diagnostic('recap.send.accepted', { day, ref: recapRef(day) });
    },
  };
}
