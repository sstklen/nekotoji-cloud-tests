import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const matrixFile = fileURLToPath(new URL('./matrix.mjs', import.meta.url));
const cases = [
  'beta-zh-Hant-1280-04-12-rain',
  'beta-zh-Hans-1280-07-17-snow',
  'beta-en-1280-04-23-rain',
  'beta-zh-Hant-1280-07-23-clear',
  'beta-zh-Hans-1280-04-08-cloudy',
  'beta-en-360-01-12-snow',
  'beta-ja-360-04-17-cloudy',
];
const bbq = cases.at(-1);
const wFailure = row => row.failures.includes('Holding W did not activate free walking');
const bbqFailure = row => row.replayDestination === 'bbq' && row.visits.length === 1 &&
  row.visits[0].id === 'bbq' && !row.visits[0].arrived &&
  row.failures.some(failure => failure.includes('Map destination disappeared:'));
const bbqUnavailable = row => row.replayDestination === 'bbq' &&
  row.failures.some(failure => failure.includes('Required map destination unavailable: bbq'));
const routeTimeout = row => row.visits.some(visit => !visit.arrived) &&
  row.failures.some(failure => failure.startsWith(
    'walk to three map destinations: page.waitForFunction: Timeout ' + row.arrivalTimeout + 'ms'));

function mapTransition(row) {
  const destination = row.visits.at(-1);
  if (!destination || destination.arrived || !row.failures.some(text => text.includes('Map destination disappeared:'))) return false;
  const leg = row.visits.length;
  const before = row.mapStates?.find(state => state.leg === leg && state.phase === 'before-click');
  const after = row.mapStates?.find(state => state.leg === leg && state.phase === 'failure');
  if (!before || !after || before.classes.includes('hasAtlas') || !after.classes.includes('hasAtlas')) return false;
  const label = destination.destination.replace(/へ行く$/, '');
  return before.controls.some(control => !control.id && control.visible && control.label === destination.destination) &&
    after.controls.some(control => !control.id && !control.visible && control.label === destination.destination) &&
    after.controls.some(control => control.id?.startsWith('place-') && control.visible && control.label?.startsWith(label + ' · '));
}

async function readRow(directory) {
  const names = (await readdir(directory)).filter(name => name.startsWith('rows-matrix-') && name.endsWith('.json'));
  if (names.length !== 1) throw Error('Expected exactly one replay row file in ' + directory);
  const file = join(directory, names[0]);
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (data.rows.length !== 1) throw Error('Expected exactly one replay row in ' + file);
  return { ...data.rows[0], file };
}

