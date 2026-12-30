import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Metadata/documentation consistency: package, lockfile, version module and
// README top must agree, so stale claims fail CI instead of drifting.
const root = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, root), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const versionTs = read('src/version.ts');
const snapshotTs = read('src/simulation/snapshot.ts');
const typesTs = read('src/simulation/types.ts');
const readme = read('README.md');

test('package, lockfile and APP_VERSION agree', () => {
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.match(versionTs, new RegExp("APP_VERSION = '" + pkg.version.replace(/\./g, '\\.') + "'"));
});

test('README grid and snapshot claims match owning modules', () => {
  const snap = snapshotTs.match(/SNAPSHOT_VERSION = (\d+)/)[1];
  assert.match(typesTs, /GRID_W = WORLD_W \* CELLS_PER_UNIT; \/\/ 640/);
  assert.match(typesTs, /GRID_H = WORLD_H \* CELLS_PER_UNIT; \/\/ 680/);
  assert.ok(readme.includes('640 × 680 cell'), 'README states 640x680 grid');
  assert.ok(!readme.includes('320 × 340 cell'), 'no stale 320x340 cell claim');
  assert.ok(readme.includes('format **v' + snap + '**'), 'README snapshot format matches SNAPSHOT_VERSION');
  assert.ok(!readme.includes('~2.6 MB'), 'no stale snapshot size claim');
});
