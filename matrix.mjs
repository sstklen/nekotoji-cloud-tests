import { setTimeout as sleep } from 'node:timers/promises';
import { boot, collect, guest, ready, samplePixels, saveRows, screenshot, walk } from './guest.mjs';
import { mapMarkerInput } from './map-marker.mjs';
import { combinations, coverage, random, shard, targets, weather } from './scenarios.mjs';

const split = shard();
const selected = targets();
const full = process.env.FULL === '1';
const slice = [undefined, '-1'].includes(process.env.SLICE) ? null : Number(process.env.SLICE);
const exactCase = process.env.REPLAY_CASE;
const replayDestination = process.env.REPLAY_DESTINATION;
const replayLeg = Number(process.env.REPLAY_LEG ?? 1);
if (replayDestination && (!exactCase || !/^[a-z][a-z0-9-]*$/.test(replayDestination) ||
    ![1, 2, 3].includes(replayLeg))) throw Error('Invalid replay destination or leg');
const arrivalTimeout = Number(process.env.WALK_TIMEOUT_MS ?? 120000);
if (![120000, 240000].includes(arrivalTimeout)) throw Error('Unsupported walk timeout');
if (process.env.CIRCLECI && (exactCase || full !== (slice !== null))) {
  throw Error('CircleCI FULL=1 requires SLICE=0–7; a small run has no slice');
}
const scenarios = exactCase
  ? combinations(selected, true).filter(row => row.id === exactCase)
  : coverage(selected, full, slice);
if (exactCase && (scenarios.length !== 1 || split.total !== 1 || split.batches !== 1)) {
  throw Error('Replay requires one known scenario and one shard');
}
const limit = Number(process.env.LOCAL_LIMIT ?? 0);
if (limit && (process.env.CI || split.total !== 1 || limit !== 2)) throw Error('LOCAL_LIMIT supports two cases on one local runner');
const assigned = scenarios.filter((_, i) => i % split.total === split.index && Math.floor(i / split.total) % split.batches === split.batch);
if (limit) assigned.splice(limit);

async function inspect(page, row, phase) {
  // The renderer updates the camera after the arrival callback.
  await page.waitForFunction(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
  }), null, { timeout: 20000 }).then(handle => handle.dispose());
  const sample = await page.waitForFunction(() => {
    const canvas = document.querySelector('#cv');
    const w = window.__nk?.W3;
    const head = w?.actorHead();
    const world = head?.toArray();
    if (!window.NekoGame?.started || !canvas || Number(getComputedStyle(canvas).opacity) < .99 ||
        !world?.every(Number.isFinite) || !world.some(value => value !== 0)) return null;
    const p = w.proj(head, 0);
    const inside = !!p && p.x >= 0 && p.y >= 0 && p.x < innerWidth && p.y < innerHeight;
    const rect = canvas.getBoundingClientRect();
    const groundPoints = [];
    for (const fy of [.61, .67, .73, .79, .85]) {
      for (const fx of [.12, .23, .34, .45, .56, .67, .78, .89]) {
        const x = Math.floor(rect.left + fx * rect.width);
        const y = Math.floor(rect.top + fy * rect.height);
        if (document.elementFromPoint(x, y) === canvas) groundPoints.push([x, y]);
      }
    }
    return {
      actor: { inside, point: p, world, free: !!w.free },
      groundPoints, place: window.__nk?.place?.id,
    };
  }, null, { timeout: 20000 });
  const view = await sample.jsonValue();
  await sample.dispose();
  let ground = samplePixels(await screenshot(page, row, '-' + phase), view.groundPoints);
  // An undrawn scene is one flat colour (dark blue, not black). It can be a
  // slow transition, so record it and fail only when it lasts.
  const flat = sample => sample.points >= 5 && sample.spread <= 6;
  if (flat(ground)) {
    (row.flatFirstFrames ??= []).push({ phase, ground });
    await page.waitForTimeout(3000);
    ground = samplePixels(await screenshot(page, row, '-' + phase + '-flat-recheck'), view.groundPoints);
    if (flat(ground)) row.failures.push(phase + ': 3D scene stayed one flat colour');
  }
  row.views ??= [];
  row.views.push({ phase, place: view.place, actor: view.actor, ground });
  if (!view.actor.inside) row.failures.push(phase + ': projected avatar outside viewport');
  if (ground.points < 5) row.failures.push(phase + ': insufficient unobstructed ground samples');
  if (ground.white >= .95) row.failures.push(phase + ': ground sample almost entirely white');
}

