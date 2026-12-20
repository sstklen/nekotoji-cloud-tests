import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { combinations } from './scenarios.mjs';

const root = resolve(process.argv[2] ?? 'cloud-out');
const required = process.argv.includes('--require-complete');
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
    if (entry.isDirectory()) files.push(...await findRows(path));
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
  const { selected, full, total, batches = 1 } = matrix[0];
  const matrixRows = matrix.flatMap(batch => batch.rows);
  const monkeyRows = group.filter(batch => batch.kind === 'monkey').flatMap(batch => batch.rows);
  const expected = combinations(selected, full);
  if (required) {
    const counts = new Map();
    for (const row of matrixRows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
    const missing = expected.filter(item => counts.get(item.id) !== 1).length;
    const positions = new Map(expected.map((item, i) => [item.id, i]));
    const inconsistent = matrix.some(batch => batch.total !== total || (batch.batches ?? 1) !== batches ||
      batch.full !== full || JSON.stringify(batch.selected) !== JSON.stringify(selected) ||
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
      if (monkeyRows.filter(row => row.target === target && row.durationSeconds >= 300 && row.actions.length > 0).length !== 1) {
        issues.push(provider + ': expected one complete five-minute monkey run on ' + target);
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
    provider, shards: total, full, targets,
    externalRequests: sum(targets, 'externalRequests'),
    projectedRequests: sum(targets, 'projectedRequests'),
    projectedCircleWallMinutes: Math.ceil(workMinutes / 8 + monkeyMinutes),
    projectedGitHubWallMinutes: Math.ceil(workMinutes / 4 + monkeyMinutes),
    projectedCircleComputeCredits: Math.ceil((workMinutes + monkeyMinutes) * 10),
  });
}
await writeFile(estimatePath, JSON.stringify({ estimates, issues }, null, 2) + '\n');

const details = row => esc(JSON.stringify({
  failures: row.failures, observed: row.observed, visits: row.visits, views: row.views,
  mocks: row.mocks, blocked: row.blocked, jsErrors: row.jsErrors, httpErrors: row.httpErrors,
  networkErrors: row.networkErrors, incidents: row.incidents, actions: row.actions,
}, null, 2));
const key = row => row.provider + '-' + row.id;
const failed = rows.filter(row => row.failures.length);
const requests = sum(rows, 'requests');
const gap = Math.min(...rows.map(row => row.minRequestGapMs ?? Infinity));
const status = issues.length ? 'Incomplete run' : failed.length ? 'Findings recorded' : 'No findings';
const thumbnail = (row, path) => {
  const url = path.split('/').map(encodeURIComponent).join('/');
  return `<figure><a href="${esc(url)}"><img src="${esc(url)}" loading="lazy" alt="${esc(row.id)}"></a><figcaption>${esc(path.split('/').at(-1))}</figcaption></figure>`;
};
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nekotoji guest test report</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;color:#172823;background:#f7f7ef;margin:0}
main{max-width:1250px;margin:auto;padding:clamp(1rem,4vw,3rem)}
h1,h2{line-height:1.15} h1{font-size:clamp(2rem,5vw,3.5rem)} h2{margin-top:2rem}
a{color:#155a43} .issues{border-left:4px solid #a33b29;padding:.5rem 1rem;background:#fff3e9}
.scroller{overflow:auto} table{width:100%;border-collapse:collapse;background:white;text-align:left}
th,td{padding:.55rem .7rem;border-bottom:1px solid #dcded3;vertical-align:top}
th{background:#e6ece0} details{min-width:7rem} pre{white-space:pre-wrap;min-width:15rem;max-width:34rem;overflow-wrap:anywhere}
.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:1rem}
figure{margin:0;background:white;padding:.55rem} img{width:100%;height:175px;object-fit:contain;background:#e6ece0}
figcaption{font-size:.78rem;overflow-wrap:anywhere}
</style>
<main>
<h1>Nekotoji guest test report</h1>
<h2>Failures and incomplete runs</h2>
<p><strong>${esc(status)}</strong> · ${failed.length} cases with findings · ${issues.length} coverage errors</p>
${issues.length || failed.length ? `<ul class="issues">${issues.map(issue => `<li>${esc(issue)}</li>`).join('')}
${failed.map(row => `<li><a href="#${esc(key(row))}">${esc(key(row))}</a> · ${esc(row.failures.join(' / '))}</li>`).join('')}</ul>` : ''}
<h2>Per-case results</h2>
<p>${rows.length} cases · ${requests.toLocaleString('en-US')} outbound requests across all inputs · smallest measured per-worker gap ${fmt(gap)} ms</p>
<div class="scroller"><table><thead><tr><th>Case</th><th>JST</th><th>Enter (s)</th><th>Elapsed (s)</th><th>JS / HTTP / transport</th><th>Long tasks &gt;500 ms</th><th>Avatar in frame</th><th>Ground white</th><th>Outbound</th><th>Details</th></tr></thead>
<tbody>${rows.map(row => {
  const inside = row.views?.map(view => view.actor.inside ? 'yes' : 'no').join(' / ');
  const white = row.views?.map(view => percent(view.ground.white)).join(' / ');
  return `<tr id="${esc(key(row))}"><td>${esc(key(row))} #${row.shard}</td><td>${esc(row.date?.slice(0,16).replace('T', ' '))}</td>
<td>${fmt(row.readySeconds, 2)}</td><td>${fmt(row.durationSeconds, 2)}</td><td>${row.jsErrors.length} / ${row.httpErrors.length} / ${row.networkErrors.length}</td>
<td>${fmt(row.longTasks)}</td><td>${esc(inside)}</td><td>${esc(white)}</td><td>${row.requests}</td>
<td><details><summary>${row.failures.length ? 'Findings' : 'Metrics'}</summary><pre>${details(row)}</pre></details></td></tr>`;
}).join('')}</tbody></table></div>
<h2>Full-matrix projection</h2>
<ul>${estimates.map(e => `<li>${esc(e.provider)} · ${e.targets.map(t => `${esc(t.target)} ${t.completedWalks}/${t.rows} sampled cases completed three walks`).join(' · ')} ·
${e.projectedRequests.toLocaleString('en-US')} outbound requests including monkey · CircleCI CI wall time ≈ ${e.projectedCircleWallMinutes} min ·
GitHub CI wall time ≈ ${e.projectedGitHubWallMinutes} min · CircleCI Docker Medium compute ≈ ${e.projectedCircleComputeCredits.toLocaleString('en-US')} credits</li>`).join('')}</ul>
<p>Projection excludes queue, setup, summary job and storage. It extrapolates from completed walks when available and adds the recorded monkey time to the average matrix work per shard. CircleCI compute uses 10 credits per minute.</p>
<h2>Screenshots</h2>
<div class="gallery">${rows.flatMap(row => row.images.map(path => thumbnail(row, path))).join('')}</div>
</main></html>\n`;
await writeFile(reportPath, html);
console.log(JSON.stringify({ reportPath, cases: rows.length, findings: failed.length, requests, estimates, issues }));
if (required && issues.length) process.exitCode = 1;