async function run(index) {
  const id = cases[index];
  if (!id || !Number.isInteger(index)) throw Error('Invalid replay index');
  const output = resolve('replay-out', id);
  await mkdir(output, { recursive: true });
  async function attempt(name, timeout) {
    const directory = join(output, name);
    const result = spawnSync(process.execPath, [matrixFile], {
      env: {
        ...process.env, TARGET: 'beta', FULL: '0', REPLAY_CASE: id, REPLAY_MAP: id === bbq ? '1' : '0',
        REPLAY_DESTINATION: id === bbq ? 'bbq' : '', WALK_TIMEOUT_MS: String(timeout), OUT_DIR: directory,
      },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error('Replay did not finish: ' + id + ' / ' + name);
    return readRow(directory);
  }
  const first = await attempt('attempt-1', 120000);
  if (id === bbq) {
    await attempt('attempt-2', 120000);
    await attempt('attempt-3', 120000);
  } else if (first.failures.length) {
    await attempt('attempt-2', 240000);
  }
}

function markdownLink(root, target, label) {
  return '[' + label + '](' + relative(root, target).split('/').map(encodeURIComponent).join('/') + ')';
}

async function report(root, output) {
  await mkdir(output, { recursive: true });
  const casesResults = [];
  const findings = [];
  for (const [index, id] of cases.entries()) {
    const directory = join(root, 'replay-' + index, id);
    const attempts = (await readdir(directory)).filter(name => /^attempt-[123]$/.test(name)).sort();
    const rows = await Promise.all(attempts.map(name => readRow(join(directory, name))));
    const expected = id === bbq ? 3 : rows[0]?.failures.length ? 2 : 1;
    if (rows.length !== expected || rows.some((row, i) =>
      row.id !== id || row.arrivalTimeout !== (id !== bbq && i === 1 ? 240000 : 120000) ||
      (row.replayDestination || null) !== (id === bbq ? 'bbq' : null))) {
      throw Error('Incomplete or inconsistent replay: ' + id);
    }

    const tests = id === bbq
      ? [{ title: 'BBQ 地點消失', original: '上一輪 GitHub 曾在選到日歸 BBQ 區後失去該地點', matches: bbqFailure,
          step: '按住 W 三秒後開啟出門地圖，第一站指定日歸 BBQ 區。',
          expectation: '選到的日歸 BBQ 區仍可點擊，角色能走過去。' },
        { title: '地圖開啟後找不到 BBQ 地點', original: '與上一輪選取後消失的情況分開記錄', matches: bbqUnavailable,
          step: '按住 W 三秒後開啟出門地圖，找日歸 BBQ 區的地圖標記或地點連結。',
          expectation: '日歸 BBQ 區至少有一個可用的地圖入口。' },
        { title: '測具選到舊地圖標記，圖集載入後沒有重新定位',
          original: '同一組曾在選定目的地後失去原本的按鈕。這次發生在 BBQ 之後的下一站。',
          matches: mapTransition,
          step: '完成第一站 BBQ，再開啟出門地圖，按測試順序走下一站。',
          expectation: '圖集接手後，測具應使用仍可見的同一地點入口繼續。' }]
      : [{ title: '按 W 後未開始自由走動', original: '上一輪 CircleCI 按住 W 後未進入自由走動',
          matches: wFailure, step: '點進村並立即按住 W 三秒，檢查角色是否進入自由走動。',
          expectation: '角色進村後接到 W 的輸入，開始自由走動。' },
        { title: '地圖步行逾時', original: '另記步行逾時，避免和 W 輸入混為一談',
          matches: routeTimeout, step: '開啟出門地圖並選擇原本抽到的目的地，等角色走到。',
          expectation: '角色在記錄的等待時間內走到目的地。' }];
    for (const test of tests) {
      const matching = rows.filter(test.matches);
      if (!matching.length) continue;
      findings.push({
        id, title: test.title, original: test.original, step: test.step, expectation: test.expectation,
        ratio: matching.length + '/' + rows.length,
        where: rows[0].locale + '，' + rows[0].width + '×' + rows[0].height + '，JST ' + rows[0].date.slice(0, 16).replace('T', ' ') + '，' + rows[0].weather,
        reproductions: matching.map(row => ({
          timeout: row.arrivalTimeout / 1000,
          failures: row.failures,
          raw: markdownLink(output, row.file, '原始紀錄與地圖狀態'),
          screenshots: (row.images ?? []).map(name => markdownLink(output, join(dirname(row.file), name), name)),
        })),
      });
    }
    casesResults.push({
      id, baseline: id === bbq ? 'GitHub 地圖的 BBQ 地點消失' : 'CircleCI 沒有開始自由走動',
      attempts: rows.map(row => ({
        seconds: row.arrivalTimeout / 1000, walked: row.visits.filter(visit => visit.arrived).length,
        wFailed: wFailure(row), bbqSelected: row.visits[0]?.id === 'bbq',
        bbqMissing: bbqFailure(row), bbqUnavailable: bbqUnavailable(row),
        mapTransition: mapTransition(row), routeTimeout: routeTimeout(row),
        failures: row.failures,
        file: relative(output, row.file),
      })),
    });
  }
  const findingsText = findings.map(item =>
    `## ${item.title} · ${item.id}

- 在哪裡：beta，${item.where}。
- 做了什麼：${item.step}
- 預期：${item.expectation}
- 實際：${item.reproductions.map(r => `${r.timeout} 秒設定出現 ${r.failures.join('／')}`).join('。')}
- 截圖和當時狀態：${item.reproductions.map(r => [r.raw, ...r.screenshots].join('、')).join('。')}
- 重現率：${item.ratio}。
`).join('\n');
  await writeFile(join(output, 'FINDINGS.md'), '# 可重現的訪客測試發現\n\n' +
    (findingsText || '本輪沒有重現指定的異常。\n'));
  await writeFile(join(output, 'diagnostics.json'), JSON.stringify({ cases: casesResults, findings: findings.length }, null, 2) + '\n');
}

if (process.argv[2] === '--report') {
  await report(resolve(process.argv[3] ?? 'replay-out'), resolve(process.argv[4] ?? 'replay-out'));
} else {
  await run(Number(process.argv[2]));
}
