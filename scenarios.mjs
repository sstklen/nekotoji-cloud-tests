export const sites = {
  beta: 'https://online-beta.washinmura.jp/',
  prod: 'https://online.washinmura.jp/',
};
export const locales = ['ja', 'zh-Hant', 'zh-Hans', 'en'];
const sizes = [
  { width: 390, height: 844, dpr: 2 },
  { width: 360, height: 640, dpr: 1 },
  { width: 1280, height: 720, dpr: 1 },
];
const months = [1, 4, 7, 10];
const hours = [8, 12, 17, 23];
export const weather = {
  clear: { code: 0, temperature: 16, label: /晴|clear|sunny/i },
  rain: { code: 63, temperature: 9, label: /雨|rain/i },
  snow: { code: 73, temperature: -2, label: /雪|snow/i },
  cloudy: { code: 3, temperature: 11, label: /曇|くもり|陰|阴|cloud/i },
};
const skies = Object.keys(weather);
const pad = n => String(n).padStart(2, '0');

export function targets(value = process.env.TARGET ?? 'beta') {
  if (value === 'beta') return ['beta'];
  if (value === 'prod') return ['prod'];
  if (value === 'both') return ['beta', 'prod'];
  throw Error('TARGET must be beta, prod, or both');
}

export function combinations(selected, full) {
  const tuples = full
    ? locales.flatMap((_, l) => sizes.flatMap((_, s) => months.flatMap((_, m) =>
        hours.flatMap((_, h) => skies.map((_, w) => [l, s, m, h, w])))))
    : Array.from({ length: 20 }, (_, i) => {
        const l = i % 4;
        const block = Math.floor(i / 4);
        return [l, i % 3, (l + block) % 4, (l + 2 * block) % 4, (l + 3 * block) % 4];
      });
  const ordered = full ? tuples.sort((a, b) => rank(a) - rank(b)) : tuples;
  return ordered.flatMap(([l, s, m, h, w]) => selected.map(target => ({
    id: [target, locales[l], sizes[s].width, pad(months[m]), pad(hours[h]), skies[w]].join('-'),
    target, locale: locales[l], ...sizes[s], hour: hours[h], weather: skies[w],
    date: `2026-${pad(months[m])}-15T${pad(hours[h])}:00:00+09:00`,
  })));
}

function rank([l, s, m, h, w]) {
  return (((((w * 4 + h) * 4 + m) * 3 + s) * 4 + l) * 313) % 768;
}

export function shard(env = process.env) {
  const total = Number(env.CIRCLE_NODE_TOTAL ?? env.SHARD_TOTAL ?? 1);
  const index = Number(env.CIRCLE_NODE_INDEX ?? env.SHARD_INDEX ?? 0);
  const batch = Number(env.BATCH_INDEX ?? 0);
  const batches = Number(env.BATCH_TOTAL ?? 1);
  if (!Number.isSafeInteger(batches) || batches < 1 || !Number.isSafeInteger(batch) || batch < 0 || batch >= batches) {
    throw Error('Invalid batch index / total');
  }
  if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(index) || index < 0 || index >= total) {
    throw Error('Invalid shard index / total');
  }
  return { total, index, batch, batches };
}

export function random(seed) {
  let state = 2166136261;
  for (const c of seed) state = Math.imul(state ^ c.charCodeAt(0), 16777619);
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function coverage(selected, full, slice = null) {
  if (slice === null) return combinations(selected, full);
  if (!Number.isInteger(slice) || slice < 0 || slice > 7) {
    throw Error('SLICE must be 0–7');
  }
  return combinations(['beta'], true)
    .filter((_, index) => (full ? index : Math.floor(index / 12)) % 8 === slice)
    .flatMap(row => selected.map(target => ({
      ...row, target, id: target + row.id.slice('beta'.length),
    })));
}
