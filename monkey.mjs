import { setTimeout as sleep } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { boot, collect, guest, ready, samplePixels, saveRows, screenshot, walk } from './guest.mjs';
import { combinations, random, shard, targets } from './scenarios.mjs';

const split = shard();
const selected = targets();
const scenarios = combinations(selected, false).slice(0, selected.length);
const duration = 5 * 60 * 1000;
const startedAt = new Date().toISOString();
const rows = [];
if (split.index === 0 && split.batch === 0) {
  const browser = await boot();
  try {
    for (const scenario of scenarios) {
      const row = { ...scenario, id: 'monkey-' + scenario.target, actions: [], incidents: [], readySeconds: null };
      const seed = process.env.MONKEY_SEED ?? 'village-monkey-v1';
      row.seed = seed;
      const rng = random(seed + '-' + row.target);
      const { context, page } = await guest(browser, scenario, row);
      const known = new Set();
      let start = performance.now();
      async function incident(message) {
        if (known.has(message)) return;
        known.add(message);
        const entry = { seconds: Math.round((performance.now() - start) / 1000), message };
        row.incidents.push(entry);
        row.failures.push(message);
        if (row.incidents.length <= 15) {
          const suffix = '-incident-' + row.incidents.length;
          await screenshot(page, row, suffix).catch(error => { entry.screenshotError = error.message.split('\n')[0]; });
          entry.screenshot = row.images?.find(name => name.endsWith(suffix + '.png')) ?? null;
        }
      }
      async function act() {
        if (rng() < .55) {
          const key = ['w', 'a', 's', 'd'][Math.floor(rng() * 4)];
          await walk(page, key, 300 + Math.floor(rng() * 900));
          return 'walk ' + key;
        }
        const buttons = await page.evaluate(() => [...document.querySelectorAll('button,[role=button]')].flatMap(button => {
          if (!button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
              button.matches(':disabled,[aria-disabled=true]') ||
              button.closest('form,#memberBtn,[id^=member],[data-member-action]')) return [];
          const rect = button.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          if (!button.contains(document.elementFromPoint(x, y))) return [];
          const label = (button.getAttribute('aria-label') || button.textContent || '').trim().slice(0, 100);
          if (/log\s*in|sign\s*in|google|ログイン|登入|登录|付款|checkout|upload|上傳|上传/i.test(label)) return [];
          return [{ x, y, label }];
        }));
        if (!buttons.length) return 'no visible button';
        const { x, y, label } = buttons[Math.floor(rng() * buttons.length)];
        await page.mouse.click(x, y);
        return 'click ' + label;
      }

      try {
        const enter = await ready(page, row);
        await enter();
        await page.waitForFunction(() => window.NekoGame?.started, null, { timeout: 30000 });
        start = performance.now();
        let lastProbe = -Infinity;
        let blank = null;
        let blankStreak = 0;
        while (performance.now() - start < duration) {
          const action = await withDeadline(act(), 12000);
          row.actions.push({ seconds: Math.round((performance.now() - start) / 1000), action });
          for (const message of row.jsErrors) await incident('JavaScript: ' + message);
          for (const error of row.httpErrors) await incident('HTTP ' + error.status + ' ' + error.url);
          for (const error of row.networkErrors) await incident('Request failed: ' + error.url);
          if (performance.now() - lastProbe >= 5000) {
            lastProbe = performance.now();
            const frames = await withDeadline(page.evaluate(() => new Promise(resolve => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
            })), 12000);
            if (!frames) throw Error('Rendering heartbeat stopped');
            const image = await probe(page);
            const points = Array.from({ length: 144 }, (_, i) => [
              image.width * (i % 12 + .5) / 12, image.height * (Math.floor(i / 12) + .5) / 12,
            ]);
            const { white, black } = samplePixels(image, points);
            const color = white >= .985 ? 'white' : black >= .985 ? 'black' : null;
            blankStreak = color && color === blank ? blankStreak + 1 : Number(!!color);
            blank = color;
            if (blankStreak >= 2) await incident('Persistent almost entirely ' + color + ' screen');
          }
          await sleep(250);
        }
      } catch (error) {
        await incident(error.message.split('\n')[0]);
      } finally {
        row.durationSeconds = Math.round((performance.now() - start) / 1000);
        await screenshot(page, row, '-final').catch(() => {});
        await collect(page, row);
        await context.close();
        rows.push(row);
        await saveRows('monkey', split, rows, startedAt, { selected });
        console.log(JSON.stringify({ id: row.id, durationSeconds: row.durationSeconds, actions: row.actions.length, failures: row.failures }));
      }
    }
  } finally {
    await browser.close();
  }
}

async function withDeadline(promise, timeout) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Page stopped responding for 12 seconds')), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function probe(page) {
  return PNG.sync.read(await page.screenshot({ scale: 'css', timeout: 12000 }));
}
