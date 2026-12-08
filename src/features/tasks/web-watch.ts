import { createHash } from 'node:crypto';
import { defineTask, type TaskRuntime } from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import { DeliveryRejected } from '../../channels/delivery.ts';
import { diagnostic } from '../../runtime/diagnostics.ts';
import { interval, MonitorSettings } from './spec.ts';

export type WebWatchPlan = {
  owner: string;
  url: string;
  condition: 'new_matching_entries';
  keyword: string;
  preferenceKey?: string;
  intervalSeconds: number;
  notificationScope: string;
};

type Access = {
  readPage(signal?: AbortSignal): Promise<string>;
  readPreference(): string | undefined;
  notify(body: string, uuid: string): Promise<void>;
};

type AnalysisInput = { page: string; url: string; keyword: string };
type Options = {
  access(plan: WebWatchPlan): Access;
  analyze(input: AnalysisInput, signal: AbortSignal): Promise<string>;
};

type Delivery = 'accepted' | 'unknown' | 'rejected';
type State = { seen: string[]; failures: number; digest?: string; filter?: string; checkedAt?: number; delivery?: Delivery };
type Checkpoint = ({ phase: 'check' } & State)
  | ({ phase: 'idle'; anchor: number } & State)
  | ({ phase: 'send'; body: string; key: string; startedAt: number; attempt: number } & State);
type Runtime = TaskRuntime<WebWatchPlan, Checkpoint, null, object>;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const folded = (s: string) => s.normalize('NFKC').toLowerCase();
const maxSeen = 512;
const maxEntries = 32;

function safeKeyword(value: string | undefined) {
  const text = value?.trim();
  return text && text.length <= 80 && !/[\r\n]/u.test(text) && !controls.test(text) ? text : undefined;
}

export function webPageText(response: string) {
  // Hosted MCP may return plain Markdown or a JSON text block containing Markdown.
  if (typeof response !== 'string' || response.length > 24_000 || response.endsWith('（结果已截断）')) {
    throw Error('Incomplete page');
  }
  let markdown = response;
  if (response.trimStart().startsWith('{')) {
    const payload = JSON.parse(response);
    markdown = payload?.markdown ?? payload?.data?.markdown;
    if (typeof markdown !== 'string') throw Error('Not a Markdown page');
  }
  markdown = markdown.replaceAll('\r\n', '\n').split('\n').map(s => s.trimEnd()).join('\n').trim();
  if (!markdown || markdown.length > 12_000 || markdown.endsWith('（结果已截断）') || controls.test(markdown)) {
    throw Error('Incomplete page');
  }
  return markdown;
}

