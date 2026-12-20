import { boot, collect, guest, ready, samplePixels, saveRows, screenshot, walk } from './guest.mjs';
import { combinations, coverage, random, shard, targets, weather } from './scenarios.mjs';

const split = shard();
const selected = targets();
const full = process.env.FULL === '1';
const slice = [undefined, '-1'].includes(process.env.SLICE) ? null : Number(process.env.SLICE);
const exactCase = process.env.REPLAY_CASE;
const replayDestination = process.env.REPLAY_DESTINATION;
if (replayDestination && (!exactCase || replayDestination !== 'bbq')) throw Error('Invalid replay destination');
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
  await page.waitForFunction(() => {
    const canvas = document.querySelector('#cv');
    return canvas && Number(getComputedStyle(canvas).opacity) >= .99;
  }, null, { timeout: 20000 });
  // The arrival callback precedes the fade cut and the renderer updates the
  // camera matrices on a subsequent frame. Wait for the composited image.
  await page.waitForFunction(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
  }), null, { timeout: 20000 });
  const image = await screenshot(page, row, '-' + phase);
  const view = await page.evaluate(() => {
    const canvas = document.querySelector('#cv');
    const w = window.__nk?.W3;
    const head = w?.actorHead();
    const p = head && w.proj(head, 0);
    const inside = !!p && p.x >= 0 && p.y >= 0 && p.x < innerWidth && p.y < innerHeight;
    const rect = canvas?.getBoundingClientRect();
    const groundPoints = [];
    if (rect) {
      for (const fy of [.61, .67, .73, .79, .85]) {
        for (const fx of [.12, .23, .34, .45, .56, .67, .78, .89]) {
          const x = Math.floor(rect.left + fx * rect.width);
          const y = Math.floor(rect.top + fy * rect.height);
          if (document.elementFromPoint(x, y) === canvas) groundPoints.push([x, y]);
        }
      }
    }
    return {
      actor: { inside, point: p, world: head?.toArray(), free: !!w?.free },
      groundPoints, place: window.__nk?.place?.id,
    };
  });
  const ground = samplePixels(image, view.groundPoints);
  row.views ??= [];
  row.views.push({ phase, place: view.place, actor: view.actor, ground });
  if (!view.actor.inside) row.failures.push(phase + ': projected avatar outside viewport or W3 absent');
  if (ground.points < 5) row.failures.push(phase + ': insufficient unobstructed ground samples');
  if (ground.white >= .95) row.failures.push(phase + ': ground sample almost entirely white');
}

async function mapSnapshot(page, leg, phase) {
  return page.evaluate(({ leg, phase }) => {
    const panel = document.querySelector('#p-map');
    if (!panel) return { leg, phase, panel: null };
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
      tabs: [...panel.querySelectorAll('.region-switch [aria-selected]')].map(node => ({
        id: node.id, label: node.textContent, selected: node.getAttribute('aria-selected'),
      })),
      place: window.__nk?.place?.id,
      trip: trip ? { to: trip.to, free: !!trip.free, held: !!trip.hold } : null,
      controls,
    };
  }, { leg, phase });
}

