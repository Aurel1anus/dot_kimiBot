import { createHash } from 'node:crypto';
import { DAY, dateLabel, dayStart } from './time.ts';
import type { ideaRepo } from './repo.ts';
import type { Preference } from '../memory/repo.ts';

export function ideaService(
  repo: ReturnType<typeof ideaRepo>,
  owner: string,
  preferences: () => Preference[],
  summarizeNotes: (notes: string[], prefs: Preference[]) => Promise<string>,
  send: (body: string, uuid: string) => Promise<void>,
) {
  const dateFor = (at: number) => dateLabel(dayStart(at) - DAY);
  return {
    add: repo.add,
    markUncertain(at: number) {
      const day = dateFor(at);
      if (repo.delivery(day)?.first_attempt != null) repo.status(day, 'unknown');
    },
    async deliver(at: number) {
      const end = dayStart(at);
      const day = dateFor(at);
      let delivery = repo.delivery(day);
      if (delivery && delivery.status !== 'pending') return;
      if (!delivery) {
        const notes = repo.notes(end - DAY, end);
        if (!notes.length) return;
        const body = day + ' 灵感日报\n\n' + await summarizeNotes(notes, preferences());
        repo.insert(day, body);
        delivery = repo.delivery(day)!;
      }
      if (delivery.first_attempt !== null && Date.now() - delivery.first_attempt >= 55 * 60_000) {
        repo.status(day, 'unknown');
        console.error('Delivery outcome unknown; not retried:', day);
        return;
      }
      repo.attempt(day);
      // Maintain the same UUID as v1 for pending attempts across an upgrade.
      const uuid = createHash('sha256').update(owner + ':' + day).digest('hex').slice(0, 40);
      await send(delivery.body, uuid);
      repo.status(day, 'sent');
    },
  };
}
