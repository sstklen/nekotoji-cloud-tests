import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { sites, weather } from './scenarios.mjs';

export const out = process.env.OUT_DIR ?? 'cloud-out';
export const provider = process.env.CIRCLECI ? 'circle' : process.env.GITHUB_ACTIONS ? 'github' : 'local';
export const boot = () => chromium.launch({ args: [
  '--use-gl=swiftshader', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--disable-background-networking', '--disable-quic', '--dns-prefetch-disable',
] });

let nextRequest = Promise.resolve();
let lastStart = -Infinity;
const userAgents = new WeakMap();
async function spaceRequest(row) {
  const gap = row.target === 'prod' && process.env.GITHUB_ACTIONS ? 600 : 200;
  const ticket = nextRequest.then(async () => {
    while (performance.now() - lastStart < gap) {
      await sleep(Math.ceil(gap - (performance.now() - lastStart)));
    }
    const start = performance.now();
    if (Number.isFinite(lastStart)) {
      row.minRequestGapMs = Math.min(row.minRequestGapMs ?? Infinity, Math.floor(start - lastStart));
    }
    lastStart = start;
    row.requests++;
  });
  nextRequest = ticket;
  await ticket;
}

function allowed(url, method, type, origin) {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.origin === origin) {
    return !/(?:^|\/)(?:auth|oauth|login|logout|admin|member)(?:\/|$)/i.test(url.pathname);
  }
  if (type === 'document') return false;
  if (url.hostname === 'member.washinmura.jp') {
    return method === 'GET' && /^\/(?:me|member\/me|auth\/providers)\/?$/.test(url.pathname);
  }
  return ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com', 'gml.noaa.gov'].includes(url.hostname);
}

function recordStatus(row, status, url) {
  if (status < 400 || (status === 401 && url.hostname === 'member.washinmura.jp' &&
      /^\/(?:member\/)?me\/?$/.test(url.pathname))) return;
  row.httpErrors.push({ status, url: url.origin + url.pathname });
}

export async function guest(browser, scenario, row, { simulate = true } = {}) {
  const root = sites[scenario.target];
  const origin = new URL(root).origin;
  const date = new Date(scenario.date);
  const fixture = weather[scenario.weather];
  Object.assign(row, {
    requests: 0, minRequestGapMs: null, mocks: {}, blocked: {},
    jsErrors: [], httpErrors: [], networkErrors: [], failures: [], longTasks: null,
  });

  if (!userAgents.has(browser)) {
    const cdp = await browser.newBrowserCDPSession();
    try {
      const { userAgent } = await cdp.send('Browser.getVersion');
      userAgents.set(browser, userAgent + ' NekotojiTester/gh-actions');
    } finally {
      await cdp.detach();
    }
  }
  row.userAgent = userAgents.get(browser);
  const context = await browser.newContext({
    viewport: { width: scenario.width, height: scenario.height }, deviceScaleFactor: scenario.dpr,
    locale: scenario.locale, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block',
    acceptDownloads: false, userAgent: row.userAgent,
  });
  try {
    await context.addInitScript(({ origin, locale }) => {
      if (location.origin === origin) {
        if (!localStorage.getItem('nekotoji-lang')) localStorage.setItem('nekotoji-lang', locale);
        if (!localStorage.getItem('nekotoji-entry-preferences')) {
          localStorage.setItem('nekotoji-entry-preferences', JSON.stringify({
            enabled: false, size: 'normal', play: 'guided', input: 'tap',
          }));
        }
      }
      window.__cloudLongTasks = { count: 0, supported: false, drain: () => {} };
      if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
        const state = window.__cloudLongTasks;
        const add = records => { state.count += records.filter(task => task.duration > 500).length; };
        const observer = new PerformanceObserver(list => add(list.getEntries()));
        observer.observe({ type: 'longtask', buffered: true });
        state.supported = true;
        state.drain = () => add(observer.takeRecords());
      }
    }, { origin, locale: scenario.locale });
    await context.routeWebSocket('**/*', socket => socket.close({ code: 1000, reason: 'Read-only browser test' }));
    await context.route('**/*', async route => {
      const request = route.request();
      const method = request.method();
      let url = new URL(request.url());
      const count = (group, name) => { group[name] = (group[name] ?? 0) + 1; };
      const respond = (name, options) => {
        count(row.mocks, name);
        return route.fulfill(options);
      };

      try {
        if (!['GET', 'HEAD'].includes(method)) {
          count(row.blocked, method + ' ' + url.origin + url.pathname);
          return await route.abort('blockedbyclient');
        }
        if (simulate && method === 'HEAD' && url.origin === origin && url.pathname === '/village-clock.js') {
          return await respond('clock', { status: 200, headers: { date: date.toUTCString(), age: '0' } });
        }
        if (simulate && url.hostname === 'www.jma.go.jp' && url.pathname.startsWith('/bosai/')) {
          // An empty radar sample leaves the forecast alone. An empty observation
          // time asks the game to use its built-in Open-Meteo fallback.
          return await respond('jma', {
            status: 200, headers: { 'access-control-allow-origin': '*' },
            body: url.pathname.endsWith('/latest_time.txt') ? '' : '[]',
            contentType: url.pathname.endsWith('.txt') ? 'text/plain' : 'application/json',
          });
        }
        if (simulate && url.hostname === 'api.open-meteo.com' && url.pathname === '/v1/forecast') {
          return await respond('weather', {
            status: 200, headers: { 'access-control-allow-origin': '*' },
            json: {
              current: { temperature_2m: fixture.temperature, weather_code: fixture.code, is_day: scenario.hour < 18 ? 1 : 0 },
              hourly: { precipitation: [0, 0, 0, 0] },
            },
          });
        }

        const headers = { ...request.headers() };
        for (const header of ['cookie', 'authorization', 'proxy-authorization', 'host']) delete headers[header];
        for (let hops = 0; hops < 8; hops++) {
          if (!allowed(url, method, request.resourceType(), origin)) {
            count(row.blocked, method + ' ' + url.origin + url.pathname);
            return await route.abort('blockedbyclient');
          }
          await spaceRequest(row);
          const response = await route.fetch({
            url: url.href, method, headers, maxRedirects: 0, maxRetries: 0, timeout: 30000,
          });
          try {
            const status = response.status();
            const responseHeaders = response.headers();
            if ([301, 302, 303, 307, 308].includes(status) && responseHeaders.location) {
              url = new URL(responseHeaders.location, url);
              continue;
            }
            recordStatus(row, status, url);
            delete responseHeaders['set-cookie'];
            return await route.fulfill({ response, headers: responseHeaders });
          } finally {
            await response.dispose();
          }
        }
        throw Error('Redirect limit reached');
      } catch (error) {
        if (!/closed|Target page|Invalid InterceptionId/i.test(error.message)) {
          row.networkErrors.push({ url: url.origin + url.pathname, message: error.message.split('\n')[0] });
        }
        await route.abort().catch(() => {});
      }
    });

    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => row.jsErrors.push(error.message));
    page.on('crash', () => row.failures.push('Chromium page crashed'));
    page.on('dialog', dialog => void dialog.dismiss().catch(() => {}));
    return { context, page };
  } catch (error) {
    await context.close();
    throw error;
  }
}