async function mapSnapshot(page, leg, phase) {
  return page.evaluate(({ leg, phase }) => {
    const panel = document.querySelector('#p-map');
    if (!panel) return { leg, phase, mode: 'missing', panel: null };
    const trip = window.__nk?.W3?.tr;
    const controls = [...panel.querySelectorAll('[data-atlas], [data-dest], #spots .spot')]
      .map(node => ({
        id: node.dataset.atlas ?? node.dataset.dest ?? null,
        label: node.getAttribute('aria-label') ?? node.title,
        point: [...node.querySelectorAll('circle.dot')].map(dot => [dot.getAttribute('cx'), dot.getAttribute('cy')]),
        visible: !!node.getClientRects().length && getComputedStyle(node).visibility === 'visible',
      }));
    return {
      leg, phase, hidden: panel.hidden, classes: panel.className,
      mode: panel.hidden ? 'closed' : panel.classList.contains('hasAtlas') ? 'atlas' : 'legacy',
      tabs: [...panel.querySelectorAll('.region-switch [aria-selected]')].map(node => ({
        id: node.id, label: node.textContent, selected: node.getAttribute('aria-selected'),
      })),
      place: window.__nk?.place?.id,
      trip: trip ? { to: trip.to, free: !!trip.free, held: !!trip.hold } : null,
      controls,
    };
  }, { leg, phase });
}

const atlasPins = '.atlasStage button.atlasPin[data-atlas^="place-"]';
const atlasList = '#tripAtlas .atlasSide button[data-atlas^="place-"]';
const legacyDots = '#spots .spot[role="button"] circle.dot';

// Both map renderers use the same place IDs. The legacy SVG only exposes
// coordinates, so read their IDs from the PLACES table in this same document.
function legacyPlaceIds(html) {
  const table = /^const PLACES\s*=\s*\[([\s\S]*?)^\];/m.exec(html)?.[1] ?? '';
  return new Map(Array.from(
    table.matchAll(/^\s*\{id:'([\w-]+)'.*?\bmap:\[(\d+),(\d+)\]/gm),
    ([, id, x, y]) => [x + ',' + y, id],
  ));
}

async function mapCandidates(map, legacyIds) {
  const candidates = await map.locator([atlasPins, atlasList, legacyDots]
    .map(selector => selector + ':visible').join(', ')).evaluateAll(elements => elements.map(node => {
      if (node.dataset.atlas) {
        return {
          id: node.dataset.atlas.slice(6), name: node.title || node.textContent.trim(),
          surface: node.matches('.atlasPin') ? 'pin' : 'list',
        };
      }
      const x = node.getAttribute('cx');
      const y = node.getAttribute('cy');
      return { x, y, surface: 'legacy', name: node.closest('.spot').getAttribute('aria-label') };
    }));
  for (const candidate of candidates) {
    if (candidate.surface === 'legacy') candidate.id = legacyIds.get(candidate.x + ',' + candidate.y);
  }
  return candidates.filter(candidate => candidate.id);
}

async function diagnostic(page, row, kind, leg, error, details = {}) {
  const event = {
    kind, leg, at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - rowStarted),
    message: error?.message.split('\n')[0], ...details,
  };
  row.diagnostics.push(event);
  const suffix = '-diag-' + row.diagnostics.length + '-' + kind;
  try {
    event.map = await mapSnapshot(page, leg, kind);
  } catch (error) {
    event.mapError = error.message.split('\n')[0];
  }
  try {
    await screenshot(page, row, suffix);
    event.image = row.id + suffix + '.png';
  } catch (error) {
    event.imageError = error.message.split('\n')[0];
  }
}

