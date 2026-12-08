import { createHash, randomBytes } from 'node:crypto';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { defineDoc, type Conversation, type Harness, type TaskId } from '@earendil-works/pi-durable';
import { validRepository } from '../../adapters/mcp.ts';
import type { releaseTask } from './release.ts';

type Draft = { repo: string; minutes: number; expiresAt: number; taskId?: TaskId };
const Watches = defineDoc<{ entries: Record<string, Draft> }>({
  kind: 'kimibot.release-watches', version: 1, scope: 'conversation',
  history: 'latest', fork: 'initial', initial: () => ({ entries: {} }), checkpointWhen: () => false,
});
export function releaseWatches(pi: Harness, root: Conversation, task: ReturnType<typeof releaseTask>, owner: string, enabled: boolean) {
  return {
    async propose(repo: string, minutes = 30) {
      if (!enabled) return '未启用 GitHub MCP，不能创建监控。';
      if (!validRepository(repo) || !Number.isInteger(minutes) || minutes < 5 || minutes > 1_440) {
        return '请提供公开 GitHub 仓库 owner/repo，查询间隔为 5 至 1440 分钟。';
      }
      repo = repo.toLowerCase();
      return root.commit(async tx => {
        const doc = await tx.doc(Watches, root.id);
        const now = Date.now();
        for (const [key, item] of Object.entries(doc.entries)) {
          if (!item.taskId && item.expiresAt <= now) delete doc.entries[key];
        }
        const existing = Object.entries(doc.entries).find(([, item]) => item.repo === repo && item.minutes === minutes);
        if (existing?.[1].taskId) return '相同监控已创建：' + existing[0] + '。';
        if (!existing && Object.keys(doc.entries).length >= 10) return '最多保留 10 项任务或草稿，请先取消不用的任务。';
        let id = existing?.[0];
        if (!id) {
          do { id = randomBytes(5).toString('hex'); } while (id in doc.entries);
          doc.entries[id] = { repo, minutes, expiresAt: now + 10 * 60_000 };
        }
        return '尚未创建。拟每 ' + minutes + ' 分钟检查公开仓库 ' + repo + ' 的正式 Release，只通知新版本。请单独发送「确认任务 ' + id + '」，草稿 10 分钟内有效。';
      }, ctx);
    },
    async confirm(id: string) {
      if (!enabled) return 'GitHub MCP 未启用；未创建任务。';
      return root.commit(async tx => {
        const doc = await tx.doc(Watches, root.id);
        const item = doc.entries[id];
        if (!item) return '没有找到这项任务草稿。';
        if (item.taskId) return '任务 ' + id + ' 已经创建，无需重复确认。';
        if (item.expiresAt <= Date.now()) return '任务草稿已过期，请重新发起。';
        const notificationScope = createHash('sha256').update(owner + ':' + id).digest('hex').slice(0, 32);
        const taskId = await tx.createTask(task, { repo: item.repo, minutes: item.minutes, notificationScope },
          { ownership: { kind: 'conversation' }, background: true });
        item.taskId = taskId;
        return '已创建任务 ' + id + '：每 ' + item.minutes + ' 分钟检查 ' + item.repo + '，首次只建立基线，有新版本才通知。';
      }, ctx);
    },
    async list() {
      const entries = Object.entries((await pi.snapshot(Watches, root.id, ctx))?.entries ?? {})
        .filter(([, item]) => item.taskId || item.expiresAt > Date.now());
      if (!entries.length) return '没有任务或待确认草稿。';
      return (await Promise.all(entries.map(async ([id, item]) => {
        const title = id + ' · ' + item.repo + ' · 每 ' + item.minutes + ' 分钟';
        if (!item.taskId) return title + ' · 待确认，发「确认任务 ' + id + '」';
        const record = await pi.getTask(item.taskId, ctx);
        const checkpoint = record?.state.checkpoint as { failures?: number; checkedAt?: number; delivery?: string } | undefined;
        const health = checkpoint?.failures ? ' · 连续检查失败 ' + checkpoint.failures + ' 次' : '';
        const time = checkpoint?.checkedAt ? ' · 最近成功 ' + new Date(checkpoint.checkedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' 北京时间' : '';
        const delivery = checkpoint?.delivery === 'unknown' || checkpoint?.delivery === 'rejected' ? ' · 上次通知未确认' : '';
        const state = !record || record.state.status === 'terminal' ? '已停止' : !enabled ? 'GitHub MCP 未启用' : '已启用';
        return title + ' · ' + state + health + time + delivery;
      }))).join('\n');
    },
    async cancel(id: string) {
      const item = (await pi.snapshot(Watches, root.id, ctx))?.entries[id];
      if (!item) return '这项任务不存在或已经取消。';
      if (item.taskId && await pi.getTask(item.taskId, ctx)) {
        await pi.abortTask(item.taskId, ctx);
        await pi.waitForTask(item.taskId, ctx);
      }
      await root.commit(async tx => {
        const doc = await tx.doc(Watches, root.id);
        // Do not silently remove a task confirmed concurrently with cancellation of a draft.
        if (doc.entries[id]?.taskId !== item.taskId) return;
        delete doc.entries[id];
      }, ctx);
      const remains = (await pi.snapshot(Watches, root.id, ctx))?.entries[id];
      return remains ? '任务刚被确认，请再发送一次取消。' : '已取消任务 ' + id + '。';
    },
  };
}
