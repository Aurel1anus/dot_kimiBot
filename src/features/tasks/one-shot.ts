import { createHash } from 'node:crypto';
import { defineSignal, defineTask, type TaskRuntime } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import { DeliveryRejected } from '../../channels/delivery.ts';
import { diagnostic } from '../../runtime/diagnostics.ts';

export const TaskEvent = defineSignal({
  name: 'kimibot.task-event', version: 1, schema: { const: true },
});
type TextNotice = { text: string; notificationScope: string };
export type ReminderInput = TextNotice & { at: number };
export type EventWaitInput = TextNotice & { key: string };
export type OneShotResult = { delivery: 'accepted' | 'unknown' | 'rejected' | 'expired'; at: number };
type Checkpoint =
  | { phase: 'wait' }
  | { phase: 'begin' }
  | { phase: 'deliver'; startedAt: number; attempt: number };

const deliveryWindow = 55 * 60_000;

export function oneShotTasks(send: (body: string, uuid: string) => Promise<void>) {
  function task<I extends TextNotice>(name: string, prefix: string,
    wait: (input: I, rt: TaskRuntime<I, Checkpoint, OneShotResult, object>, context: Context) => Promise<void>) {
    return defineTask<I, Checkpoint, OneShotResult>({
      name, version: 1,
      initial: () => ({ phase: 'wait' }),
      phases: {
        wait: (record, rt, context) => wait(record.input, rt, context),
        begin: (record, rt, context) => {
          if (record.state.wake?.reason === 'expired') {
            return rt.commit(() => ({
              status: 'terminal', outcome: { status: 'completed', result: { delivery: 'expired', at: rt.now() } },
            }), context);
          }
          // Persist the first dispatch timestamp before touching Feishu. A delayed wake
          // can still notify after downtime, while a replay can't renew the retry window.
          return rt.commit(() => ({
            status: 'running', checkpoint: { phase: 'deliver', startedAt: rt.now(), attempt: 0 },
          }), context);
        },
        deliver: async (record, rt, context) => {
          const cp = record.state.checkpoint;
          const ref = record.input.notificationScope;
          let delivery: OneShotResult['delivery'] = 'unknown';
          if (rt.signal.aborted) return;
          if (rt.now() - cp.startedAt < deliveryWindow) {
            const key = createHash('sha256').update(name + ':' + ref).digest('hex').slice(0, 40);
            try {
              await send(prefix + record.input.text, key);
              delivery = 'accepted';
            } catch (error) {
              if (rt.signal.aborted) return;
              if (error instanceof DeliveryRejected) delivery = 'rejected';
              else if (cp.attempt < 2) {
                diagnostic('task.notice.retry', { ref, attempt: cp.attempt + 1 });
                return rt.sleepUntil(rt.now() + 60_000, { ...cp, attempt: cp.attempt + 1 }, context);
              }
            }
          }
          if (rt.signal.aborted) return;
          diagnostic('task.notice.' + delivery, { ref });
          return rt.commit(() => ({
            status: 'terminal', outcome: { status: 'completed', result: { delivery, at: rt.now() } },
          }), context);
        },
      },
      abort: (_record, rt, context) =>
        rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
    });
  }
  return {
    reminder: task<ReminderInput>('kimibot.reminder', '提醒：', (input, rt, context) =>
      rt.sleepUntil(input.at, { phase: 'begin' }, context)),
    event: task<EventWaitInput>('kimibot.event-wait', '事件提醒：', (input, rt, context) =>
      rt.commit(() => ({
        status: 'sleeping', signals: [TaskEvent.key(input.key)], checkpoint: { phase: 'begin' },
      }), context)),
  };
}
