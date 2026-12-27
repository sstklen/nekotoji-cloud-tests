// 在雲端跑：正式站與 beta 交錯冷啟，訪客模式，不登入。量 #enter 可按的時間、JS 錯誤，並截圖。
import { chromium } from 'playwright';
import fs from 'node:fs';
import { requireScene } from './guest.mjs';
const sites = { prod: 'https://online.washinmura.jp/', beta: 'https://online-beta.washinmura.jp/' };
fs.mkdirSync('cloud-out', { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
const rows = [];
for (let i = 0; i < 5; i++) {
  for (const k of (i % 2 ? ['beta', 'prod'] : ['prod', 'beta'])) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const p = await ctx.newPage(); const errors = [];
    p.on('pageerror', e => errors.push(String(e).slice(0, 200)));
    p.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url().slice(0, 160)); });
    const t0 = Date.now(); let ready = null;
    try {
      await p.goto(sites[k], { waitUntil: 'domcontentloaded', timeout: 60000 });
      await p.waitForSelector('#enter:enabled', { timeout: 60000 });
      const clickable = Date.now() - t0;
      await requireScene(p);
      ready = clickable;
    } catch (e) { errors.push('failed:' + String(e).slice(0, 160)); }
    if (i === 0) await p.screenshot({ path: `cloud-out/${k}.png` });
    rows.push({ i, k, ready, errors });
    console.log(JSON.stringify(rows.at(-1)));
    await ctx.close();
  }
}
await browser.close();
const med = k => { const v = rows.filter(r => r.k === k && r.ready).map(r => r.ready).sort((a, b) => a - b); return v[Math.floor(v.length / 2)] ?? null; };
const summary = { prod: med('prod'), beta: med('beta'), runner: process.env.CIRCLECI?'CircleCI':(process.env.RUNNER_OS||'local') };
const tag=(process.env.CIRCLE_NODE_INDEX??process.env.GITHUB_RUN_ID??'local');
summary.failed = rows.filter(r => r.ready === null).length;
fs.writeFileSync(`cloud-out/rows-${tag}.json`, JSON.stringify({ rows, summary }, null, 1));
console.log('SUMMARY', JSON.stringify(summary));
if (summary.failed) process.exitCode = 1;
