import { createHash } from 'node:crypto';
import { defineTask } from '@earendil-works/pi-durable';
import { DeliveryRejected } from '../../channels/delivery.ts';
import { diagnostic } from '../../runtime/diagnostics.ts';

export type Release = { tag: string; url: string };
export type ReleaseLookup = (repo: string, signal?: AbortSignal) => Promise<Release>;
export type ReleaseSpec = { repo: string; minutes: number; notificationScope: string };
type Check = { phase: 'check'; seen: string[]; checkedAt?: number; failures: number; delivery?: 'accepted' | 'unknown' | 'rejected' };
type Send = { phase: 'send'; seen: string[]; checkedAt: number; release: Release; startedAt: number; attempt: number };
type Checkpoint = Check | Send;

export function releaseTask(lookup: ReleaseLookup | undefined, send: (body: string, key: string) => Promise<void>) {
  return defineTask<ReleaseSpec, Checkpoint, null>({
    name: 'kimibot.release-watch', version: 1,
    initial: () => ({ phase: 'check', seen: [], failures: 0 }),
    phases: {
      check: async (task, rt, ctx) => {
        const prev = task.state.checkpoint as Check;
        const ref = task.input.notificationScope;
        let release: Release;
        try {
          if (!lookup) throw Error('unconfigured');
          release = await lookup(task.input.repo, rt.signal);
        } catch {
          if (rt.signal.aborted) return;
          const failures = prev.failures + 1;
          diagnostic('watch.check.failed', { ref, failures });
          // Do not change the last successful baseline on errors.
          return rt.sleepUntil(rt.now() + task.input.minutes * 60_000, { ...prev, failures }, ctx);
        }
        if (rt.signal.aborted) return;
        const now = rt.now();
        if (!prev.seen.length || prev.seen.includes(release.tag)) {
          diagnostic(prev.seen.length ? 'watch.unchanged' : 'watch.baseline', { ref });
          return rt.sleepUntil(now + task.input.minutes * 60_000, { ...prev, checkedAt: now, failures: 0, seen: prev.seen.length ? prev.seen : [release.tag] }, ctx);
        }
        // Freeze the observation before the external effect. Reopening the DB uses this same release and key.
        await rt.commit(() => ({ status: 'running', checkpoint: {
          phase: 'send', release, seen: [...prev.seen.slice(-19), release.tag], checkedAt: now, startedAt: now, attempt: 0,
        } }), ctx);
      },
      send: async (task, rt, ctx) => {
        const cp = task.state.checkpoint as Send;
        const ref = task.input.notificationScope;
        let delivery: Check['delivery'] = 'unknown';
        if (rt.now() - cp.startedAt < 55 * 60_000) {
          const key = createHash('sha256').update('release:' + ref + ':' + cp.release.tag).digest('hex').slice(0, 40);
          try {
            if (rt.signal.aborted) return;
            await send(task.input.repo + ' 发布了新版本 ' + cp.release.tag + '\n' + cp.release.url, key);
            delivery = 'accepted';
          } catch (error) {
            if (rt.signal.aborted) return;
            if (error instanceof DeliveryRejected) delivery = 'rejected';
            else if (cp.attempt < 2) {
              diagnostic('watch.send.retry', { ref, attempt: cp.attempt + 1 });
              return rt.sleepUntil(rt.now() + 60_000, { ...cp, attempt: cp.attempt + 1 }, ctx);
            }
          }
        }
        if (rt.signal.aborted) return;
        diagnostic('watch.send.' + delivery, { ref });
        // A result that is still ambiguous past the retry window is never resent blindly.
        return rt.sleepUntil(rt.now() + task.input.minutes * 60_000, {
          phase: 'check', checkedAt: cp.checkedAt, seen: cp.seen, failures: 0, delivery,
        }, ctx);
      },
    },
    abort: (_task, rt, ctx) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
}
