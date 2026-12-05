import { defineTask } from '@earendil-works/pi-durable';
import { nextMorning } from './time.ts';
import type { ideaService } from './service.ts';

type Wake = { phase: 'wait'; at: number; attempt: number } | { phase: 'send'; at: number; attempt: number };
export function dailyTask(service: ReturnType<typeof ideaService>) {
  return defineTask<{ at: number; demo: boolean }, Wake, null>({
    name: 'ideas.daily', version: 1,
    initial: input => ({ phase: 'wait', at: input.at, attempt: 0 }),
    phases: {
      wait: (task, rt, context) => {
        const cp = task.state.checkpoint;
        return rt.sleepUntil(cp.at, { ...cp, phase: 'send' }, context);
      },
      send: async (task, rt, context) => {
        const cp = task.state.checkpoint;
        try { await service.deliver(cp.at); }
        catch (err) {
          console.error('Daily digest failed:', err instanceof Error ? err.message : 'unknown error');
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
        return rt.sleepUntil(next, { phase: 'send', at: next, attempt: 0 }, context);
      },
    },
    abort: (_task, rt, context) =>
      rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
}