async function visitThree(page, row) {
  const randomPlace = random(row.id);
  const go = page.locator('.bar [data-dk="go"]');
  const map = page.locator('#p-map');
  const visited = new Set();
  for (let leg = 1; leg <= 3; leg++) {
    await go.click({ timeout: 30000 });
    await map.waitFor({ state: 'visible' });
    const villageTab = map.locator('#zoneMapVillage[aria-selected="false"]');
    if (await villageTab.isVisible()) await villageTab.click();
    const atlas = map.locator('#tripAtlas');
    const pins = '.atlasStage button.atlasPin[data-atlas^="place-"]';
    const oldDots = '#spots .spot[role="button"] circle.dot';
    const seats = '#tripAtlas .atlasSide button[data-atlas^="place-"]';
    const destinations = [pins, oldDots, seats].map(selector => selector + ':visible').join(', ');
    await map.locator(destinations).first().waitFor({ timeout: 30000 });
    const origin = await page.evaluate(() => {
      const place = window.__nk?.place;
      return { id: place?.id ?? null, map: place?.map?.join(',') ?? null };
    });
    const usesAtlas = await atlas.isVisible();
    let markers = map.locator((usesAtlas ? pins : oldDots) + ':visible');

    function readCandidates(elements, useAtlas) {
      return elements.map(node => {
        if (useAtlas) {
          const id = node.dataset.atlas.slice(6);
          return { id, key: id, name: node.title };
        }
        const spot = node.closest('.spot');
        const x = Number(node.getAttribute('cx'));
        const y = Number(node.getAttribute('cy'));
        return { x, y, key: x + ',' + y, name: spot.getAttribute('aria-label'), here: spot.classList.contains('here') };
      });
    }
    const remaining = places => places.filter(place =>
      !place.here && place.id !== origin.id && place.key !== origin.map && !visited.has(place.key));
    let choices = remaining(await markers.evaluateAll(readCandidates, usesAtlas));
    let inAtlasList = false;
    const forced = leg === 1 ? replayDestination : null;
    const isForced = place => usesAtlas ? place.id === forced : place.name?.includes('日帰りBBQエリア');
    if (usesAtlas && (!choices.length || (forced && !choices.some(isForced)))) {
      inAtlasList = true;
      markers = map.locator(seats + ':visible');
      choices = remaining(await markers.evaluateAll(readCandidates, true));
    }
    if (forced) choices = choices.filter(isForced);
    if (!choices.length) {
      if (forced) throw Error('Required map destination unavailable: ' + forced);
      throw Error('No unvisited destinations available for leg ' + leg);
    }
    const choice = forced ? choices[0] : choices[Math.floor(randomPlace() * choices.length)];
    if (forced) choice.id = forced;
    visited.add(choice.key);
    const record = { destination: choice.name, id: choice.id ?? null, arrived: false };
    row.visits.push(record);
    if (process.env.REPLAY_MAP === '1') row.mapStates.push(await mapSnapshot(page, leg, 'before-click'));
    const spot = usesAtlas
      ? atlas.locator(`${inAtlasList ? '.atlasSide button' : '.atlasStage button.atlasPin'}[data-atlas="place-${choice.id}"]`)
      : map.locator(`#spots .spot:has(circle.dot[cx="${choice.x}"][cy="${choice.y}"])`);
    const hit = usesAtlas ? spot : spot.locator('circle.dot');
    await hit.scrollIntoViewIfNeeded({ timeout: 30000 });
    const box = await hit.boundingBox();
    if (!box) throw Error('Map destination disappeared: ' + choice.name);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const hitsSpot = await spot.evaluate((marker, { x, y }) =>
      marker.contains(document.elementFromPoint(x, y)), { x, y });
    if (hitsSpot) await page.mouse.click(x, y);
    else await spot.press('Enter');
    const arrival = await page.waitForFunction(({ current, expected }) => {
      const nk = window.__nk;
      const place = nk?.place?.id;
      const trip = nk?.W3?.tr;
      return place && place !== current && (!expected || place === expected) && !trip ? place : null;
    }, { current: origin.id, expected: choice.id }, { timeout: arrivalTimeout });
    record.id = await arrival.jsonValue();
    await arrival.dispose();
    record.arrived = true;
    if (leg === 3) await inspect(page, row, 'final');
  }
}

const startedAt = new Date().toISOString();
const browser = await boot();
const rows = [];
try {
  for (const scenario of assigned) {
    const start = performance.now();
    const row = { ...scenario, readySeconds: null, visits: [] };
    if (exactCase) Object.assign(row, { arrivalTimeout, replayDestination: replayDestination || null, mapStates: [] });
    const { context, page } = await guest(browser, scenario, row);
    let step = 'prepare clock';
    try {
      await page.clock.setFixedTime(new Date(row.date));
      step = 'wait for village gate';
      const enter = await ready(page, row);
      step = 'enter village';
      await enter();
      step = 'hold W and measure frame';
      await walk(page, 'w', 3000);
      await page.waitForFunction(() => window.NekoGame?.started && window.__nk?.W3);
      await inspect(page, row, 'after-w');
      if (!row.views[0].actor.free) row.failures.push('Holding W did not activate free walking');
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
      await visitThree(page, row);
    } catch (error) {
      row.failures.push(step + ': ' + error.message.split('\n')[0]);
      if (exactCase) {
        const state = await mapSnapshot(page, row.visits.length, 'failure').catch(() => null);
        if (state) row.mapStates.push(state);
      }
      await screenshot(page, row, '-failure').catch(() => {});
    } finally {
      await collect(page, row);
      await context.close();
      row.durationSeconds = Number(((performance.now() - start) / 1000).toFixed(3));
      rows.push(row);
      console.log(JSON.stringify(row));
      await saveRows('matrix', split, rows, startedAt, { selected, full, slice });
    }
  }
} finally {
  await browser.close();
}
if (!rows.length) await saveRows('matrix', split, rows, startedAt, { selected, full, slice });