function installInputObservation() {
  const state = window.__cloudInput = { events: [], firstFreeMs: null, timer: null };
  for (const type of ['keydown', 'keyup']) {
    window.addEventListener(type, event => {
      if (event.code !== 'KeyW') return;
      const ms = Math.round(performance.now());
      const w = window.__nk?.W3;
      const entry = {
        type, ms, started: !!window.NekoGame?.started, w3: !!w,
        free: !!w?.free, target: event.target?.id || event.target?.nodeName,
      };
      state.events.push(entry);
      queueMicrotask(() => { entry.prevented = event.defaultPrevented; });
      if (type === 'keyup') {
        clearInterval(state.timer);
        state.timer = null;
      } else if (state.timer === null) {
        state.timer = setInterval(() => {
          if (!window.__nk?.W3?.free) return;
          state.firstFreeMs ??= Math.round(performance.now());
          clearInterval(state.timer);
          state.timer = null;
        }, 100);
      }
    }, { capture: true });
  }
}

function startTrace(leg) {
  const start = performance.now();
  const sample = () => {
    const nk = window.__nk;
    const w = nk?.W3;
    const t = w?.tr;
    const rounded = n => Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
    return window.__cloudTraceSample(leg, {
      ms: Math.round(performance.now() - start),
      place: nk?.place?.id ?? null, world: w?.actorHead()?.toArray().map(rounded) ?? null,
      trip: t ? {
        to: t.to ?? null, free: !!t.free, hold: !!t.hold, started: !!t.started,
        at: [t.x, t.y, t.z].map(rounded), progress: rounded(t.s), length: rounded(t.trip?.L),
      } : null,
    });
  };
  const timer = setInterval(() => void sample().catch(() => {}), 500);
  window.__cloudStopTrace = async keep => {
    clearInterval(timer);
    delete window.__cloudStopTrace;
    if (keep) await sample();
  };
  return sample();
}

