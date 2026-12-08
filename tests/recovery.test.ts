import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('Pi persists sleeping task across processes and delivers exactly one demo recap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-ideas-'));
  try {
    const run = (mode: string) => {
      const p = spawnSync(process.execPath, ['tests/fixture.ts', mode], {
        env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8', timeout: 15_000,
      });
      assert.equal(p.status, 0, p.stderr + p.stdout);
      return p.stdout;
    };
    const seeded = run('demo-seed');
    assert.match(seeded, /还没有保存任何偏好/);
    assert.match(seeded, /已忘掉：日报\/语言/);
    assert.match(seeded, /日报\/格式 = 每组至多三条/);
    assert.match(seeded, /称呼 = 小王/);
    assert.equal(seeded.match(/第一轮：先用 SQLite/g)?.length, 1, seeded);
    assert.match(seeded, /这次没能生成回答/);
    const id = seeded.match(/DEMO SLEEPING (\S+)/)?.[1];
    assert.ok(id, seeded);
    const resumed = run('demo-run');
    assert.match(resumed, /追问：跨机器再考虑 PostgreSQL/);
    assert.ok(resumed.includes('DEMO COMPLETED ' + id), resumed);
    assert.equal(resumed.match(/DEMO SEND/g)?.length, 1, resumed);
    assert.match(resumed, /做一个只在飞书里收灵感的机器人/);
    assert.match(resumed, /把灵感按主题整理，不编造细节/);
    assert.match(resumed, /该用哪种数据库/);
    assert.doesNotMatch(resumed, /重复的问答事件|重复事件|今天的灵感|其他用户|按主题分组|记住|忘掉|英文|小王|未经授权/);
    assert.match(resumed, /"scope":"ideas.digest","key":"格式","value":"每组至多三条"/);
    assert.doesNotMatch(run('demo-run'), /DEMO SEND|追问：跨机器/);
    console.log(seeded.trim(), '\n' + resumed.trim());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
