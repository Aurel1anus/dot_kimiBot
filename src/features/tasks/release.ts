import { createHash } from 'node:crypto';
import { defineTask, type TaskRuntime } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import { DeliveryRejected } from '../../channels/delivery.ts';
import { diagnostic } from '../../runtime/diagnostics.ts';
import { MonitorSettings } from './spec.ts';

export type Release = { tag: string; url: string; notes?: string };
export type ReleaseLookup = (repo: string, signal?: AbortSignal) => Promise<Release>;
export type ReleaseSpec = { repo: string; minutes: number; notificationScope: string; tagPrefix?: string };
type Stats = { seen: string[]; checkedAt?: number; failures: number; delivery?: 'accepted' | 'unknown' | 'rejected' };
type Check = { phase: 'check' } & Stats;
type Idle = { phase: 'idle'; anchor: number } & Stats;
type Analyze = { phase: 'analyze'; release: Release; checkedAt: number; seen: string[] };
type Send = { phase: 'send'; seen: string[]; checkedAt: number; release: Release; startedAt: number; attempt: number; body?: string };
type Checkpoint = Check | Idle | Analyze | Send;
type Runtime = TaskRuntime<ReleaseSpec, Checkpoint, null, object>;

function idle(raw: Stats, at: number, input: ReleaseSpec, rt: Runtime, ctx: Context) {
  return rt.commit(async tx => {
    const cfg = await tx.doc(MonitorSettings, rt.taskId);
    return { status: 'sleeping', until: at + (cfg.seconds ?? input.minutes * 60) * 1_000,
      checkpoint: {
        phase: 'idle', anchor: at, seen: raw.seen, failures: raw.failures,
        ...(raw.checkedAt === undefined ? {} : { checkedAt: raw.checkedAt }),
        ...(raw.delivery === undefined ? {} : { delivery: raw.delivery }),
      } };
  }, ctx);
}

const safe = (s: string, max: number) => s.replace(/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max);
type AnalyzeRelease = (repo: string, release: Release, signal: AbortSignal) => Promise<string>;
export function releaseTask(lookup: ReleaseLookup | undefined, send: (body: string, key: string) => Promise<void>, analyze?: AnalyzeRelease) {
  return defineTask<ReleaseSpec, Checkpoint, null>({
    // Keep the existing task identity and checkpoint shapes readable across upgrades.
    name: 'kimibot.release-watch', version: 1,
    initial: () => ({ phase: 'check', seen: [], failures: 0 }),
    phases: {
      idle: async (task, rt, ctx) => {
        const cp = task.state.checkpoint as Idle;
        await rt.commit(async tx => {
          const cfg = await tx.doc(MonitorSettings, rt.taskId);
          const until = cp.anchor + (cfg.seconds ?? task.input.minutes * 60) * 1_000;
          if (until <= rt.now()) return { status: 'running', checkpoint: { ...cp, phase: 'check' } };
          return { status: 'sleeping', until, checkpoint: cp };
        }, ctx);
      },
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
          return idle({ ...prev, failures }, rt.now(), task.input, rt, ctx);
        }
        if (rt.signal.aborted) return;
        const now = rt.now();
        const cfg = await rt.snapshot(MonitorSettings, rt.taskId, ctx);
        const prefix = cfg?.prefix ?? task.input.tagPrefix ?? '';
        const alreadySeen = prev.seen.includes(release.tag);
        const seen = alreadySeen ? prev.seen : [...prev.seen.slice(-19), release.tag];
        if (!prev.seen.length || alreadySeen || (prefix && !release.tag.startsWith(prefix))) {
          diagnostic(!prev.seen.length ? 'watch.baseline' : alreadySeen ? 'watch.unchanged' : 'watch.filtered', { ref });
          return idle({ ...prev, checkedAt: now, failures: 0, seen }, now, task.input, rt, ctx);
        }
        // Persist observation before querying the model or performing any delivery.
        await rt.commit(() => ({ status: 'running', checkpoint: {
          phase: 'analyze', release, seen, checkedAt: now,
        } }), ctx);
      },
      analyze: async (task, rt, ctx) => {
        const cp = task.state.checkpoint as Analyze;
        const title = task.input.repo + ' 发布了新版本 ' + cp.release.tag;
        const notes = cp.release.notes ? safe(cp.release.notes, 12_000) : '';
        let detail = notes ? '发布说明摘录：\n' + notes.slice(0, 420) : '维护者未提供发布说明。';
        if (notes && analyze) {
          try {
            const summary = safe(await analyze(task.input.repo, { ...cp.release, notes }, rt.signal), 700);
            if (summary) detail = summary;
          } catch {
            if (!rt.signal.aborted) diagnostic('watch.analysis.fallback', { ref: task.input.notificationScope });
          }
        }
        if (rt.signal.aborted) return;
        const body = title + '\n' + detail + '\n' + cp.release.url;
        await rt.commit(() => ({ status: 'running', checkpoint: {
          ...cp, phase: 'send', release: { tag: cp.release.tag, url: cp.release.url }, body, startedAt: rt.now(), attempt: 0,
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
            await send(cp.body ?? task.input.repo + ' 发布了新版本 ' + cp.release.tag + '\n' + cp.release.url, key);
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
        return idle({ checkedAt: cp.checkedAt, seen: cp.seen, failures: 0, delivery },
          rt.now(), task.input, rt, ctx);
      },
    },
    abort: (_task, rt, ctx) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
}