async function visitThree(page, row, legacyIds) {
  const randomPlace = random(row.id);
  const go = page.locator('.bar [data-dk="go"]');
  const map = page.locator('#p-map');
  const visited = new Set();
  let activeTrace;
  await page.exposeBinding('__cloudTraceSample', ({ frame }, leg, point) => {
    if (frame === page.mainFrame() && activeTrace?.leg === leg && activeTrace.points.length < 600) {
      activeTrace.points.push(point);
    }
  });
  page.on('framenavigated', frame => {
    if (activeTrace && frame === page.mainFrame() && activeTrace.navigations.length < 10) {
      const url = URL.canParse(frame.url()) ? new URL(frame.url()) : null;
      activeTrace.navigations.push({
        at: new Date().toISOString(), path: url ? url.origin + url.pathname : null,
      });
    }
  });
  for (let leg = 1; leg <= 3; leg++) {
    try {
      await go.click({ timeout: 30000 });
      // Newer versions open a "go out" panel first; the map is one tap further.
      const panelMap = page.locator('#p-go [data-go-map]');
      await map.or(panelMap).filter({ visible: true }).first().waitFor();
      if (!await map.isVisible()) await panelMap.click();
      await map.waitFor({ state: 'visible' });
      const villageTab = map.locator('#zoneMapVillage[aria-selected="false"]');
      if (await villageTab.isVisible()) await villageTab.click();
    } catch (error) {
      await diagnostic(page, row, 'map-open', leg, error);
      throw error;
    }
    const origin = await page.evaluate(() => window.__nk?.place?.id);
    const forced = leg === replayLeg ? replayDestination : null;
    const reserved = leg < replayLeg ? replayDestination : null;
    const allowed = candidate => candidate.id !== origin && !visited.has(candidate.id) &&
      candidate.id !== reserved && (!forced || candidate.id === forced);
    const preferred = candidates => {
      const pins = candidates.filter(candidate => candidate.surface === 'pin' && allowed(candidate));
      const legacy = candidates.filter(candidate => candidate.surface === 'legacy' && allowed(candidate));
      return pins.length ? pins : legacy.length ? legacy : candidates.filter(allowed);
    };
    let choices = [];
    const findUntil = performance.now() + 30000;
    while (!choices.length && performance.now() < findUntil) {
      choices = preferred(await mapCandidates(map, legacyIds));
      if (!choices.length) await sleep(300);
    }
    if (!choices.length) {
      const error = Error(forced ? 'Required map destination unavailable: ' + forced :
        'No unvisited destinations available for leg ' + leg);
      await diagnostic(page, row, 'no-candidates', leg, error, { origin, forced, visited: [...visited] });
      throw error;
    }
    const choice = choices[forced ? 0 : Math.floor(randomPlace() * choices.length)];
    const record = { destination: choice.name, id: choice.id, arrived: false };
    row.visits.push(record);
    if (process.env.REPLAY_MAP === '1') row.mapStates.push(await mapSnapshot(page, leg, 'before-click'));

    // Keep the destination ID and resolve its current visible control on every
    // attempt. A compact atlas can show this destination only in the list.
    const clickUntil = performance.now() + 45000;
    const surfaces = [choice.surface];
    record.mapSurfaces = surfaces;
    let markerReady = false;
    let inputSent = false;
    let destinationMissing = false;
    let lastError;
    let clicked = false;
    const routeStarted = id => {
      const nk = window.__nk;
      return nk?.W3?.tr?.to === id || nk?.place?.id === id;
    };

    const trace = { leg, points: [], navigations: [] };
    activeTrace = trace;
    try {
      await page.evaluate(startTrace, leg);
      while (performance.now() < clickUntil) {
        const current = preferred((await mapCandidates(map, legacyIds)).filter(item => item.id === choice.id))[0];
        destinationMissing = !current;
        if (!current && !await map.isVisible()) break;
        if (current) {
          if (current.surface !== surfaces.at(-1)) surfaces.push(current.surface);
          const selector = current.surface === 'legacy'
            ? `#spots .spot:has(circle.dot[cx="${current.x}"][cy="${current.y}"])`
            : `${current.surface === 'pin' ? atlasPins : atlasList}[data-atlas="place-${current.id}"]`;
          const control = map.locator(selector + ':visible');
          const hit = current.surface === 'legacy' ? control.locator('circle.dot') : control;
          const hitSelector = '#p-map ' + selector + (current.surface === 'legacy' ? ' circle.dot' : '');
          try {
            const timeout = () => Math.max(1, Math.min(2500, clickUntil - performance.now()));
            const input = await mapMarkerInput(page, hit, hitSelector, timeout());
            markerReady = true;
            if (input === 'keyboard') await control.press('Enter', { timeout: timeout() });
            else await hit.click({ timeout: timeout() });
            inputSent = true;
            const started = await page.waitForFunction(routeStarted, choice.id, { timeout: timeout() }).catch(() => null);
            if (started) {
              await started.dispose();
              clicked = true;
              break;
            }
            if (!await map.isVisible()) break;
          } catch (error) {
            // Closing the map can delay Playwright's acknowledgement of a delivered click.
            if (await page.evaluate(routeStarted, choice.id).catch(() => false)) {
              clicked = true;
              break;
            }
            lastError = error;
          }
        }
        await sleep(150);
      }
      if (!clicked && (!inputSent || await map.isVisible())) {
        const kind = inputSent ? 'map-action' : markerReady ? 'map-input' : 'scroll-timeout';
        const error = destinationMissing && await map.isVisible()
          ? Error('Map destination disappeared: ' + choice.name)
          : lastError ?? Error('Map destination could not be activated: ' + choice.name);
        await diagnostic(page, row, kind, leg, error, { destination: choice.id, surfaces });
        throw error;
      }

      const issuedAt = new Date().toISOString();
      try {
        const arrival = await page.waitForFunction(expected => {
          const nk = window.__nk;
          return nk?.place?.id === expected && !nk.W3?.tr;
        }, choice.id, { timeout: arrivalTimeout });
        await arrival.dispose();
        record.arrived = true;
      } catch (error) {
        await page.evaluate(() => window.__cloudStopTrace?.(true)).catch(() => {});
        await diagnostic(page, row, 'arrival-timeout', leg, error, {
          destination: choice.id, origin, issuedAt, timeoutMs: arrivalTimeout,
          traceSamples: trace.points.length,
        });
        throw error;
      }
    } finally {
      const retainTrace = !record.arrived || Boolean(exactCase);
      await page.evaluate(keep => window.__cloudStopTrace?.(keep), retainTrace).catch(() => {});
      if (retainTrace) {
        record.trace = trace.points;
        record.traceNavigations = trace.navigations;
      }
      activeTrace = null;
    }
    visited.add(choice.id);
    if (leg === 3) {
      try {
        await inspect(page, row, 'final');
      } catch (error) {
        await diagnostic(page, row, 'actor-sample', leg, error);
        throw error;
      }
    }
  }
}

