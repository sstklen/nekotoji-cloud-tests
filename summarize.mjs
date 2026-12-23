import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { combinations, coverage } from './scenarios.mjs';

const root = resolve(process.argv[2] ?? 'cloud-out');
const required = process.argv.includes('--require-complete');
const matrixOnly = process.argv.includes('--matrix-only');
const reportPath = join(root, 'report.html');
const estimatePath = join(root, 'estimate.json');
const esc = value => String(value ?? '—').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (number, digits = 0) => Number.isFinite(number) ? number.toFixed(digits) : '—';
const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] ?? 0), 0);
const percent = value => value == null ? '—' : fmt(value * 100, 1) + '%';

async function findRows(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== 'diagnostics') files.push(...await findRows(path));
    else if (/^rows-(matrix|monkey)-.*\.json$/.test(entry.name)) files.push(path);
  }
  return files;
}

const files = (await findRows(root)).sort();
if (!files.length) throw Error('No matrix or monkey rows under ' + root);
const batches = [];
for (const file of files) {
  const batch = JSON.parse(await readFile(file, 'utf8'));
  const rows = batch.rows.map(row => ({
    ...row,
    images: (row.images ?? []).map(image => relative(root, join(dirname(file), image))),
    provider: batch.provider, shard: batch.index,
  }));
  batches.push({ ...batch, rows });
}
const rows = batches.flatMap(batch => batch.rows);
const groups = new Map();
for (const batch of batches) {
  const group = groups.get(batch.provider) ?? [];
  group.push(batch);
  groups.set(batch.provider, group);
}
const issues = [];
const estimates = [];
for (const [provider, group] of groups) {
  const matrix = group.filter(batch => batch.kind === 'matrix');
  if (!matrix.length) {
    if (required) issues.push(provider + ': missing matrix shards');
    continue;
  }
  const { selected, full, slice = null, total, batches = 1 } = matrix[0];
  const matrixRows = matrix.flatMap(batch => batch.rows);
  const monkeyRows = group.filter(batch => batch.kind === 'monkey').flatMap(batch => batch.rows);
  const expected = coverage(selected, full, slice);
  if (required) {
    const counts = new Map();
    for (const row of matrixRows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
    const missing = expected.filter(item => counts.get(item.id) !== 1).length;
    const positions = new Map(expected.map((item, i) => [item.id, i]));
    const inconsistent = matrix.some(batch => batch.total !== total || (batch.batches ?? 1) !== batches ||
      batch.full !== full || (batch.slice ?? null) !== slice || JSON.stringify(batch.selected) !== JSON.stringify(selected) ||
      batch.rows.some(row => {
        const i = positions.get(row.id);
        return i == null || i % total !== batch.index || Math.floor(i / total) % batches !== (batch.batch ?? 0);
      }));
    const distinct = new Set(matrix.map(batch => batch.index + '/' + (batch.batch ?? 0))).size;
    if (missing || matrix.length !== total * batches || matrixRows.length !== expected.length ||
        distinct !== total * batches || inconsistent) {
      issues.push(provider + ': incomplete, duplicate, or misassigned matrix coverage (' + matrixRows.length + '/' + expected.length + ')');
    }
    for (const target of selected) {
      if (!matrixRows.some(row => row.target === target && row.visits?.filter(visit => visit.arrived).length === 3)) {
        issues.push(provider + ': no case completed three walks on ' + target);
      }
      if (!matrixOnly && monkeyRows.filter(row => row.target === target && row.durationSeconds >= 300 && row.actions.length > 0).length !== 1) {
        issues.push(provider + ': expected one complete five-minute monkey run on ' + target);
      }
    }
    if (process.env.EXPECTED_GAME_VER) {
      const mismatches = matrixRows.filter(row => row.ver !== process.env.EXPECTED_GAME_VER);
      if (mismatches.length) {
        issues.push(provider + ': ' + mismatches.length + ' rows did not load ' + process.env.EXPECTED_GAME_VER);
      }
    }
  }
  const targets = [];
  for (const target of selected) {
    const sample = matrixRows.filter(row => row.target === target);
    const monkey = monkeyRows.find(row => row.target === target);
    const fullCount = combinations([target], true).length;
    const complete = sample.filter(row => row.visits?.filter(visit => visit.arrived).length === 3);
    if (!sample.length) continue;
    const representative = full || !complete.length ? sample : complete;
    targets.push({
      target, fullCount, rows: sample.length, completedWalks: complete.length,
      externalRequests: sum(sample, 'requests') + (monkey?.requests ?? 0),
      projectedRequests: Math.ceil(sum(representative, 'requests') / representative.length * fullCount) + (monkey?.requests ?? 0),
      projectedWorkMinutes: (sum(representative, 'durationSeconds') / representative.length * fullCount) / 60,
      monkeyMinutes: (monkey?.durationSeconds ?? 0) / 60,
    });
  }
  const monkeyMinutes = sum(targets, 'monkeyMinutes');
  const workMinutes = sum(targets, 'projectedWorkMinutes');
  estimates.push({
    provider, shards: total, full, slice, targets,
    externalRequests: sum(targets, 'externalRequests'),
    projectedRequests: sum(targets, 'projectedRequests'),
    projectedCircleWallMinutes: Math.ceil(workMinutes / 8 + monkeyMinutes),
    projectedGitHubWallMinutes: Math.ceil(workMinutes / 4 + monkeyMinutes),
    projectedCircleComputeCredits: Math.ceil((workMinutes + monkeyMinutes) * 10),
  });
}
await writeFile(estimatePath, JSON.stringify({ estimates, issues }, null, 2) + '\n');

function explain(failure) {
  return failure
    .replace('Holding W did not activate free walking', '按住 W 後，角色沒有開始自由走動')
    .replace('walk to three map destinations: ', '前往三個地點時，')
    .replace('Map destination disappeared: ', '地圖上的目的地消失了：')
    .replace(/(?:page\.waitForFunction|locator\.waitFor|locator\.click|page\.screenshot): Timeout (\d+)ms exceeded\.?/g,
      (_, millis) => '等了 ' + Number(millis) / 1000 + ' 秒仍未完成')
    .replace('projected avatar outside viewport or W3 absent', '角色座標在畫面外，或無法取得角色資料')
    .replace('projected avatar outside viewport', '角色投影座標在畫面外')
    .replace('Game VER missing from navigation document', '進站回應中找不到遊戲版本');
}

const details = row => esc(JSON.stringify({
  '發現': row.failures.map(explain), '頁面 HTTP 狀態': row.documentStatus, '操作失敗紀錄': row.diagnostics,
  '實際讀到的語言、時間與天氣': row.observed, '前往的地點': row.visits, '畫面抽樣': row.views,
  '模擬回覆': row.mocks, '攔截的請求': row.blocked, '程式錯誤': row.jsErrors, 'HTTP 錯誤': row.httpErrors,
  '連線錯誤': row.networkErrors, '猴子測試事件': row.incidents, '猴子測試操作': row.actions,
}, null, 2));
const key = row => row.provider + '-' + row.id;
const failed = rows.filter(row => row.failures.length);
// A failure is a time-budget miss when the test gave up waiting (Playwright timeout or
// no free walking within the W hold). Everything else counts as a game finding.
const timeBudgetMiss = failure => /Timeout [\d.]+ms exceeded|Holding W did not activate free walking|Map destination could not be activated/.test(failure);
const gameFailures = row => row.failures.filter(failure => !timeBudgetMiss(failure));
const budgetFailures = row => row.failures.filter(timeBudgetMiss);
const gameFailed = failed.filter(row => gameFailures(row).length);
const budgetOnly = failed.filter(row => !gameFailures(row).length);
const requests = sum(rows, 'requests');
const gap = Math.min(...rows.map(row => row.minRequestGapMs ?? Infinity));
const status = issues.length ? '測試資料不齊' : gameFailed.length ? '有遊戲異常待查' : budgetOnly.length ? '只有等待時間用完，未發現遊戲異常' : '本輪未發現異常';
const thumbnail = (row, path) => {
  const url = path.split('/').map(encodeURIComponent).join('/');
  return `<figure><a href="${esc(url)}"><img src="${esc(url)}" loading="lazy" alt="${esc(row.id)}"></a><figcaption>${esc(path.split('/').at(-1))}</figcaption></figure>`;
};
const diagnostics = await readFile(join(root, 'diagnostics', 'diagnostics.json'), 'utf8')
  .then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
const diagnosticSection = diagnostics ? `<h2>指定案例重跑</h2>
<p><a href="diagnostics/FINDINGS.md">查看可重現的發現、截圖與地圖狀態</a></p>
<div class="scroller"><table><thead><tr><th>組合</th><th>上一輪情況</th><th>這次重跑</th></tr></thead><tbody>
${diagnostics.cases.map(item => `<tr><td>${esc(item.id)}</td><td>${esc(item.baseline)}</td><td><ul>
${item.attempts.map(attempt => `<li>等待上限 ${attempt.seconds} 秒，走完 ${attempt.walked}/3 段，${esc(attempt.failures.length ? attempt.failures.map(explain).join('／') : '本次無異常')} · <a href="diagnostics/${esc(attempt.file.split('/').map(encodeURIComponent).join('/'))}">原始紀錄</a></li>`).join('')}
</ul></td></tr>`).join('')}</tbody></table></div>` : '';
const html = `<!doctype html>
<html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>線上猫治村訪客測試報告</title>
<style>
body{font:20px/1.65 system-ui,"PingFang TC",sans-serif;color:#172823;background:#f7f7ef;margin:0}
main{max-width:1500px;margin:auto;padding:clamp(1rem,4vw,3rem)}
h1,h2{line-height:1.15} h1{font-size:clamp(2rem,5vw,3.5rem)} h2{margin-top:2rem}
a{color:#155a43} .issues{border-left:4px solid #a33b29;padding:.5rem 1rem;background:#fff3e9}
.scroller{overflow:auto} table{width:100%;border-collapse:collapse;background:white;text-align:left}
th,td{padding:.55rem .7rem;border-bottom:1px solid #dcded3;vertical-align:top}
th{background:#e6ece0} details{min-width:7rem} pre{white-space:pre-wrap;min-width:15rem;max-width:40rem;font-size:17px;overflow-wrap:anywhere}
.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:1rem}
figure{margin:0;background:white;padding:.55rem} img{width:100%;height:175px;object-fit:contain;background:#e6ece0}
figcaption{font-size:18px;overflow-wrap:anywhere}
</style>
<main>
<h1>線上猫治村訪客測試報告</h1>
<h2>先看異常與未完成的測試</h2>
<p><strong>${esc(status)}</strong> · ${gameFailed.length} 組遊戲異常 · ${budgetOnly.length} 組只有等待時間用完 · ${issues.length} 項測試範圍不符</p>
${issues.length || gameFailed.length ? `<h3>遊戲異常（${gameFailed.length} 組）</h3><ul class="issues">${issues.map(issue => `<li>${esc(issue)}</li>`).join('')}
${gameFailed.map(row => `<li><a href="#${esc(key(row))}">${esc(key(row))}</a> · ${esc(gameFailures(row).map(explain).join('／'))}${budgetFailures(row).length ? '（另有等待時間用完：' + esc(budgetFailures(row).map(explain).join('／')) + '）' : ''}</li>`).join('')}</ul>` : ''}
${budgetOnly.length ? `<h3>等待時間用完（${budgetOnly.length} 組，測試等不到結果，不一定是遊戲錯誤）</h3><ul>
${budgetOnly.map(row => `<li><a href="#${esc(key(row))}">${esc(key(row))}</a> · ${esc(row.failures.map(explain).join('／'))}</li>`).join('')}</ul>` : ''}
${diagnosticSection}
<h2>每組測試結果</h2>
<p>${rows.length} 組測試 · ${requests.toLocaleString('en-US')} 次對外請求 · 各台執行機實測最短請求間隔 ${fmt(gap)} ms</p>
<div class="scroller"><table><thead><tr><th>測試組合</th><th>頁面版本（VER）</th><th>日本時間</th><th>等到能進村（秒）</th><th>整組耗時（秒）</th><th>程式／HTTP／連線錯誤</th><th>超過半秒的工作次數</th><th>角色在畫面內</th><th>地面白色比例</th><th>對外請求數</th><th>詳細紀錄</th></tr></thead>
<tbody>${rows.map(row => {
  const inside = row.views?.map(view => view.actor.inside ? '在' : '不在').join(' / ');
  const white = row.views?.map(view => percent(view.ground.white)).join(' / ');
  return `<tr id="${esc(key(row))}"><td>${esc(key(row))} #${row.shard}</td><td>${esc(row.ver)}</td><td>${esc(row.date?.slice(0,16).replace('T', ' '))}</td>
<td>${fmt(row.readySeconds, 2)}</td><td>${fmt(row.durationSeconds, 2)}</td><td>${row.jsErrors.length} / ${row.httpErrors.length} / ${row.networkErrors.length}</td>
<td>${fmt(row.longTasks)}</td><td>${esc(inside)}</td><td>${esc(white)}</td><td>${row.requests}</td>
<td><details><summary>${row.failures.length ? '查看異常' : '查看紀錄'}</summary><pre>${details(row)}</pre></details></td></tr>`;
}).join('')}</tbody></table></div>
<h2>完整測試的時間與請求量</h2>
<ul>${estimates.map(e => {
  const label = e.slice === null ? e.full ? '完整測試' : '小組合' : '輪替抽樣第 ' + (e.slice + 1) + ' 批（共 8 批）';
  const counts = e.targets.map(t => `${esc(t.target)} ${t.completedWalks}/${t.rows} 組走完三段路`).join(' · ');
  if (e.full || e.slice !== null) {
    return `<li>${esc(e.provider)} · ${label} · ${counts} · 共 ${e.externalRequests.toLocaleString('zh-TW')} 次對外請求</li>`;
  }
  return `<li>${esc(e.provider)} · ${label} · ${counts} · 完整測試估計 ${e.projectedRequests.toLocaleString('zh-TW')} 次對外請求</li>`;
}).join('')}</ul>
<h2>測試截圖</h2>
<div class="gallery">${rows.flatMap(row => row.images.map(path => thumbnail(row, path))).join('')}</div>
</main></html>\n`;
await writeFile(reportPath, html);
console.log(JSON.stringify({
  reportPath, cases: rows.length, findings: failed.length,
  gameFindings: gameFailed.length, timeBudgetOnly: budgetOnly.length, requests, estimates, issues,
}));
if (required && issues.length) process.exitCode = 1;
