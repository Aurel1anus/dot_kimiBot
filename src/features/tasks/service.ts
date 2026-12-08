import { createHash, randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { defineDoc, type Conversation, type Harness, type TaskId, type Tx } from '@earendil-works/pi-durable';
import type { releaseTask } from './release.ts';
import { TaskEvent, type oneShotTasks } from './one-shot.ts';
import { cleanText, displayTime, interval, MonitorSettings, parseSpec, tagPrefix, taskID, TaskValidationError, type TaskSpec } from './spec.ts';

type Legacy = { repo: string; minutes: number; expiresAt: number; taskId?: TaskId };
type Saved = { spec: TaskSpec; taskId: TaskId; createdAt: number; updatedAt?: number; createKey?: string };
type Entry = Legacy | Saved;
const TaskCatalog = defineDoc<{ entries: Record<string, Entry> }>({
  kind: 'kimibot.release-watches', version: 1, scope: 'conversation',
  history: 'latest', fork: 'initial', initial: () => ({ entries: {} }), checkpointWhen: () => false,
});
const options = { ownership: { kind: 'conversation' }, background: true } as const;
const find = (entries: Record<string, Entry> | undefined, id: string) =>
  taskID.test(id) && entries && Object.hasOwn(entries, id) ? entries[id] : undefined;
const legacy = (entry: Entry): entry is Legacy => !('spec' in entry);
const specOf = (entry: Entry): TaskSpec => legacy(entry) ? {
  type: 'monitor', name: entry.repo + ' Release 监控', source: 'github', target: entry.repo,
  interval_seconds: entry.minutes * 60, condition: 'new_release', notify: 'feishu',
} : { ...entry.spec };
const description = (spec: TaskSpec) => spec.type === 'monitor'
  ? spec.target + ' · 每 ' + (spec.interval_seconds % 60 ? spec.interval_seconds + ' 秒' : spec.interval_seconds / 60 + ' 分钟') +
    (spec.tag_prefix ? ' · 版本前缀 ' + spec.tag_prefix : '')
  : spec.type === 'reminder' ? displayTime(spec.at) : '等待事件 ' + spec.event_key;
const readState = (record: Awaited<ReturnType<Harness['getTask']>>) => record?.state.status;
const deliveryLabel: Record<string, string> = { accepted: '已提交飞书', unknown: '发送结果未确认', rejected: '飞书拒绝', expired: '已过期' };

export function taskService(pi: Harness, root: Conversation, release: ReturnType<typeof releaseTask>,
  oneShot: ReturnType<typeof oneShotTasks>, owner: string, githubEnabled: boolean) {
  const snapshot = async () => (await pi.snapshot(TaskCatalog, root.id, ctx))?.entries ?? {};
  const scope = (id: string) => createHash('sha256').update(owner + ':' + id).digest('hex').slice(0, 32);
  const makeId = (entries: object) => {
    let id: string;
    do { id = randomBytes(5).toString('hex'); } while (Object.hasOwn(entries, id));
    return id;
  };
  const admission = async (tx: Tx, entries: Record<string, Entry>) => {
    for (const [id, v] of Object.entries(entries)) {
      if (legacy(v) && !v.taskId && v.expiresAt <= Date.now()) delete entries[id];
    }
    const items = await Promise.all(Object.entries(entries).map(async ([id, v]) =>
      ({ id, v, record: v.taskId ? await tx.task(v.taskId) : undefined })));
    const live = items.filter(({ v, record }) => !v.taskId || (record && readState(record) !== 'terminal'));
    const inactive = items.filter(x => x.v.taskId && (!x.record || readState(x.record) === 'terminal'));
    for (const old of inactive.slice(0, Math.max(0, inactive.length - 89))) delete entries[old.id];
    return live;
  };
  function spawn(tx: Tx, id: string, spec: TaskSpec): Promise<TaskId> {
    const notificationScope = scope(id);
    if (spec.type === 'monitor') return tx.createTask(release, {
      repo: spec.target, minutes: spec.interval_seconds / 60, notificationScope,
      ...(spec.tag_prefix ? { tagPrefix: spec.tag_prefix } : {}),
    }, options);
    if (spec.type === 'reminder') return tx.createTask(oneShot.reminder, { at: spec.at, text: spec.text, notificationScope }, options);
    return tx.createTask(oneShot.event, { key: spec.event_key, text: spec.text, notificationScope }, options);
  }
  async function report(id: string, entry: Entry, detail = false) {
    const spec = specOf(entry);
    const label = id + ' · ' + (legacy(entry) ? '' : spec.name + ' · ') + description(spec);
    if (!entry.taskId) return label + ' · 待确认，发「确认任务 ' + id + '」';
    const record = await pi.getTask(entry.taskId, ctx);
    const s = record?.state;
    const cp = s?.checkpoint as { phase?: string; failures?: number; checkedAt?: number; delivery?: string; seen?: string[] } | undefined;
    const outcome = s?.status === 'terminal' ? s.outcome : undefined;
    const result = outcome?.status === 'completed' && outcome.result && typeof outcome.result === 'object'
      ? outcome.result as { delivery?: string } : undefined;
    const health = cp?.failures ? ' · 连续检查失败 ' + cp.failures + ' 次' : '';
    const last = cp?.checkedAt ? ' · 最近成功 ' + displayTime(cp.checkedAt) : '';
    const delivery = result?.delivery ?? cp?.delivery;
    const status = !s ? '记录不可用' : outcome ? (outcome.status === 'aborted' ? '已取消' : outcome.status === 'completed' ? '已完成' : '已停止')
      : spec.type === 'monitor' && !githubEnabled ? 'GitHub MCP 未启用'
        : s.status === 'sleeping' || s.status === 'waiting' ? (spec.type === 'event_wait' ? '等待事件' : '休眠中') : '运行中';
    return label + ' · ' + status + health + last +
      (delivery && deliveryLabel[delivery] ? ' · ' + deliveryLabel[delivery] : '') +
      (detail && s?.status === 'sleeping' && s.until !== undefined ? '\n下次唤醒：' + displayTime(s.until) : '') +
      (detail && cp?.seen?.length ? '\n最近观察版本：' + cp.seen.at(-1) : '') +
      (detail && spec.type !== 'monitor' ? '\n通知正文：' + spec.text : '') +
      (detail && spec.type === 'event_wait' && !outcome ? '\n可在飞书发「任务事件 ' + id + ' ' + spec.event_key + '」触发。' : '');
  }
  return {
    async create(raw: Record<string, unknown>, createKey: string) {
      return root.commit(async tx => {
        const doc = await tx.doc(TaskCatalog, root.id);
        const byRequest = Object.entries(doc.entries).find(([, entry]) => !legacy(entry) && entry.createKey === createKey);
        if (byRequest) return '这次请求已经创建过任务 ' + byRequest[0] + '。';
        const spec = parseSpec(raw);
        if (spec.type === 'monitor' && !githubEnabled) return '未启用 GitHub MCP，不能创建监控。';
        const live = await admission(tx, doc.entries);
        const duplicate = live.find(({ v }) => {
          if (!v.taskId) return false;
          const old = specOf(v);
          return spec.type === 'monitor' && old.type === 'monitor'
            ? old.target === spec.target && (old.tag_prefix ?? '') === (spec.tag_prefix ?? '') && old.interval_seconds === spec.interval_seconds
            : spec.type === 'reminder' && old.type === 'reminder'
              ? old.at === spec.at && old.text === spec.text
              : spec.type === 'event_wait' && old.type === 'event_wait' && old.event_key === spec.event_key && old.text === spec.text;
        });
        if (duplicate) return '已有相同任务 ' + duplicate.id + '：' + description(specOf(duplicate.v)) + '。';
        if (live.length >= 10) return '最多保留 10 个活跃任务或待确认草稿，请先取消不用的任务。';
        const id = makeId(doc.entries);
        const taskId = await spawn(tx, id, spec);
        doc.entries[id] = { spec, taskId, createdAt: Date.now(), createKey };
        return '已创建任务 ' + id + '：' + spec.name + ' · ' + description(spec) +
          (spec.type === 'monitor' ? '。首次只建立基线，有新版本才通知。' : '。');
      }, ctx);
    },
    async confirm(id: string) {
      return root.commit(async tx => {
        const doc = await tx.doc(TaskCatalog, root.id);
        const item = find(doc.entries, id);
        if (!item) return '没有找到这项任务草稿。';
        if (item.taskId) return '任务 ' + id + ' 已经创建，无需重复确认。';
        if (!legacy(item) || item.expiresAt <= Date.now()) return '任务草稿已过期，请重新发起。';
        if (!githubEnabled) return 'GitHub MCP 未启用；未创建任务。';
        const spec = specOf(item);
        const taskId = await spawn(tx, id, spec);
        doc.entries[id] = { spec, taskId, createdAt: Date.now() };
        return '已创建任务 ' + id + '：' + description(spec) + '，首次只建立基线，有新版本才通知。';
      }, ctx);
    },
    async list(includeHistory = false) {
      const entries = (await Promise.all(Object.entries(await snapshot()).reverse().map(async ([id, item]) => {
        if (!item.taskId) return legacy(item) && item.expiresAt > Date.now() ? [id, item] as const : undefined;
        if (includeHistory) return [id, item] as const;
        const record = await pi.getTask(item.taskId, ctx);
        return record && readState(record) !== 'terminal' ? [id, item] as const : undefined;
      }))).filter(x => x !== undefined).slice(0, includeHistory ? 30 : 10);
      return entries.length ? (await Promise.all(entries.map(([id, item]) => report(id, item)))).join('\n') : '没有任务或待确认草稿。';
    },
    async get(id: string) {
      const item = find(await snapshot(), id);
      return item && (item.taskId || (legacy(item) && item.expiresAt > Date.now()))
        ? report(id, item, true) : '没有找到该任务。';
    },
    async update(id: string, patch: Record<string, unknown>) {
      return root.commit(async tx => {
        const doc = await tx.doc(TaskCatalog, root.id);
        const item = find(doc.entries, id);
        if (!item?.taskId) return '没有找到可修改的已创建任务。';
        const record = await tx.task(item.taskId);
        if (!record || record.state.status === 'terminal' || record.abortRequested) return '任务已结束或正在取消。';
        const spec = specOf(item);
        if (patch.name === undefined && patch.interval_seconds === undefined && patch.tag_prefix === undefined) return '没有提供要修改的字段。';
        if (patch.name !== undefined) spec.name = cleanText(patch.name, 80);
        if (patch.interval_seconds !== undefined || patch.tag_prefix !== undefined) {
          if (spec.type !== 'monitor') return '只有监控任务有检查间隔或版本过滤条件。';
          const cfg = await tx.doc(MonitorSettings, item.taskId);
          if (patch.interval_seconds !== undefined) {
            if (!interval(patch.interval_seconds)) throw new TaskValidationError('检查间隔须为 300 至 86400 秒的整数。');
            spec.interval_seconds = patch.interval_seconds;
          }
          if (patch.tag_prefix !== undefined) {
            if (!tagPrefix(patch.tag_prefix)) throw new TaskValidationError('版本前缀含不支持的字符。');
            if (patch.tag_prefix) spec.tag_prefix = patch.tag_prefix;
            else delete spec.tag_prefix;
          }
          cfg.seconds = spec.interval_seconds;
          cfg.prefix = spec.tag_prefix ?? '';
        }
        doc.entries[id] = { spec, taskId: item.taskId, createdAt: legacy(item) ? Date.now() : item.createdAt,
          updatedAt: Date.now(), ...(!legacy(item) && item.createKey ? { createKey: item.createKey } : {}) };
        return '已更新任务 ' + id + '：' + spec.name + ' · ' + description(spec) + '。' +
          (spec.type === 'monitor' && patch.interval_seconds !== undefined && record.state.status === 'sleeping' ? '本轮已安排的唤醒不提前，下次唤醒按新间隔计算。' : '');
      }, ctx);
    },
    async cancel(id: string) {
      const item = find(await snapshot(), id);
      if (!item) return '这项任务不存在或已经取消。';
      if (item.taskId) {
        const record = await pi.getTask(item.taskId, ctx);
        if (!record || record.state.status === 'terminal') return '任务已结束，不会再执行。';
        await pi.abortTask(item.taskId, ctx);
        const result = await pi.waitForTask(item.taskId, ctx);
        return result.state.outcome.status === 'aborted'
          ? '已取消任务 ' + id + '。' : '任务已结束。已发出的通知不会撤回。';
      }
      const cancelled = await root.commit(async tx => {
        const doc = await tx.doc(TaskCatalog, root.id);
        if (find(doc.entries, id)?.taskId) return false;
        delete doc.entries[id];
        return true;
      }, ctx);
      return cancelled ? '已取消任务草稿 ' + id + '。' : '任务刚被确认，请再发送一次取消。';
    },
    async signal(id: string, key: string) {
      const item = find(await snapshot(), id);
      if (!item?.taskId || legacy(item) || item.spec.type !== 'event_wait' || item.spec.event_key !== key) {
        return '没有找到匹配的事件等待任务。';
      }
      const status = await pi.signal(item.taskId, TaskEvent, key, true, ctx);
      return status === 'delivered' ? '已记录事件 ' + key + '。任务会继续执行。'
        : status === 'duplicate' ? '这个事件已记录，不会重复通知。' : '任务已结束或不可用。';
    },
  };
}