export function matchingEntries(page: string, keyword: string, value: string) {
  if (typeof value !== 'string' || value.length > 18_000) throw Error('Invalid extraction');
  const trimmed = value.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]+?)\r?\n```$/iu.exec(trimmed);
  const rows: unknown = JSON.parse(fenced?.[1] ?? trimmed);
  if (!Array.isArray(rows) || rows.length > maxEntries) throw Error('Invalid extraction');
  const entries = new Map<string, string>();
  for (const row of rows) {
    const { title, evidence } = row ?? {};
    if (typeof title !== 'string' || typeof evidence !== 'string' || title !== title.trim() ||
        !title || title.length > 140 || evidence.length > 500 || controls.test(title) || controls.test(evidence) ||
        /[\r\n]/u.test(title) || /[\r\n]/u.test(evidence) || /[<>{}]|https?:\/\//iu.test(title) ||
        !page.includes(evidence) || !evidence.includes(title)) throw Error('Unverified entry');
    // Ignore keywords occurring only in a hyperlink target, rather than visible evidence.
    const visible = evidence.replace(/\]\([^)]*\)/gu, ']');
    if (!visible.includes(title) || !folded(visible).includes(folded(keyword))) throw Error('Unverified entry');
    entries.set(sha(folded(title).replace(/\s+/gu, ' ')).slice(0, 32), title);
  }
  return entries;
}

function waiting(input: WebWatchPlan, state: State, rt: Runtime, ctx: Context) {
  const { seen, failures, digest, filter, checkedAt, delivery } = state;
  const checkpoint: Checkpoint = { phase: 'idle', anchor: rt.now(), seen, failures,
    ...(digest === undefined ? {} : { digest }),
    ...(filter === undefined ? {} : { filter }),
    ...(checkedAt === undefined ? {} : { checkedAt }),
    ...(delivery === undefined ? {} : { delivery }),
  };
  return rt.commit(async tx => {
    const settings = await tx.doc(MonitorSettings, rt.taskId);
    const seconds = interval(settings.seconds) ? settings.seconds : input.intervalSeconds;
    return { status: 'sleeping', until: checkpoint.anchor + seconds * 1000, checkpoint };
  }, ctx);
}

export function webWatchTask({ access, analyze }: Options) {
  return defineTask<WebWatchPlan, Checkpoint, null>({
    name: 'kimibot.web-watch', version: 1,
    initial: () => ({ phase: 'check', seen: [], failures: 0 }),
    phases: {
      idle: (task, rt, ctx) => {
        const previous = task.state.checkpoint;
        if (previous.phase !== 'idle') throw Error('Invalid web watcher checkpoint');
        return rt.commit(async tx => {
          const settings = await tx.doc(MonitorSettings, rt.taskId);
          const seconds = interval(settings.seconds) ? settings.seconds : task.input.intervalSeconds;
          const until = previous.anchor + seconds * 1000;
          return until > rt.now() ? { status: 'sleeping', until, checkpoint: previous }
            : { status: 'running', checkpoint: { ...previous, phase: 'check' } };
        }, ctx);
      },
      check: async (task, rt, ctx) => {
        const previous = task.state.checkpoint;
        const plan = task.input;
        const ref = plan.notificationScope;
        let state: State, fresh: string[];
        try {
          if (plan.condition !== 'new_matching_entries' || !interval(plan.intervalSeconds)) throw Error('Invalid plan');
          const scope = access(plan);
          const keyword = safeKeyword(scope.readPreference()) ?? safeKeyword(plan.keyword);
          if (!keyword) throw Error('Invalid filter');
          const page = webPageText(await scope.readPage(rt.signal));
          if (rt.signal.aborted) return;
          const filter = sha(folded(keyword));
          const digest = sha(page);
          const same = previous.filter === filter && previous.digest === digest;
          let seen = previous.seen;
          fresh = [];
          if (!same && folded(page).includes(folded(keyword))) {
            const entries = matchingEntries(page, keyword, await analyze({ page, url: plan.url, keyword }, rt.signal));
            const newEntries = [...entries].filter(([key]) => !previous.seen.includes(key));
            seen = [...previous.seen, ...newEntries.map(([key]) => key)];
            if (seen.length > maxSeen) throw Error('Seen history limit reached');
            // A newly authorized preference value gets a quiet baseline, not a burst of old jobs.
            if (previous.filter === filter) fresh = newEntries.map(([, title]) => title);
          }
          state = { ...previous, seen, failures: 0, digest, filter, checkedAt: rt.now() };
        } catch {
          if (rt.signal.aborted) return;
          const failures = previous.failures + 1;
          diagnostic('webwatch.check.failed', { ref, failures });
          return waiting(plan, { ...previous, failures }, rt, ctx);
        }
        if (rt.signal.aborted) return;
        if (!fresh.length) {
          diagnostic(previous.filter === state.filter ? 'webwatch.unchanged' : 'webwatch.baseline', { ref });
          return waiting(plan, state, rt, ctx);
        }
        const body = '网页监控：发现 ' + fresh.length + ' 条新匹配条目\n' +
          fresh.slice(0, 10).map(title => '• ' + title).join('\n') +
          (fresh.length > 10 ? '\n其余 ' + (fresh.length - 10) + ' 条见原网页。' : '') + '\n' + plan.url;
        const key = sha('webwatch:' + ref + ':' + state.filter + ':' + state.digest).slice(0, 40);
        await rt.commit(() => ({ status: 'running', checkpoint: {
          ...state, phase: 'send', body, key, startedAt: rt.now(), attempt: 0,
        } }), ctx);
      },
      send: async (task, rt, ctx) => {
        const cp = task.state.checkpoint;
        const ref = task.input.notificationScope;
        if (cp.phase !== 'send') throw Error('Invalid web watcher checkpoint');
        let delivery: Delivery = 'unknown';
        if (rt.now() - cp.startedAt < 55 * 60_000 && !rt.signal.aborted) {
          try {
            await access(task.input).notify(cp.body, cp.key);
            delivery = 'accepted';
          } catch (error) {
            if (rt.signal.aborted) return;
            if (error instanceof DeliveryRejected) delivery = 'rejected';
            else if (cp.attempt < 2) {
              diagnostic('webwatch.send.retry', { ref, attempt: cp.attempt + 1 });
              return rt.sleepUntil(rt.now() + 60_000, { ...cp, attempt: cp.attempt + 1 }, ctx);
            }
          }
        }
        if (rt.signal.aborted) return;
        diagnostic('webwatch.send.' + delivery, { ref });
        return waiting(task.input, { ...cp, delivery }, rt, ctx);
      },
    },
    abort: (_task, rt, ctx) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
}