// The gate button also becomes clickable when the 3D scene failed to load (it
// then says "try again"), so a clickable button alone does not mean success.
export async function requireScene(page, timeout = 10000) {
  try {
    await page.waitForFunction(() => !!window.__nk?.W3, null, { timeout });
  } catch {
    const label = await page.locator('#enter').textContent({ timeout: 1000 }).catch(() => '');
    throw Error('3D scene did not load; gate button says: ' + label.trim());
  }
}

export async function ready(page, row, onDocument) {
  const start = performance.now();
  row.ver = null;
  const response = await page.goto(sites[row.target], { waitUntil: 'commit', timeout: 90000 });
  const readVersion = async () => {
    if (!response) return;
    row.documentStatus = response.status();
    const html = await response.text();
    row.ver = /^\s*const VER\s*=\s*['"]([\w.-]+)['"]/m.exec(html)?.[1] ?? null;
    onDocument?.(html);
  };
  const document = readVersion().catch(error => {
    row.documentError = error.message.split('\n')[0];
  });
  const enter = page.locator('#enter:visible:enabled');
  try {
    await enter.click({ trial: true, timeout: row.target === 'prod' && process.env.GITHUB_ACTIONS ? 180000 : 120000 });
    const box = await enter.boundingBox();
    if (!box) throw Error('Enter control disappeared after becoming actionable');
    const readySeconds = Number(((performance.now() - start) / 1000).toFixed(3));
    await requireScene(page);
    row.readySeconds = readySeconds;
    return () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  } finally {
    await document;
    if (!row.ver) row.failures.push('Game VER missing from navigation document');
  }
}

export async function walk(page, key, millis) {
  await page.keyboard.down(key);
  try {
    await sleep(millis);
  } finally {
    await page.keyboard.up(key);
  }
}

export async function collect(page, row) {
  row.longTasks = await page.evaluate(() => {
    const state = window.__cloudLongTasks;
    state?.drain();
    return state?.supported ? state.count : null;
  }).catch(() => null);
  if (row.jsErrors.length) row.failures.push(`${row.jsErrors.length} uncaught JavaScript error(s)`);
  if (row.httpErrors.length) row.failures.push(`${row.httpErrors.length} HTTP error(s)`);
  if (row.networkErrors.length) row.failures.push(`${row.networkErrors.length} failed external request(s)`);
}

export async function screenshot(page, row, suffix = '') {
  const file = row.id + suffix + '.png';
  row.images ??= [];
  await mkdir(out, { recursive: true });
  const bytes = await page.screenshot({ path: join(out, file), scale: 'css', timeout: 30000 });
  row.images.push(file);
  return PNG.sync.read(bytes);
}

export async function saveRows(kind, split, rows, startedAt, metadata = {}) {
  await mkdir(out, { recursive: true });
  const file = join(out, `rows-${kind}-${provider}-${split.index}-${split.batch}.json`);
  await writeFile(file, JSON.stringify({
    kind, provider, ...split, startedAt, finishedAt: new Date().toISOString(), ...metadata, rows,
  }, null, 2) + '\n');
  console.log(file);
}

export function samplePixels(image, points) {
  const samples = points.map(([x, y]) => {
    const i = (Math.floor(y) * image.width + Math.floor(x)) * 4;
    return [...image.data.subarray(i, i + 3)];
  }).filter(rgb => rgb.length === 3);
  const ratio = predicate => samples.length
    ? Number((samples.filter(predicate).length / samples.length).toFixed(3)) : null;
  return {
    points: samples.length,
    white: ratio(rgb => rgb.every(n => n >= 245)),
    black: ratio(rgb => rgb.every(n => n <= 10)),
    // 0 means every sampled point has the same colour: nothing is drawn there.
    spread: samples.length ? Math.max(...[0, 1, 2].map(c => {
      const values = samples.map(rgb => rgb[c]);
      return Math.max(...values) - Math.min(...values);
    })) : null,
    rgb: samples.length ? [0, 1, 2].map(c => Math.round(samples.reduce((n, rgb) => n + rgb[c], 0) / samples.length)) : null,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error('guest.mjs only holds shared helpers and tests nothing. Run: node matrix.mjs');
  process.exitCode = 1;
}
