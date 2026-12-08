import { defineDoc } from '@earendil-works/pi-durable';
import { publicPage, validRepository } from '../../adapters/mcp.ts';
import { validPreferenceKey } from '../memory/service.ts';

export type GithubMonitorSpec = { type: 'monitor'; name: string; source: 'github'; target: string; interval_seconds: number; condition: 'new_release'; notify: 'feishu'; tag_prefix?: string };
export type WebMonitorSpec = { type: 'monitor'; name: string; source: 'firecrawl'; target: string; interval_seconds: number; condition: 'new_matching_entries'; notify: 'feishu'; keyword: string; preference_key?: string };
export type MonitorSpec = GithubMonitorSpec | WebMonitorSpec;
export type ReminderSpec = { type: 'reminder'; name: string; at: number; text: string; notify: 'feishu' };
export type EventSpec = { type: 'event_wait'; name: string; event_key: string; text: string; notify: 'feishu' };
export type TaskSpec = MonitorSpec | ReminderSpec | EventSpec;

export const MonitorSettings = defineDoc<{ seconds?: number; prefix?: string }>({
  kind: 'kimibot.monitor-settings', version: 1, scope: 'task', initial: () => ({}), checkpointWhen: () => false,
});

export class TaskValidationError extends Error {}

export const taskID = /^[a-f0-9]{10}$/u;
export const eventKey = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u;
export function interval(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 300 && value <= 86_400;
}
export function tagPrefix(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._/+~-]{0,60}$/u.test(value);
}
export function cleanText(value: unknown, max: number) {
  if (typeof value !== 'string') throw new TaskValidationError('需要文字。');
  const text = value.trim();
  if (!text || text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    throw new TaskValidationError('文字为空、太长或含控制字符。');
  }
  return text;
}
export function displayTime(ms: number) {
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' 北京时间';
}

function reminderAt(value: unknown, now: number) {
  // Require an absolute, timezone-aware ISO date. Validate calendar dates before Date.parse normalizes them.
  const m = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!m) throw new TaskValidationError('提醒时间须包含时区，例如 2026-12-09T08:00:00+08:00。');
  const wall = m[1] + 'T' + m[2] + ':' + (m[3] ?? '00');
  const calendar = new Date(wall + 'Z');
  const ms = Date.parse(wall + m[4]);
  if (!Number.isFinite(ms) || !Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 19) !== wall ||
      ms <= now || ms - now > 366 * 86_400_000) throw new TaskValidationError('请选择一年内有效的未来提醒时间。');
  return ms;
}

export function parseSpec(raw: Record<string, unknown>, now = Date.now()): TaskSpec {
  if (raw.notify !== undefined && raw.notify !== 'feishu') throw new TaskValidationError('目前只支持飞书私聊通知。');
  const name = cleanText(raw.name, 80);
  if (raw.type === 'monitor') {
    if (raw.source === 'firecrawl') {
      if (raw.condition !== 'new_matching_entries' || !interval(raw.interval_seconds))
        throw new TaskValidationError('网页监控只支持匹配关键词的新增条目，间隔须为 300 至 86400 秒。');
      let target: string;
      try { target = publicPage(String(raw.target ?? '')); }
      catch { throw new TaskValidationError('请选择不含凭证的公开 HTTPS 页面。'); }
      const keyword = cleanText(raw.keyword, 40);
      if (/[\r\n]/u.test(keyword)) throw new TaskValidationError('关键词只能是一行。');
      if (raw.preference_key !== undefined && !validPreferenceKey(raw.preference_key))
        throw new TaskValidationError('只可绑定一个明确保存的全局偏好键。');
      return { type: 'monitor', name, source: 'firecrawl', target, interval_seconds: raw.interval_seconds,
        condition: 'new_matching_entries', notify: 'feishu', keyword,
        ...(typeof raw.preference_key === 'string' ? { preference_key: raw.preference_key } : {}) };
    }
    if (raw.source !== 'github' || raw.condition !== 'new_release' ||
        typeof raw.target !== 'string' || !validRepository(raw.target.trim())) {
      throw new TaskValidationError('监控支持公开 GitHub 仓库的正式 Release（source=github、condition=new_release）。');
    }
    if (!interval(raw.interval_seconds)) throw new TaskValidationError('检查间隔须为 300 至 86400 秒的整数。');
    if (raw.tag_prefix !== undefined && !tagPrefix(raw.tag_prefix)) throw new TaskValidationError('版本前缀含不支持的字符。');
    return { type: 'monitor', name, source: 'github', target: raw.target.trim().toLowerCase(),
      interval_seconds: raw.interval_seconds, condition: 'new_release', notify: 'feishu',
      ...(raw.tag_prefix ? { tag_prefix: raw.tag_prefix as string } : {}) };
  }
  if (raw.type === 'reminder') return {
    type: 'reminder', name, at: reminderAt(raw.at, now), text: cleanText(raw.text, 600), notify: 'feishu',
  };
  if (raw.type === 'event_wait') {
    if (typeof raw.event_key !== 'string' || !eventKey.test(raw.event_key)) throw new TaskValidationError('事件名须由 1 至 64 个字母、数字或 ._:- 组成。');
    return { type: 'event_wait', name, event_key: raw.event_key, text: cleanText(raw.text, 600), notify: 'feishu' };
  }
  throw new TaskValidationError('任务类型必须是 monitor、reminder 或 event_wait。');
}

/** The task trial cannot be redirected by model-generated tool arguments. */
export function suppliedWebScope(question: string, spec: WebMonitorSpec) {
  if (!question.includes(spec.keyword) || (spec.preference_key && !question.includes(spec.preference_key))) return false;
  return (question.match(/https:\/\/[^\s<>"'，。！？；、）】）》]+/gu) ?? []).some(candidate => {
    try { return publicPage(candidate.replace(/[),.]+$/u, '')) === spec.target; } catch { return false; }
  });
}