const startedAt = new Date().toISOString();
const browser = await boot();
const rows = [];
let rowStarted;
try {
  for (const scenario of assigned) {
    rowStarted = performance.now();
    const row = { ...scenario, readySeconds: null, visits: [], diagnostics: [] };
    if (exactCase) Object.assign(row, { arrivalTimeout, replayDestination: replayDestination || null, mapStates: [] });
    const { context, page } = await guest(browser, scenario, row);
    let step = 'prepare clock';
    try {
      await page.clock.setFixedTime(new Date(row.date));
      step = 'wait for village gate';
      await page.addInitScript(installInputObservation);
      let legacyIds;
      const enter = await ready(page, row, html => {
        legacyIds = legacyPlaceIds(html);
      });
      if (process.env.EXPECTED_GAME_VER && row.ver !== process.env.EXPECTED_GAME_VER) {
        throw Error('Unexpected game VER: ' + row.ver);
      }
      step = 'enter village';
      await enter();
      step = 'hold W and measure frame';
      const wDownAt = new Date().toISOString();
      let inputError;
      try {
        await walk(page, 'w', 4500);
      } catch (error) {
        inputError = error;
      }
      const wUpAt = new Date().toISOString();
      const input = await page.evaluate(() => {
        const state = window.__cloudInput;
        return state ? { events: state.events, firstFreeMs: state.firstFreeMs, free: !!window.__nk?.W3?.free } : null;
      }).catch(() => null);
      if (inputError || (!input?.free && input?.firstFreeMs == null)) {
        row.failures.push('Holding W did not activate free walking');
        await diagnostic(page, row, 'w-input', null, inputError, { wDownAt, wUpAt, input });
      }
      if (inputError) throw inputError;
      step = 'measure frame after W';
      try {
        await inspect(page, row, 'after-w');
      } catch (error) {
        await diagnostic(page, row, 'actor-sample', null, error);
        throw error;
      }
      step = 'verify village weather and locale';
      const wx = weather[row.weather];
      await page.waitForFunction(({ temp, label, flags }) => {
        const text = document.querySelector('#wx')?.textContent ?? '';
        return text.includes(temp + '℃') && new RegExp(label, flags).test(text);
      }, { temp: wx.temperature, label: wx.label.source, flags: wx.label.flags });
      row.observed = await page.evaluate(() => ({
        locale: window.NekoGame.LANG, clock: window.NekoGame.now(),
        weather: document.querySelector('#wx')?.textContent,
      }));
      const actualLocale = row.observed.locale === 'zh' ? 'zh-Hant' : row.observed.locale;
      if (actualLocale !== row.locale) row.failures.push('Unexpected game locale: ' + actualLocale);
      if (row.observed.clock.date !== row.date.slice(0, 10) || Math.floor(row.observed.clock.h) !== row.hour) {
        row.failures.push('Game did not use the requested JST date and hour');
      }
      // The game provides a QA speed toggle. Keep the first W hold and
      // readiness at normal speed, then accelerate the three route replays.
      row.fastRoutes = await page.locator('#setFast').evaluate(toggle => {
        if (!toggle.checked) toggle.click();
        return toggle.checked;
      }).catch(() => false);
      step = 'walk to three map destinations';
      await visitThree(page, row, legacyIds);
    } catch (error) {
      row.failures.push(step + ': ' + error.message.split('\n')[0]);
      if (exactCase) {
        const state = await mapSnapshot(page, row.visits.length, 'failure').catch(() => null);
        if (state) row.mapStates.push(state);
      }
      if (!row.diagnostics.at(-1)?.image || row.diagnostics.at(-1)?.kind === 'w-input') {
        await screenshot(page, row, '-failure').catch(() => {});
      }
    } finally {
      await collect(page, row);
      await context.close();
      row.durationSeconds = Number(((performance.now() - rowStarted) / 1000).toFixed(3));
      rows.push(row);
      console.log(JSON.stringify(row));
      await saveRows('matrix', split, rows, startedAt, { selected, full, slice });
    }
  }
} finally {
  await browser.close();
}
if (!rows.length) await saveRows('matrix', split, rows, startedAt, { selected, full, slice });
