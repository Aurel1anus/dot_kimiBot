import { defineTask } from '@earendil-works/pi-durable';
import { diagnostic } from '../../runtime/diagnostics.ts';
import { DAY, nextMorning } from './time.ts';
import type { recapService } from './service.ts';

type Wake = { phase: 'wait'; at: number; attempt: number } | { phase: 'send'; at: number; attempt: number };
export function dailyTask(service: ReturnType<typeof recapService>) {
  return defineTask<{ at: number; demo: boolean }, Wake, null>({
    // Persisted task kind and checkpoint format must survive the upgrade.
    name: 'ideas.daily', version: 1,
    initial: input => ({ phase: 'wait', at: input.at, attempt: 0 }),
    phases: {
      wait: (task, rt, context) => {
        const cp = task.state.checkpoint;
        return rt.sleepUntil(cp.at, { ...cp, phase: 'send' }, context);
      },
      send: async (task, rt, context) => {
        const cp = task.state.checkpoint;
        const day = service.dateFor(cp.at);
        const fields = { day, ref: service.recapRef(day) };
        try { await service.deliver(cp.at, !task.input.demo && cp.attempt >= 2); }
        catch (err) {
          diagnostic('recap.attempt.failed', { ...fields, attempt: cp.attempt + 1 });
          if (cp.attempt < 2 && !task.input.demo) {
            return rt.sleepUntil(rt.now() + 5 * 60_000, { ...cp, attempt: cp.attempt + 1 }, context);
          }
          if (task.input.demo) throw err;
          service.markUncertain(cp.at);
        }
        if (task.input.demo) {
          return rt.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context);
        }
        const next = nextMorning(rt.now());
        const skipped = Math.max(0, Math.round((next - cp.at) / DAY) - 1);
        if (skipped) diagnostic('recap.schedule.skipped', { ...fields, count: skipped });
        return rt.sleepUntil(next, { phase: 'send', at: next, attempt: 0 }, context);
      },
    },
    abort: (_task, rt, context) =>
      rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
}
