import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineDoc, defineExtension, Harness, type TaskId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { join } from 'node:path';
import { nextMorning } from '../features/recap/time.ts';
import type { webWatchTask } from '../features/tasks/web-watch.ts';
import type { oneShotTasks } from '../features/tasks/one-shot.ts';
import type { releaseTask } from '../features/tasks/release.ts';
import type { dailyTask } from '../features/recap/task.ts';

const Schedule = defineDoc<{ id?: TaskId }>({
  kind: 'ideas.schedule', version: 1, scope: 'conversation',
  history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => false,
});

export async function openRuntime(dir: string, Daily: ReturnType<typeof dailyTask>, demo: boolean, reuseTerminal = false, Release?: ReturnType<typeof releaseTask>, oneShot?: ReturnType<typeof oneShotTasks>, webWatch?: ReturnType<typeof webWatchTask>) {
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'idea-digest', tasks: [Daily] }));
  if (Release) registry.install(defineExtension({ name: 'kimibot-release-watches', tasks: [Release] }));
  if (oneShot) registry.install(defineExtension({ name: 'kimibot-one-shot-tasks', tasks: [oneShot.reminder, oneShot.event] }));
  if (webWatch) registry.install(defineExtension({ name: 'kimibot-plan-runtime', tasks: [webWatch] }));
  const pi = await Harness.open(await openNodeSqliteStorage(join(dir, 'pi.sqlite')), { models: createModels(), registry }, ctx);
  const root = await pi.root(ctx);
  const current = (await pi.snapshot(Schedule, root.id, ctx))?.id;
  const live = current ? await pi.getTask(current, ctx) : undefined;
  const id = current && live && (live.state.status !== 'terminal' || reuseTerminal) ? current :
    await root.commit(async tx => {
      const doc = await tx.doc(Schedule, root.id);
      const taskId = await tx.createTask(Daily, {
        at: demo ? Date.now() + 2_000 : nextMorning(Date.now()), demo,
      }, { ownership: { kind: 'conversation' }, background: true });
      doc.id = taskId;
      return taskId;
    }, ctx);
  return { pi, id, root };
}
