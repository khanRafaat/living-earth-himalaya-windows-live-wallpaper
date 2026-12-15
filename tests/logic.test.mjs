// Logic tests for weather, wind and weather transitions. Run: node tests/logic.test.mjs
// They load the real source files with stubbed browser APIs, so they use no GPU and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = new URL('../src/', import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || 'value'}: got ${a}, expected ${b} ± ${eps}`);

/** Loads the given source files into a fresh fake browser. */
function load(files, { search = '', fetch: fetchStub } = {}) {
  const store = new Map();
  const clock = { offset: 0 };
  class FakeDate extends Date {
    static now() {
      return Date.now() + clock.offset;
    }
  }
  const intervals = new Set();
  const ctx = {
    console,
    URLSearchParams,
    AbortController,
    Date: FakeDate,
    setTimeout,
    clearTimeout,
    setInterval: (fn) => {
      intervals.add(fn);
      return fn;
    },
    clearInterval: (fn) => intervals.delete(fn),
    fetch: fetchStub,
    navigator: { onLine: true },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    location: { search },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of files) vm.runInContext(readFileSync(new URL(f, SRC), 'utf8'), ctx, { filename: f });
  return { LE: ctx.LE, ctx, store, clock, tick: () => [...intervals].forEach((fn) => fn()) };
}

/** A minimal Open-Meteo response. */
function apiResponse(cur) {
  const time = Math.floor(Date.now() / 1000);
  return {
    timezone: 'Asia/Dhaka',
    current: { time, weather_code: 1, ...cur },
    hourly: { time: [time], weather_code: [1], cloud_cover_low: [55], wind_speed_700hPa: [99] },
    daily: {},
  };
}
const ok = (cur) => ({ ok: true, status: 200, json: async () => apiResponse(cur) });

function newWeather(fetchStub, overrides = {}) {
  const h = load(['config.js', 'services/storage.js', 'services/weather.js'], { fetch: fetchStub });
  const cfg = Object.assign({}, h.LE.config.weather, { refreshMinutes: 0.0015, retryMinMinutes: 0.0015 }, overrides);
  return { ...h, weather: new h.LE.WeatherService(cfg) };
}

function newEnv(search = '') {
  const h = load(['config.js', 'services/astronomy.js', 'engine/environment.js'], { search });
  const env = new h.LE.Environment(h.LE.config);
  const when = new Date('2026-11-03T06:00:00Z');
  let t = 0;
  const advance = (seconds, dt = 0.5, each) => {
    for (let i = 0; i < seconds / dt; i++) {
      t += dt;
      const s = env.update(when, dt, t);
      if (each) each(s, t);
    }
    return env.state;
  };
  return { ...h, env, advance, cfg: h.LE.config };
}

// ---------------------------------------------------------------- weather service
test('requests and parses upper winds and cloud layers as current values', async () => {
  let url = '';
  const { weather } = newWeather(async (u) => {
    url = u;
    return ok({ cloud_cover_low: 10, cloud_cover_mid: 7, cloud_cover_high: 97, visibility: 9800, wind_speed_850hPa: 5.9, wind_direction_850hPa: 360, wind_speed_700hPa: 21.7, wind_direction_700hPa: 270, wind_speed_300hPa: 78, wind_direction_300hPa: 266 });
  });
  weather.start(23.7, 90.4);
  await sleep(30);
  weather.stop();
  const current = new URL(url).searchParams.get('current').split(',');
  const hourly = new URL(url).searchParams.get('hourly').split(',');
  for (const v of ['wind_speed_850hPa', 'wind_direction_700hPa', 'wind_speed_300hPa']) {
    assert.ok(current.includes(v), `current has ${v}`);
    assert.ok(hourly.includes(v), `hourly has ${v}`);
  }
  for (const v of ['visibility', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high']) assert.ok(current.includes(v), `current has ${v}`);
  const r = weather.current();
  assert.equal(r.cloudLow, 10);
  assert.equal(r.cloudHigh, 97);
  assert.equal(r.visibility, 9800);
  assert.equal(r.wind700, 21.7);
  assert.equal(r.dir300, 266);
});

test('falls back to the hourly value when a current value is missing', async () => {
  const { weather } = newWeather(async () => ok({}));
  weather.start(23.7, 90.4);
  await sleep(30);
  weather.stop();
  assert.equal(weather.current().cloudLow, 55);
  assert.equal(weather.current().wind700, 99);
});

test('keeps refetching on its interval, and new data reaches listeners', async () => {
  let n = 0;
  const { weather } = newWeather(async () => ok({ cloud_cover_low: ++n * 10 }));
  const seen = [];
  weather.onUpdate((w) => {
    const c = w.current();
    if (c && seen[seen.length - 1] !== c.cloudLow) seen.push(c.cloudLow);
  });
  weather.start(23.7, 90.4);
  await sleep(450);
  weather.stop();
  assert.ok(n >= 3, `fetched ${n} times`);
  assert.deepEqual(seen.slice(0, 3), [10, 20, 30]);
});

test('a fresh start drops the saved forecast and asks the API at once', async () => {
  let calls = 0;
  const { weather } = newWeather(async () => (calls++, ok({ temperature_2m: 30 })), { refreshMinutes: 100 });
  weather.start(23.7, 90.4);
  await sleep(30);
  weather.stop();
  assert.equal(calls, 1);
  weather.start(23.7, 90.4, true);
  assert.equal(weather.current(), null, 'the old forecast is gone');
  await sleep(30);
  weather.stop();
  assert.equal(calls, 2, 'it fetched even though the saved forecast was recent');
  assert.equal(weather.current().temp, 30);
});

test('with the same weather data the sky is the same at dawn and at noon; only the valley mist burns off by day', () => {
  const record = { code: 1, cloud: 20, humidity: 80, visibility: 20000, windSpeed: 8, windDir: 270, precip: 0, temp: 20 };
  const skyAt = (iso) => {
    const { env, LE } = newEnv();
    env.setWeather(record, 'live');
    env.update(new Date(iso), 0.5, 1);
    assert.ok(LE);
    return { ...env.w };
  };
  const dawn = skyAt('2026-11-03T00:05:00Z'); // 06:05 in Dhaka, about sunrise
  const noon = skyAt('2026-11-03T06:30:00Z');
  const byDay = ['mist', 'mistTop', 'fog', 'fogTop']; // (2026-11-18, the user: "too much fog for current time")
  for (const k of Object.keys(noon)) if (!byDay.includes(k)) assert.equal(dawn[k], noon[k], k);
  assert.ok(noon.mist < dawn.mist * 0.3 && noon.mistTop < dawn.mistTop, `the humid air's mist at dawn ${dawn.mist}, at noon ${noon.mist}`);
});

test('clouds keep their true speed when frames are seconds apart', () => {
  const record = { code: 2, cloud: 40, windSpeed: 20, windDir: 270, precip: 0, temp: 20 };
  const moved = (dt) => {
    const { env, advance } = newEnv();
    env.setWeather(record, 'live');
    advance(8, 0.5);
    const before = [...env.windOffset];
    const coverBefore = [...env.coverOffset];
    advance(100, dt);
    return [env.windOffset[0] - before[0], env.coverOffset[0] - coverBefore[0]];
  };
  const smooth = moved(0.5);
  const slow = moved(4);
  assert.ok(Math.abs(smooth[0]) > 0.1, 'the deck moved');
  assert.ok(Math.abs(slow[0] / smooth[0] - 1) < 0.02, `deck: ${smooth[0]} vs ${slow[0]}`);
  assert.ok(Math.abs(smooth[1] / smooth[0] - 0.7) < 0.01, 'cover travels slower than the shapes');
});

test('a location with no matching cache drops the old weather at once', async () => {
  const { weather } = newWeather(async () => ok({ temperature_2m: 30 }));
  weather.start(23.7, 90.4);
  await sleep(30);
  assert.equal(weather.current().temp, 30);
  weather.stop();
  const later = newWeatherAfter(weather);
  assert.equal(later, null);
});
function newWeatherAfter(weather) {
  weather.cfg.refreshMinutes = 100;
  weather.start(51.5, -0.1); // no cache for here; the stubbed fetch has not answered yet
  const r = weather.current();
  weather.stop();
  return r;
}

test('a slow response for the old location is discarded and not cached', async () => {
  const pending = [];
  const { weather, store } = newWeather((u) => new Promise((resolve) => pending.push({ u, resolve })), { refreshMinutes: 100 });
  weather.start(23.7, 90.4);
  await sleep(10);
  weather.start(51.5, -0.1);
  await sleep(10);
  assert.equal(pending.length, 2);
  assert.match(pending[0].u, /latitude=23\.7/);
  pending[1].resolve(ok({ temperature_2m: 11 }));
  await sleep(10);
  pending[0].resolve(ok({ temperature_2m: 99 })); // ignores the abort, like a response already on its way
  await sleep(10);
  weather.stop();
  assert.equal(weather.current().temp, 11);
  const saved = JSON.parse(store.get('le3840.weather.v2'));
  assert.equal(saved.current.temp, 11);
  assert.equal(saved.lat, 51.5);
});

test('never runs two fetches at once', async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const { weather } = newWeather(
    async () => {
      calls++;
      active++;
      peak = Math.max(peak, active);
      await sleep(40);
      active--;
      return ok({});
    },
    { refreshMinutes: 100 }
  );
  weather.start(23.7, 90.4);
  await sleep(5);
  weather.refreshNow();
  weather.refreshNow();
  await sleep(10);
  weather.refreshNow();
  await sleep(70);
  weather.stop();
  assert.equal(peak, 1);
  assert.equal(calls, 1);
});

test('after the PC sleeps, the minute tick refetches overdue data', async () => {
  let calls = 0;
  const { weather, clock, tick } = newWeather(async () => (calls++, ok({})), { refreshMinutes: 15 });
  weather.start(23.7, 90.4);
  await sleep(20);
  assert.equal(calls, 1);
  tick();
  await sleep(20);
  assert.equal(calls, 1, 'not overdue yet');
  clock.offset = 2 * 3600e3; // two hours pass while timers were frozen
  tick();
  await sleep(20);
  weather.stop();
  assert.equal(calls, 2);
});

test('the minute tick respects the retry back-off after a failure', async () => {
  let calls = 0;
  const { weather, tick } = newWeather(async () => (calls++, { ok: false, status: 500 }), { retryMinMinutes: 10, refreshMinutes: 15 });
  weather.start(23.7, 90.4);
  await sleep(20);
  assert.equal(calls, 1);
  tick();
  tick();
  await sleep(20);
  weather.stop();
  assert.equal(calls, 1);
});

test('age stays at zero if the clock moves backwards', async () => {
  const { weather, clock } = newWeather(async () => ok({}), { refreshMinutes: 15 });
  weather.start(23.7, 90.4);
  await sleep(20);
  clock.offset = -3600e3;
  assert.equal(weather.ageMs(), 0);
  assert.equal(weather.current().ageMs, 0);
  weather.stop();
});

// ---------------------------------------------------------------- cloud layers
test('thin high cloud is not drawn as a heavy deck', () => {
  const { env, advance } = newEnv();
  env.setWeather({ code: 3, cloud: 97, cloudLow: 10, cloudMid: 7, cloudHigh: 97 }, 'live');
  const w = advance(0.5).weather;
  near(w.coverage, 1 - 0.9 * 0.93, 0.001, 'deck cover');
  near(w.overcast, 0, 0.001, 'overcast');
  near(w.cirrus, 0.97, 0.001, 'cirrus');
});

test('a real low overcast still draws as overcast', () => {
  const { env, advance } = newEnv();
  env.setWeather({ code: 3, cloud: 100, cloudLow: 95, cloudMid: 40, cloudHigh: 20 }, 'live');
  assert.ok(advance(0.5).weather.coverage >= 0.9);
});

test('high cloud alone does not add deck cloud under the partly cloudy code', () => {
  const { env, advance } = newEnv();
  env.setWeather({ code: 2, cloud: 45, cloudLow: 0, cloudMid: 0, cloudHigh: 45 }, 'live');
  near(advance(0.5).weather.coverage, 0, 0.001, 'deck cover');
});

test('presets and records without layers behave as before', () => {
  const { env, advance, LE } = newEnv();
  env.setWeather(LE.weatherPresets.overcast, 'preview');
  assert.ok(advance(0.5).weather.coverage >= 0.9);
  const b = newEnv();
  b.env.setWeather({ code: 2, cloud: 10 }, 'live');
  near(b.advance(0.5).weather.coverage, 0.3, 0.001, 'code 2 floor');
});

// ---------------------------------------------------------------- real wind on each layer
const WIND = { code: 1, cloudLow: 10, cloudMid: 7, windSpeed: 7, windDir: 90, wind850: 36, dir850: 270, wind700: 36, dir700: 270, wind300: 72, dir300: 180 };

function driftPerSecond(env, advance) {
  advance(1); // settle (first update snaps to the targets)
  const a = { deck: [...env.windOffset], cirrus: [...env.cirrusOffset], mist: [...env.mistOffset] };
  advance(100);
  return {
    deck: [(env.windOffset[0] - a.deck[0]) / 100, (env.windOffset[2] - a.deck[2]) / 100],
    cirrus: [(env.cirrusOffset[0] - a.cirrus[0]) / 100, (env.cirrusOffset[1] - a.cirrus[1]) / 100],
    mist: [(env.mistOffset[0] - a.mist[0]) / 100, (env.mistOffset[2] - a.mist[2]) / 100],
  };
}

test('clouds move at real speed and direction at slider 1', () => {
  const { env, advance, cfg } = newEnv();
  assert.equal(cfg.atmosphere.cloudSpeed, 1);
  cfg.render.heading = 0;
  env.setWeather(WIND, 'live');
  const d = driftPerSecond(env, advance);
  // wind from 270° at 36 km/h blows east (+x) at 0.01 km/s. The noise offset runs the opposite way.
  near(d.deck[0], -0.01, 1e-6, 'deck x');
  near(d.deck[1], 0, 1e-6, 'deck z');
  // cirrus: 72 km/h from 180° blows north (+z)
  near(d.cirrus[0], 0, 1e-6, 'cirrus x');
  near(d.cirrus[1], -0.02, 1e-6, 'cirrus z');
  // mist stays on the 10 m wind: 7 km/h from 90° blows west, at 0.55 of the wind speed
  near(d.mist[0], (7 / 3600) * 0.55, 1e-6, 'mist x');
});

test('directions follow the view heading', () => {
  const { env, advance, cfg } = newEnv();
  cfg.render.heading = 90; // looking east, so a wind blowing east moves away from the viewer (+z)
  env.setWeather(WIND, 'live');
  const d = driftPerSecond(env, advance);
  near(d.deck[0], 0, 1e-6, 'deck x');
  near(d.deck[1], -0.01, 1e-6, 'deck z');
});

test('the slider is a straight time-lapse multiplier', () => {
  const { env, advance, cfg } = newEnv();
  cfg.render.heading = 0;
  cfg.atmosphere.cloudSpeed = 5;
  env.setWeather(WIND, 'live');
  near(driftPerSecond(env, advance).deck[0], -0.05, 1e-6, 'deck x');
});

test('the deck follows the wind of the layer holding the cloud', () => {
  const speedAt = (cloudLow, cloudMid) => {
    const { env, advance, cfg } = newEnv();
    cfg.render.heading = 0;
    env.setWeather({ code: 1, cloudLow, cloudMid, wind850: 36, dir850: 270, wind700: 72, dir700: 270 }, 'live');
    return -driftPerSecond(env, advance).deck[0] * 3600;
  };
  near(speedAt(50, 0), 36, 0.01, 'low cloud only');
  near(speedAt(0, 50), 72, 0.01, 'mid cloud only');
  near(speedAt(0, 0), 72, 0.01, 'no deck: 700 hPa');
  near(speedAt(30, 30), 54, 0.01, 'equal layers');
});

test('without upper winds, the deck uses surface wind × 2.4 and cirrus × 1.7', () => {
  const { env, advance, cfg, LE } = newEnv();
  cfg.render.heading = 0;
  env.setWeather({ code: 1, windSpeed: 20, windDir: 270 }, 'live');
  const d = driftPerSecond(env, advance);
  near(d.deck[0], (-20 * 2.4) / 3600, 1e-6, 'deck x');
  near(d.cirrus[0], (-20 * 2.4 * 1.7) / 3600, 1e-6, 'cirrus x');
  assert.ok(LE.weatherPresets.clear.wind700 === undefined);
});

test('a wind change takes the short way round', () => {
  const { env, advance, cfg } = newEnv();
  cfg.render.heading = 0;
  env.setWeather({ code: 1, wind700: 36, dir700: 350 }, 'live');
  advance(1);
  env.setWeather({ code: 1, wind700: 36, dir700: 10 }, 'live');
  let lowest = Infinity;
  advance(120, 0.5, () => {
    lowest = Math.min(lowest, Math.hypot(env.w.deckE, env.w.deckN));
    // from the north side all the way: blowing south, never north
    assert.ok(env.w.deckN < 0);
  });
  assert.ok(lowest > 30, `speed stayed up, lowest ${lowest}`);
});

test('offsets wrap without resetting to zero', () => {
  const { env, advance, cfg } = newEnv();
  cfg.render.heading = 0;
  env.setWeather(WIND, 'live');
  advance(1);
  env.windOffset[0] = -4999.999;
  env.cirrusOffset[1] = -6249.999;
  advance(1);
  assert.ok(env.windOffset[0] > -1 && env.windOffset[0] < 0, `deck ${env.windOffset[0]}`);
  assert.ok(env.cirrusOffset[1] > -1 && env.cirrusOffset[1] < 0, `cirrus ${env.cirrusOffset[1]}`);
});

test('wrap periods are whole tiles of every noise frequency they feed', () => {
  const whole = (x) => Math.abs(x - Math.round(x)) < 1e-6;
  const deck = [0.0042, 0.1, 0.14, 0.027, 0.5, 0.045, 0.011, 0.004];
  for (const f of deck) assert.ok(whole(5000 * f), `deck ${f}`);
  const mist = [0.3, 1, 0.3 * 2.9, 2.9, 0.6 * 0.45, 0.6 * 1.3];
  for (const f of mist) assert.ok(whole(5000 * f), `mist ${f}`);
  const cirrus = [0.016, 0.016 * 0.33, 0.016 * 3.1];
  for (const f of cirrus) assert.ok(whole(6250 * f), `cirrus ${f}`);
});

// ---------------------------------------------------------------- dynamic weather changes
const CLEAR = { code: 0, cloud: 0, cloudLow: 0, cloudMid: 0, cloudHigh: 0, humidity: 50, windSpeed: 8, windDir: 270, wind850: 20, dir850: 270, wind700: 30, dir700: 270 };
const RAIN = { ...CLEAR, code: 63, cloud: 100, cloudLow: 90, cloudMid: 80, precip: 3 };
const STORM = { ...CLEAR, code: 95, cloud: 100, cloudLow: 95, cloudMid: 90, precip: 6 };

function settledOn(rec, search) {
  const h = newEnv(search);
  h.cfg.render.heading = 0;
  h.env.setWeather(rec, 'live');
  h.advance(1);
  return h;
}

test('a change eases in instead of starting suddenly', () => {
  const { env, advance } = settledOn(CLEAR);
  env.setWeather({ ...CLEAR, code: 3, cloudLow: 95 }, 'live');
  const after5 = advance(5).weather.coverage;
  // a plain blend (the old behaviour) would already be 5.4% of the way there
  assert.ok(after5 < 0.95 * 0.02, `after 5 s: ${after5}`);
  const after120 = advance(115).weather.coverage;
  assert.ok(after120 > 0.5, `after 2 min: ${after120}`);
});

test('rain waits for the clouds, then builds', () => {
  const { env, advance } = settledOn(CLEAR);
  env.setWeather(RAIN, 'live');
  let coverWhenRainStarts = null;
  advance(600, 0.5, (s) => {
    if (coverWhenRainStarts === null && s.weather.rain > 0.02) coverWhenRainStarts = s.weather.coverage;
  });
  assert.ok(coverWhenRainStarts >= 0.4, `cover when rain began: ${coverWhenRainStarts}`);
  near(env.state.weather.rain, 0.6, 0.01, 'final rain');
});

test('lightning waits for dark clouds', () => {
  const { env, advance } = settledOn(CLEAR);
  env.setWeather(STORM, 'live');
  let firstFlash = null;
  advance(600, 0.1, (s) => {
    if (firstFlash === null && s.weather.flash > 0.01) firstFlash = { dark: s.weather.cloudDark, cover: s.weather.coverage };
  });
  assert.ok(firstFlash, 'lightning happened');
  assert.ok(firstFlash.dark >= 0.25, `dark ${firstFlash.dark}`);
});

test('the sky holds until the rain has eased, then clears slowly', () => {
  const { env, advance } = settledOn(RAIN);
  env.setWeather({ ...CLEAR }, 'live');
  let coverWhenRainEnds = null;
  let rainEndedAt = null;
  advance(1500, 0.5, (s, t) => {
    if (coverWhenRainEnds === null && s.weather.rain < 0.05) {
      coverWhenRainEnds = s.weather.coverage;
      rainEndedAt = t;
    }
  });
  assert.ok(coverWhenRainEnds > 0.7, `cover when the rain ended: ${coverWhenRainEnds}`);
  assert.ok(rainEndedAt < 300, `rain ended after ${rainEndedAt} s`);
  near(env.state.weather.coverage, 0, 0.01, 'clear in the end');
});

test('clearing takes longer than building', () => {
  const timeToHalf = (from, to) => {
    const { env, advance } = settledOn(from);
    env.setWeather(to, 'live');
    let at = null;
    const start = env.state.weather.coverage;
    const end = to.cloudLow / 100;
    advance(1500, 0.5, (s, t) => {
      if (at === null && Math.abs(s.weather.coverage - start) >= Math.abs(end - start) / 2) at = t;
    });
    return at;
  };
  const A = { ...CLEAR, code: 2, cloudLow: 0 };
  const B = { ...CLEAR, code: 2, cloudLow: 60 };
  const build = timeToHalf(A, B);
  const clear = timeToHalf(B, A);
  assert.ok(clear > build * 1.4, `build ${build} s, clear ${clear} s`);
});

test('strong wind brings a change sooner than still air', () => {
  const timeToHalf = (wind) => {
    const from = { ...CLEAR, code: 2, wind700: wind, wind850: wind };
    const { env, advance } = settledOn(from);
    env.setWeather({ ...from, cloudLow: 60 }, 'live');
    let at = null;
    advance(1500, 0.5, (s, t) => {
      if (at === null && s.weather.coverage >= 0.3) at = t;
    });
    return at;
  };
  const calm = timeToHalf(5);
  const strong = timeToHalf(80);
  assert.ok(strong < calm * 0.6, `strong ${strong} s, calm ${calm} s`);
});

test('a storm arrives faster than light cloud in the same wind', () => {
  const timeTo = (rec) => {
    const { env, advance } = settledOn(CLEAR);
    env.setWeather(rec, 'live');
    let at = null;
    advance(1500, 0.5, (s, t) => {
      if (at === null && s.weather.coverage >= 0.4) at = t;
    });
    return at;
  };
  const storm = timeTo(STORM);
  const cloud = timeTo({ ...CLEAR, code: 3, cloudLow: 95, cloudMid: 90 });
  assert.ok(storm < cloud * 0.85, `storm ${storm} s, cloud ${cloud} s`);
});

test('a front arrives from upwind, then fades away', () => {
  const { env, advance } = settledOn(CLEAR); // heading 0, wind from 270° blows towards +x: upwind is −x
  near(env.state.coverFront[0], 0, 1e-12, 'no lean in settled weather');
  env.setWeather({ ...CLEAR, code: 3, cloudLow: 95 }, 'live');
  let peak = 0;
  let last = 0;
  let biggestStep = 0;
  advance(1500, 0.5, (s) => {
    const x = s.coverFront[0];
    assert.ok(x <= 1e-9, `more cover on the upwind (−x) side, got ${x}`);
    biggestStep = Math.max(biggestStep, Math.abs(x - last));
    last = x;
    peak = Math.min(peak, x);
  });
  assert.ok(peak * 40 < -0.15, `lean at 40 km peaked at ${peak * 40}`);
  assert.ok(biggestStep * 40 < 0.01, `lean changes gently: ${biggestStep * 40} per 0.5 s`);
  near(env.state.coverFront[0] * 40, 0, 0.001, 'gone once the change is done');
});

test('clearing starts from the upwind side', () => {
  const { env, advance } = settledOn({ ...CLEAR, code: 3, cloudLow: 95 });
  env.setWeather(CLEAR, 'live');
  let peak = 0;
  advance(300, 0.5, (s) => (peak = Math.max(peak, s.coverFront[0])));
  assert.ok(peak * 40 > 0.1, `less cover upwind means a positive x lean: ${peak * 40}`);
});

test('no lean in still air, where the wind direction means nothing', () => {
  const calm = { ...CLEAR, wind850: 0, wind700: 0 };
  const { env, advance } = settledOn(calm);
  env.setWeather({ ...calm, code: 3, cloudLow: 95 }, 'live');
  advance(300, 0.5, (s) => assert.equal(Math.hypot(s.coverFront[0], s.coverFront[1]), 0));
});

// ---------------------------------------------------------------- wind in the trees
function windAmtRange(rec, seconds = 600) {
  const { env, advance, cfg } = settledOn(rec);
  cfg.render.heading = 0;
  let lo = Infinity;
  let hi = 0;
  advance(seconds, 0.5, (s) => {
    lo = Math.min(lo, s.windAmt);
    hi = Math.max(hi, s.windAmt);
  });
  return { lo, hi, env };
}

test('tree response rises with real wind, and still air is nearly still', () => {
  const still = windAmtRange({ code: 1, windSpeed: 0.2, gusts: 0.3, windDir: 270 });
  const light = windAmtRange({ code: 1, windSpeed: 5, gusts: 5, windDir: 270 });
  const fresh = windAmtRange({ code: 1, windSpeed: 15, gusts: 15, windDir: 270 });
  const gale = windAmtRange({ code: 1, windSpeed: 40, gusts: 40, windDir: 270 });
  assert.ok(still.hi < 0.001, `still ${still.hi}`);
  assert.ok(light.hi > 0.1 && light.hi < fresh.hi && fresh.hi < gale.hi, `${light.hi} ${fresh.hi} ${gale.hi}`);
});

test('gusts come from the real gust speed, with lulls between them', () => {
  const r = windAmtRange({ code: 1, windSpeed: 6, gusts: 30, windDir: 270 });
  const steady = windAmtRange({ code: 1, windSpeed: 6, gusts: 6, windDir: 270 });
  assert.ok(r.hi > steady.hi * 1.5, `gust ${r.hi} vs steady ${steady.hi}`);
  assert.ok(r.lo < r.hi * 0.6, `lull ${r.lo} vs gust ${r.hi}`);
});

test('the slider scales the tree response, and 0 turns it off', () => {
  const at = (v) => {
    const { env, advance, cfg } = settledOn({ code: 1, windSpeed: 10, gusts: 10, windDir: 270 });
    cfg.atmosphere.treeWind = v;
    return advance(1).windAmt;
  };
  assert.equal(at(0), 0);
  near(at(2), at(1) * 2, 1e-9, 'twice as strong');
});

test('gust fronts travel downwind at gust speed', () => {
  const { env, advance, cfg } = settledOn({ code: 1, windSpeed: 36, gusts: 36, windDir: 270 });
  cfg.render.heading = 0;
  advance(30);
  near(env.state.gustDir[0], 1, 1e-6, 'wind from 270° blows towards +x');
  near(env.state.gustDir[1], 0, 1e-6, 'z');
  const a = env.gustTravel[0];
  advance(100);
  near(env.gustTravel[0] - a, 0.014 * 100, 1e-6, 'km in 100 s at 36 km/h × 1.4');
});

test('tree wind direction changes slowly, by the short way', () => {
  const { env, advance, cfg } = settledOn({ code: 1, windSpeed: 20, gusts: 20, windDir: 270 });
  cfg.render.heading = 0;
  env.setWeather({ code: 1, windSpeed: 20, gusts: 20, windDir: 350 }, 'live');
  advance(60);
  const early = (Math.atan2(env.state.gustDir[0], env.state.gustDir[1]) * 180) / Math.PI;
  // towards 170° (from 350°), starting from 90°: only a little of the way after a minute
  assert.ok(early > 89 && early < 125, `after 1 min ${early}°`);
  advance(1800);
  const late = (Math.atan2(env.state.gustDir[0], env.state.gustDir[1]) * 180) / Math.PI;
  near(late, 170, 1, 'after 30 min');
});

// ---------------------------------------------------------------- sun and moon
// US Naval Observatory times for Dhaka (23.7104, 90.4074, UTC+6), fetched on 2026-11-03
const USNO_DHAKA = [
  ['2026-11-03', '00:23', '13:34', '06:05', '17:18'],
  ['2026-11-10', '06:57', '17:45', '06:09', '17:15'],
  ['2026-11-17', '12:18', '23:51', '06:14', '17:12'],
  ['2026-11-24', '16:44', '05:46', '06:19', '17:11'],
  ['2026-12-01', null, '12:10', '06:24', '17:11'],
  ['2026-12-15', '10:50', '22:36', '06:33', '17:14'],
  ['2027-01-05', '04:36', '15:12', '06:42', '17:26'],
  ['2027-02-01', '02:31', '13:08', '06:39', '17:45'],
  ['2027-03-20', '16:08', '04:22', '06:03', '18:09'],
  ['2027-04-01', '02:15', '13:18', '05:51', '18:14'],
  ['2027-05-14', '12:53', '00:59', '05:17', '18:33'],
  ['2027-07-01', '01:59', '16:03', '05:15', '18:49'],
  ['2027-08-09', '12:22', '23:19', '05:31', '18:36'],
  ['2027-09-30', '05:47', '17:44', '05:50', '17:47'],
  ['2027-10-25', '01:29', '14:24', '06:00', '17:25'],
];

test('sun and moon times match the Naval Observatory for Dhaka', () => {
  const A = load(['services/astronomy.js']).LE.astronomy;
  const LAT = 23.7104;
  const LON = 90.4074;
  const off = (when, usno) => {
    const t = new Date(when.getTime() + 6 * 3600e3);
    const [h, m] = usno.split(':').map(Number);
    return t.getUTCHours() * 60 + t.getUTCMinutes() + t.getUTCSeconds() / 60 - (h * 60 + m);
  };
  for (const [date, moonRise, moonSet, sunRise, sunSet] of USNO_DHAKA) {
    const midnight = new Date(`${date}T00:00:00+06:00`);
    const moon = A.moonEvents(midnight, LAT, LON);
    const sun = A.sunTimes(new Date(midnight.getTime() + 12 * 3600e3), LAT, LON);
    if (moonRise) assert.ok(Math.abs(off(moon.rise, moonRise)) < 1.5, `${date} moonrise off by ${off(moon.rise, moonRise)} min`);
    assert.ok(Math.abs(off(moon.set, moonSet)) < 1.5, `${date} moonset off by ${off(moon.set, moonSet)} min`);
    assert.ok(Math.abs(off(sun.sunrise, sunRise)) < 0.75, `${date} sunrise off by ${off(sun.sunrise, sunRise)} min`);
    assert.ok(Math.abs(off(sun.sunset, sunSet)) < 0.75, `${date} sunset off by ${off(sun.sunset, sunSet)} min`);
  }
});

// ---------------------------------------------------------------- day into night and back
/** A whole day in Dhaka in steps of `step` seconds: the state after each, with the time it is for. */
function dayOfLight(date, step, each) {
  const h = load(['config.js', 'services/astronomy.js', 'engine/environment.js']);
  const env = new h.LE.Environment(h.LE.config);
  env.setLocation({ lat: 23.8103, lon: 90.4125, name: 'Dhaka' });
  env.setWeather(h.LE.weatherPresets.clear, 'preset');
  const start = new Date(`${date}T00:00:00+06:00`).getTime();
  let t = 0;
  for (let k = 0; k <= 86400 / step; k++) {
    const now = new Date(start + k * step * 1000);
    env.update(now, 0.6, (t += 0.6)); // half a second on: the sun and moon are worked out again
    each(env.state, now);
  }
}
// new moon, first quarter (up at dusk, sets near midnight), full moon (sets at dawn, rises at dusk), last quarter
const MOON_DAYS = ['2026-11-08', '2026-11-17', '2026-11-24', '2026-12-01'];

test('the light changes hands from the sun to the moon only twice a day, where the sun has nothing left to light', () => {
  // the sun drops below the horizon of a point h km up at sqrt(2h/R) radians down; the sky's transmittance then
  // softens that edge by about a quarter of a degree. The highest things in the scene: peaks of about 9 km and the
  // tops of storm clouds at about 11 km.
  const gone = (Math.sqrt((2 * 11) / 6360) * 180) / Math.PI + 0.25;
  for (const date of MOON_DAYS) {
    let prev = null;
    const changes = [];
    dayOfLight(date, 30, (s, now) => {
      assert.deepEqual(Array.from(s.lightMarchDir), Array.from(s.keyDir), 'clouds are lit through along the key light');
      if (prev !== null && s.keyIsSun !== prev) changes.push({ sun: s.astro.sunAltDeg, moon: s.astro.moonAltDeg, now });
      prev = s.keyIsSun;
    });
    assert.equal(changes.length, 2, `${date}: once at dusk and once at dawn, not at moonrise or moonset: ${JSON.stringify(changes)}`);
    for (const c of changes) {
      assert.ok(c.sun < -gone && c.sun > -4.2, `${date} ${c.now.toISOString()}: the sun is ${c.sun.toFixed(2)}° down, past ${gone.toFixed(2)}°`);
    }
  }
});

test('the twilight glow fades in and out with the sun, never all at once', () => {
  // in steps of 5 s: a fade over minutes changes little in each, a cut is as big however small the step
  for (const date of MOON_DAYS.slice(0, 2)) {
    let prev = null;
    let most = 0;
    dayOfLight(date, 5, (s) => {
      // the glow as a share of the light the picture is exposed for, as the eye sees it
      const glow = s.twilightE / s.exposure;
      if (prev !== null) most = Math.max(most, Math.abs(glow - prev));
      prev = glow;
    });
    // it stopped dead at the sun's first degree with 0.015 left, and came on at once at sunset
    assert.ok(most < 0.002, `${date}: the glow changed by ${most.toFixed(4)} of the exposure in 5 s`);
  }
});

test('the light through the clouds changes from the full march to the quick look over a band of overcast, not at one value', () => {
  const vol = readFileSync(new URL('../src/engine/shaders/volume.js', import.meta.url), 'utf8');
  // switched at overcast 0.7, the clouds turned a twentieth darker in one frame (CPU render, 960x270, 10:00)
  assert.ok(!/if \(uOvercast < 0\.7\)/.test(vol), 'no switch at one value');
  assert.ok(vol.includes('float thick = smoothstep(0.6, 0.7, uOvercast);'), 'a band below 0.7, so a thick deck costs no more than before');
  assert.ok(vol.includes('od = mix(od, cloudBulk(p + uLightMarchDir * 0.6) * 1.5, thick)'), 'the two meet in it');
});

test('wet ground shows no single-pixel glints where the surface turns within a pixel', () => {
  const comp = readFileSync(new URL('../src/engine/shaders/composite.js', import.meta.url), 'utf8');
  // In rain the sharp wet highlight lit single pixels along the rim of the rock and the edges of the road, as rows of
  // pale flecks (seen on the desktop 2026-11-09; CPU render 3840x1080, rain, 13:00). The highlight widens by how much
  // the surface normal turns to the next pixel, so the flecks go and flat wet faces keep their gloss.
  const spec = comp.slice(comp.indexOf('// specular: wet rock / snow'), comp.indexOf('float specMask'));
  assert.ok(/if \(wet > 0\.01\) \{/.test(spec), 'only while wet: dry ground and snow are as before');
  assert.ok(spec.includes('texelFetch(uG0, min(ic + ivec2(1, 0), last), 0)') && spec.includes('texelFetch(uG0, min(ic + ivec2(0, 1), last), 0)'), 'the normal of the next pixel across and up, kept inside the picture');
  assert.ok(/a2 \+= min\(0\.5 \* \(dot\(dnx, dnx\) \+ dot\(dny, dny\)\), 0\.18\) \* wet;/.test(spec), 'widened by the turn, with a limit');
  assert.ok(spec.indexOf('a2 +=') < spec.indexOf('float dd'), 'before the highlight is worked out');
});

// ---------------------------------------------------------------- the range across two screens, banner clouds
const RENDER_FILES = ['config.js', 'engine/gl.js', 'engine/quality.js', 'engine/flags.js', 'engine/foreground.js', 'engine/renderer.js'];
const readSrc = (f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');

test('across two screens the great range turns so no peak stands on the bezel; a single screen keeps its picture', () => {
  const h = load(RENDER_FILES);
  const r = new h.LE.Renderer({}, h.LE.config);
  // The sharp peak in the middle of the panorama stood exactly on the bezel of the user's two screens (their photo,
  // 2026-11-09). The skyline read from the bake (CPU, 180 degrees wide): that peak tops out at 12.2 degrees at 0 and is
  // about 3 degrees wide each way; 12 degrees to its left the skyline is a low ridge (4.4 to 6 degrees, no summit
  // within 3), and turning the range by that puts the ridge on the bezel and the peak 320 px into the right screen.
  near(r.rangeTurn(3840, 1080), (12 * Math.PI) / 180, 1e-9, 'two 1920x1080 screens side by side');
  assert.equal(r.rangeTurn(1920, 1080), 0, 'one screen: the peak stays in its middle');
  assert.equal(r.rangeTurn(2560, 1080), 0, 'one ultrawide screen has no bezel');
  const off = load(RENDER_FILES, { search: '?spanturn=0' });
  assert.equal(new off.LE.Renderer({}, off.LE.config).rangeTurn(3840, 1080), 0, 'the address can turn it off');
  // only the great range turns: the foothills, the road, the rock and the tree stay where they are
  const chunks = readSrc('engine/shaders/chunks.js');
  assert.ok(chunks.includes('float foot = fbmEroded(q * 0.24, oct);'), 'the foothills are not turned');
  assert.ok(chunks.includes('float angM = atan(pm.x, pm.y);') && chunks.includes('ridged(qm * 0.072') && chunks.includes('noise2(qm * 0.024'), 'the range is');
  assert.ok(chunks.includes('* front;\n  if (m > 0.0005)'), 'and it still rises in front of the eye, not behind');
  // every program that draws the land sets the camera, and with it the turn
  assert.ok(readSrc('engine/renderer.js').includes("prog.set('uRangeTurn', [Math.cos(turn), Math.sin(turn)]);"));
});

test('banner clouds come with moist air and wind at the clouds, not under a closed deck, in rain or in fog', () => {
  const amount = (rec, seconds = 1) => {
    const { env, advance } = newEnv();
    env.setWeather(rec, 'live');
    return advance(seconds).weather.banner;
  };
  const { LE } = newEnv();
  const P = LE.weatherPresets;
  assert.ok(amount({ code: 1, cloud: 20, humidity: 80, windSpeed: 12 }) > 0.9, 'moist and windy: plenty');
  const partly = amount(P.partly);
  assert.ok(partly > 0.3 && partly < 0.7, 'a partly cloudy day: some ' + partly.toFixed(2));
  assert.ok(amount({ code: 1, cloud: 20, humidity: 30, windSpeed: 12 }) < 0.01, 'dry air: none');
  const still = { code: 1, cloud: 20, humidity: 80, cloudLow: 10, cloudMid: 5, wind850: 3, dir850: 270, wind700: 4, dir700: 270 };
  assert.ok(amount(still) < 0.01, 'still air at the clouds: none');
  for (const k of ['overcast', 'rain', 'storm', 'fog', 'snow']) assert.ok(amount(P[k]) < 0.01, k + ': none');
  // they form over minutes, not at once
  const { env, advance } = newEnv();
  env.setWeather({ code: 1, cloud: 20, humidity: 30, windSpeed: 12 }, 'live');
  advance(1);
  env.setWeather({ code: 1, cloud: 20, humidity: 80, windSpeed: 12 }, 'live');
  assert.ok(advance(30).weather.banner < 0.15, 'half a minute later: hardly begun');
  assert.ok(advance(900).weather.banner > 0.8, 'a quarter of an hour later: there');
});

test('banner clouds stream along the wind at the clouds, the way the deck drifts, and turn with it', () => {
  const { env, advance, cfg, LE } = newEnv();
  cfg.render.heading = 0;
  env.setWeather({ ...WIND, humidity: 80 }, 'live');
  const d = driftPerSecond(env, advance);
  const r = new (load(RENDER_FILES).LE.Renderer)({}, cfg);
  r.peaks = [{ x: 0, y: 8, z: 25, sharp: 1, periods: [1e9, 1e9], phases: [Math.PI / 2, 0], seed: 1 }];
  const s = env.state;
  const [b] = r.bannerState(s);
  assert.ok(b && b.strength > 0.5, 'a banner flies');
  // the deck's noise offset runs against the wind, so the clouds themselves drift the other way
  const drift = [-d.deck[0], -d.deck[1]];
  const dl = Math.hypot(drift[0], drift[1]);
  near(b.wx, drift[0] / dl, 1e-6, 'along the drift, x');
  near(b.wz, drift[1] / dl, 1e-6, 'along the drift, z');
  // the wind turns round to come from the north: the banner turns with it, the short way, over minutes
  env.setWeather({ ...WIND, humidity: 80, dir850: 0, dir700: 0 }, 'live');
  advance(5);
  const soon = r.bannerState(s)[0];
  assert.ok(soon.wx > 0.9, 'not at once');
  advance(900);
  const later = r.bannerState(s)[0];
  near(later.wx, 0, 0.05, 'blowing south now, x');
  near(later.wz, -1, 0.05, 'blowing south now, z');
  assert.ok(later.len > 1.6 && later.len < 4.5, 'a few km long: ' + later.len.toFixed(2));
  // and the switch takes them away
  cfg.banners = false;
  assert.equal(r.bannerState(s).length, 0, 'off');
});

test('banner clouds come and go on each summit by itself, not all together', () => {
  const h = load(RENDER_FILES);
  const r = new h.LE.Renderer({}, h.LE.config);
  r.peaks = [0, 1, 2, 3].map((n) => {
    const u = [0.13, 0.42, 0.77, 0.91][n];
    return { x: n, y: 8, z: 25, sharp: 0.9, periods: [1200 + 1500 * u, 1700 + 1300 * ((u * 7.3) % 1)], phases: [u * 40, u * 17 + n], seed: n };
  });
  let some = 0, all = 0, n = 0;
  const each = [0, 0, 0, 0];
  for (let t = 0; t < 86400; t += 60, n++) {
    const list = r.bannerState({ weather: { banner: 0.7, deckX: 20, deckZ: 0 }, time: t });
    if (list.length) some++;
    if (list.length === 4) all++;
    for (const b of list) each[r.peaks.indexOf(b.p)]++;
  }
  assert.ok(some / n > 0.8, 'in moist, windy weather nearly always one somewhere: ' + (some / n).toFixed(2));
  assert.ok(all / n < 0.6, 'not all four the whole time: ' + (all / n).toFixed(2));
  for (const c of each) assert.ok(c / n > 0.3 && c / n < 0.97, 'each comes and goes: ' + (c / n).toFixed(2));
});

test('the summits that fly banners are the tallest, sharpest ones in view, well apart, and never one hidden behind a ridge', () => {
  const h = load(RENDER_FILES);
  const r = new h.LE.Renderer({}, h.LE.config);
  r.w = 3840;
  r.h = 1080;
  r.floatTargets = true;
  r.gl = { FRAMEBUFFER: 0, bindFramebuffer() {} };
  const D = Math.PI / 180;
  const at = (deg, km) => [Math.sin(deg * D) * km, Math.cos(deg * D) * km];
  // a made-up range: cones on a high plain, and a long ridge in front of one of them
  const cones = [
    { p: at(0, 25), top: 8.6, slope: 1.3, name: 'sharp, middle' },
    { p: at(30, 20), top: 8.9, slope: 1.2, name: 'sharp, right' },
    { p: at(4, 30), top: 7.6, slope: 1.2, name: 'too near the middle one' },
    { p: at(-40, 22), top: 8.1, slope: 1.1, name: 'sharp, left' },
    { p: at(-20, 38), top: 7.8, slope: 1.3, name: 'behind the ridge' },
    { p: at(55, 26), top: 6.8, slope: 0.15, name: 'a dome' },
  ];
  const ground = (x, z) => {
    const r0 = Math.hypot(x, z), a = Math.atan2(x, z) / D;
    let y = 3.5;
    if (a > -27 && a < -13 && r0 > 11 && r0 < 21) y = 5.9; // the ridge
    for (const c of cones) y = Math.max(y, c.top - c.slope * Math.hypot(x - c.p[0], z - c.p[1]));
    return y - (r0 * r0) / (2 * 6371);
  };
  r._groundHeights = (pts, w, hh) => Float32Array.from({ length: w * hh }, (_, i) => ground(pts[i * 2], pts[i * 2 + 1]));
  r._findPeaks();
  const got = Array.from(r.peaks, (p) => cones.find((c) => Math.hypot(p.x - c.p[0], p.z - c.p[1]) < 0.06));
  assert.ok(got.every(Boolean), 'each found on a real summit, within 60 m');
  assert.deepEqual(got.map((c) => c.name).sort(), ['sharp, left', 'sharp, middle', 'sharp, right']);
  for (const p of r.peaks) near(p.y, ground(p.x, p.z), 1e-5, 'at the height of the land there');
});

// ---------------------------------------------------------------- snow on the tree, and the demo
const treeSnow = (s, cfg) => {
  const x = (cfg.render.cameraAltitude - (s.snowLine - 0.18)) / 0.46;
  const k = Math.min(1, Math.max(0, x));
  return k * k * (3 - 2 * k); // as foreground.js works out uSnowTree (before its 0.92)
};

test('snow falling here settles on the tree and the rock within a quarter of an hour, in any season', () => {
  for (const date of ['2026-01-15T06:00:00Z', '2026-03-20T06:00:00Z', '2026-10-25T06:00:00Z']) {
    const { env, advance, cfg, LE } = newEnv();
    const when = new Date(date);
    let t = 0;
    const run = (seconds) => {
      for (let i = 0; i < seconds / 5; i++) env.update(when, 5, (t += 5));
      return env.state;
    };
    env.setWeather(LE.weatherPresets.clear, 'live');
    run(5);
    assert.ok(treeSnow(env.state, cfg) < 0.05, date + ': green before');
    env.setWeather(LE.weatherPresets.snow, 'live');
    assert.ok(treeSnow(run(240), cfg) < 0.5, date + ': still settling after 4 minutes');
    assert.ok(treeSnow(run(1200), cfg) > 0.9, date + ': white after 24 minutes (it stayed green in a snowfall outside deep winter)');
    env.setWeather(LE.weatherPresets.clear, 'live');
    assert.ok(treeSnow(run(1800), cfg) > 0.9, date + ': and stays a while after the snow stops');
    void advance;
  }
  const tree = readSrc('engine/shaders/tree.js');
  assert.ok(tree.includes('float lodged = smoothstep(-0.05 + 0.25 * vr, 0.45 + 0.2 * vr, n.y);'), 'on every leaf that faces up at all, more on some');
});

test('snow falls only where it snows: a whole year of Dhaka weather never brings it, and the summits keep theirs', () => {
  const { env, cfg } = newEnv();
  // Dhaka through the year as the weather service gives it: winter fog and rain at 12 to 15 degrees, the monsoon
  const dhaka = [
    ['2026-01-10T01:00:00Z', { code: 45, cloud: 20, humidity: 98, visibility: 400, windSpeed: 4, windDir: 320, precip: 0, temp: 12 }],
    ['2026-01-20T08:00:00Z', { code: 61, cloud: 100, humidity: 90, visibility: 6000, windSpeed: 9, windDir: 320, precip: 0.8, temp: 14 }],
    ['2026-02-05T08:00:00Z', { code: 80, cloud: 85, humidity: 80, visibility: 9000, windSpeed: 12, windDir: 300, precip: 1.2, temp: 15 }],
    ['2026-04-20T10:00:00Z', { code: 95, cloud: 100, humidity: 88, visibility: 4000, windSpeed: 40, windDir: 310, precip: 9, temp: 27 }],
    ['2026-07-15T06:00:00Z', { code: 65, cloud: 100, humidity: 97, visibility: 2500, windSpeed: 20, windDir: 160, precip: 12, temp: 28 }],
    ['2026-12-25T02:00:00Z', { code: 51, cloud: 90, humidity: 96, visibility: 1500, windSpeed: 3, windDir: 330, precip: 0.1, temp: 13 }],
  ];
  let t = 0;
  for (const [date, rec] of dhaka) {
    env.setWeather(rec, 'live');
    for (let i = 0; i < 400; i++) env.update(new Date(date), 5, (t += 5));
    const s = env.state;
    assert.equal(s.weather.snow, 0, date + ': no snow falls');
    assert.ok(env.freshSnow < 1e-6, date + ': none lies');
    assert.ok(treeSnow(s, cfg) < 1e-6, date + ': the tree stays green');
    assert.ok(s.snowLine >= 3.85 && s.snowLine <= 5.05, date + ': the high peaks keep their snow, as the Himalaya does');
  }
  // and the rule itself: snow only from a snow report, or rain below freezing where you are
  const env2 = readSrc('engine/environment.js');
  assert.ok(env2.includes('const isSnow = snowCode || (precipI > 0 && temp < 0.5 && !rainCode && !drizzle);'));
});

test('the demo plays a year in two minutes: every month in order, its own hours racing by, a dip between them', () => {
  const h = load(['services/demo.js']);
  const Demo = h.LE.Demo;
  const d = new Demo();
  assert.ok(Demo.length >= 100 && Demo.length <= 125, 'about two minutes: ' + Demo.length);
  d.start(0, 2027);
  const months = [];
  const summoned = new Set();
  let lastNow = null;
  let dips = 0;
  for (let ms = 0; ms < Demo.length * 1000; ms += 50) {
    const s = d.step(ms);
    if (s.changed) {
      months.push(s.now.getMonth() + 1);
      lastNow = null;
    }
    if (lastNow) assert.ok(s.now >= lastNow, 'the clock only runs forward within a month');
    lastNow = s.now;
    s.summons.forEach((k) => summoned.add(k));
    if (s.dip > 0.99) dips++;
    if (s.share > 0.2 && s.share < 0.8) assert.equal(s.dip, 0, 'clear in the middle of a month');
  }
  assert.deepEqual(months, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(dips >= 11, 'dark at the change of each month');
  // October's night runs through midnight into the next morning
  const oct = new Demo();
  oct.start(0, 2027);
  const end = oct.step((9 * Demo.CHAPTER_S + Demo.CHAPTER_S * 0.99) * 1000).now;
  assert.equal(end.getMonth(), 9);
  assert.equal(end.getDate(), 22);
  assert.ok(end.getHours() === 4, 'just before half past four: ' + end.getHours());
  // all that goes on in the year, called up once each time round
  for (const k of ['geese', 'flock', 'meteor', 'satellite', 'raptor', 'mist', 'fire', 'smoke', 'bus']) assert.ok(summoned.has(k), 'calls up ' + k);
  // and every kind of weather, by day and by night
  const codes = new Set(Demo.CHAPTERS.flatMap((c) => [c.weather.code, c.then && c.then[1].code]).filter((c) => c != null));
  for (const [what, code] of [['snow', 73], ['clear', 0], ['fog', 45], ['thunderstorm', 95], ['rain', 63], ['partly cloudy', 2]]) assert.ok(codes.has(code), what);
  const hours = Demo.CHAPTERS.map((c) => +c.from.split(':')[0]);
  assert.ok(hours.some((x) => x < 7) && hours.some((x) => x >= 18), 'sunrises and nights');
  // round again after December
  const again = d.step(Demo.length * 1000 + 100);
  assert.ok(again.changed && again.pass === 1 && again.now.getMonth() === 0, 'and over again');
});

test('in the demo the land wets, whitens and thaws within a month, and banner clouds fly in its windy months', () => {
  const h = load(['config.js', 'services/astronomy.js', 'engine/environment.js', 'services/demo.js']);
  const env = new h.LE.Environment(h.LE.config);
  const cfg = h.LE.config;
  cfg.atmosphere.transitionSeconds = 4; // as main.js sets them for the demo
  env.pace = 120;
  const demo = new h.LE.Demo();
  demo.start(0, 2027);
  const seen = {};
  let t = 0;
  for (let ms = 0; ms < h.LE.Demo.length * 1000; ms += 100) {
    const s = demo.step(ms);
    if (s.changed || s.weatherChanged) env.setWeather(s.weather, 'preview');
    if (s.changed) env.w = null;
    const st = env.update(s.now, 0.1, (t += 0.1));
    if (s.changed) {
      env.wet = s.wet;
      env.freshSnow = s.snow;
    }
    const m = s.now.getMonth() + 1;
    const k = `${m}@${s.share < 0.1 ? 'start' : s.share > 0.9 ? 'end' : 'mid'}`;
    seen[k] = { tree: treeSnow(st, cfg), wet: st.weather.wet, banner: st.weather.banner, flash: Math.max(seen[k] ? seen[k].flash : 0, st.weather.flash) };
  }
  assert.ok(seen['1@start'].tree < 0.2 && seen['1@end'].tree > 0.9, 'January: the tree goes white as the snow settles');
  assert.ok(seen['2@mid'].tree > 0.9, 'February: still white with fresh snow');
  assert.ok(seen['3@mid'].tree < 0.05 && seen['3@mid'].banner > 0.8, 'March: green again, banner clouds');
  assert.ok(seen['6@mid'].flash > 0 || seen['6@end'].flash > 0, 'June: lightning');
  assert.ok(seen['7@mid'].wet > 0.9, 'July: wet');
  assert.ok(seen['8@mid'].banner > 0.8, 'August: banner clouds');
  assert.ok(seen['12@end'].tree > 0.6, 'December: snow settling at dusk');
});

test('the demo can be played from the app, from Lively and from the address, and is never saved', () => {
  assert.equal(load(['config.js']).LE.config.demo, false, 'off to start with');
  assert.equal(load(['config.js'], { search: '?demo=1' }).LE.config.demo, true, 'on from the address');
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', import.meta.url), 'utf8'));
  assert.equal(lively.demo.type, 'checkbox');
  assert.equal(lively.demo.value, false);
  const main = readSrc('main.js');
  assert.ok(main.includes("case 'demo':") && main.includes('setDemo(!!cfg.demo)'), 'the page follows it');
  assert.ok(readSrc('services/host.js').includes("demo: [c.demo, 'demo'],"), 'the app passes it on');
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(cs.includes('js.Append(", demo: ").Append(demo ? "true" : "false");'), 'in state.js');
  assert.ok(cs.includes('"Play the demo: a year in two minutes"') && cs.includes('Text = "Watch the demo"'), 'in the tray menu and the setup window');
  assert.ok(!cs.includes('"demo="'), 'not saved: the next start is the real time and weather');
  assert.ok(readFileSync(new URL('../index.html', import.meta.url), 'utf8').includes('src/services/demo.js'), 'on the page');
});

test('banner clouds are drawn in the volume pass between the mist and the deck, in front of cloud beyond them', () => {
  const vol = readSrc('engine/shaders/volume.js');
  const main = vol.slice(vol.indexOf('void main()'));
  const banner = main.indexOf('// ---------------- banner clouds on the high summits');
  assert.ok(main.indexOf('// ---------------- mist & fog') < banner && banner < main.indexOf('// ---------------- clouds ----'), 'after the mist, before the deck');
  // laid into the deck where the ray meets them, or after it when no deck cloud lies in front
  assert.ok(/if \(s > sB\) \{[^}]*L \+= T \* Lb;\s*T \*= Tb;\s*sB = 1e9;/.test(main), 'into the deck at their distance');
  assert.ok(/if \(sB < 1e8\) \{[^}]*L \+= T \* Lb;\s*T \*= Tb;/.test(main), 'or after it');
  // the cloud stays at the summit while the air flows through it, drawn out along the wind in its own frame; the flow
  // wraps at 2 km, where its noise repeats along the wind (0.5 and 1.0 per km), so the wrap never shows
  assert.ok(vol.includes('vec3 q = vec3((l.x - uBannerFlow.x) * 0.5, (l.y + uBannerFlow.y) * 2.2, l.z * 1.6) + B.w;'), 'lumps drawn out along the wind, flowing through and turning over');
  assert.ok(vol.includes('q * vec3(2.0, 3.2, 3.2) + 0.37'), 'its wisps too');
  for (const k of [0.5, 0.5 * 2.0]) assert.ok(Math.abs(2 * k - Math.round(2 * k)) < 1e-9, 'the flow wraps unseen: ' + k);
  const R = readSrc('engine/renderer.js');
  assert.ok(vol.includes('float st = textureLod(uNoise3D, vec3(l.z * 2.4 + B.w, (l.y + uBannerFlow.y) * 3.0, fc * 0.35 + B.w * 0.7), 0.0).b;'), 'streaks along the wind');
  for (const k of [3.0, 2.2, 2.2 * 3.2]) assert.ok(Math.abs(25 * k - Math.round(25 * k)) < 1e-9, 'the turning over wraps unseen: ' + k);
  // They move at the wind's speed however seldom a scene is drawn: at rest that is every 2 s, and with only 1 s
  // counted of each they crept and looked stuck
  const cfgB = load(['config.js']).LE.config;
  const rb = new (load(RENDER_FILES).LE.Renderer)({}, cfgB);
  const sent = {};
  const prog = { set: (k, v) => (sent[k] = v) };
  const flowAfter = (step, seconds, kmh = 36) => {
    rb._bannerT = null;
    rb._bannerFlow = rb._bannerChurn = 0;
    for (let t = 0; t <= seconds + 1e-9; t += step) rb._bannerUniforms(prog, { time: t, weather: { banner: 0, deckX: kmh, deckZ: 0 } });
    return Array.from(sent.uBannerFlow);
  };
  const smooth = flowAfter(0.05, 60);
  const rest = flowAfter(2, 60);
  near(smooth[0], 0.6, 1e-6, '36 km/h: 600 m in a minute');
  near(rest[0], smooth[0], 1e-6, 'the same with a scene every 2 s');
  near(rest[1], 60 * 0.004, 1e-6, 'and it has turned over as far');
  // its outline moves too: a wave a whole number of times per 2 km of flow runs down it, so the wrap does not show
  assert.ok(vol.includes('float wave = sin(6.2831853 * (l.x - uBannerFlow.x) + B.w * 6.2831853);') && vol.includes('float wave2 = sin(6.2831853 * 1.5 * (l.x - uBannerFlow.x) + B.w * 17.0 + 1.3);'), 'it waves like a flag');
  assert.ok(flowAfter(0.05, 60, 0)[1] > 0.1 && flowAfter(0.05, 60, 0)[0] === 0, 'in still air it does not stream, but still turns over');
  assert.ok(flowAfter(300, 300)[0] <= 0.3 + 1e-9, 'a long gap moves it on by 30 s at most');
  cfgB.atmosphere.cloudSpeed = 4;
  near(flowAfter(2, 60)[0], (0.6 * 4) % 2, 1e-6, 'four times as fast with the cloud speed at 4, as the deck');
});

// ---------------------------------------------------------------- quality governor
function newGovernor() {
  const h = load(['engine/quality.js']);
  let now = 0;
  h.ctx.performance = { now: () => now };
  const set = [];
  const g = new h.LE.QualityGovernor({ setQuality: (q) => set.push(q.name) }, 'auto');
  const run = (seconds, intervalMs, targetMs, gpuMs) => {
    for (let i = 0; i < (seconds * 1000) / intervalMs; i++) {
      now += intervalMs;
      g.sample(intervalMs, targetMs, gpuMs);
    }
  };
  return { g, run, set };
}

test('quality climbs back after a slow patch when the GPU has headroom', () => {
  const { g, run } = newGovernor();
  run(10, 100, 50, 40); // late frames
  assert.equal(g.level, 0, 'dropped to eco');
  run(120, 50, 50, 10); // calm and cheap
  assert.equal(g.level, 2, 'climbed back up, as far as high');
});

test('quality stays down while the GPU has no headroom', () => {
  const { g, run } = newGovernor();
  run(10, 100, 50, 40);
  run(300, 50, 50, 30);
  assert.equal(g.level, 0);
});

test('without a GPU timer it retries the default level, then waits longer after a failed try', () => {
  const { g, run } = newGovernor();
  run(10, 100, 50, 0);
  assert.equal(g.level, 0);
  run(200, 50, 50, 0);
  assert.equal(g.level, 0, 'not yet');
  run(150, 50, 50, 0);
  assert.equal(g.level, 1, 'tried again after about 5 minutes');
  run(10, 100, 50, 0); // the try failed
  assert.equal(g.level, 0);
  run(400, 50, 50, 0);
  assert.equal(g.level, 0, 'now waits about 10 minutes');
  run(250, 50, 50, 0);
  assert.equal(g.level, 1);
  run(3600, 50, 50, 0);
  assert.equal(g.level, 1, 'never climbs above the default without a timer');
});

test('after a long sleep the scene jumps straight to the current weather', () => {
  const { env } = settledOn(CLEAR);
  env.setWeather(RAIN, 'live');
  env.update(new Date('2026-11-03T06:00:00Z'), 60, 100);
  near(env.state.weather.rain, 0.6, 0.001, 'rain');
  assert.ok(env.state.weather.coverage > 0.9);
});

// ---------------------------------------------------------------- the tree and the falling leaves
function newForeground() {
  const h = load(['engine/gl.js', 'engine/flags.js', 'engine/foreground.js']);
  // a WebGL stand-in: every call is a no-op (nothing here draws)
  const gl = new Proxy({}, { get: (o, k) => (k in o ? o[k] : () => ({})) });
  const hfov = (140 * Math.PI) / 180;
  const view = { w: 3840, h: 1080, hfov, pxAng: hfov / 3840, horizonY: 0.34, camY: 2.8 };
  const a = (-0.88 * hfov) / 2;
  const renderer = {
    gl,
    vao: {},
    cfg: { render: { tree: true, seed: 1, cameraAltitude: 2.8 } },
    treeSite: () => [Math.sin(a) * 13.5, -2.15, Math.cos(a) * 13.5, 2.4],
    viewInfo: () => view,
    rockOn() {
      return this.cfg.render.rock !== false;
    },
  };
  const fg = new h.LE.Foreground(renderer);
  fg.resize(view.w, view.h);
  const run = (seconds, kmh, dir, season = [0, 1, 0, 0], doy = 310) => {
    const st = { time: 0, treeKmh: kmh, gustDir: dir, season, astro: { dayOfYear: doy } };
    for (let t = 0; t <= seconds; t += 1 / 30) {
      st.time = t;
      fg.update(st);
    }
    return fg;
  };
  return { ...h, fg, run };
}

test('the tree grows the same from the same seed, and differently from another', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const a = LE.growTree(7936, [-0.8, 0, 0.6]);
  const b = LE.growTree(7936, [-0.8, 0, 0.6]);
  const c = LE.growTree(42, [-0.8, 0, 0.6]);
  assert.deepEqual(a.leaves, b.leaves);
  assert.deepEqual(a.bark, b.bark);
  assert.notDeepEqual(a.leaves.subarray(0, 50), c.leaves.subarray(0, 50));
});

// A run of the tree's wind: its top's movement downwind, and each limb swing, sampled 30 times a second
function windRun(LE, kmh, seconds = 300, dt = 1 / 30) {
  const tw = new LE.TreeWind();
  const str = Math.min(Math.pow(kmh / 30, 0.8), 2.4);
  const lean = [];
  const limbs = [[], [], [], []];
  for (let t = 0; t < seconds; t += dt) {
    tw.step(dt, str, kmh, 0, 8);
    lean.push(tw.lean[0]);
    for (let i = 0; i < 4; i++) limbs[i].push(tw.limbs[i * 2 + 1]);
  }
  return { tw, lean, limbs };
}
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const spread = (a) => Math.sqrt(mean(a.map((v) => (v - mean(a)) ** 2)));
function correlation(a, b) {
  const ma = mean(a);
  const mb = mean(b);
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += (a[i] - ma) * (b[i] - mb);
    aa += (a[i] - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  }
  return ab / Math.sqrt(aa * bb);
}

test('still air leaves the tree still, and stronger wind moves it more', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const still = windRun(LE, 0, 60);
  assert.ok(Math.max(...still.lean.map(Math.abs)) < 1e-6, 'no movement in still air');
  const light = windRun(LE, 7);
  const strong = windRun(LE, 35);
  assert.ok(spread(light.lean) > 0.005, `a light breeze shows (${spread(light.lean)})`);
  assert.ok(mean(strong.lean) > mean(light.lean) * 2, 'it leans further in a stronger wind');
  assert.ok(spread(strong.lean) > spread(light.lean) * 2, 'and swings more');
});

test('each limb of the tree swings in its own way, follows the trunk, and the setting for wind in the trees moves this tree too', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const T = LE.growTree(7936, [-0.8, 0, 0.6]);
  // the 16 limbs: each its own mix of the four swings and side (they went in three groups, one to a leader)
  const phases = new Set(T.branches.filter((b) => b.level === 2 && !b.snag).map((b) => b.nodes[0].w[1].toFixed(4)));
  assert.ok(phases.size >= 16, 'limbs with a swing of their own: ' + phases.size);
  const move = LE.Foreground.windMoved;
  const limbs = new Float32Array([0.05, 0.02, -0.03, 0.04, 0.02, -0.05, 0.04, 0.01]);
  const moved = new Set([...phases].map((ph) => move([0, 4, 0], [1, +ph, 0, 0], [1, 0, 0], [0, 0], limbs, 6).map((x) => x.toFixed(3)).join(',')));
  assert.ok(moved.size >= 14, 'and they are moved differently by the same wind: ' + moved.size + ' ways');
  // the limbs are left behind when the trunk starts to move: a sudden wind swings them more than a steady one, and
  // nothing goes past its limit
  const run = (follow) => {
    const w = new LE.TreeWind();
    let most = 0;
    for (let k = 0; k < 600; k++) {
      w.step(1 / 30, k < 300 ? 0.1 : 2.2, k < 300 ? 3 : 70, 0, 6);
      if (k >= 300 && k < 360) for (let i = 0; i < 8; i++) most = Math.max(most, Math.abs(w.limbs[i]));
      assert.ok(Math.abs(w.lean[0]) <= 0.6 + 1e-9 && w.limbs.every((x) => Math.abs(x) <= 0.12 + 1e-9), 'within its limits');
    }
    return most;
  };
  assert.ok(run() > 0.01, 'the limbs swing when a gust arrives');
  assert.ok(readSrc('engine/foreground.js').includes('- LIMB_FOLLOW * trunkA[0]) * h;'), 'and feel the trunk under them');
  // the setting
  const fg = Object.create(LE.Foreground.prototype);
  const st = (scale) => fg._wind({ treeKmh: 20, treeDir: [1, 0], treeScale: scale }).str;
  assert.ok(st(0) === 0 && st(2) > st(1) * 1.9 && st(3) <= 2.4 && st(undefined) === st(1), 'off, natural, doubled, and never past a storm');
  assert.ok(readSrc('engine/environment.js').includes('s.treeScale = trees;'));
  // the leaf shadow on the rock sways the way the tree itself leans now
  assert.ok(readSrc('engine/shaders/composite.js').includes('vec3(uTreeDir.x, 0.0, uTreeDir.y) * uTreeSwayT'));
  assert.ok(readSrc('engine/renderer.js').includes("p.set('uTreeDir', state.treeDir || state.gustDir);"));
});

test('the waves of swaying crowns on the hills run at the speed of the gusts', () => {
  const { LE } = load(['config.js', 'services/astronomy.js', 'engine/environment.js']);
  const rate = LE.Environment.swayRate;
  // 100 and 70 rad per km in the picture: a wave moves at rate / that
  const speed = (kmh) => (rate(kmh)[0] / 100) * 1000; // m/s
  near(speed(36), (36 * 1.4) / 3.6, 1e-6, 'at 36 km/h the wave runs at 14 m/s, the speed of the gusts');
  near(speed(60), (60 * 1.4) / 3.6, 1e-6, 'and faster in more wind');
  assert.ok(rate(0)[0] >= 2 * Math.PI * 0.12 - 1e-9 && rate(200)[0] <= 2 * Math.PI * 0.6 + 1e-9, 'never slower than a tree swings by itself, never a blur');
  assert.ok(rate(36)[1] < rate(36)[0], 'the second wave slower than the first');
  const sh = readSrc('engine/shaders/composite.js');
  assert.ok(sh.includes('sin(uTreeSway.x - wc.x * 100.0 + id * 0.6)') && sh.includes('sin(uTreeSway.y - wc.x * 70.0 + id * 1.4)'), 'the picture still spaces them so');
  assert.ok(readSrc('engine/environment.js').includes('const swayRate = LE.Environment.swayRate(treeKmh);'));
});

test('the outlines of the trees on the near hills move with the wind: edge pixels only, by as much as a crown really moves', () => {
  const sh = readSrc('engine/shaders/composite.js');
  const main = sh.slice(sh.lastIndexOf('void main() {'));
  assert.ok(main.includes('if (uWindAmt > 0.001 && uMeter == 0 && uGrassOnly == 0 && uDebugView == 0) col = swayEdge(col, ic, rd, g0);'), 'not in still air, nor when metering');
  const fn = sh.slice(sh.indexOf('vec3 swayEdge('), sh.lastIndexOf('void main() {'));
  assert.ok(fn.includes('if (t > LEDGE_T_KM && t < 3.5 && texelFetch(uG1, ic, 0).a > 0.5) {'), 'crowns within 3.5 km');
  assert.ok(fn.includes('if (gn.z > 0.0 && gn.z < t * 1.2 + 0.03) return col;') && fn.includes('if (t > 0.0 && t < tn * 1.2 + 0.03) continue;'), 'only against something much further off');
  assert.equal(fn.split('landOrSky(').length - 1, 2, 'a second look only on those edges');
  assert.ok(fn.includes('float perKm = proj * 0.0008 / pixelAngle();'), '0.8 m at a full swing');
  // on a 3840 px picture 110 degrees wide: under a pixel from a kilometre in a strong wind, never more than one
  const pa = (110 * Math.PI / 180) / 3840;
  const px = (swing, km) => Math.abs(swing * 0.0008 / pa / km);
  assert.ok(px(1, 1) > 1 && px(1, 1) < 2 && px(1, 3.4) > 0.3 && px(1, 3.4) < 0.6 && px(0.01, 1.6) < 0.03, 'a pixel or so: ' + px(1, 1).toFixed(2) + ' at 1 km');
  assert.equal(fn.split('min(abs(d), 1.0)').length - 1, 2, 'and the blend never goes further than the pixel beside it');
  // it leans where the light on it says it leans: the same sums as shadeTerrain
  const swing = sh.slice(sh.indexOf('float crownSwing('), sh.indexOf('vec3 swayEdge('));
  for (const line of ['textureLod(uNoise2D, a * vec2(1.6, 0.4), 2.0).r * 0.65 + textureLod(uNoise2D, b * vec2(1.0, 0.3) + 0.37, 2.0).g * 0.35', 'sin(uTreeSway.x - wc.x * 100.0 + id * 0.6) * 0.6 + sin(uTreeSway.y - wc.x * 70.0 + id * 1.4) * 0.4', '(0.15 + 0.6 * max(gust, 0.0))']) {
    assert.ok(swing.includes(line) && sh.slice(sh.indexOf('vec3 shadeTerrain('), sh.indexOf('vec3 aerial(')).includes(line), line);
  }
});

test('early and late the valley mist lies in the shade of the ridges, and its thin edges do not glow', () => {
  const vol = readSrc('engine/shaders/volume.js');
  assert.ok(vol.includes('float shadeLine = 3.2 - 5.0 * uSunDir.y / max(sqrt(1.0 - uSunDir.y * uSunDir.y), 0.05);'));
  assert.ok(vol.includes('shS *= smoothstep(-0.35, 0.35, p.y - shadeLine);') && vol.includes('shS *= mix(1.0, smoothstep(0.0, 0.3, sig), lowSun * 0.75);'));
  // the line: how high the shade of ridges 3.2 km high and 5 km off reaches with the sun at this height
  const line = (deg) => 3.2 - 5 * Math.tan((deg * Math.PI) / 180);
  const lit = (y, deg) => { const t = Math.min(Math.max((y - line(deg) + 0.35) / 0.7, 0), 1); return t * t * (3 - 2 * t); };
  // the mist lies between 0.5 and about 2.3 km
  assert.ok(lit(2.3, 5) < 0.02 && lit(1.0, 5) === 0, 'just after sunrise all of it is in shade');
  assert.ok(lit(2.3, 15) > 0.9 && lit(1.0, 15) === 0, 'at 15 degrees the sun is on its top, not in the valley floor');
  assert.ok(lit(0.6, 30) > 0.8 && lit(0.5, 40) === 1, 'by mid-morning on all of it');
});

test('a wet road is dark and glossy: the sky shows in it by day, and the lamps of what drives on it by night', () => {
  const sh = readSrc('engine/shaders/composite.js');
  assert.ok(sh.includes('float road = wet > 0.01 && !ledge && t < 9.0 ? onRoad(pos.xz) * (1.0 - canopy) * wet : 0.0;'), 'only when wet, on the road, not under trees');
  assert.ok(sh.includes('alb *= 1.0 - 0.35 * road;') && sh.includes('float rough = mix(mix(mix(0.7, 0.25, wet), 0.12, road), 0.42, snow);'), 'darker and smoother than wet ground; snow covers it');
  assert.ok(sh.includes('spec += mix(skyLUT(normalize(up2)), cloudAmb / PI, uOvercast) * fr * road * 0.7;'), 'the sky in it');
  const sp = readSrc('engine/shaders/sprites.js');
  assert.ok(sp.includes('if (uWet > 0.01 && cone > -1.5) {') && sp.includes('float glint = pow(max(dot(N, hv), 0.0), 120.0) * smoothstep(0.0, 0.3, ax);'), 'a headlight shows in it as a streak; a flashing lamp does not');
  for (const s2 of [sh, sp]) assert.ok(s2.includes('return 1.0 - smoothstep(0.0025, 0.004, length(textureLod(uRoadMap, uv, 0.0).xy));'), 'the road is 3.5 m to its edge, as in the bake');
  assert.ok(readSrc('engine/shaders/bake.js').includes('float halfW = 0.0035;'));
  const R = readSrc('engine/renderer.js');
  assert.ok(R.includes('...this._roadUniforms(p), // the wet road shines') && R.includes('...this._roadUniforms(p), // lamps show in a wet road') && R.includes("p.set('uWet', w.wet);"));
});

// ---- the prayer flags (flags.js): the cord and the cloth worked out in the wind, not drawn to look like it --------
// 2026-11-26 the user, of 2.9.1: "prayer flag animation moviement and rope animation movement looks not reasltic its
// looks like geting frzze and slow wind too much movement and and its not look like moving with wind and its tie with
// tree so based on tree movement rope should be affective for real physcis"; of the first try: "tree leaves are moving
// but flags are not" "if no wind"
const FLAG_FILES = ['engine/gl.js', 'engine/flags.js', 'engine/foreground.js'];
function flagLine() {
  const { LE } = load(FLAG_FILES);
  const T = LE.growTree(7936, [-0.8, 0, 0.6]);
  const F = LE.buildFlags(T, [-1, 0, 0], [0, 0, -1]);
  const chord = [F.top[0] - F.from[0], F.top[1] - F.from[1], F.top[2] - F.from[2]];
  const cl = Math.hypot(chord[0], chord[2]);
  const C = [-chord[2] / cl, 0, chord[0] / cl]; // level, across the line
  const A = [chord[0] / cl, 0, chord[2] / cl]; // level, along it
  return { LE, T, F, chord, C, A };
}
/**
 * The flags in the tree's own wind, as foreground.js _stepWind gives it them: kmh at the tree going dir, for secs at
 * fps, the cord's end where the trunk has it (or tie(t)). air: 'tree' (the tree's gusts, reaching the flags as they
 * cross the tree), 'lull' (always the deepest lull) or 'none' (no gusts). each(sim, t, g) after every frame, g the gust
 * at the middle flag.
 */
function flagRun(L, { kmh, dir, secs, fps = 30, air = 'tree', sim, each, tie }) {
  const { LE, T, F } = L;
  sim = sim || new LE.FlagSim(F);
  const tw = new LE.TreeWind();
  const str = Math.min(Math.pow(kmh / 30, 0.8), 2.4);
  const vg = Math.max((kmh * 1.4) / 3.6, 2);
  const cross = Math.min(6 / vg, 3);
  const delay = (P) => Math.max(-3, Math.min(6, 0.5 * cross + ((P[0] - T.crownC[0]) * dir[0] + (P[2] - T.crownC[2]) * dir[2]) / vg));
  const gust = air === 'tree' ? (t, P) => tw.gustAt(t - delay(P), 0) : air === 'lull' ? () => -1 : null;
  const tieAt = tie || (() => LE.Foreground.windMoved(F.from, [0, 0, 0, 0], dir, tw.lean, tw.limbs, T.height));
  const m = F.flags[F.count >> 1].grid[2] * 3;
  for (let i = 0; i < Math.round(secs * fps); i++) {
    const tie0 = tieAt(i / fps);
    tw.step(1 / fps, str, kmh, 0, 6);
    const tie1 = tieAt((i + 1) / fps);
    sim.step(i ? 1 / fps : 0, { speed: kmh / 3.6, dir, gust, tw: tw.t, tie0, tie1, hz: 15 });
    if (each) each(sim, (i + 1) / fps, gust ? gust(tw.t, [sim.x[m], sim.x[m + 1], sim.x[m + 2]]) : 0, tie1);
  }
  return sim;
}
/** The middle of the cord from the straight line between its ends: sideways along s, and up. */
function cordMiddle(L, sim, s) {
  const { F, chord } = L;
  const k = F.nRope >> 1;
  const t = F.ropeT[k];
  const o = [0, 1, 2].map((c) => sim.x[k * 3 + c] - (F.from[c] + chord[c] * t));
  return { side: o[0] * s[0] + o[2] * s[2], up: o[1] };
}
/** The middle flag's hem from the middle of its top edge: along s (level), and how far it is lifted from hanging (°). */
function hemOf(L, sim, s, f = L.F.count >> 1) {
  const g = L.F.flags[f].grid;
  const a = g[2] * 3;
  const b = g[6 * 6 + 2] * 3;
  const d = [0, 1, 2].map((c) => sim.x[b + c] - sim.x[a + c]);
  return { side: d[0] * s[0] + d[2] * s[2], lift: (Math.atan2(Math.hypot(d[0], d[2]), -d[1]) * 180) / Math.PI };
}
const cordLength = (F, x) => {
  let l = 0;
  for (let k = 0; k + 1 < F.nRope; k++) l += Math.hypot(x[k * 3 + 3] - x[k * 3], x[k * 3 + 4] - x[k * 3 + 1], x[k * 3 + 5] - x[k * 3 + 2]);
  return l;
};
const smoothed = (a, k) => a.map((_, i) => mean(a.slice(Math.max(0, i - k), i + k + 1)));
/** How often a trace swings to and fro about its running mean (1 s), a second. */
function swingsPerSecond(a, fps) {
  const run = smoothed(a, fps / 2);
  let n = 0;
  for (let i = 1; i < a.length; i++) if (a[i - 1] - run[i - 1] < 0 !== a[i] - run[i] < 0) n++;
  return n / 2 / (a.length / fps);
}

test('prayer flags hang on a line from the trunk to a stake, in the five colours in their order', () => {
  const L = flagLine();
  const { LE, T, F, chord } = L;
  assert.ok(F.count >= 8 && F.count <= 14, F.count + ' flags');
  // what is drawn: every flag's grid, the cord as a ribbon, the stake
  const per = F.clothVerts / F.count;
  assert.equal(per, 6 * 7, 'each flag 5 by 6 squares, so waves can run over it and its top edge bends with the cord');
  assert.equal(F.verts, F.clothVerts + F.nRope * 2 + 16);
  for (let v = 0; v < F.verts; v++) assert.equal(F.stat[v * 7], v < F.clothVerts ? 5 : 0, 'cloth, then the cord and the stake');
  assert.equal(F.index.constructor.name, 'Uint16Array');
  assert.equal(F.index.length, (F.count * 30 * 2 + (F.nRope - 1) * 2 + 8) * 3);
  assert.ok(Math.max(...F.index) < F.verts);
  // blue, white, red, green, yellow, and round again, one colour to a flag
  const colourAt = (v) => Array.from(F.stat.subarray(v * 7 + 4, v * 7 + 7)).map((x) => +x.toFixed(2)).join(',');
  for (let f = 0; f < F.count; f++) for (let k = 0; k < per; k++) assert.equal(colourAt(f * per + k), colourAt(f * per), 'one colour to a flag');
  for (let f = 5; f < F.count; f++) assert.equal(colourAt(f * per), colourAt((f - 5) * per), 'the same five in the same order');
  const [blue, white, red, green, yellow] = [0, 1, 2, 3, 4].map((f) => colourAt(f * per).split(',').map(Number));
  assert.ok(blue[2] > blue[0] * 3 && white[0] > 0.6 && red[0] > red[1] * 5 && green[1] > green[0] * 3 && yellow[0] > yellow[2] * 5 && yellow[1] > 0.3);
  // the line: tied to the trunk's own wood about 2.5 m up, down to a stake 3.7 m off that starts under the ground
  const trunk = T.branches.find((b) => b.level === 0);
  const tie = trunk.nodes.reduce((a, b) => (Math.abs(b.p[1] - 2.5) < Math.abs(a.p[1] - 2.5) ? b : a));
  near(Math.hypot(F.from[0] - tie.p[0], F.from[2] - tie.p[2]), tie.r, 1e-6, 'on the bark');
  assert.ok(Math.abs(F.from[1] - 2.5) < 0.5 && F.top[1] > 1.5 && F.top[1] < F.from[1], 'sloping down from the tree');
  near(Math.hypot(F.top[0], F.top[2]), Math.hypot(3.6, 0.8), 1e-6, 'the stake 3.7 m from the foot of the tree');
  assert.ok(Math.min(...Array.from({ length: 16 }, (_, q) => F.stake[q * 6 + 1])) < -0.5, 'the stake goes into the ground');
  near(F.sag, 0.4, 1e-9, 'a sag of about a tenth of the line');
  // as built (and so in still air): the cord sags between its ends, every flag hangs straight down from it, clear of the
  // ground, and each flag's top edge is the cord itself (sewn on)
  const sim = new LE.FlagSim(F);
  const out = sim.write(new Float32Array(F.verts * 6));
  const along = (p) => ((p[0] - F.from[0]) * chord[0] + (p[2] - F.from[2]) * chord[2]) / (chord[0] ** 2 + chord[2] ** 2);
  near(F.ropeT[0], 0, 0, 'from the trunk');
  near(F.ropeT[F.nRope - 1], 1, 0, 'to the stake');
  for (let k = 0; k < F.nRope; k++) {
    const p = F.rest.subarray(k * 3, k * 3 + 3);
    const t = F.ropeT[k];
    near(along(p), t, 1e-9, 'the cord in the upright plane through its ends');
    near(p[1], F.from[1] + chord[1] * t - 4 * F.sag * t * (1 - t), 1e-9, 'sagging');
    for (const [q, dy] of [[0, 0.006], [1, -0.006]]) {
      const o = (F.clothVerts + k * 2 + q) * 6;
      near(Math.hypot(out[o] - p[0], out[o + 1] - dy - p[1], out[o + 2] - p[2]), 0, 1e-6, 'drawn as a ribbon on edge');
    }
  }
  for (let f = 0; f < F.count; f++) {
    const g = F.flags[f].grid;
    for (let j = 0; j <= 6; j++) {
      for (let i = 0; i <= 5; i++) {
        const k = g[j * 6 + i];
        if (j === 0) assert.ok(k < F.nRope, 'its top edge is on the cord');
        const p = F.rest.subarray(k * 3, k * 3 + 3);
        const top = F.rest.subarray(g[i] * 3, g[i] * 3 + 3);
        near(Math.hypot(p[0] - top[0], p[2] - top[2]), 0, 1e-9, 'hanging straight');
        near(top[1] - p[1], (j * 0.36) / 6, 1e-9, '36 cm long');
        const t = along(p);
        assert.ok(t > 0.03 && t < 0.97, 'between the two');
        assert.ok(p[1] > 0.9, 'clear of the ground');
        const o = (f * per + j * 6 + i) * 6;
        near(Math.hypot(out[o] - p[0], out[o + 1] - p[1], out[o + 2] - p[2]), 0, 1e-6, 'drawn where it is');
        near(Math.hypot(out[o + 3], out[o + 4], out[o + 5]), 1, 1e-5, 'facing a way');
      }
    }
  }
  for (const { grid } of F.flags) {
    let w = 0;
    for (let i = 0; i < 5; i++) w += Math.hypot(...[0, 1, 2].map((c) => F.rest[grid[i + 1] * 3 + c] - F.rest[grid[i] * 3 + c]));
    assert.ok(w > 0.26 && w < 0.3, `about 27 cm along the cord: ${(w * 100).toFixed(1)} cm`);
  }
  // the tree's picture has room for the line swung out in a storm with its flags blown out level from it
  for (let k = 0; k < F.n; k++) {
    for (let c = 0; c < 3; c++) assert.ok(F.rest[k * 3 + c] - F.lo[c] >= 0.36 + 0.59 && F.hi[c] - F.rest[k * 3 + c] >= 0.36 + 0.59, 'room');
  }
  // the GPU only draws the points where the simulation has them
  const sh = readSrc('engine/shaders/tree.js');
  const vs = sh.slice(sh.indexOf('S.treeFlagVertex'), sh.indexOf('}`;', sh.indexOf('S.treeFlagVertex')));
  assert.ok(vs.includes('vPos = uSite + aP;') && vs.includes('vN = aN;') && vs.includes('vUV = aQ.zw;') && !vs.includes('sin(') && !vs.includes('uFlutter'), 'no waves made up in the shader');
  assert.ok(!sh.includes('uRopeSag') && !sh.includes('uRopeFrom'));
  assert.ok(sh.includes('} else if (kind == 5) {') && sh.includes('alb = vSide * (0.82 + 0.18 * smoothstep(1.0, 0.75, vUV.y)) * (0.9 + 0.2 * vr);'), 'drawn as cloth in its colour');
  const fg = readSrc('engine/foreground.js');
  assert.ok(fg.includes('this.flagSim = new LE.FlagSim(F);') && fg.includes('this.flagSim.write(this.flagNow);') && fg.includes('gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.flagNow);') &&
    fg.includes('gl.drawElements(gl.TRIANGLES, this.flagLine.index.length, gl.UNSIGNED_SHORT, 0);'));
  assert.ok(!fg.includes('function buildFlags'), 'built in flags.js only');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('<script src="src/engine/flags.js"></script>') > 0 && html.indexOf('src/engine/flags.js') < html.indexOf('src/engine/foreground.js'), 'loaded before the foreground');
  // the switch: on unless turned off, from the address, the app and Lively; the foreground follows it
  assert.equal(load(['config.js']).LE.config.flags, true);
  assert.equal(load(['config.js'], { search: '?flags=0' }).LE.config.flags, false);
  assert.ok(readSrc('main.js').includes("case 'flags': // the foreground reads it every frame"));
  assert.ok(readSrc('services/host.js').includes("flags: [c.flags, 'flags'],"));
  assert.ok(fg.includes('const flagsOn = R.cfg.flags !== false;'));
  assert.ok(readSrc('ui/debugpanel.js').includes("['Prayer flags', 'flags',"));
});

test('prayer flags: in still air they hang as built and come to rest; in calm air they stir, as the leaves do', () => {
  const L = flagLine();
  const { F, C } = L;
  // the deepest lull of still air: nothing but their weight
  const sim = flagRun(L, { kmh: 0, dir: C, secs: 10, air: 'lull' });
  let off = 0;
  for (let i = 0; i < F.n; i++) off = Math.max(off, Math.hypot(sim.x[i * 3] - F.rest[i * 3], sim.x[i * 3 + 1] - F.rest[i * 3 + 1], sim.x[i * 3 + 2] - F.rest[i * 3 + 2]));
  assert.ok(off < 0.02, `hanging as built, at most ${(off * 100).toFixed(1)} cm off`);
  assert.ok(sim.asleep, 'and at rest: no more work until the air stirs or the trunk moves');
  const steps = sim.steps;
  sim.step(1 / 30, { speed: 0, dir: C, gust: () => -1, tw: 10, tie0: F.from, tie1: F.from, hz: 15 });
  assert.equal(sim.steps, steps, 'asleep');
  sim.step(1 / 30, { speed: 0, dir: C, gust: () => -1, tw: 10, tie0: F.from, tie1: [F.from[0] + 0.01, F.from[1], F.from[2]], hz: 15 });
  assert.ok(!sim.asleep && sim.steps > steps, 'the trunk moving wakes it');
  const s2 = flagRun(L, { kmh: 0, dir: C, secs: 6, air: 'lull' });
  s2.step(1 / 30, { speed: 0, dir: C, gust: () => 1, tw: 6, tie0: F.from, tie1: F.from, hz: 15 });
  assert.ok(!s2.asleep, 'and so does a puff');
  // 0 km/h by the weather, the tree's gusts as ever: the leaves tremble, and the flags stir and ripple, their hems
  // a few centimetres, the cord a little; never blown out
  const hem = [];
  const cord = [];
  flagRun(L, { kmh: 0, dir: C, secs: 40, each: (s, t) => t > 3 && (hem.push(hemOf(L, s, C)), cord.push(cordMiddle(L, s, C).side)) });
  const sides = hem.map((h) => h.side);
  const moved = Math.max(...sides) - Math.min(...sides);
  assert.ok(moved > 0.02 && moved < 0.15, `calm air: the hem moves over ${(moved * 100).toFixed(1)} cm`);
  assert.ok(Math.max(...hem.map((h) => h.lift)) < 30, 'never blown out');
  const windows = [];
  for (let i = 0; i + 300 <= sides.length; i += 300) windows.push(Math.max(...sides.slice(i, i + 300)) - Math.min(...sides.slice(i, i + 300)));
  assert.ok(windows.filter((w) => w > 0.005).length >= windows.length * 0.6, `stirring most of the time: ${windows.map((w) => (w * 100).toFixed(1)).join(' ')} cm in each 10 s`);
  assert.ok(Math.max(...cord) - Math.min(...cord) > 0.01, 'the cord too');
});

test('prayer flags: a wind across the line lifts them and leans the cord over, more as it blows harder, and with its gusts', () => {
  const L = flagLine();
  const { C } = L;
  const res = {};
  for (const kmh of [5, 8, 12, 20]) {
    const r = { side: [], up: [], lift: [], hem: [], g: [] };
    flagRun(L, {
      kmh,
      dir: C,
      secs: 35,
      each: (s, t, g) => {
        if (t <= 5) return;
        const m = cordMiddle(L, s, C);
        const h = hemOf(L, s, C);
        r.side.push(m.side);
        r.up.push(m.up);
        r.lift.push(h.lift);
        r.hem.push(h.side);
        r.g.push(g);
      },
    });
    r.lean = mean(r.side);
    r.swing = spread(r.side);
    r.liftMean = mean(r.lift);
    r.flaps = swingsPerSecond(r.hem, 30);
    // the cord's lean follows the gusts at the flags (over a second, within a second after them)
    const S = smoothed(r.side, 15);
    const G = smoothed(r.g, 15);
    r.follow = Math.max(...[0, 6, 12, 18, 24, 30].map((lag) => correlation(S.slice(lag), G.slice(0, G.length - lag))));
    res[kmh] = r;
  }
  const say = (k) => `${k} km/h: cord over ${(res[k].lean * 100).toFixed(0)} ±${(res[k].swing * 100).toFixed(1)} cm, flags lifted ${res[k].liftMean.toFixed(0)}°, ${res[k].flaps.toFixed(1)} flaps a second, following the gusts ${res[k].follow.toFixed(2)}`;
  console.log('  ' + [5, 8, 12, 20].map(say).join('\n  '));
  for (const [a, b] of [[5, 8], [8, 12], [12, 20]]) {
    assert.ok(res[b].lean > res[a].lean && res[b].liftMean > res[a].liftMean, `harder: further over (${say(a)}; ${say(b)})`);
  }
  assert.ok(res[5].lean > 0.04 && res[5].liftMean > 8 && res[5].liftMean < 40, 'a light breeze: the flags stir and lift a little (' + say(5) + ')');
  assert.ok(res[20].liftMean > 65 && res[20].lean > 0.3, 'a fresh breeze: blown out (' + say(20) + ')');
  assert.ok(Math.max(...res[20].up) < 0, 'never over the top');
  // it moves, and not too much: 2.9.1 swung it regularly ±7° whatever the gusts did
  assert.ok(res[8].swing > 0.015 && res[8].swing < 0.09, 'at 8 km/h it swings, moderately: ' + say(8));
  assert.ok(res[20].swing < res[8].swing * 1.2, 'blown out, it swings less');
  // flapping faster the harder it blows (St·U/L), never in slow motion in a lull
  assert.ok(res[5].flaps > 0.2 && res[20].flaps > res[8].flaps && res[20].flaps > 2 && res[20].flaps < 6.5, 'flapping: ' + say(8) + '; ' + say(20));
  // (half a minute holds only a few gusts, so any one wind says little on its own)
  for (const k of [5, 8, 12]) assert.ok(res[k].follow > 0.3, 'with the gusts: ' + say(k));
  assert.ok(mean([5, 8, 12].map((k) => res[k].follow)) > 0.5, 'with the gusts, on the whole');
  // never frozen: the middle flag's hem moves in every two seconds
  for (let i = 0; i + 60 <= res[8].hem.length; i += 60) {
    const w = res[8].hem.slice(i, i + 60);
    assert.ok(Math.max(...w) - Math.min(...w) > 0.01, `moving at ${(i / 30 + 5).toFixed(0)} s`);
  }
});

test('prayer flags: a wind along the line trails them and hardly swings the cord; a wind that turns blows them the other way', () => {
  const L = flagLine();
  const { C, A } = L;
  const back = (v) => [-v[0], 0, -v[2]];
  const run = (kmh, dir, s) => {
    const r = { side: [], up: [], hem: [], lift: [] };
    flagRun(L, {
      kmh,
      dir,
      secs: 30,
      each: (sim, t) => {
        if (t <= 5) return;
        const m = cordMiddle(L, sim, s);
        r.side.push(m.side);
        r.up.push(m.up);
        const h = hemOf(L, sim, dir);
        r.hem.push(h.side);
        r.lift.push(h.lift);
      },
    });
    return r;
  };
  for (const dir of [A, back(A)]) {
    const r = run(15, dir, C);
    const say = `cord ${(mean(r.side) * 100).toFixed(1)} ±${(spread(r.side) * 100).toFixed(1)} cm across, at most ${(Math.max(...r.up) * 100).toFixed(0)} cm up; hems ${(mean(r.hem) * 100).toFixed(0)} cm downwind`;
    assert.ok(Math.abs(mean(r.side)) < 0.04 && spread(r.side) < 0.12, '15 km/h along the line: no lean across it, and no whirling like a skipping rope: ' + say);
    assert.ok(Math.max(...r.up) < -0.1, 'it still sags: ' + say);
    assert.ok(mean(r.hem) > 0.03, 'the hems trail downwind: ' + say);
  }
  const over = run(8, back(C), C);
  assert.ok(mean(over.side) < -0.1 && mean(over.lift) > 20, `the wind round the other way: the cord over to the other side (${(mean(over.side) * 100).toFixed(0)} cm), the flags lifted that way`);
  assert.ok(mean(over.hem) > 0.1, 'downwind');
});

test('prayer flags: the cord is tied to the trunk and goes with it; nothing stretches, leaves its room or breaks, even in a storm', () => {
  const L = flagLine();
  const { F, C, A } = L;
  // the tree end is where the trunk is drawn, every frame
  let moved = 0;
  flagRun(L, {
    kmh: 12,
    dir: C,
    secs: 10,
    each: (s, t, g, tie) => {
      near(Math.hypot(s.x[0] - tie[0], s.x[1] - tie[1], s.x[2] - tie[2]), 0, 1e-12, 'tied at the tree');
      moved = Math.max(moved, Math.hypot(tie[0] - F.from[0], tie[2] - F.from[2]));
      near(Math.hypot(...[0, 1, 2].map((c) => s.x[(F.nRope - 1) * 3 + c] - F.rest[(F.nRope - 1) * 3 + c])), 0, 1e-12, 'tied at the stake');
    },
  });
  assert.ok(moved > 0.001, 'the trunk sways it');
  // a trunk swaying further pulls the near end of the cord after it, not the far end
  const push = (t) => [F.from[0] + C[0] * 0.08 * Math.min(t, 1), F.from[1], F.from[2] + C[2] * 0.08 * Math.min(t, 1)];
  const s = flagRun(L, { kmh: 0, dir: C, secs: 1.5, air: 'lull', tie: push });
  const went = (k) => (s.x[k * 3] - F.rest[k * 3]) * C[0] + (s.x[k * 3 + 2] - F.rest[k * 3 + 2]) * C[2];
  assert.ok(went(1) > 0.04 && went(1) > went(F.nRope >> 1) && Math.abs(went(F.nRope - 2)) < 0.02, `near end ${(went(1) * 100).toFixed(1)} cm, middle ${(went(F.nRope >> 1) * 100).toFixed(1)} cm, far end ${(went(F.nRope - 2) * 100).toFixed(1)} cm`);
  // a storm, across and along, and the speeds between: the cord no longer than it is, the cloth hardly stretched,
  // everything inside the room the tree's picture keeps for it
  const L0 = cordLength(F, F.rest);
  const cloth = [];
  for (let c = 0; c < F.links.i.length; c++) if (F.links.kind[c] === 1) cloth.push(c);
  // (in a wind along the line, the cloth pulled along the cord gives a few millimetres, more for a moment in a gale:
  // the flags are drawn smaller than that)
  for (const [kmh, dir, give] of [[89, C, 0.02], [89, A, 0.07], [25, C, 0.02], [35, [0.6, 0, 0.8], 0.07], [12, C, 0.02]]) {
    let worst = 0;
    const weave = [];
    flagRun(L, {
      kmh,
      dir,
      secs: 15,
      each: (sm) => {
        worst = Math.max(worst, Math.abs(cordLength(F, sm.x) / L0 - 1));
        let m = 0;
        for (const c of cloth) {
          const i = F.links.i[c] * 3;
          const j = F.links.j[c] * 3;
          m = Math.max(m, Math.hypot(sm.x[j] - sm.x[i], sm.x[j + 1] - sm.x[i + 1], sm.x[j + 2] - sm.x[i + 2]) / F.links.rest[c] - 1);
        }
        weave.push(m);
        for (let k = 0; k < F.n * 3; k++) assert.ok(Number.isFinite(sm.x[k]) && sm.x[k] >= F.lo[k % 3] && sm.x[k] <= F.hi[k % 3], 'in its room');
      },
    });
    weave.sort((a, b) => a - b);
    const say = `${kmh} km/h: the cord ${(worst * 100).toFixed(2)} % longer at most, the cloth ${(weave[weave.length >> 1] * 100).toFixed(1)} % (at most ${(weave[weave.length - 1] * 100).toFixed(1)} %)`;
    assert.ok(worst < 0.02 && weave[weave.length >> 1] < give && weave[weave.length - 1] < 0.16, say);
  }
});

test('prayer flags: the same at any frame rate, back after a pause as if never gone, never a loop, and cheap', () => {
  const L = flagLine();
  const { F, C } = L;
  // 15 or 30 frames a second: the same small steps, so the same flags
  const at = (fps) => {
    const sim = new L.LE.FlagSim(F);
    const air = { speed: 8 / 3.6, dir: C, gust: null, tw: 0, tie0: F.from, tie1: F.from, hz: 15 };
    sim.step(0, air);
    for (let i = 0; i < 10 * fps; i++) sim.step(1 / fps, air);
    return sim;
  };
  const a = at(30);
  const b = at(15);
  assert.ok(Math.abs(a.steps - b.steps) <= 1, a.steps + ' and ' + b.steps + ' steps');
  if (a.steps === b.steps) {
    let d = 0;
    for (let k = 0; k < F.n * 3; k++) d = Math.max(d, Math.abs(a.x[k] - b.x[k]));
    assert.ok(d < 1e-6, `the same at 15 and 30 frames a second: ${d} m apart`);
  }
  // the same wind, the same flags
  const c = at(30);
  assert.deepEqual(Array.from(c.x), Array.from(a.x), 'worked out the same every time');
  // a hitch of a second: no leap, a quarter of a second worked through at most
  const air = { speed: 8 / 3.6, dir: C, gust: null, tw: 10, tie0: F.from, tie1: F.from, hz: 15 };
  let n = a.steps;
  a.step(1, air);
  assert.ok(a.steps - n <= 51, `${a.steps - n} steps after a 1 s hitch`);
  // back after a pause (the screen locked): it starts again from hanging still, worked through at once to where the wind
  // has it now, not the whole time it missed
  n = a.steps;
  a.step(30, air);
  assert.equal(a.steps - n, 300, 'a second and a half worked through');
  for (let k = 0; k < F.n * 3; k++) assert.ok(Number.isFinite(a.x[k]));
  assert.ok(hemOf(L, a, C).lift > 10, 'and already in the wind');
  // never a loop: the middle flag's hem over a minute of the tree's wind is unlike itself at any later time
  const hem = [];
  const t0 = process.hrtime.bigint();
  flagRun(L, { kmh: 8, dir: C, secs: 60, each: (s, t) => t > 5 && hem.push(hemOf(L, s, C).side) });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  const piece = hem.slice(0, 300);
  let best = -1;
  for (let lag = 150; lag + 300 <= hem.length; lag += 5) best = Math.max(best, correlation(piece, hem.slice(lag, lag + 300)));
  assert.ok(best < 0.8, `never the same 10 s again: at most ${best.toFixed(2)} alike`);
  // and cheap: a few hundredths of a second of the CPU for a second of it (the page, without this test's fake browser,
  // takes about half this)
  console.log(`  ${(ms / 60).toFixed(0)} ms for a second of the flags`);
  assert.ok(ms / 60 < 200, `${(ms / 60).toFixed(0)} ms for a second of the flags`);
});

test('prayer flags: in the foreground, they are worked out with the tree, tied where its trunk is', () => {
  const { fg } = newForeground();
  assert.ok(fg.flagSim && fg.flagLine && fg.flagNow.length === fg.flagLine.verts * 6);
  const st = { time: 0, treeKmh: 12, gustDir: [0, 1], season: [0, 1, 0, 0], astro: { dayOfYear: 310 } };
  for (let t = 0; t <= 5; t += 1 / 30) {
    st.time = t;
    fg._stepWind(st);
    const tie = fg._flagTie();
    near(Math.hypot(fg.flagSim.x[0] - tie[0], fg.flagSim.x[1] - tie[1], fg.flagSim.x[2] - tie[2]), 0, 1e-12, 'the cord where the trunk is');
  }
  const F = fg.flagLine;
  let off = 0;
  for (let i = F.nRope; i < F.n; i++) off = Math.max(off, Math.hypot(fg.flagSim.x[i * 3] - F.rest[i * 3], fg.flagSim.x[i * 3 + 2] - F.rest[i * 3 + 2]));
  assert.ok(off > 0.1, `blown by the tree's wind: ${(off * 100).toFixed(0)} cm`);
  // the "Wind in the trees" setting moves them as it does the tree
  st.treeScale = 0;
  for (let t = 5; t <= 30; t += 1 / 30) {
    st.time = t;
    fg._stepWind(st);
  }
  let calm = 0;
  for (let i = F.nRope; i < F.n; i++) calm = Math.max(calm, Math.hypot(fg.flagSim.x[i * 3] - F.rest[i * 3], fg.flagSim.x[i * 3 + 2] - F.rest[i * 3 + 2]));
  assert.ok(calm < off / 2, `the tree held still: the flags only stir (${(calm * 100).toFixed(0)} cm)`);
});

test('the wind in the tree never settles into a repeating loop', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const { lean, limbs } = windRun(LE, 20, 300);
  // compared with itself at any delay from 5 s to 2 minutes, the movement is not a copy
  let worst = 0;
  for (let lag = 150; lag <= 3600; lag += 15) {
    const n = lean.length - lag;
    worst = Math.max(worst, correlation(lean.slice(0, n), lean.slice(lag, lag + n)));
  }
  assert.ok(worst < 0.75, `repeats too closely, correlation ${worst.toFixed(2)}`);
  // gusts come and go: the sway over one half minute differs from the next
  const parts = [];
  for (let i = 0; i < 10; i++) parts.push(spread(lean.slice(i * 900, (i + 1) * 900)));
  assert.ok(Math.max(...parts) > Math.min(...parts) * 1.4, `the same swing all the time: ${parts.map((v) => v.toFixed(3))}`);
  // limbs swing separately
  for (let i = 0; i < 4; i++)
    for (let j = i + 1; j < 4; j++) {
      const c = Math.abs(correlation(limbs[i], limbs[j]));
      assert.ok(c < 0.6, `swings ${i} and ${j} move together, correlation ${c.toFixed(2)}`);
    }
});

test('a gust reaches the upwind side of the crown first, sooner in a stronger wind', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const frontDelay = (kmh) => {
    const str = Math.min(Math.pow(kmh / 30, 0.8), 2.4);
    const tw = new LE.TreeWind();
    const up = [];
    const down = [];
    for (let t = 0; t < 120; t += 1 / 30) {
      tw.step(1 / 30, str, kmh, 0, 8);
      up.push(tw.front[0]);
      down.push(tw.front[3]);
    }
    let best = 0;
    let bestC = -2;
    for (let lag = 0; lag <= 120; lag++) {
      const n = up.length - lag;
      const c = correlation(up.slice(0, n), down.slice(lag, lag + n));
      if (c > bestC) {
        bestC = c;
        best = lag;
      }
    }
    return best / 30;
  };
  const light = frontDelay(10);
  const storm = frontDelay(60);
  assert.ok(light > 1.5 && light <= 3.1, `light wind crosses in ${light} s`);
  assert.ok(storm < light / 2, `a storm crosses in ${storm} s, light wind in ${light} s`);
});

test('the tree bends with a gust and swings back when it has passed', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const tw = new LE.TreeWind();
  // only the strength changes here, for a clear start and end to the push
  for (let t = 0; t < 5; t += 1 / 30) tw.step(1 / 30, 1.5, 45, 0, 8);
  const pushed = tw.lean[0];
  assert.ok(pushed > 0.05, `bends downwind (${pushed})`);
  let lowest = Infinity;
  const after = [];
  for (let t = 0; t < 6; t += 1 / 30) {
    tw.step(1 / 30, 0, 0, 0, 8);
    lowest = Math.min(lowest, tw.lean[0]);
    after.push(tw.lean[0]);
  }
  assert.ok(lowest < 0, `swings past upright (${lowest})`);
  const end = after.slice(-30);
  assert.ok(Math.max(...end.map(Math.abs)) < pushed, 'and the swinging dies away');
});

test('in a storm the tree is still moving, not pinned at its limit', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const { lean, limbs } = windRun(LE, 100, 120);
  assert.ok(spread(lean) > 0.02, `the tree still swings (${spread(lean)})`);
  const pinned = limbs[0].filter((v) => Math.abs(v) >= 0.1199).length / limbs[0].length;
  assert.ok(pinned < 0.05, `limbs stuck at the limit ${(pinned * 100).toFixed(0)}% of the time`);
});

test('the tree turns to a new wind direction long before the forest gust pattern does', () => {
  const { env, advance } = newEnv();
  const wind = (windDir) => ({ code: 2, cloud: 40, windSpeed: 20, gusts: 30, windDir, precip: 0, temp: 20 });
  env.setWeather(wind(270), 'live');
  advance(10, 0.5);
  const was = [...env.state.treeDir];
  const forest = [...env.state.gustDir];
  env.setWeather(wind(0), 'live'); // a quarter turn
  advance(240, 0.5);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  assert.ok(dot(env.state.treeDir, was) < 0.25, `the tree turned: ${dot(env.state.treeDir, was)}`);
  assert.ok(dot(env.state.gustDir, forest) > dot(env.state.treeDir, was) + 0.2, 'the forest pattern turns more slowly');
  assert.ok(Math.abs(Math.hypot(...env.state.treeDir) - 1) < 1e-3, 'a direction, not a speed');
});

test('the wind in the tree stays stable and in range at any frame rate, and after a pause', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  for (const dt of [1 / 60, 1 / 6, 0.5, 1.9, 30]) {
    const { tw, lean, limbs } = windRun(LE, 90, 90 * Math.max(dt, 1), dt);
    assert.ok(lean.every((v) => Number.isFinite(v) && Math.abs(v) <= 0.6), `lean at dt ${dt}`);
    for (const l of limbs) assert.ok(l.every((v) => Number.isFinite(v) && Math.abs(v) <= 0.1201), `limbs at dt ${dt}`);
    assert.ok(tw.front.every(Number.isFinite) && tw.flutter >= 0 && tw.flutter < 2400, `other values at dt ${dt}`);
  }
  const tw = new LE.TreeWind();
  tw.flutter = 2399.99;
  tw.step(1, 1, 30, 0, 8);
  assert.ok(tw.flutter < 2400, 'the flutter clock wraps');
});

test('the tree is a full, tree-sized crown with valid geometry', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const T = LE.growTree(7936, [-0.8, 0, 0.6]);
  assert.ok(T.height > 4.5 && T.height < 8, `height ${T.height}`);
  assert.ok(Math.max(...T.crownR) < 4.5, `crown radius ${T.crownR}`);
  assert.ok(T.leafCount > 8000, `leaves ${T.leafCount}`);
  assert.ok(T.clumps > 20, `foliage masses ${T.clumps}`);
  assert.ok(T.leaves.every(Number.isFinite) && T.bark.every(Number.isFinite), 'no NaN or Infinity');
  const verts = T.bark.length / 14;
  assert.ok(T.index.every((i) => i < verts), 'indices in range');
  // wind weights never pull a leaf against the wood it grows on: they only grow along a shoot
  for (let i = 0; i < T.leafCount; i++) assert.ok(T.leaves[i * 21 + 9] >= 0 && T.leaves[i * 21 + 11] >= 0);
});

// Where a leaf's blade falls, in the same angular cells shellOfTree works in
function bladeCells(T, site, i, cell) {
  const o = i * 21;
  const L = T.leaves;
  const cells = new Set();
  for (let a = 0.1; a <= 0.9; a += 0.1) {
    const x = L[o] + L[o + 3] * a + site[0];
    const y = L[o + 1] + L[o + 4] * a + site[1];
    const z = L[o + 2] + L[o + 5] * a + site[2];
    cells.add(`${Math.floor(Math.atan2(x, z) / cell)},${Math.floor(y / Math.hypot(x, z) / cell)}`);
  }
  return cells;
}

test('the crown keeps only what the fixed camera can see, and its outline stays the same', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const a = (-0.672 * ((140 * Math.PI) / 180)) / 2;
  const site = [Math.sin(a) * 28, -3.6, Math.cos(a) * 28];
  const away = [Math.sin(a), 0, Math.cos(a)];
  const all = LE.growTree(7936, away);
  const shell = LE.shellOfTree(all, site, away);
  const leavesAll = all.leafCount - all.flowerCount;
  const leavesKept = shell.leafCount - shell.flowerCount;
  assert.ok(leavesKept < leavesAll * 0.8, `hidden leaves are dropped (${leavesKept} of ${leavesAll})`);
  assert.ok(leavesKept > leavesAll * 0.15, `but the crown stays full (${leavesKept} of ${leavesAll})`);
  assert.equal(shell.flowerCount, all.flowerCount, 'every flower stays: they sit at the tips, in front');
  assert.ok(shell.index.length < all.index.length, 'twigs hidden inside the crown go too');

  // every part of the screen the full crown covers is still covered: the outline can't change
  const CELL = 0.004;
  const seen = (T, n) => {
    const s = new Set();
    for (let i = 0; i < n; i++) for (const c of bladeCells(T, site, i, CELL)) s.add(c);
    return s;
  };
  const before = seen(all, leavesAll);
  const after = seen(shell, leavesKept);
  let lost = 0;
  for (const c of before) if (!after.has(c)) lost++;
  assert.ok(lost / before.size < 0.002, `outline kept: ${lost} of ${before.size} cells lost`);

  // nearest first, so the GPU can reject what is behind without shading it
  const dist = (i) => {
    const o = i * 21;
    const L = shell.leaves;
    return Math.hypot(L[o] + L[o + 3] * 0.5 + site[0], L[o + 1] + L[o + 4] * 0.5 + site[1], L[o + 2] + L[o + 5] * 0.5 + site[2]);
  };
  for (let i = 1; i < leavesKept; i += 37) assert.ok(dist(i) >= dist(i - 1) - 1e-3, 'sorted near to far');

  const verts = shell.bark.length / 14;
  assert.ok(shell.index.every((i) => i < verts), 'indices in range');
  assert.ok(shell.leaves.every(Number.isFinite) && shell.bark.every(Number.isFinite), 'no NaN or Infinity');
  assert.deepEqual([...shell.crownC], [...all.crownC], 'the light on the crown is worked out as before');
});

test('the tree redraws only as often as something on it changes', () => {
  const { fg } = newForeground();
  const dry = { rain: 0, snow: 0, flash: 0 };
  const due = (time, treeKmh, weather = dry) => fg._treeDue({ time, treeKmh, weather, gustDir: [1, 0] });
  fg.r.quality = { treeHz: 15 };
  fg.r._fade = 1;
  fg.r._rest = false;
  assert.equal(due(10, 20), true, 'the first frame always draws it');
  fg._treeT = 10;
  assert.equal(due(10 + 1 / 30, 20), false, 'at 30 fps, windy: every second frame');
  assert.equal(due(10 + 2 / 30, 20), true);
  assert.equal(due(10 + 1 / 20, 20), true, 'at 20 fps, windy: every frame');
  assert.equal(due(10 + 0.05, 1), false, 'in still air it waits, because nothing on it moves');
  assert.equal(due(10 + 0.1, 1), true);
  assert.equal(due(10 + 1 / 30, 20, { rain: 0.5, snow: 0, flash: 0 }), true, 'rain is drawn over it, so it keeps up with the rain');
  assert.equal(due(10 + 1 / 30, 1, { rain: 0, snow: 0, flash: 0.5 }), true, 'a flash lights it at once');
  fg.r._fade = 0.5;
  assert.equal(due(10 + 1 / 30, 1), true, 'it follows the fade-in');
  fg.r._fade = 1;
  fg.r._slow = true;
  assert.equal(due(10 + 1 / 30, 20), false, 'at 30 fps in a calm scene: 15 Hz here too');
  assert.equal(due(10 + 2 / 30, 20), true, 'a calm scene keeps the full rate');
  fg.r._rest = true;
  assert.equal(due(10 + 0.05, 20), false, 'rest mode keeps it light');
  assert.equal(due(10 + 0.05, 20, { rain: 0.5, snow: 0, flash: 0 }), false, 'even in the rain');
  assert.equal(due(10 + 0.2, 20), true, 'but it still moves in the wind');
  fg.resize(3840, 1080);
  assert.equal(due(10.01, 20), true, 'a new target has to be drawn at once');
});

// ---------------------------------------------------------------- never letting frames pile up on the GPU
function newRendererWithFence() {
  const h = load(['engine/gl.js', 'engine/quality.js', 'engine/flags.js', 'engine/foreground.js', 'engine/renderer.js']);
  let now = 1000;
  h.ctx.performance = { now: () => now };
  const fences = [];
  let signaled = false;
  const gl = {
    SIGNALED: 1,
    SYNC_STATUS: 2,
    SYNC_GPU_COMMANDS_COMPLETE: 3,
    lost: false,
    isContextLost() {
      return this.lost;
    },
    fenceSync() {
      fences.push('live');
      return fences.length - 1;
    },
    deleteSync(f) {
      fences[f] = 'deleted';
    },
    getSyncParameter() {
      return signaled ? 1 : 0;
    },
    flush() {},
  };
  const r = new h.LE.Renderer({}, {});
  r.gl = gl;
  return { r, gl, fences, advance: (ms) => (now += ms), signal: (v) => (signaled = v) };
}

test('a new frame waits until the GPU has finished the last one', () => {
  const { r, fences, advance, signal } = newRendererWithFence();
  assert.equal(r.frameDone(), true, 'nothing in flight at the start');
  r._fenceFrame();
  assert.equal(r.frameDone(), false, 'still on the GPU');
  advance(40);
  assert.equal(r.frameDone(), false);
  signal(true);
  advance(10);
  assert.equal(r.frameDone(), true, 'finished');
  assert.equal(fences[0], 'deleted', 'the fence is released');
  assert.equal(r.frameDone(), true, 'stays free until the next frame');
  near(r.gpuBusyMs, 42, 0.01, 'the time on the GPU, less half a screen refresh for when it was noticed');
});

test('a calm scene is drawn a few bands at a time, and shows only when it is whole and the last fade has ended', () => {
  const { r, gl, advance } = newRendererWithFence();
  gl.useProgram = () => {};
  const bands = [];
  const seen = {};
  const times = [];
  r.status = 'running';
  r.w = 100;
  r.h = 80;
  r.pictureBands = 4;
  r._pictureReady = true;
  r.pictureA = { tex: ['A'] };
  r.pictureB = { tex: ['B'] };
  r.pictureNext = { tex: ['C'] };
  r.prog = { fade: { p: 1, set: (k, v) => (seen[k] = v) } };
  r._target = () => {};
  r._bind = (p, t) => Object.assign(seen, t);
  r._draw = () => {};
  r._spritePass = () => {};
  r.fg = { draw() {} };
  r.goats = { draw() {} };
  const state = { time: 5, treeDir: [1, 0], treeKmh: 0, windAmt: 0, weather: { rain: 0, snow: 0 } };
  r._compositePass = (s, meter, band) => {
    bands.push([band.y, band.h]);
    times.push(s.time);
  };

  r._pictureJob = { state, time: 5, y: 0, fresh: true };
  assert.equal(r.pictureBusy(), true);
  r.drawFade(0.2, state);
  assert.equal(bands.length, 0, 'the frame that drew the clouds has enough to do');
  state.time = 6; // the fades move the clock on
  for (let i = 0; i < 4; i++) r.drawFade(0.5, state);
  assert.deepEqual(bands, [[0, 20], [20, 20], [40, 20], [60, 20]], 'the bands fill the picture, each in its own frame');
  assert.deepEqual(times, [5, 5, 5, 5], 'and all show one moment');
  assert.equal(state.time, 6);
  assert.equal(seen.uTo, 'B', 'whole, but the last fade has not ended: taking over now would jump');
  assert.equal(r.pictureBusy(), true);
  r.drawFade(0.9, state);
  assert.equal(bands.length, 4, 'no more bands');
  advance(100);
  r.drawFade(1, state);
  assert.equal(seen.uFrom, 'B', 'the fade starts from what is on the screen');
  assert.equal(seen.uTo, 'C');
  assert.equal(seen.uMix, 0);
  assert.equal(r.pictureBusy(), false);
  assert.equal(r.pictureAt, 1100, 'the next fade is timed from now');
  assert.equal(r.pictureNext.tex[0], 'A', 'the oldest picture is drawn over next');
});

test('in rain or snow the calm scene goes on, and the drops fall over every fade at its own time', () => {
  const { r, gl } = newRendererWithFence();
  gl.useProgram = () => {};
  r.status = 'running';
  r.w = 100;
  r.h = 80;
  r._pictureReady = true;
  r.pictureA = { tex: ['A'] };
  r.pictureB = { tex: ['B'] };
  r.pictureNext = { tex: ['C'] };
  r.skyLUT = { tex: ['sky'] };
  r.quality = { rainLayers: 3 };
  r._fade = 1;
  const used = [];
  const seen = {};
  const prog = (name) => ({ p: name, set: (k, v) => (seen[k] = v) });
  r.prog = { fade: prog('fade'), fadeRain: prog('fadeRain') };
  gl.useProgram = (p) => used.push(p);
  r._target = () => {};
  let bound = {};
  r._bind = (p, t) => (bound = t);
  r._draw = () => {};
  r._spritePass = () => {};
  r.fg = { draw() {} };
  r.goats = { draw() {} };
  const weather = { rain: 0, snow: 0, rainSlant: 0.1, flash: 0 };
  const state = { time: 2405, treeDir: [1, 0], treeKmh: 0, windAmt: 0, night: 0.3, weather };
  r.drawFade(0.5, state);
  assert.deepEqual(used, ['fade'], 'dry: the plain fade');
  assert.equal(bound.uSkyLUT, undefined);
  weather.rain = 0.12; // the light drizzle that kept the whole scene at the full rate before
  r.drawFade(0.5, state);
  assert.equal(used[1], 'fadeRain', 'rain: the fade that puts the drops in front');
  assert.equal(seen.uRain, 0.12);
  assert.equal(seen.uTime, 5, 'the same wrapped clock as the scene, so the drops line up with the tree\'s');
  assert.equal(seen.uNight, 0.3);
  assert.equal(seen.uRainLayers, 3);
  assert.deepEqual([bound.uFrom, bound.uTo, bound.uSkyLUT], ['A', 'B', 'sky']);
  weather.rain = 0;
  weather.snow = 0.4;
  r.drawFade(0.5, state);
  assert.equal(used[2], 'fadeRain', 'snow too');
  assert.equal(seen.uSnow, 0.4);
});

test('the kept pictures have no falling drops, and the scene\'s own frames and the grass between them do', () => {
  const src = readFileSync(new URL('engine/renderer.js', SRC), 'utf8');
  assert.ok(
    src.includes("p.set('uPrecipOff', this._slow && !meter && !(band && band.grass) ? 1 : 0)"),
    'slow mode keeps its pictures without them; the grass is drawn on the screen after the fade, so with them'
  );
  const comp = readFileSync(new URL('engine/shaders/composite.js', SRC), 'utf8');
  assert.ok(comp.includes('if (uPrecipOff > 0.5 || (uRain <= 0.003 && uSnow <= 0.003)) return col;'));
  assert.ok(comp.includes('return gradeColor(precipitation(col, fc), fc);'), 'finishColor: the drops, then the grading');
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  const calm = main.slice(main.indexOf('function calmScene'), main.indexOf('function stepLife'));
  assert.ok(!/rain|snow/.test(calm), 'rain and snow no longer stop the calm scene');
  assert.ok(main.includes('renderer.foregroundMoving() || w.rain > 0.003 || w.snow > 0.003'), 'and the fades run at the full rate while they fall');
});

test('the wind in the grass runs the way the real wind blows, at its speed, and never jumps', () => {
  const { r } = newRendererWithFence();
  const air = (time, x, z, kmh = 36, windAmt = 0.5) => ({ time, treeDir: [x, z], treeKmh: kmh, windAmt });
  r._grassStep(air(10, 1, 0));
  assert.deepEqual([...r._grassWind], [0, 0, 0, 0], 'the first frame only starts the clock');
  r._grassStep(air(10.1, 1, 0));
  near(r._grassWind[0], 0.6, 1e-9, 'air going right at 36 km/h: gusts go right at 6 m/s');
  assert.equal(r._grassWind[1], 0);
  assert.ok(r._grassWind[2] > 0, 'the blades lean right');
  const { r: left } = newRendererWithFence();
  left._grassStep(air(10, -1, 0));
  left._grassStep(air(10.1, -1, 0));
  assert.ok(left._grassWind[0] < 0 && left._grassWind[2] < 0, 'air going left: both go left');
  const { r: away } = newRendererWithFence();
  away._grassStep(air(10, 0, 1));
  away._grassStep(air(10.1, 0, 1));
  assert.equal(away._grassWind[0], 0, 'air going straight away from us: nothing sideways');
  near(away._grassWind[1], 0.18, 1e-9, 'it runs up the picture, foreshortened');
  near(away._grassWind[2], 0, 1e-9, 'and the blades lean neither way');
  const before = r._grassWind[0];
  r._grassStep(air(100000, 1, 0));
  assert.ok(r._grassWind[0] - before <= 1.5 + 1e-9, 'a long gap, such as a pause, moves it on by one frame at most');
  const { r: light } = newRendererWithFence();
  light._grassStep(air(10, 1, 0, 3, 0.05));
  light._grassStep(air(10.25, 1, 0, 3, 0.05));
  near(light._grassWind[0], 0.15, 1e-9, 'light air still moves through it at a walking pace');
  for (let i = 1; i < 60; i++) light._grassStep(air(10.25 + i * 0.25, 1, 0, 3, 0.05));
  assert.ok(light._grassWind[3] > 0.28, 'and can be seen, in 3 km/h that hardly moves a tree: ' + light._grassWind[3]);
  for (let i = 1; i <= 2000; i++) r._grassStep(air(100000 + i * 0.25, 1, 0));
  assert.ok(r._grassWind[0] < 50, 'it wraps on a whole number of noise tiles');
  near(0.08 * 50, 4, 1e-9);
  near(0.16 * 1.25 * 50, 10, 1e-9);
  const { r: still } = newRendererWithFence();
  still._grassStep(air(10, 1, 0, 0, 0));
  still._grassStep(air(10.25, 1, 0, 0, 0));
  assert.deepEqual([...still._grassWind], [0, 0, 0, 0], 'no wind: no movement at all');
});

test('between scenes the grass alone is drawn again, in the place it really is, and only while there is wind', () => {
  const { r } = newRendererWithFence();
  r.cfg = { render: { horizonY: 0.4, maxHFovDeg: 140 } };
  r.w = 1827;
  r.h = 935;
  const box = r._grassBox();
  assert.equal(box.grass, true);
  assert.equal(box.x, 0, 'the rock runs off the left of the picture');
  assert.ok(box.w > 400 && box.w < 560, 'to just past its tip, around pixel 480: ' + box.w);
  assert.ok(box.y < 155 && box.y >= 0, 'from below its near edge, about 155 up: ' + box.y);
  assert.ok(box.y + box.h > 246 && box.y + box.h < 320, 'to above its far edge, about 246 up: ' + (box.y + box.h));
  assert.ok((box.w * box.h) / (r.w * r.h) < 0.08, 'a small part of the picture');
  r.w = 320;
  r.h = 90;
  const small = r._grassBox();
  assert.ok(small.y >= 0 && small.y + small.h <= 90 && small.w <= 320, 'stays inside any picture');

  const calls = [];
  r._compositePass = (s, meter, band) => calls.push(band);
  r._grassBox = () => 'the box';
  r._grassWind[3] = 0.3;
  assert.equal(r.grassMoving(), true);
  r._grassPass({});
  assert.deepEqual(calls, ['the box']);
  r._rest = true;
  r._grassPass({});
  assert.equal(calls.length, 1, 'not in the Windows app\'s rest mode, while you work');
  r._rest = false;
  r._grassWind[3] = 0;
  r._grassPass({});
  assert.equal(calls.length, 1, 'not in still air');
  assert.equal(r.grassMoving(), false, 'so the fades can slow down');
});

test('a slow GPU draws a calm scene in more, thinner bands, so no frame holds it up for long', () => {
  const { r } = newRendererWithFence();
  r.pictureBands = 8;
  r.gpuBusyMs = 30;
  r._tunePictureBands();
  assert.equal(r.pictureBands, 10);
  for (let i = 0; i < 40; i++) r._tunePictureBands();
  assert.equal(r.pictureBands, 32, 'up to a limit, or a new scene would come too rarely');
  r.gpuBusyMs = 12;
  r._tunePictureBands();
  assert.equal(r.pictureBands, 32, 'it settles rather than hunting');
  r.gpuBusyMs = 8.7;
  for (let i = 0; i < 40; i++) r._tunePictureBands();
  assert.equal(r.pictureBands, 4, 'a quick GPU gets fewer');
});

test('the Windows app\'s rest mode and a calm scene ask different things of the renderer', () => {
  const { r } = newRendererWithFence();
  r._bgPacer = {};
  r.setSlowMode(true, false);
  assert.equal(r._slow, true);
  assert.equal(r._rest, false, 'a calm scene keeps the tree at the full rate');
  assert.equal(r._bgPacer.targetMs, 12, 'and a smaller shadow chunk, because scenes come often');
  r.setSlowMode(true);
  assert.equal(r._rest, true, 'the app only says on or off');
  assert.equal(r._bgPacer.targetMs, 25);
  r._pictureReady = true;
  r._pictureJob = {};
  r.setSlowMode(false);
  assert.equal(r._rest, false);
  assert.equal(r._pictureReady, false);
  assert.equal(r.pictureBusy(), false, 'back to full frames, no picture is left half drawn');
});

test('the time a frame takes on the GPU is smoothed, so one slow frame does not halve the frame rate', () => {
  const { r, advance, signal } = newRendererWithFence();
  signal(true);
  const frame = (ms) => {
    r._fenceFrame();
    advance(ms);
    r.frameDone();
  };
  for (let i = 0; i < 40; i++) frame(30);
  near(r.gpuBusyMs, 22, 0.1, 'settles on the real cost');
  frame(300);
  assert.ok(r.gpuBusyMs < 90, `one spike moves it only part of the way (${r.gpuBusyMs})`);
  for (let i = 0; i < 40; i++) frame(30);
  near(r.gpuBusyMs, 22, 0.5, 'and it comes back');
});

test('a fence that never signals can not freeze the wallpaper for good', () => {
  const { r, advance } = newRendererWithFence();
  r._fenceFrame();
  advance(1000);
  assert.equal(r.frameDone(), false, 'a slow frame is waited for');
  advance(5000);
  assert.equal(r.frameDone(), true, 'but not for ever');
});

test('a lost graphics context does not leave the loop waiting on its fence', () => {
  const { r, gl } = newRendererWithFence();
  r._fenceFrame();
  gl.lost = true;
  assert.equal(r.frameDone(), true);
});

test('drawing again in one go keeps one fence, timed from the first draw', () => {
  const { r, fences, advance, signal } = newRendererWithFence();
  r._fenceFrame();
  advance(5);
  r._fenceFrame(); // rest mode: the scene and its first fade frame are one piece of work
  assert.deepEqual(fences, ['deleted', 'live']);
  advance(25);
  signal(true);
  assert.equal(r.frameDone(), true);
  near(r.gpuBusyMs, 22, 0.01);
});

test('falling leaves travel with the wind, at about its speed', () => {
  const { fg, run } = newForeground();
  run(12, 36, [1, 0]); // 10 m/s toward +x
  assert.ok(fg.drift.length > 5, `leaves in the air: ${fg.drift.length}`);
  const vx = fg.drift.reduce((s, L) => s + L.v[0], 0) / fg.drift.length;
  const vz = fg.drift.reduce((s, L) => s + L.v[2], 0) / fg.drift.length;
  assert.ok(vx > 6 && vx < 14, `downwind speed ${vx}`);
  assert.ok(Math.abs(vz) < 2.5, `across the wind ${vz}`);
  assert.ok(fg.drift.every((L) => L.v[1] < 1.5), 'they do not fly up and away');
});

test('the wind direction turns the leaves with it', () => {
  const { fg, run } = newForeground();
  run(12, 36, [0, -1]); // toward the eye
  const vz = fg.drift.reduce((s, L) => s + L.v[2], 0) / fg.drift.length;
  assert.ok(vz < -6, `toward the eye ${vz}`);
});

test('in still air only a few leaves let go, and they fall nearly straight', () => {
  const { fg, run } = newForeground();
  run(30, 0.5, [1, 0]);
  assert.ok(fg.drift.length <= 4, `leaves in the air: ${fg.drift.length}`);
  for (const L of fg.drift) assert.ok(Math.hypot(L.v[0], L.v[2]) < 1.2, 'drifting gently');
  const windy = newForeground().run(30, 40, [1, 0]);
  assert.ok(windy.drift.length > fg.drift.length + 10, 'many more in a strong wind');
});

// ---------------------------------------------------------------- the nearest airport's report (the exe reads it)
// 2026-11-18, 09:30 Dhaka: the forecast the app used, and what Dhaka airport (VGHS) reported at the same time
const FORECAST_1118 = { code: 3, cloud: 91, cloudLow: 0, cloudMid: 0, cloudHigh: 91, humidity: 79, visibility: 7140, windSpeed: 5.6, windDir: 330, precip: 0, temp: 23.4, source: 'live' };
const VGHS_1118 = (now, over = {}) => ({ id: 'VGHS', name: 'Dhaka/Shahjalal Intl, 32, BD', km: 2.3, t: now - 10 * 60e3, temp: 21, dewp: 19, vis: 1000, wx: 'BR', ...over });

function airport() {
  const h = load(['config.js', 'services/astronomy.js', 'services/storage.js', 'services/weather.js', 'engine/environment.js']);
  const targets = (rec) => {
    const env = new h.LE.Environment(h.LE.config);
    env.setWeather(rec, 'live');
    env.update(new Date('2026-11-18T03:30:00Z'), 1, 1);
    return env.state.weather;
  };
  return { LE: h.LE, merge: (rec, obs, now = Date.now()) => h.LE.withObservation(rec, obs, now), targets };
}

test("the airport's report is laid over the forecast: this morning's mist and 1 km, with humidity from the dew point", () => {
  const { LE, merge } = airport();
  const now = Date.now();
  const r = merge(FORECAST_1118, VGHS_1118(now), now);
  assert.equal(r.visibility, 1000);
  assert.equal(r.temp, 21);
  near(r.humidity, 88, 0.6, 'humidity from 21 / 19 °C');
  assert.equal(r.obscured, 'mist');
  assert.equal(r.code, 3, 'mist is not fog: the code stays');
  assert.equal(r.cloudHigh, 91, 'cloud stays with the forecast');
  assert.equal(r.windSpeed, 5.6, 'and the wind');
  assert.equal(r.source, 'live');
  assert.deepEqual({ ...r.obs }, { id: 'VGHS', t: now - 10 * 60e3 });
  assert.equal(FORECAST_1118.visibility, 7140, 'the forecast itself is not changed');
  assert.equal(LE.weatherLabel(r), 'Mist');
  assert.equal(LE.weatherLabel(FORECAST_1118), 'High cloud', 'without the report: high cloud, not "Overcast"');
  assert.equal(LE.weatherLabel({ ...FORECAST_1118, cloudLow: 80 }), 'Overcast');
  assert.equal(LE.weatherLabel({ code: 3, cloud: 95 }), 'Overcast', 'no layers known: as the code says');
  assert.equal(LE.weatherLabel(null), 'Unknown');
});

test('only a recent report from near by counts, and "10 km or more" keeps a clearer forecast', () => {
  const { merge } = airport();
  const now = Date.now();
  assert.equal(merge(FORECAST_1118, VGHS_1118(now, { t: now - 101 * 60e3 }), now), FORECAST_1118, 'over 100 minutes old');
  assert.equal(merge(FORECAST_1118, VGHS_1118(now, { t: now + 20 * 60e3 }), now), FORECAST_1118, 'from the future');
  assert.equal(merge(FORECAST_1118, VGHS_1118(now, { km: 61 }), now), FORECAST_1118, 'over 60 km away');
  assert.equal(merge(FORECAST_1118, null, now), FORECAST_1118, 'none');
  assert.equal(merge(null, VGHS_1118(now), now), null, 'nothing to lay it over');
  assert.equal(merge({ ...FORECAST_1118, visibility: 24000 }, VGHS_1118(now, { vis: 9999, wx: '' }), now).visibility, 24000);
  assert.equal(merge(FORECAST_1118, VGHS_1118(now, { vis: 9999, wx: '' }), now).visibility, 10000);
  const blank = merge(FORECAST_1118, VGHS_1118(now, { vis: null, temp: null, dewp: null, wx: '' }), now);
  assert.equal(blank.visibility, 7140, 'numbers the report lacks stay with the forecast');
  assert.equal(blank.temp, 23.4);
  assert.equal(blank.humidity, 79);
  assert.equal(blank.obscured, undefined);
});

test("the report's weather groups: fog, mist, haze, smoke, dust; near by or shallow fog is not fog here; rain stays the forecast's", () => {
  const { LE, merge } = airport();
  const now = Date.now();
  const wx = (w, base = FORECAST_1118) => merge(base, VGHS_1118(now, { wx: w }), now);
  assert.equal(wx('FG').code, 45);
  assert.equal(wx('FG').obscured, 'fog');
  assert.equal(LE.weatherLabel(wx('FG')), 'Fog');
  assert.equal(wx('FZFG').code, 45, 'freezing fog is fog');
  for (const w of ['MIFG', 'BCFG', 'PRFG']) {
    assert.equal(wx(w).code, 3, w + ' is not a fog that covers the place');
    assert.equal(wx(w).obscured, 'mist', w);
  }
  assert.equal(wx('VCFG').obscured, undefined, 'fog in the vicinity: not here');
  assert.equal(wx('HZ').obscured, 'haze');
  assert.equal(LE.weatherLabel(wx('HZ')), 'Haze');
  assert.equal(wx('FU').obscured, 'smoke');
  assert.equal(wx('DU').obscured, 'dust');
  assert.equal(wx('FU HZ').obscured, 'smoke');
  const rain = { ...FORECAST_1118, code: 61, precip: 0.6 };
  assert.equal(wx('-RA BR', rain).code, 61);
  assert.equal(wx('-RA BR', rain).precip, 0.6);
  assert.equal(LE.weatherLabel(wx('-RA BR', rain)), 'Light rain', 'rain is named before the mist');
  assert.equal(wx('-RA FG', rain).code, 61, 'fog does not replace rain');
  assert.equal(wx('FG', rain).code, 45, 'fog and nothing falling at the airport: fog, no rain');
  assert.equal(wx('').obscured, undefined);
  assert.equal(wx(undefined).obscured, undefined);
});

test('a close airport that sees nothing falling stops the rain: 2026-11-22, 14:30 Uttara', () => {
  const { LE, merge, targets } = airport();
  const now = Date.now();
  // what the wallpaper had: WeatherAPI "Patchy rain nearby" with 0.08 mm, Dhaka airport 2.3 km away haze
  const wapi = { t: now - 18 * 60e3, code: 1063, text: 'Patchy rain nearby', cloud: 70, vis: 10000, temp: 28.6, dewp: 20.9, hum: 63, wind: 7.9, dir: 242, gust: 16.2, precip: 0.08, pm25: 14.9, pm10: 15.7, aqi: 1 };
  const vghs = VGHS_1118(now, { t: now - 18 * 60e3, temp: 28, dewp: 22, vis: 3490, wx: 'HZ' });
  const alone = LE.withWeatherApi(FORECAST_1118, wapi, now);
  assert.equal(alone.precip, 0, 'a trace under 0.1 mm "nearby" is not rain here');
  assert.equal(alone.code, 2, '70% cloud: partly cloudy');
  assert.equal(targets(alone).rain, 0);
  const today = merge(alone, vghs, now);
  assert.equal(today.code, 2);
  assert.equal(LE.weatherLabel(today), 'Haze', 'what the airport saw');
  assert.equal(targets(today).rain, 0);
  // the forecast's rain (or WeatherAPI's) gives way to a close, fresh report that saw none fall
  const rain = { ...FORECAST_1118, code: 63, cloud: 100, precip: 1.2, rain: 1.2 };
  const dry = merge(rain, vghs, now);
  assert.equal(dry.code, 3, 'overcast, not rain');
  assert.equal(dry.precip, 0);
  assert.equal(dry.rain, 0);
  assert.equal(targets(dry).rain, 0);
  const said = merge(LE.withWeatherApi(FORECAST_1118, { ...wapi, code: 1183, text: 'Patchy light rain', precip: 0.3 }, now), { ...vghs, wx: '' }, now);
  assert.equal(said.precip, 0);
  assert.notEqual(LE.weatherLabel(said), 'Patchy light rain', 'its words for rain go with the rain');
  assert.equal(merge(rain, { ...vghs, wx: 'VCSH HZ' }, now).precip, 0, 'showers in the vicinity are not here');
  assert.equal(merge({ ...rain, code: 71, snowfall: 0.8 }, { ...vghs, wx: '' }, now).snowfall, 0, 'nor snow');
  // it rains on where the airport is far or old: the forecast's rain
  for (const [why, o] of [
    ['16 km away', { km: 16 }],
    ['61 minutes old', { t: now - 61 * 60e3 }],
  ]) {
    const r = merge(rain, { ...vghs, ...o }, now);
    assert.equal(r.code, 63, why);
    assert.equal(r.precip, 1.2, why);
  }
  // and where the airport says so, as it says (3.1.2): its kind and its strength over the forecast's
  for (const [why, wx, code, precip] of [
    ['light rain at the airport', '-RA', 61, 1],
    ['drizzle', 'DZ BR', 53, 1.2],
    ['showers', 'SHRA', 81, 1.2],
    ['snow', '-SN', 71, 1],
    ['thunder', 'TS HZ', 95, 1.2],
  ]) {
    const r = merge(rain, { ...vghs, wx }, now);
    assert.equal(r.code, code, why);
    assert.equal(r.precip, precip, why);
  }
  // more than a trace from WeatherAPI is still rain
  assert.equal(LE.withWeatherApi(FORECAST_1118, { ...wapi, precip: 0.1 }, now).code, 61);
  assert.equal(LE.withWeatherApi(FORECAST_1118, { ...wapi, code: 1183, precip: 0.02 }, now).precip, 0.02, 'its words say rain: even a trace');
});

test('rain that begins, eases or stops after the airport report: 2026-12-13, Uttara', () => {
  const { merge, targets } = airport();
  const t1330 = Date.UTC(2026, 11, 13, 7, 30);
  const t1400 = t1330 + 30 * 60e3;
  const vghs = (t, wx, over = {}) => VGHS_1118(0, { t, temp: 20, dewp: 19, vis: 800, wx, ...over });
  // 13:30 fog with rain on the way; Open-Meteo had showers for 13:45, and it poured from about 13:40
  const pour = { ...FORECAST_1118, time: t1330 + 15 * 60e3, code: 81, cloud: 100, precip: 1.03, rain: 1.03 };
  const now = t1330 + 24 * 60e3;
  const a = merge(pour, vghs(t1330, 'FG', { trend: 'TEMPO RA' }), now);
  assert.equal(a.code, 81, 'rain on the way and rain after the report: it rains');
  assert.ok(targets(a).rain > 0.3, 'and the scene rains: ' + targets(a).rain);
  assert.equal(merge(pour, vghs(t1330, 'FG'), now).code, 81, 'without the trend: real rain said after the report still rains');
  assert.equal(merge(pour, vghs(t1330, 'FG', { trend: 'BECMG 0800 FG' }), now).code, 81, 'a trend of fog does not stop it either');
  // the same rain said at the report's own time, or a trace after it, gives way to a fresh report that saw none
  assert.equal(merge({ ...pour, time: t1330 }, vghs(t1330, 'FG'), now).precip, 0, 'said for the same time: dry');
  assert.equal(merge({ ...pour, precip: 0.3, rain: 0.3 }, vghs(t1330, 'FG'), now).precip, 0, 'under 0.5 mm: dry');
  assert.equal(merge({ ...pour, time: t1330 }, vghs(t1330, 'FG', { trend: 'TEMPO TSRA' }), now).code, 81, 'a storm on the way: it rains');
  assert.equal(merge({ ...pour, time: t1330 }, vghs(t1330, 'FG', { trend: 'NOSIG' }), now).precip, 0, 'nothing on the way: dry');
  // a report from the half hour before no longer says it is dry now
  const old = merge({ ...pour, time: t1330 }, vghs(t1330, 'FG'), t1330 + 40 * 60e3);
  assert.equal(old.code, 81, '40 minutes old');
  // 14:30: the airport still RA, Open-Meteo drizzle since 14:15, and it drizzled
  const drizzle = { ...FORECAST_1118, time: t1400 + 45 * 60e3, code: 53, cloud: 66, precip: 0.15, rain: 0.1 };
  const b = merge(drizzle, vghs(t1400 + 30 * 60e3, 'RA'), t1400 + 47 * 60e3);
  assert.equal(b.code, 53, 'the lighter rain said after the report');
  assert.equal(b.precip, 0.15);
  assert.ok(targets(b).rain < targets(merge({ ...drizzle, time: t1400 }, vghs(t1400 + 30 * 60e3, 'RA'), t1400 + 47 * 60e3)).rain);
  assert.equal(merge({ ...drizzle, time: t1400 }, vghs(t1400 + 30 * 60e3, 'RA'), t1400 + 47 * 60e3).code, 63, 'said before the report: its RA');
  assert.equal(merge({ ...drizzle, code: 65, precip: 3 }, vghs(t1400 + 30 * 60e3, 'RA'), t1400 + 47 * 60e3).code, 63, 'heavier after it: its RA');
  // dry after the report: its rain ends 20 minutes on, not before
  const dry = { ...drizzle, code: 3, precip: 0, rain: 0 };
  assert.equal(merge(dry, vghs(t1400 + 30 * 60e3, 'RA'), t1400 + 40 * 60e3).code, 63, '10 minutes on: still its rain');
  const ended = merge(dry, vghs(t1400 + 30 * 60e3, 'RA'), t1400 + 52 * 60e3);
  assert.equal(ended.code, 3, '22 minutes on: dry');
  assert.equal(targets(ended).rain, 0);
  // a storm, and snow, stay as the airport says
  assert.equal(merge(drizzle, vghs(t1400 + 30 * 60e3, 'TSRA'), t1400 + 47 * 60e3).code, 95);
  assert.equal(merge({ ...dry, temp: -2 }, vghs(t1400 + 30 * 60e3, 'SN', { temp: -2, dewp: -3 }), t1400 + 55 * 60e3).code, 3, 'dry after it: snow ends too');
  assert.equal(merge({ ...drizzle, temp: -2 }, vghs(t1400 + 30 * 60e3, 'SN', { temp: -2, dewp: -3 }), t1400 + 47 * 60e3).code, 73, 'drizzle is not lighter snow');
});

test("the weather service keeps the exe's report, and the scene fills the valleys with fog below the viewpoint", async () => {
  const { weather } = newWeather(async () => ok({}));
  const now = Date.now();
  assert.equal(weather.setObservation(VGHS_1118(now)), true);
  assert.equal(weather.setObservation(VGHS_1118(now)), false, 'the same report again: no change');
  assert.equal(weather.setObservation(null), true);
  assert.equal(weather.setObservation({ id: 'X' }), false, 'not a report: as none');
  assert.equal(weather.obs, null);
  weather.setObservation(VGHS_1118(now));
  weather.start(23.87, 90.4);
  await sleep(30);
  weather.stop();
  assert.equal(weather.current().obscured, 'mist');
  assert.equal(weather.current().visibility, 1000);

  const { merge, targets, LE } = airport();
  const plain = targets(FORECAST_1118);
  const seen = targets(merge(FORECAST_1118, VGHS_1118(now), now));
  assert.equal(plain.fog, 0, 'the forecast alone: no fog');
  assert.ok(seen.fog > 0.65 && seen.mist >= 0.85, `with the airport's 1 km and mist: fog ${seen.fog}, mist ${seen.mist}`);
  assert.ok(seen.fogTop < LE.config.render.cameraAltitude - 0.3, `the fog stays below the viewpoint: top ${seen.fogTop} km`);
  const hazy = targets(merge(FORECAST_1118, VGHS_1118(now, { wx: 'HZ', vis: 2500 }), now));
  assert.equal(hazy.fog, 0, 'haze is not fog');
  assert.ok(hazy.haze > plain.haze + 0.5, `haze thickens the air: ${hazy.haze} against ${plain.haze}`);
  // fog from visibility has no steps
  let last = targets({ ...FORECAST_1118, visibility: 6000 }).fog;
  for (let vis = 5950; vis >= 300; vis -= 50) {
    const f = targets({ ...FORECAST_1118, visibility: vis }).fog;
    assert.ok(f >= last - 1e-9 && f - last < 0.03, `fog ${last} to ${f} at ${vis} m`);
    last = f;
  }
});

test("the airport's mist fills the valleys through the morning, burns off by midday and settles again at dusk; fog reported as fog stays", () => {
  // 2026-11-18 in Dhaka (sunrise 06:12, sunset 17:12): the user wanted the fog sea at 09:12 ("today in this area also
  // foggy") and found it too much at 12:14 ("it should not show that much fog")
  const { merge, LE } = airport();
  const at = (iso, over = {}, rec = null) => {
    const now = Date.parse(iso);
    const env = new LE.Environment(LE.config);
    env.setWeather(rec || merge(FORECAST_1118, VGHS_1118(now, over), now), 'live');
    env.update(new Date(now), 1, 1);
    return env.state.weather;
  };
  const night = at('2026-11-17T21:00:00Z'); // 03:00
  const morning = at('2026-11-18T03:12:00Z'); // 09:12
  const noon = at('2026-11-18T06:15:00Z');
  const afternoon = at('2026-11-18T09:30:00Z'); // 15:30
  const dusk = at('2026-11-18T11:40:00Z'); // 17:40
  for (const [name, w] of [['at night', night], ['at 09:12', morning], ['at dusk', dusk]]) {
    assert.ok(w.fog > 0.6 && w.mist > 0.8, `${name} the valleys stand full: fog ${w.fog}, mist ${w.mist}`);
  }
  for (const [name, w] of [['at noon', noon], ['at 15:30', afternoon]]) {
    assert.ok(w.fog < 0.2 && w.mist < 0.25, `${name} only a thin mist is left: fog ${w.fog}, mist ${w.mist}`);
    assert.ok(w.fogTop < morning.fogTop - 0.3, `${name} it lies lower: ${w.fogTop} against ${morning.fogTop}`);
    near(w.haze, morning.haze, 1e-9, `${name} the air does not turn hazy in its place`);
    near(w.valleyHaze, morning.valleyHaze, 1e-9, `${name} nor the valleys`);
  }
  // it thins over hours, never all at once
  let last = at('2026-11-18T03:30:00Z').fog;
  for (let m = 35; m <= 6 * 60 + 30; m += 5) {
    const f = at(new Date(Date.parse('2026-11-18T03:00:00Z') + m * 60e3).toISOString()).fog;
    assert.ok(Math.abs(f - last) < 0.03, `fog ${last} to ${f} at 09:00 + ${m} min`);
    last = f;
  }
  // fog the airport calls fog, or a forecast's fog, stays all day
  assert.ok(at('2026-11-18T06:15:00Z', { wx: 'FG', vis: 400 }).fog >= 0.8, 'FG at noon');
  assert.equal(at('2026-11-18T06:15:00Z', {}, { ...FORECAST_1118, code: 45 }).fog, 0.9, 'code 45 at noon');
  const src = readFileSync(new URL('engine/environment.js', SRC), 'utf8');
  assert.ok(src.includes('const goal = weatherTargets(rec, mistLift(a, now));'));
});

test('the exe hands the report to the page, and the panel says where it came from', () => {
  const host = readFileSync(new URL('services/host.js', SRC), 'utf8');
  assert.ok(host.includes('if (window.leSetObservation) window.leSetObservation(options.obs || null);'));
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(main.includes('window.leSetObservation = function (obs) {'));
  assert.ok(main.includes('if (weather.setObservation(obs)) pushWeather();'));
  assert.ok(main.includes('parts.push(`airport ${ob.obs.id} '));
  const overlay = readFileSync(new URL('ui/overlay.js', SRC), 'utf8');
  assert.ok(overlay.includes("e.cond.textContent = LE.weatherLabel(weather) + (odds ? ' · ' + odds : '') + (air ? ' · ' + air : '');"));
  // the exe asks for it every 10 minutes and with every WeatherAPI fetch (it asked every 30 minutes: up to 40 late)
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(cs.includes('private const int ObserveEveryMinutes = 10, ObserveRetryMinutes = 5;'));
  const wapiTick = cs.slice(cs.indexOf('private void WeatherApiTick('), cs.indexOf('private void WeatherApiFetched('));
  assert.ok(wapiTick.includes('if (!observing) nextObserve = DateTime.MinValue;'), 'with each weather update');
});

// ---------------------------------------------------------------- WeatherAPI.com, when chosen in the exe
// 2026-11-18, 10:15 Dhaka: what WeatherAPI.com said for Uttara (the exe hands it over without the key)
const WAPI_1118 = (now, over = {}) => ({ t: now - 10 * 60e3, code: 1036, text: 'Smoky haze', cloud: 70, vis: 7000, temp: 24.7, dewp: 17, hum: 62, wind: 7.6, dir: 10, gust: 14.1, precip: 0, pm25: 97.6, pm10: 108, aqi: 4, ...over });

test("WeatherAPI's ground weather is laid over the forecast, and its cloud keeps the forecast's heights", () => {
  const { LE } = airport();
  const now = Date.now();
  const r = LE.withWeatherApi(FORECAST_1118, WAPI_1118(now), now);
  assert.equal(r.temp, 24.7);
  assert.equal(r.humidity, 62);
  assert.equal(r.windSpeed, 7.6);
  assert.equal(r.windDir, 10);
  assert.equal(r.gusts, 14.1);
  assert.equal(r.precip, 0);
  assert.equal(r.visibility, 7000);
  assert.equal(r.obscured, 'haze');
  assert.equal(r.code, 2, '70% cloud and haze: partly cloudy');
  assert.equal(LE.weatherLabel(r), 'Smoky haze', 'in its own words');
  assert.equal(LE.weatherLabel({ ...r, wapiText: undefined }), 'Haze');
  assert.equal(r.pm25, 97.6);
  assert.equal(r.aqi, 4);
  assert.equal(LE.airText(r), 'air unhealthy');
  assert.equal(LE.airText(FORECAST_1118), '', 'none without WeatherAPI');
  assert.equal(r.cloud, 70);
  near(r.cloudHigh, 70, 1e-9, 'all of it high, as the forecast had it');
  assert.equal(r.cloudLow, 0);
  assert.equal(r.cloudMid, 0);
  assert.equal(r.source, 'live');
  assert.deepEqual({ ...r.wapi }, { t: now - 10 * 60e3 });
  assert.equal(FORECAST_1118.temp, 23.4, 'the forecast itself is not changed');
  // layers in proportion
  const layered = LE.withWeatherApi({ ...FORECAST_1118, cloud: 60, cloudLow: 40, cloudMid: 20, cloudHigh: 10 }, WAPI_1118(now, { cloud: 90, code: 1009 }), now);
  near(layered.cloudLow, 60, 1e-9, 'low');
  near(layered.cloudMid, 30, 1e-9, 'mid');
  near(layered.cloudHigh, 15, 1e-9, 'high');
  assert.equal(layered.code, 3);
  const flat = LE.withWeatherApi({ ...FORECAST_1118, cloud: 0, cloudHigh: 0 }, WAPI_1118(now, { cloud: 50, code: 1003 }), now);
  assert.equal(flat.cloudLow, null, 'no layers to share it out by: the total alone');
  assert.equal(flat.cloud, 50);
  const alone = LE.withWeatherApi(null, WAPI_1118(now), now);
  assert.equal(alone.temp, 24.7, 'with no forecast at all it stands alone');
  assert.equal(alone.source, 'live');
  // 10 km means 10 km or more
  assert.equal(LE.withWeatherApi({ ...FORECAST_1118, visibility: 24000 }, WAPI_1118(now, { vis: 10000 }), now).visibility, 24000);
  // only while fresh
  assert.equal(LE.withWeatherApi(FORECAST_1118, WAPI_1118(now, { t: now - 61 * 60e3 }), now), FORECAST_1118, 'over an hour old');
  assert.equal(LE.withWeatherApi(FORECAST_1118, null, now), FORECAST_1118, 'none');
  const blank = LE.withWeatherApi(FORECAST_1118, WAPI_1118(now, { temp: null, hum: null, vis: null, cloud: null, wind: null }), now);
  assert.equal(blank.temp, 23.4, 'numbers it lacks stay with the forecast');
  assert.equal(blank.visibility, 7140);
  assert.equal(blank.cloudHigh, 91);
});

test("WeatherAPI's conditions become the scene's weather codes; 'possible' is not rain", () => {
  const { LE } = airport();
  const now = Date.now();
  const code = (c, over = {}) => LE.withWeatherApi(FORECAST_1118, WAPI_1118(now, { code: c, ...over }), now);
  assert.equal(code(1000, { cloud: 0 }).code, 0);
  assert.equal(code(1135).code, 45);
  assert.equal(code(1135).obscured, undefined);
  assert.equal(code(1147).code, 48);
  assert.equal(code(1030).obscured, 'mist');
  assert.equal(LE.weatherLabel(code(1030, { text: '' })), 'Mist');
  assert.equal(code(1183).code, 61);
  assert.equal(code(1195).code, 65);
  assert.equal(code(1243).code, 81);
  assert.equal(code(1276).code, 95);
  assert.equal(code(1225).code, 75);
  assert.equal(code(1063, { precip: 0, cloud: 95 }).code, 3, 'rain possible, none falling: overcast');
  assert.equal(code(1063, { precip: 0.4 }).code, 61, 'some falling all the same: light rain');
  assert.equal(code(1087, { cloud: 60 }).code, 2, 'thunder nearby is not thunder here');
  assert.equal(code(1999).code, 3, "a code it added since: the forecast's");
  for (const [k, v] of Object.entries(LE.WAPI_CODES)) {
    if (typeof v === 'number') assert.notEqual(LE.weatherText(v), 'Unknown', `${k} → ${v} is a code the scene knows`);
  }
});

test("WeatherAPI's air quality lays smog in the valleys, thicker the dirtier the air, and none without it", () => {
  const { LE, targets } = airport();
  const now = Date.now();
  const clean = targets(LE.withWeatherApi(FORECAST_1118, WAPI_1118(now, { pm25: 5 }), now));
  const dhaka = targets(LE.withWeatherApi(FORECAST_1118, WAPI_1118(now), now));
  const worse = targets(LE.withWeatherApi(FORECAST_1118, WAPI_1118(now, { pm25: 250 }), now));
  const none = targets(FORECAST_1118);
  assert.equal(none.smog, 0, 'Open-Meteo alone: no smog');
  assert.ok(clean.smog < 0.01, `clean air: ${clean.smog}`);
  assert.ok(dhaka.smog > 0.5 && dhaka.smog < 0.8, `this morning in Dhaka: ${dhaka.smog}`);
  assert.equal(worse.smog, 1);
  assert.ok(dhaka.valleyHaze > clean.valleyHaze + 3, `thicker in the valleys: ${dhaka.valleyHaze} against ${clean.valleyHaze}`);
  assert.ok(dhaka.haze - clean.haze < 0.6, 'the sky above stays much as it was');
  const shader = readFileSync(new URL('engine/shaders/composite.js', SRC), 'utf8');
  assert.ok(shader.includes('hazeS *= mix(vec3(1.0), vec3(0.8, 0.71, 0.56), uSmog * odV / max(odM, 1e-5));'));
  const renderer = readFileSync(new URL('engine/renderer.js', SRC), 'utf8');
  assert.ok(renderer.includes("p.set('uSmog', w.smog || 0);"));
  for (const [i, word] of [[1, 'air good'], [3, 'air poor'], [6, 'air hazardous']]) assert.equal(LE.airText({ aqi: i }), word);
  assert.equal(LE.airText({ aqi: 9 }), '');
});

test("thick fog the airport calls fog puts the viewpoint in it: grey all round, no blue sky, no sun; thinner fog sinks back into the valleys", () => {
  // 2026-12-13 at 10:00 in Uttara: Open-Meteo's forecast, and Dhaka airport's FG at 100 m under BKN004 (the fog's top).
  // The scene showed a fog sea below a blue sky and the sun (the user: "no sun no clear sky")
  const FORECAST_1213 = { code: 51, cloud: 100, cloudLow: 100, cloudMid: 61, cloudHigh: 58, humidity: 87, visibility: 3700, windSpeed: 4, windDir: 320, precip: 0.1, temp: 20.5, source: 'live' };
  const { merge, targets, LE } = airport();
  const now = Date.now();
  const fg = (vis, over = {}) => merge(FORECAST_1213, VGHS_1118(now, { temp: 20, dewp: 19, vis, wx: 'FG', sky: 'BKN004', ...over }), now);
  const cam = LE.config.render.cameraAltitude;
  const today = targets(fg(100));
  assert.equal(fg(100).code, 45);
  assert.ok(today.fogTop > cam + 1, `the viewpoint stands in the fog: top ${today.fogTop} km`);
  assert.ok(today.overcast > 0.85, `the sky is grey and the sun hidden: overcast ${today.overcast}`);
  assert.ok(today.coverage > 0.85, `no blue gaps: cover ${today.coverage}`);
  assert.ok(today.banner < 0.01, 'no banner clouds on peaks no one can see');
  // fog at 1 km is still the sea of fog below, as the mist of 2026-11-18 is
  const thin = targets(fg(1000));
  assert.ok(thin.fog >= 0.8 && thin.fogTop < cam - 0.2, `FG at 1 km: below the viewpoint, top ${thin.fogTop} km`);
  const thinOpen = targets(fg(1000, { sky: 'SKC' }));
  assert.ok(thinOpen.overcast < 0.3, `and with no cloud over it the sky stays open: overcast ${thinOpen.overcast}`);
  const mist = targets(fg(150, { wx: 'BR' }));
  assert.ok(mist.fogTop < cam - 0.2, `mist is never over the viewpoint: top ${mist.fogTop} km`);
  // the fog climbs over the viewpoint and the sky closes as the visibility falls, with no steps
  let last = thin;
  for (let vis = 975; vis >= 100; vis -= 25) {
    const w = targets(fg(vis));
    assert.ok(w.fogTop >= last.fogTop - 1e-9 && w.fogTop - last.fogTop < 0.12, `fog top ${last.fogTop} to ${w.fogTop} at ${vis} m`);
    assert.ok(w.overcast >= last.overcast - 1e-9 && w.overcast - last.overcast < 0.06, `overcast ${last.overcast} to ${w.overcast} at ${vis} m`);
    last = w;
  }
});

test("in fog the sky is what the cloud says: 90 % under the fog is a grey overcast, a clear sky over the fog stays open", () => {
  // 2026-12-13, 11:30 in Uttara: FG at 690 m under BKN004, 90 % cloud; the scene drew white cloud in a blue sky
  const FORECAST_1213 = { code: 51, cloud: 100, cloudLow: 100, cloudMid: 61, cloudHigh: 58, humidity: 87, visibility: 3700, windSpeed: 4, windDir: 320, precip: 0.1, temp: 20.5, source: 'live' };
  const { merge, targets } = airport();
  const now = Date.now();
  const at = (vis, sky) => merge(FORECAST_1213, VGHS_1118(now, { temp: 22, dewp: 21, vis, wx: 'FG', sky }), now);
  const noon = at(690, 'BKN004');
  assert.equal(noon.code, 45);
  assert.ok(noon.cloud >= 88, 'the cloud: ' + noon.cloud);
  const w = targets(noon);
  assert.ok(w.overcast > 0.6 && w.coverage >= 0.85, `a grey sky: overcast ${w.overcast}, cover ${w.coverage}`);
  // at 12:00 the forecast's high cloud fell to 49 %, the total to 87 %, under "overcast": the low layer still closes it
  const lower = merge({ ...FORECAST_1213, cloudHigh: 49 }, VGHS_1118(now, { temp: 22, dewp: 21, vis: 690, wx: 'FG', sky: 'BKN004' }), now);
  assert.ok(lower.cloud < 88, 'the total: ' + lower.cloud);
  const wl = targets(lower);
  assert.ok(wl.overcast > 0.6 && wl.coverage >= 0.85, `still grey: overcast ${wl.overcast}, cover ${wl.coverage}`);
  // scattered cloud over the fog leaves gaps
  assert.ok(targets(at(690, 'SCT004')).overcast < 0.4, 'SCT004: not closed');
  // a fog sea under a clear sky, where the airport sees no cloud over its fog
  const open = targets(at(690, 'SKC'));
  assert.ok(open.overcast < 0.25 && open.coverage < 0.25, `open: overcast ${open.overcast}, cover ${open.coverage}`);
  // and the preview's fog (30 % cloud) is still the sea of fog under an open sky
  const { LE } = airport();
  assert.ok(targets(LE.weatherPresets.fog).overcast < 0.2);
});

test("what falls at the airport is a weather code: rain, drizzle, snow, showers, freezing rain, hail and storms, as light or heavy as it says", () => {
  const { LE } = airport();
  const code = (wx) => (LE.codeFromMetar(wx) || {}).code ?? null;
  const table = {
    '-RA': 61, RA: 63, '+RA': 65, '-DZ': 51, DZ: 53, '+DZ': 55, '-SN': 71, SN: 73, '+SN': 75, SG: 77,
    '-SHRA': 80, SHRA: 81, '+SHRA': 82, '-SHSN': 85, '+SHSN': 86, '-FZDZ': 56, FZDZ: 57, '-FZRA': 66, '+FZRA': 67,
    TS: 95, TSRA: 95, '+TSRA': 95, TSGR: 96, '+TSGR': 99, '-RASN': 71, PL: 73, GS: 81, UP: 63, 'BR -RA': 61, 'FG -DZ': 51,
    '-RA TSRA': 95,
  };
  for (const [wx, c] of Object.entries(table)) assert.equal(code(wx), c, wx);
  // nothing that falls here: near by, recent, blowing or drifting snow, or only something in the air
  for (const wx of ['', 'BR', 'FG', 'HZ', 'FU', 'VCSH', 'VCTS', 'RERA', 'BLSN', 'DRSN', 'SQ', 'DS']) assert.equal(code(wx), null, wx || 'none');
  assert.equal(LE.codeFromMetar('-RA').strength, 0);
  assert.equal(LE.codeFromMetar('+SN').strength, 2);
});

test("rain, snow or a storm at a close airport shows even when the forecast had it dry; dust storms, ash and squalls count too", () => {
  const { merge, targets } = airport();
  const now = Date.now();
  const dry = { ...FORECAST_1118, precip: 0 };
  const at = (wx, over = {}, rec = dry) => merge(rec, VGHS_1118(now, { wx, ...over }), now);
  assert.equal(at('-RA').code, 61, 'light rain the forecast missed');
  assert.ok(targets(at('-RA')).rain > 0.2, 'and the scene rains');
  assert.equal(at('+TSRA').code, 95, 'a storm');
  assert.equal(targets(at('+TSRA')).storm, 1);
  assert.equal(at('SN', { temp: -2, dewp: -3 }).code, 73);
  assert.ok(targets(at('SN', { temp: -2, dewp: -3 })).snow > 0.3, 'and it snows');
  // a far airport, or one that saw it near by only: the forecast stands
  assert.equal(at('-RA', { km: 30 }).code, 3, '30 km off');
  assert.equal(at('VCSH').code, 3, 'showers near by');
  // its strength over the forecast's: light rain there, though the forecast had a downpour
  const pour = { ...FORECAST_1118, code: 65, precip: 9 };
  const light = at('-RA', {}, pour);
  assert.equal(light.code, 61);
  assert.ok(light.precip <= 1, 'the forecast amount down to light rain: ' + light.precip);
  // freezing drizzle and freezing rain fall as drops below 0 °C, not as snow
  for (const wx of ['FZDZ', '-FZRA']) {
    const w = targets(at(wx, { temp: -3, dewp: -4 }));
    assert.ok(w.rain > 0.1 && w.snow === 0, `${wx}: rain ${w.rain}, snow ${w.snow}`);
  }
  // in the air: dust and sand storms, dust whirls as dust, volcanic ash as smoke; a squall brings the gusts
  for (const wx of ['DS', '+SS', 'PO']) assert.equal(at(wx, { vis: 3000 }).obscured, 'dust', wx);
  assert.equal(at('VA').obscured, 'smoke');
  assert.ok(at('SQ').gusts >= 55, 'a squall: ' + at('SQ').gusts);
  // and the words on the panel follow
  assert.equal(at('-RA').wapiText, undefined);
});

test('the airport report wins over WeatherAPI: its mist over their haze, and no fog where it sees none', () => {
  const { LE, merge } = airport();
  const now = Date.now();
  const both = (w, o) => merge(LE.withWeatherApi(FORECAST_1118, WAPI_1118(now, w), now), VGHS_1118(now, o), now);
  const today = both({}, {});
  assert.equal(today.visibility, 1000, 'the airport measured 1 km');
  assert.equal(today.obscured, 'mist');
  assert.equal(LE.weatherLabel(today), 'Mist', "the airport's mist, not WeatherAPI's words");
  assert.equal(today.pm25, 97.6, 'the air quality stays');
  assert.equal(LE.weatherLabel(both({ code: 1183, text: 'Patchy light rain' }, { vis: 9999, wx: '', km: 30 })), 'Patchy light rain', 'its words stand when the airport saw nothing in the air (30 km off: its rain too)');
  assert.equal(today.temp, 21);
  assert.equal(today.windSpeed, 7.6, "the wind stays WeatherAPI's");
  assert.equal(today.cloud, 70);
  assert.ok(today.wapi && today.obs, 'both are named');
  const clearAirport = both({ code: 1135, vis: 400 }, { vis: 9999, wx: '' });
  assert.notEqual(clearAirport.code, 45, 'WeatherAPI says fog, the airport sees none: no fog');
  assert.equal(clearAirport.obscured, undefined);
  assert.equal(both({ code: 1030 }, { wx: 'HZ', vis: 4000 }).obscured, 'haze', 'what the airport sees');
});

test("the weather service keeps WeatherAPI's weather from the exe and lays the airport's over it", async () => {
  const { weather } = newWeather(async () => ok({}));
  const now = Date.now();
  assert.equal(weather.setWeatherApi(WAPI_1118(now)), true);
  assert.equal(weather.setWeatherApi(WAPI_1118(now)), false, 'the same again: no change');
  assert.equal(weather.setWeatherApi({ code: 1000 }), true, 'not weather: as none');
  assert.equal(weather.wapi, null);
  weather.setWeatherApi(WAPI_1118(now));
  weather.setObservation(VGHS_1118(now));
  weather.start(23.87, 90.4);
  await sleep(30);
  weather.stop();
  const r = weather.current();
  assert.equal(r.windDir, 10, "WeatherAPI's wind");
  assert.equal(r.visibility, 1000, "the airport's visibility");
  assert.equal(r.obscured, 'mist');
  const host = readFileSync(new URL('services/host.js', SRC), 'utf8');
  assert.ok(host.includes('if (window.leSetWeatherApi) window.leSetWeatherApi(options.wapi || null);'));
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(main.includes('if (weather.setWeatherApi(w)) pushWeather();'));
  assert.ok(main.includes('if (ob && ob.wapi) parts.push(`WeatherAPI ${hm(ob.wapi.t)}`);'));
});

// ---------------------------------------------------------------- the sources weighed together (3.1.5)
test('the chance of rain, fog and mist weighs each source by how near and how fresh it is: 2026-12-13, Uttara', () => {
  const { LE } = airport();
  const t1330 = Date.UTC(2026, 11, 13, 7, 30);
  const vghs = (t, wx, over = {}) => VGHS_1118(0, { t, temp: 20, dewp: 19, vis: 800, wx, ...over });
  const pour = { ...FORECAST_1118, time: t1330 + 15 * 60e3, code: 81, cloud: 100, precip: 1.03, rain: 1.03 };
  // 13:54: Open-Meteo's showers for 13:45 against the 13:30 fog report with rain on the way
  const a = LE.weatherOdds(pour, null, vghs(t1330, 'FG', { trend: 'TEMPO RA' }), t1330 + 24 * 60e3);
  assert.ok(a.rain >= 0.6, 'rain likely: ' + a.rain);
  assert.equal(a.n, 2);
  // the same rain said before the report, against a fresh report that saw none: unlikely
  const b = LE.weatherOdds({ ...pour, time: t1330 - 15 * 60e3 }, null, vghs(t1330, 'HZ', { vis: 3500 }), t1330 + 5 * 60e3);
  assert.ok(b.rain < 0.45, 'rain unlikely: ' + b.rain);
  // the nearer and fresher the airport, the more its word counts
  const dryNear = LE.weatherOdds(pour, null, vghs(pour.time - 5 * 60e3, '', { vis: 9999 }), pour.time);
  const dryFar = LE.weatherOdds(pour, null, vghs(pour.time - 5 * 60e3, '', { vis: 9999, km: 40 }), pour.time);
  const dryOld = LE.weatherOdds(pour, null, vghs(pour.time - 80 * 60e3, '', { vis: 9999 }), pour.time);
  assert.ok(dryNear.rain < dryFar.rain && dryNear.rain < dryOld.rain, `near ${dryNear.rain}, far ${dryFar.rain}, old ${dryOld.rain}`);
  // the chance moves minute by minute as the report ages, never in a jump
  let last = null;
  for (let m = 0; m <= 90; m++) {
    const r = LE.weatherOdds(pour, null, vghs(t1330 + 10 * 60e3, 'RA'), t1330 + (10 + m) * 60e3).rain;
    if (last !== null) assert.ok(Math.abs(r - last) <= 0.03, `minute ${m}: ${last} to ${r}`);
    last = r;
  }
  // fog: the airport's FG counts for hours and towns; WeatherAPI's fog against an airport that sees none is unlikely
  const fog = LE.weatherOdds(FORECAST_1118, null, vghs(Date.now() - 50 * 60e3, 'FG', { vis: 300 }), Date.now());
  assert.ok(fog.fog >= 0.55, 'fog: ' + fog.fog);
  const wfog = LE.weatherOdds(FORECAST_1118, WAPI_1118(Date.now(), { code: 1135, vis: 400 }), vghs(Date.now() - 10 * 60e3, '', { vis: 9999 }), Date.now());
  assert.ok(wfog.fog < 0.45, 'their fog, the airport clear: ' + wfog.fog);
  const mist = LE.weatherOdds(FORECAST_1118, null, VGHS_1118(Date.now()), Date.now());
  assert.ok(mist.mist >= 0.55 && mist.fog < 0.45, `mist ${mist.mist}, fog ${mist.fog}`);
  assert.equal(LE.weatherOdds(null, null, null, Date.now()), null, 'nothing heard');
});

test('the weighed weather changes by degrees: rain that begins, eases and ends, and no flicker near a half', () => {
  const { LE, targets } = airport();
  const t0 = Date.UTC(2026, 11, 13, 8, 0);
  const vghs = (t, wx, over = {}) => VGHS_1118(0, { t, temp: 19, dewp: 18, vis: 1000, wx, ...over });
  const merge = (rec, w, obs, now, was) => LE.withOdds(LE.withObservation(LE.withWeatherApi(rec, w, now), obs, now), rec, w, obs, now, was);
  // the airport's rain ages while Open-Meteo, newer, has it dry: the rain thins, then ends, never in one step
  const dry = { ...FORECAST_1118, time: t0 + 15 * 60e3, code: 3, cloud: 100, precip: 0, rain: 0 };
  let was;
  let last = null;
  let ended = null;
  for (let m = 15; m <= 60; m++) {
    const r = merge(dry, null, vghs(t0, 'RA'), t0 + m * 60e3, was);
    was = r.oddsWas;
    const rain = targets(r).rain;
    if (last !== null && last > 0) assert.ok(rain <= last + 1e-9, `minute ${m}: it does not come back (${last} to ${rain})`);
    if (rain === 0 && ended === null) ended = m;
    last = rain;
  }
  assert.ok(ended !== null && ended > 15 && ended < 50, 'it ends some minutes on: ' + ended);
  // rain the sources are unsure of falls lighter than rain they agree on
  const pour = { ...FORECAST_1118, time: t0 + 15 * 60e3, code: 63, cloud: 100, precip: 2, rain: 2 };
  const sure = merge(pour, null, vghs(t0 + 10 * 60e3, 'RA'), t0 + 16 * 60e3);
  // a close airport saw none fall 12 minutes ago: about even
  const unsure = merge(pour, null, vghs(t0 + 4 * 60e3, '', { vis: 9999 }), t0 + 16 * 60e3);
  assert.ok(unsure.odds.rain > 0.45 && unsure.odds.rain < 0.55, 'about even: ' + unsure.odds.rain);
  assert.ok(sure.odds.rain > unsure.odds.rain, `${sure.odds.rain} against ${unsure.odds.rain}`);
  assert.ok(targets(unsure).rain < targets(sure).rain, `${targets(unsure).rain} against ${targets(sure).rain}`);
  // near a half, what it was last decides: 0.5 keeps rain on, and keeps it off
  const half = { ...FORECAST_1118, code: 61, precip: 0.5, rain: 0.5 };
  const obs = vghs(t0, '', { vis: 9999 });
  const fake = (p) => {
    const orig = LE.weatherOdds;
    LE.weatherOdds = () => ({ rain: p, fog: 0, mist: 0, n: 2 });
    try {
      return { on: merge(half, null, obs, t0 + 5 * 60e3, { rain: true }), off: merge(half, null, obs, t0 + 5 * 60e3, { rain: false }) };
    } finally {
      LE.weatherOdds = orig;
    }
  };
  const p50 = fake(0.5);
  assert.ok(p50.on.code >= 50, 'raining at 0.5 stays raining');
  assert.ok(p50.off.code < 50, 'dry at 0.5 stays dry');
  assert.ok(fake(0.56).off.code >= 50, 'at 0.56 it begins');
  assert.ok(fake(0.44).on.code < 50, 'under 0.45 it ends');
  // one source alone: nothing to weigh, only the chance for the panel
  const alone = LE.withOdds(pour, pour, null, null, t0);
  assert.equal(alone.code, 63);
  assert.ok(alone.odds.rain > 0.8);
  assert.equal(LE.oddsText(alone), 'rain ' + Math.round(alone.odds.rain * 100) + ' %');
  assert.equal(LE.oddsText({ ...FORECAST_1118, odds: { rain: 0.05, fog: 0.7, mist: 0.9 }, obscured: 'fog' }), 'fog 70 %');
  assert.equal(LE.oddsText({ ...FORECAST_1118, odds: { rain: 0.05, fog: 0.05, mist: 0.1 } }), '');
});

test('with one source alone, what was decided follows what is shown, so an old decision never sets the line later', () => {
  const { LE } = airport();
  const t0 = Date.UTC(2026, 11, 13, 8, 0);
  const wet = { ...FORECAST_1118, time: t0, code: 63, cloud: 100, precip: 2, rain: 2 };
  const dry = { ...FORECAST_1118, time: t0, code: 3, cloud: 100, precip: 0, rain: 0 };
  // Open-Meteo alone, dry for hours: what is on screen is dry, so "was" says dry
  const alone = LE.withOdds(dry, dry, null, null, t0, { rain: true, fog: true, mist: false });
  assert.deepEqual({ ...alone.oddsWas }, { rain: false, fog: false, mist: false });
  assert.deepEqual({ ...LE.withOdds(wet, wet, null, null, t0).oddsWas }, { rain: true, fog: false, mist: false });
  // nothing to weigh at all: still the shown weather
  assert.deepEqual({ ...LE.withOdds(dry, null, null, null, t0, { rain: true }).oddsWas }, { rain: false, fog: false, mist: false });
  // then a second source at a chance near a half: it stays dry, as shown, instead of the rain decided hours before
  const orig = LE.weatherOdds;
  LE.weatherOdds = () => ({ rain: 0.5, fog: 0, mist: 0, n: 2 });
  try {
    const half = { ...FORECAST_1118, code: 61, precip: 0.5, rain: 0.5 };
    const r = LE.withOdds(half, half, null, null, t0, alone.oddsWas);
    assert.ok(r.code < 50, 'dry at 0.5 after a dry spell: ' + r.code);
  } finally {
    LE.weatherOdds = orig;
  }
});

test('2026-12-13 minute by minute, as the wallpaper heard it: rain all through the downpour, drizzle when it eased', () => {
  const { LE, targets } = airport();
  const T = (h, m) => Date.UTC(2026, 11, 13, h - 6, m);
  // the airport's reports as the exe had them, and Open-Meteo's 15-minute values for Uttara, as the page had them
  const metar = [
    [T(13, 8), { t: T(13, 0), wx: 'FG', vis: 800, sky: 'OVC004', trend: 'TEMPO RA' }],
    [T(13, 38), { t: T(13, 30), wx: 'FG', vis: 800, sky: 'OVC004', trend: 'TEMPO RA' }],
    [T(14, 8), { t: T(14, 0), wx: 'RA', vis: 1000, sky: 'BKN008 FEW025CB OVC080', trend: 'TEMPO TSRA' }],
    [T(14, 38), { t: T(14, 30), wx: 'RA', vis: 2000, sky: 'BKN009 FEW025CB OVC090', trend: 'TEMPO TSRA' }],
  ];
  const om = [[T(13, 0), 3, 0], [T(13, 15), 81, 1.03], [T(13, 30), 81, 1.03], [T(13, 45), 81, 1.03], [T(14, 0), 81, 1.03], [T(14, 15), 53, 0.15], [T(14, 30), 53, 0.15], [T(14, 45), 53, 0.15]];
  let was;
  const at = {};
  for (let now = T(13, 10); now <= T(14, 59); now += 60e3) {
    const o = [...metar].reverse().find(([got]) => got <= now);
    const s = [...om].reverse().find(([t]) => t + 7 * 60e3 <= now);
    const base = { ...FORECAST_1118, time: s[0], code: s[1], precip: s[2], rain: s[2], cloud: 100, cloudLow: 100, humidity: 94, source: 'live' };
    const obs = o ? { id: 'VGHS', km: 2.3, temp: 20, dewp: 19, ...o[1] } : null;
    const r = LE.withOdds(LE.withObservation(base, obs, now), base, null, obs, now, was);
    was = r.oddsWas;
    at[(now - T(13, 0)) / 60e3] = targets(r).rain;
  }
  // it poured from about 13:40 to 14:20 (before 3.1.5 the scene was dry until 14:09)
  for (let m = 40; m <= 80; m++) assert.ok(at[m] >= 0.5, `13:00 + ${m} min: rain ${at[m]}`);
  // and drizzled after (the 14:30 report's RA aside, until Open-Meteo's next slot)
  for (const m of [85, 95, 115]) assert.ok(at[m] > 0 && at[m] < 0.35, `13:00 + ${m} min: drizzle ${at[m]}`);
});

test('the weather service weighs the sources it has, and the panels show the chance', async () => {
  const overlay = readFileSync(new URL('ui/overlay.js', SRC), 'utf8');
  assert.ok(overlay.includes('LE.oddsText'));
  const dash = readFileSync(new URL('ui/dashboard.js', SRC), 'utf8');
  assert.ok(dash.includes('LE.oddsText'));
  const ws = readFileSync(new URL('services/weather.js', SRC), 'utf8');
  assert.ok(ws.includes('LE.withOdds('));
  // WeatherAPI whenever a key is saved, on Windows and Linux
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(cs.includes('if (key.Length == 0 || queryOverride != null || !running)'));
  assert.ok(cs.includes('if (settings.WeatherApiKey.Length > 0 && wapi != null) js.Append(", wapi: ")'));
  assert.ok(!cs.includes('sourceBox'), 'no "weather from" choice left');
});

// ---------------------------------------------------------------- the test panel (?debug=1)
function panelWeather(base, fields) {
  const h = load(['config.js', 'services/astronomy.js', 'engine/environment.js', 'ui/debugpanel.js']);
  const env = new h.LE.Environment(h.LE.config);
  const rec = h.LE.testWeather(typeof base === 'string' ? h.LE.weatherPresets[base] : base, fields);
  env.setWeather(rec, 'preview');
  env.update(new Date('2026-11-03T06:00:00Z'), 1, 1);
  return { rec, w: env.state.weather, deck: [env.w.deckE, env.w.deckN] };
}

test('the panel leaves a preset as it is until a slider that decides the weather moves', () => {
  assert.equal(panelWeather('rain', {}).rec.code, 63);
  const humid = panelWeather('rain', { humidity: 40 }).rec;
  assert.equal(humid.code, 63, 'humidity alone does not change what kind of weather it is');
  assert.equal(humid.exactCloud, undefined);
  assert.equal(panelWeather('rain', { windSpeed: 90 }).rec.code, 63, 'nor does the wind');
});

test('the cloud slider gives that cover, with no jumps as it passes the weather codes', () => {
  for (const cloud of [0, 10, 11, 12, 20, 34, 35, 50, 61, 62, 63, 75, 89, 90, 100]) {
    near(panelWeather('clear', { cloud }).w.coverage, cloud / 100, 1e-9, `cover at ${cloud}%`);
  }
});

test('the rain slider never jumps as it passes the weather codes', () => {
  let last = panelWeather('overcast', { precip: 0.1 }).w.rain;
  for (let precip = 0.2; precip <= 10; precip += 0.1) {
    const { rain } = panelWeather('overcast', { precip }).w;
    assert.ok(rain >= last - 1e-9 && rain - last < 0.03, `rain ${last} to ${rain} at ${precip.toFixed(1)} mm/h`);
    last = rain;
  }
  assert.ok(last > 0.9, 'and reaches heavy rain');
});

test('temperature decides rain or snow, and thunder and visibility do what they say', () => {
  const warm = panelWeather('overcast', { precip: 3, temp: 10 }).w;
  assert.ok(warm.rain > 0.3 && warm.snow === 0, 'rain when warm');
  const cold = panelWeather('overcast', { precip: 3, temp: -5 }).w;
  assert.ok(cold.snow > 0.3 && cold.rain === 0, 'snow when cold');
  assert.ok(panelWeather('rain', { temp: -5 }).w.snow > 0.3, 'a rain preset turned cold snows');
  assert.equal(panelWeather('clear', { thunder: 1 }).w.storm, 1, 'thunder on');
  assert.equal(panelWeather('storm', { thunder: 0 }).w.storm, 0, 'thunder off in a storm');
  near(panelWeather('clear', { visibility: 300 }).w.fog, 0.9, 1e-9, 'thick fog');
  near(panelWeather('clear', { visibility: 800 }).w.fog, 0.75, 0.01, 'fog');
  near(panelWeather('clear', { visibility: 2000 }).w.fog, 0.49, 0.02, 'thin fog');
  assert.equal(panelWeather('fog', { visibility: 30000 }).w.fog, 0, 'and it clears');
});

test('on real weather, the sliders win over the data they would otherwise lose to', () => {
  const real = { code: 3, cloud: 80, cloudLow: 70, cloudMid: 40, windSpeed: 5, windDir: 90, wind850: 40, dir850: 10, wind700: 60, dir700: 20, wind300: 90, dir300: 30, temp: 20 };
  near(panelWeather(real, { cloud: 20 }).w.coverage, 0.2, 1e-9, 'layers do not decide the cover');
  const { deck } = panelWeather(real, { windSpeed: 50, windDir: 270 });
  assert.ok(deck[0] > 100 && Math.abs(deck[1]) < 1e-6, `the clouds go with this wind, not the upper winds: ${deck}`);
  assert.equal(panelWeather(real, {}).rec.wind850, 40, 'untouched, the real data stays');
});

test('the panel clock keeps what is not changing and goes back to live', () => {
  const h = load(['config.js', 'services/clock.js', 'ui/debugpanel.js']);
  h.ctx.performance = performance;
  const { LE } = h;
  const set = (change) => LE.testClock(LE.config, LE.clock, change);
  set({ time: '06:20' });
  assert.equal(LE.clock.isLive(), false);
  assert.equal(LE.clock.now().getHours(), 6);
  set({ date: '2026-07-15' });
  let d = LE.clock.now();
  assert.deepEqual([d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [6, 15, 6, 20], 'a new day keeps the time');
  set({ timelapse: 720 });
  d = LE.clock.now();
  assert.deepEqual([d.getMonth(), d.getHours()], [6, 6], 'the time-lapse starts from what is showing');
  assert.equal(LE.clock.modeLabel(), 'Time-lapse ×720');
  set({ timelapse: 0 });
  assert.equal(LE.clock.modeLabel(), 'Preview time');
  set({ time: null });
  assert.equal(LE.clock.now().getMonth(), 6, 'the day stays when only the time goes back');
  assert.equal(LE.clock.now().getHours(), new Date().getHours());
  set({ date: null });
  assert.equal(LE.clock.isLive(), true, 'and with nothing set it is live');
});

test('every place that names the version agrees, and the download links point at that file', () => {
  const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  const { version } = JSON.parse(read('package.json'));
  assert.ok(read('src/config.js').includes(`version: '${version}'`), 'config.js');
  assert.ok(read('host/LivingEarthHost.cs').includes(`AssemblyFileVersion("${version}.0")`), 'the exe');
  for (const page of ['README.md', 'docs/index.html']) {
    const text = read(page);
    assert.ok(text.includes(`releases/download/v${version}/LivingEarthHimalaya-${version}.exe`), page + ' links to this version');
    assert.ok(!text.includes('LivingEarthHimalaya.exe'), page + ' has no name without a version');
    for (const [name, named] of text.matchAll(/LivingEarthHimalaya-(\d+\.\d+\.\d+)\.exe/g)) {
      assert.equal(named, version, page + ' names ' + name);
    }
  }
});

test('the app follows Edge by its job, because the process it starts can hand over to another and exit', () => {
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  const method = (signature) => {
    const at = host.indexOf(signature);
    assert.ok(at >= 0, signature);
    return host.slice(at, host.indexOf('\n        private ', at + signature.length));
  };
  // On the first run of a new exe the first msedge.exe lives about 30 ms. Watching only it, the app killed the real browser.
  assert.ok(method('private void KeepEdgeRunning(').includes('EdgeRunning()'), 'going by the job');
  assert.ok(method('private bool EdgeRunning(').includes('JobCounts('), 'a first process that exited is not the end while the job has others');
  const find = method('private IntPtr FindEdgeWindow(');
  assert.ok(find.includes('InEdgeJob('), 'the window can belong to the process Edge handed over to');
  assert.ok(!/GetProcessId|edgeProcess/.test(find), 'so it is not looked for by the first process');
  // Whatever the cause, the screen must not keep flashing
  assert.ok(method('private bool EdgeFailed(').includes('MaxQuickDeaths'), 'it stops trying and says so');
  // With this switch Edge opens a console window of its own when, as here, nothing it was started from has one
  assert.ok(!method('private void StartEdge(').includes('cmd.Append(" --enable-logging'), 'no terminal window on the desktop');
});

test('the wallpaper leaves no Edge button on the taskbar', () => {
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  const method = (signature) => {
    const at = host.indexOf(signature);
    assert.ok(at >= 0, signature);
    return host.slice(at, host.indexOf('\n        private ', at + signature.length));
  };
  // At sign-in Explorer kept the button of Edge's window after the window had become a child of the desktop
  const attach = method('private bool TryAttach(');
  assert.ok(attach.indexOf('DropTaskbarButton()') > attach.indexOf('SetParent('), 'removed once attached');
  assert.ok(method('private void DropTaskbarButton(').includes('DeleteTab('), 'through the taskbar itself');
  assert.ok(method('private void KeepEdgeRunning(').includes('DropTaskbarButton()'), 'and again while Explorer catches up');
});

test('the Linux app fetches the airport and WeatherAPI only while the wallpaper runs, and logs a failing key once', () => {
  const app = readFileSync(new URL('../linux/livingearth/app.py', import.meta.url), 'utf8');
  const fn = (name) => app.slice(app.indexOf(`def ${name}(`), app.indexOf('\n    def ', app.indexOf(`def ${name}(`) + 5));
  assert.ok(fn('observe_tick').includes('not self.running'), 'airport: as Windows (ObserveTick)');
  assert.ok(fn('wapi_tick').includes('not self.running'), 'WeatherAPI: as Windows (WeatherApiTick)');
  assert.ok(fn('wapi_tick').includes("if not getattr(self, 'wapi_failed', False):"), 'not a line at every retry');
});

test('an error in the app goes in its log, never a crash dialog on the desktop', () => {
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  const main = host.slice(host.indexOf('private static void Main('), host.indexOf('internal static bool TakeOver('));
  const mode = main.indexOf('SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException)');
  assert.ok(mode >= 0 && main.includes('Application.ThreadException +='), 'a last-resort handler');
  assert.ok(mode < main.indexOf('new Host(args)'), 'set before any window exists');
  // Log is called from inside catch blocks: if it threw (host.log held by an antivirus), nothing would catch it
  const log = host.slice(host.indexOf('private void Log(string message)'), host.indexOf('private static Icon DrawIcon('));
  assert.ok(log.includes('catch (Exception)'), 'writing the log never throws');
});

// ---- the road -------------------------------------------------------------------------------------------------------
/** A hillside like the real one: rising away from the viewer to a crest about 2.8 km off, with small bumps. */
function testHillside(R) {
  const { na, nr, az, r0, r1 } = R.GRID;
  const h = new Float32Array(na * nr);
  for (let j = 0; j < nr; j++) {
    const r = r0 + ((r1 - r0) * (j + 0.5)) / nr;
    for (let i = 0; i < na; i++) {
      const a = -az + (2 * az * (i + 0.5)) / na;
      const rise = Math.min(Math.max((r - 2.1) / 0.8, 0), 1);
      const bump = 0.012 * Math.sin(a * 0.4) * Math.cos(r * 9);
      h[j * na + i] = r < 2.9 ? 2.2 + 0.25 * rise + bump : 2.45 - 0.5 * (r - 2.9) + bump;
    }
  }
  return h;
}

test('the road keeps clear of the taskbar at the bottom of the picture, and still follows the hillside', () => {
  const { LE } = load(['engine/road.js']);
  const R = LE.Road;
  const { na, nr, az: azMax, r0, r1 } = R.GRID;
  const D = Math.PI / 180;
  // like the real hillside: in front of the right-hand screen it is lower, so the road came down to the bottom edge there,
  // under the taskbar (the user's screenshot, 2026-12-03)
  const ground = (x, z) => {
    const r = Math.hypot(x, z);
    const a = Math.atan2(x, z) / D;
    const sink = 0.25 * Math.min(Math.max((a - 10) / 15, 0), 1); // the whole hillside lower on the right
    const rise = Math.min(Math.max((r - 2.1) / 0.8, 0), 1);
    return (r < 2.9 ? 2.2 + 0.25 * rise : 2.45 - 0.5 * (r - 2.9)) - sink;
  };
  const h = new Float32Array(na * nr);
  for (let j = 0; j < nr; j++) {
    const r = r0 + ((r1 - r0) * (j + 0.5)) / nr;
    for (let i = 0; i < na; i++) {
      const a = (-azMax + (2 * azMax * (i + 0.5)) / na) * D;
      h[j * na + i] = ground(Math.sin(a) * r, Math.cos(a) * r);
    }
  }
  const camY = 2.8;
  const pxAng = (140 * D) / 3840;
  const bottom = -0.4 * 1080 * pxAng; // the bottom row of a 3840 x 1080 picture
  const BAND = 48 + 14; // the taskbar and the margin, in rows
  // the lowest the road comes, in rows above the bottom of the picture, where it can be seen (in view, before the crest)
  const lowest = (line) => {
    let m = Infinity;
    for (let i = 0; i < line.length; i += 2) {
      const x = line[i], z = line[i + 1];
      if (Math.abs(Math.atan2(x, z)) > 70 * D || Math.hypot(x, z) > 2.88) continue;
      m = Math.min(m, ((ground(x, z) - camY) / Math.hypot(x, z) - bottom) / pxAng);
    }
    return m;
  };
  const before = R.plan(h, camY, bottom);
  const after = R.plan(h, camY, bottom, bottom + BAND * pxAng);
  assert.ok(lowest(before) < BAND - 10, `as it was: down to ${lowest(before).toFixed(0)} rows from the bottom`);
  assert.ok(lowest(after) >= BAND - 2, `now at least ${BAND} rows up: ${lowest(after).toFixed(0)}`);
  // the same road: about as long, and as far across
  const len = (l) => l.length / 2;
  assert.ok(Math.abs(len(after) - len(before)) / len(before) < 0.15, `about as long: ${len(before)} and ${len(after)} points`);
  // it is still on the hillside, not up over the crest
  for (let i = 0; i < after.length; i += 2) {
    const x = after[i], z = after[i + 1];
    // (between 7 and 21 degrees the route goes behind the crest on purpose)
    if (Math.atan2(x, z) < 60 * D && Math.atan2(x, z) > 30 * D) assert.ok(Math.hypot(x, z) < 2.9, 'still before the crest on the right');
  }
  // the renderer asks for the band, from the taskbar the app reports
  const cfg = load(['config.js'], { search: '?taskbar=72' }).LE.config;
  assert.equal(cfg.render.taskbarPx, 72);
  assert.equal(load(['config.js']).LE.config.render.taskbarPx, 48, 'Windows 11 at 100 % when nobody says');
  const rs = readFileSync(new URL('engine/renderer.js', SRC), 'utf8');
  assert.ok(rs.includes('this.clearRows()) * v.pxAng'), 'the planner gets the band');
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', SRC), 'utf8');
  assert.ok(cs.includes('q.Append("&taskbar=").Append(TaskbarPixels());'), 'the app passes the taskbar height');
});

function testRoad() {
  const { LE } = load(['engine/road.js']);
  const R = LE.Road;
  const line = R.plan(testHillside(R), 2.8, -0.2757);
  const ys = new Float32Array(line.length / 2).fill(2.3);
  return { R, line, road: R.finish(line, ys) };
}

/** Makes Math.random in a fake browser give the same numbers every run, for tests of what chance decides. */
function seedRandom(ctx, seed) {
  vm.runInContext(`(() => { let a = ${seed >>> 0}; Math.random = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })()`, ctx);
}

function testLife(hour = 12, over = {}, seed = null) {
  const { LE, ctx } = load(['engine/road.js', 'engine/life.js']);
  if (seed !== null) seedRandom(ctx, seed); // before anything is made, so the whole run repeats exactly
  const R = LE.Road;
  const line = R.plan(testHillside(R), 2.8, -0.2757);
  const road = R.finish(line, new Float32Array(line.length / 2).fill(2.3));
  const life = new LE.Life();
  life.setRoad(road);
  const state = {
    now: new Date(2026, 4, 15, hour, 0, 0),
    time: 100,
    heading: 50,
    starVis: 0,
    starMat: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    windVel: [0, 0, 0],
    astro: { sunAltDeg: hour > 6 && hour < 18 ? 40 : -30, moonAltDeg: 0, moonFraction: 0, dayOfYear: 135, times: {} },
    weather: { rain: 0, snow: 0, fog: 0, storm: 0, overcast: 0, coverage: 0, windSpeed: 5, flash: 0, rainSlant: 0, ...over },
  };
  const hfov = (140 * Math.PI) / 180;
  const view = { w: 3840, h: 1080, hfov, pxAng: hfov / 3840, horizonY: 0.4, camY: 2.8 };
  return { LE, ctx, life, road, state, view };
}

/** What life wrote for the picture, one entry per sprite. */
function sprites(life) {
  const F = life.constructor.FLOATS;
  const out = [];
  for (let k = 0; k < life.count; k++) {
    const f = Array.from(life.data.slice(k * F, k * F + F));
    out.push({ type: f[5], f });
  }
  return out;
}

test('the road is smooth, evenly spaced, and starts and ends outside the widest view', () => {
  const { line, road } = testRoad();
  const n = line.length / 2;
  assert.ok(road.length > 6, 'crosses the whole view: ' + road.length);
  const azOf = (i) => (Math.atan2(line[i * 2], line[i * 2 + 1]) * 180) / Math.PI;
  assert.ok(azOf(0) < -70 && azOf(n - 1) > 70, `from ${azOf(0)} to ${azOf(n - 1)}`);
  for (let i = 1; i < n; i++) near(Math.hypot(line[i * 2] - line[i * 2 - 2], line[i * 2 + 1] - line[i * 2 - 1]), road.step, road.step * 0.3, 'spacing at ' + i);
  // no kink: the heading changes little from one point to the next
  for (let i = 2; i < n; i++) {
    const a = Math.atan2(line[i * 2 - 2] - line[i * 2 - 4], line[i * 2 - 1] - line[i * 2 - 3]);
    const b = Math.atan2(line[i * 2] - line[i * 2 - 2], line[i * 2 + 1] - line[i * 2 - 1]);
    const turn = Math.abs(Math.atan2(Math.sin(b - a), Math.cos(b - a)));
    assert.ok(turn < 0.6, `turn of ${turn} rad at point ${i}`);
  }
});

test('the bake finds the way to the road from either side of it, and nothing far from it', () => {
  const { R, road } = testRoad();
  const map = R.vectorMap(road);
  const look = (x, z) => {
    const u = Math.floor((x - map.box[0]) * map.box[2] * map.w);
    const v = Math.floor((z - map.box[1]) * map.box[3] * map.h);
    const k = (v * map.w + u) * 2;
    return [map.data[k], map.data[k + 1]];
  };
  const i = Math.floor(road.n / 2);
  const dx = road.x[i + 1] - road.x[i];
  const dz = road.z[i + 1] - road.z[i];
  const l = Math.hypot(dx, dz);
  for (const side of [-1, 1]) {
    const px = road.x[i] + (side * 0.012 * dz) / l;
    const pz = road.z[i] - (side * 0.012 * dx) / l;
    const [vx, vz] = look(px, pz);
    near(Math.hypot(vx, vz), 0.012, 0.005, 'distance to the centre');
  }
  const far = look(map.box[0] + 0.001, map.box[1] + 0.001);
  assert.ok(Math.hypot(far[0], far[1]) > 0.5, 'far from the road');
});

test('headlights show only towards the viewer, for every kind of vehicle, and are gone on a turn', () => {
  const { R } = testRoad();
  near(R.headlight(1), 1, 1e-6, 'heading straight at the viewer');
  near(R.headlight(0.8), 1, 1e-6, 'nearly straight at the viewer');
  assert.equal(R.headlight(0.4), 0, 'turned well away');
  assert.equal(R.headlight(0), 0, 'across the view');
  assert.equal(R.headlight(-1), 0, 'driving away');
  // tail lights: from behind, over a wider angle, and never from the front
  near(R.taillight(-1), 1, 1e-6, 'straight from behind');
  assert.ok(R.taillight(-0.4) > 0.99, 'from behind and to the side');
  assert.ok(R.taillight(0) > 0.5, 'most of it across the view: rear lamps wrap round the corners');
  assert.equal(R.taillight(0.3), 0, 'none from ahead');
  assert.equal(R.taillight(0.8), 0, 'from the front');
  // one rule: nothing in the vehicle's own data decides it
  const life = readFileSync(new URL('engine/life.js', SRC), 'utf8');
  assert.ok(life.includes('const lamp = lampOn * R.headlight(facing) * head.fall;'), 'the same call for all kinds, dimmed only by the distance');
  assert.equal((life.match(/headlight\(/g) || []).length, 1, 'and only that one');
});

test('vehicles pushed to the picture carry the headlight by the way they face', () => {
  const { life, road, state, view } = testLife(22);
  life._view = view;
  life.state = state;
  // find a point where one direction faces the viewer, and one where the road runs across the view
  const facingAt = (i, dir) => {
    const fx = (road.x[i + 2] - road.x[i - 2]) * dir;
    const fz = (road.z[i + 2] - road.z[i - 2]) * dir;
    const cx = -road.x[i];
    const cy = 0.5;
    const cz = -road.z[i];
    return (fx * cx + fz * cz) / (Math.hypot(fx, fz) * Math.hypot(cx, cy, cz));
  };
  let toward = -1;
  let across = -1;
  for (let i = 5; i < road.n - 5; i++) {
    if (Math.abs(Math.atan2(road.x[i], road.z[i])) > 1.1) continue;
    if (toward < 0 && facingAt(i, 1) > 0.85) toward = i;
    if (across < 0 && Math.abs(facingAt(i, 1)) < 0.1) across = i;
  }
  assert.ok(toward > 0, 'the road has a stretch that heads towards the viewer');
  assert.ok(across > 0, 'and one that runs across the view');
  for (const kind of ['bus', 'jeep', 'motorcycle', 'lorry', 'armyLorry', 'armyJeep', 'ambulance']) {
    const at = (i, dir) => {
      life.count = 0;
      life._pushVehicle(life._newVehicle(kind, dir, i * road.step), 1);
      const v = sprites(life).find((x) => x.type === 6);
      assert.ok(v, kind + ' is in view');
      return v;
    };
    const lit = at(toward, 1);
    assert.ok(lit.f[14] > 0.5 * life.constructor.headGlow(lit.f[7], 1, 0).fall, kind + ' heading towards the viewer shows its light');
    assert.equal(at(toward, -1).f[14], 0, kind + ' driving away shows none');
    assert.equal(at(across, 1).f[14], 0, kind + ' going across the view shows none');
    assert.ok(at(toward, -1).f[16] > 0.3, kind + ' driving away shows its tail lights');
    assert.equal(at(toward, 1).f[16], 0, kind + ' heading towards the viewer shows none');
  }
});

test('traffic is busy by day, thin at night, keeps its distance and slows for bends', () => {
  const day = testLife(12);
  const night = testLife(3);
  assert.ok(day.life._trafficWanted(day.state) >= 10, 'day');
  assert.ok(night.life._trafficWanted(night.state) <= 2, 'night');
  const snow = testLife(12, { snow: 0.9 });
  assert.ok(snow.life._trafficWanted(snow.state) < day.life._trafficWanted(day.state), 'snow keeps people home');

  const { life, road, state, view } = day;
  for (let k = 0; k < 2000; k++) life.update(0.5, state, view);
  assert.ok(life.vehicles.length > 3, 'vehicles keep coming: ' + life.vehicles.length);
  for (const a of life.vehicles) {
    assert.ok(a.s >= 0 && a.s <= road.length, 'stays on the road');
    assert.ok(a.v >= 0 && a.v < 0.02, 'a sane speed: ' + a.v);
    const i = Math.min(Math.round(a.s / road.step), road.n - 1);
    assert.ok(a.v <= road.limit[i] * a.bend + 0.002, `no faster than the bend allows it: ${a.v} at ${road.limit[i]} x ${a.bend}`);
    for (const b of life.vehicles) {
      if (a === b || a.dir !== b.dir) continue;
      assert.ok(Math.abs(a.s - b.s) > 0.001, 'no two in the same place going the same way');
    }
  }
});

test('vehicles drive on the left of their own direction', () => {
  const { LE, life, road, state, view } = testLife(12);
  life._view = view;
  life.state = state;
  const i = Math.floor(road.n / 2);
  const fx = road.x[i + 1] - road.x[i];
  const fz = road.z[i + 1] - road.z[i];
  // this frame has +x to the right when looking along +z, so the left of a heading (fx, fz) is (-fz, fx)
  const leftOf = (px, pz, dir) => (px - road.x[i]) * -fz * dir + (pz - road.z[i]) * fx * dir;
  for (const dir of [1, -1]) {
    const c = life._newVehicle('jeep', dir, i * road.step);
    const p = LE.Road.at(road, c.s, -c.dir * c.lane, [0, 0, 0]);
    assert.ok(leftOf(p[0], p[2], dir) > 0, 'going ' + dir + ' keeps left');
  }
});

test('vehicles do not raise the frame rate: they are too slow on the picture to need it', () => {
  const { life, state, view } = testLife(12);
  life.update(0.1, state, view);
  assert.ok(life.vehicles.length > 0);
  assert.ok(life.count > 0, 'some are in view');
  assert.equal(life.movers, 0, 'no birds, meteors or satellites, so nothing asks for more frames');
});

// ---- the options in the Windows app's window: birds, flying leaves, the panel's corner ------------------------------
test('birds off takes the birds away at once and brings no new ones, while meteors, satellites and traffic stay', () => {
  const { life, state, view } = testLife(22);
  life.seedForTest(state, view);
  life.update(0.1, state, view);
  assert.ok(life.raptors.length > 0 && life.flock && life.geese, 'birds to start with');
  assert.ok(life.meteors.length > 0 && life.sats.length > 0 && life.vehicles.length > 0);
  life.birds = false;
  life.update(0.1, state, view);
  assert.equal(life.raptors.length, 0);
  assert.equal(life.flock, null);
  assert.equal(life.geese, null);
  assert.ok(life.meteors.length > 0 && life.sats.length > 0 && life.vehicles.length > 0, 'the rest of life goes on');
  life.summon('raptor');
  life.summon('flock');
  life.summon('geese');
  life.summon('meteor');
  life.update(0.1, state, view);
  assert.ok(!life.raptors.length && !life.flock && !life.geese, 'the test panel can not bring them either');
  assert.ok(life.meteors.length > 1, 'but it can bring a meteor');
});

test('with birds off a sunny noon stays empty of them, where with birds on they come', () => {
  const on = testLife(12);
  for (let i = 0; i < 30; i++) on.life.update(2, on.state, on.view);
  assert.ok(on.life.raptors.length > 0, 'birds on: raptors in the thermals');
  const off = testLife(12);
  off.life.birds = false;
  for (let i = 0; i < 30; i++) off.life.update(2, off.state, off.view);
  assert.ok(!off.life.raptors.length && !off.life.flock && !off.life.geese);
});

test("birds fly over the valley fog an airport's mist makes, and stay in when it reports fog", () => {
  // 2026-11-18: Dhaka airport's mist at 1.4 km gave fog 0.66, which let 12 % of the birds out: none at all
  const misty = testLife(12, { fog: 0.66 });
  for (let i = 0; i < 30; i++) misty.life.update(2, misty.state, misty.view);
  assert.ok(misty.life.raptors.length > 0, 'mist: raptors in the thermals over it');
  const foggy = testLife(12, { fog: 0.9 });
  for (let i = 0; i < 30; i++) foggy.life.update(2, foggy.state, foggy.view);
  assert.ok(!foggy.life.raptors.length && !foggy.life.flock && !foggy.life.geese, 'fog: none');
});

// 2026-11-24 the user: "this birds coming from same direction everything needs to fix". The season fixed the
// skein's compass course, so with the view facing NE every autumn skein came straight at the viewer from the same place.
test('geese come from either side, change sides more often than not, and never appear or vanish in open sky', () => {
  const h = testLife(12, {}, 2911);
  const { life, state, view } = h;
  life._view = view;
  life.state = state;
  const shows = (g) => g.birds.some((b) => (b.alpha ?? 1) > 0.01 && life._birdShows(b));
  for (const [doy, season] of [[300, 'autumn'], [90, 'spring'], [190, 'summer']]) {
    for (const heading of [50, 180, 90, 270, 0]) {
      state.astro.dayOfYear = doy;
      state.heading = heading;
      life._lastGeeseSide = undefined;
      life._geeseRun = 0;
      const sides = [];
      const kinds = {};
      for (let n = 0; n < 200; n++) {
        const g = life._newGeese(state, false);
        sides.push(g.side);
        kinds[g.kind] = (kinds[g.kind] || 0) + 1;
        const what = `${season}, heading ${heading}, skein ${n} (${g.kind})`;
        assert.ok(!shows(g), 'comes in out of sight: ' + what);
        // the leader flies in front of the V
        for (const b of g.birds) {
          if (b.idx === 0) continue;
          const back = (g.lead[0] - b.pos[0]) * g.dir[0] + (g.lead[2] - b.pos[2]) * g.dir[2];
          assert.ok(back > 0.005, 'the leader in front: ' + what);
        }
        if (n % 10 === 0) {
          // flown to the end: it was seen on the way, and every bird is out of sight when it goes
          let seenAt = -1;
          let wasShowing = false;
          while (!g.dead) {
            wasShowing = shows(g);
            life._stepGeese(g, 0.5);
            if (g.seen && seenAt < 0) seenAt = g.age;
          }
          assert.ok(seenAt > 0 && g.age < g.maxAge, `seen on its way and gone by itself: ${what}, age ${g.age.toFixed(0)} of ${g.maxAge.toFixed(0)}`);
          assert.ok(!wasShowing && !shows(g), 'out of sight when it goes: ' + what);
        }
      }
      const right = sides.filter((s) => s > 0).length / sides.length;
      assert.ok(right >= 0.35 && right <= 0.65, `both sides, ${season}, heading ${heading}: ${(right * 100).toFixed(0)} % from the right`);
      for (let i = 2; i < sides.length; i++) assert.ok(!(sides[i] === sides[i - 1] && sides[i] === sides[i - 2]), `never three in a row from one side: ${season}, heading ${heading}`);
      const changes = sides.filter((s, i) => i && s !== sides[i - 1]).length / (sides.length - 1);
      assert.ok(changes > 0.55, `the next one often from the other side: ${(changes * 100).toFixed(0)} %`);
      assert.ok(kinds.cross > 130 && (kinds.toward || 0) > 5 && (kinds.away || 0) > 5, 'mostly across, some out of the peaks or into them: ' + JSON.stringify(kinds));
    }
  }
  // the test panel and the demo call one up in view: it shows at once
  for (let n = 0; n < 20; n++) {
    const g = life._newGeese(state, true);
    assert.ok(shows(g), 'summoned: in sight at once');
    life._stepGeese(g, 1);
    assert.ok(!g.dead, 'and stays');
  }
  // the season still says how often, not which way
  assert.ok(readSrc('engine/life.js').includes('this._nextGeese = season ? rand(900, 2400) : rand(5400, 14400);'));
  assert.ok(!readSrc('engine/life.js').includes('rand(195, 240)'), 'no fixed autumn course');
});

test('choughs and birds of prey come in from either side too', () => {
  const { life, state, view } = testLife(12, {}, 77);
  life._view = view;
  life.state = state;
  let flockRight = 0;
  let raptorRight = 0;
  for (let n = 0; n < 200; n++) {
    const f = life._newFlock(false);
    if (Math.atan2(f.birds[0].pos[0], f.birds[0].pos[2]) > 0) flockRight++;
    const r = life._newRaptor(false);
    if (Math.atan2(r.pos[0], r.pos[2]) > 0) raptorRight++;
  }
  assert.ok(flockRight >= 70 && flockRight <= 130, `choughs: ${flockRight} of 200 from the right`);
  assert.ok(raptorRight >= 70 && raptorRight <= 130, `raptors: ${raptorRight} of 200 from the right`);
});

test('flying leaves off clears the air at once and keeps the tree, in autumn wind and spring blossom alike', () => {
  const { fg, run } = newForeground();
  run(12, 36, [1, 0]);
  assert.ok(fg.drift.length > 5, 'leaves to start with');
  fg.r.cfg.leaves = false;
  run(1, 36, [1, 0]);
  assert.equal(fg.drift.length, 0, 'gone');
  run(12, 36, [1, 0]);
  run(12, 20, [1, 0], [1, 0, 0, 0], 80); // spring, with the blossom out
  assert.equal(fg.drift.length, 0, 'none let go');
  assert.ok(fg.enabled && fg.tree, 'the tree stays');
  fg.r.cfg.leaves = true;
  run(12, 36, [1, 0]);
  assert.ok(fg.drift.length > 5, 'and they come back when turned on');
});

test('the Windows app can have the processor draw, or give the graphics chip a share, from the address', () => {
  const gpu = load(['config.js']).LE.config;
  assert.equal(gpu.render.device, 'gpu');
  assert.equal(gpu.render.maxGpuShare, 0.5, 'half the graphics chip, as before');
  assert.equal(gpu.startStill, null);
  const small = load(['config.js'], { search: '?gpushare=0.25&quality=high' }).LE.config;
  assert.equal(small.render.maxGpuShare, 0.25);
  assert.equal(small.render.quality, 'high');
  assert.equal(load(['config.js'], { search: '?gpushare=5' }).LE.config.render.maxGpuShare, 0.9, 'never all of it');
  assert.equal(load(['config.js'], { search: '?gpushare=0' }).LE.config.render.maxGpuShare, 0.1);
  const cpu = load(['config.js'], { search: '?device=cpu&quality=high&fps=24' }).LE.config;
  assert.equal(cpu.render.device, 'cpu');
  assert.equal(cpu.render.renderScale, 0.5, 'a quarter of the pixels');
  assert.equal(cpu.render.quality, 'eco');
  assert.equal(cpu.render.fpsCap, 15);
  assert.equal(cpu.render.calmFps, 10);
  assert.equal(cpu.render.calmSceneMs, 2000);
  assert.equal(load(['config.js'], { search: '?device=cpu&test=1' }).LE.config.render.calmSceneMs, 0, 'tests still see every frame');
  assert.equal(load(['config.js'], { search: '?still=golden' }).LE.config.startStill, 'golden');
  assert.equal(load(['config.js'], { search: '?still=../../x' }).LE.config.startStill, null, 'only the stills there are');
});

test('birds, leaves and the corner come from the address, and an unknown corner is ignored', () => {
  const on = load(['config.js']).LE.config;
  assert.equal(on.birds, true);
  assert.equal(on.leaves, true);
  assert.equal(on.ui.panelPosition, 'right-bottom');
  const off = load(['config.js'], { search: '?birds=0&leaves=0&road=0&corner=left-top' }).LE.config;
  assert.equal(off.birds, false);
  assert.equal(off.leaves, false);
  assert.equal(off.road, false);
  assert.equal(off.ui.panelPosition, 'left-top');
  for (const c of ['right-top', 'left-bottom', 'left-top', 'right-bottom'])
    assert.equal(load(['config.js'], { search: `?corner=${c}` }).LE.config.ui.panelPosition, c);
  for (const c of ['middle', 'top-left', '', 'right-bottom2'])
    assert.equal(load(['config.js'], { search: `?corner=${c}` }).LE.config.ui.panelPosition, 'right-bottom', c);
});

test('the app\'s settings reach the page once, on a change, and never start the mountains over for nothing', () => {
  const h = load(['config.js', 'services/host.js'], { search: '?host=1' });
  // a script tag that loads at once: the poll then applies the options
  h.ctx.document.createElement = () => ({ remove() {} });
  h.ctx.document.head = { appendChild: (s) => s.onload() };
  const cfg = h.LE.config;
  const CORNER = ['right-bottom', 'right-top', 'left-bottom', 'left-top'];
  const calls = [];
  h.ctx.livelyPropertyListener = (name, v) => {
    calls.push([name, v]);
    if (name === 'panelPosition') cfg.ui.panelPosition = CORNER[v];
    else if (name !== 'quality') cfg[name] = v;
  };
  const all = { quality: 'auto', road: true, birds: true, leaves: true, corner: 'right-bottom' };
  h.ctx.leHostState('live', all);
  h.tick();
  assert.deepEqual(calls, [], 'the same as the page already has');
  h.ctx.leHostState('live', { ...all, road: false, leaves: false, corner: 'left-top' });
  h.tick();
  h.tick();
  h.tick();
  assert.deepEqual(calls, [['road', false], ['leaves', false], ['panelPosition', 3]], 'each change once');
  h.ctx.leHostState('live', { ...all, road: false, leaves: false, corner: 'somewhere' });
  h.tick();
  assert.equal(calls.length, 3, 'an unknown corner changes nothing');
  h.ctx.leHostState('live', { quality: 'auto' }); // an older app without these options
  h.tick();
  assert.equal(calls.length, 3, 'a missing option is left as it is');
});

test('the four corners are in the same order in the app, the page and Lively, and the page knows each option', () => {
  const read = (p) => readFileSync(new URL(p, new URL('../', import.meta.url)), 'utf8');
  const list = (text, re) => {
    const m = text.match(re);
    assert.ok(m, String(re));
    return m[1].match(/[a-z]+-[a-z]+/g);
  };
  const app = list(read('host/LivingEarthHost.cs'), /Corners = \{([^}]*)\}/);
  const main = read('src/main.js');
  assert.deepEqual(list(main, /PANEL_POS = \[([^\]]*)\]/), app, 'main.js');
  assert.deepEqual(list(read('src/services/host.js'), /CORNER = \[([^\]]*)\]/), app, 'host.js');
  const lively = JSON.parse(read('LivelyProperties.json'));
  assert.deepEqual(lively.panelPosition.items.map((s) => s.toLowerCase().replace(/ monitor · /, '-')), app, 'Lively');
  for (const name of ['road', 'birds', 'leaves']) {
    assert.ok(main.includes(`case '${name}':`), `main.js takes ${name}`);
    assert.equal(lively[name].type, 'checkbox', `Lively offers ${name}`);
  }
});

// ---- what rises from the hills: wood smoke, mist off the forest, a burning field --------------------------------------
/** Life with places for smoke in the houses and on the forest, all in view, at this hour and weather. */
function hills(hour, weather = {}) {
  const h = testLife(hour, weather);
  h.life._view = h.view;
  h.life.state = h.state;
  h.life.birds = false;
  const at = (azDeg, km) => ({ x: Math.sin((azDeg * Math.PI) / 180) * km, y: h.view.camY - 0.4, z: Math.cos((azDeg * Math.PI) / 180) * km });
  h.life.setSmokeSources([-40, -20, 0, 20, 40, 55, -55, 10].map((a, i) => at(a, 3 + i * 0.4)));
  h.life.setForestSources([-50, -35, -25, -10, 5, 15, 30, 45, 60, -60].map((a, i) => at(a, 2 + i * 0.6)));
  h.kinds = () => h.life.smoke.reduce((n, s) => ((n[s.kind] = (n[s.kind] || 0) + 1), n), {});
  h.run = (seconds, each) => {
    for (let t = 0; t < seconds; t += 1) {
      h.life.update(1, h.state, h.view);
      if (each) each(t);
    }
  };
  return h;
}

test('mist lifts off the forest when the air is humid or it has rained, one wisp after another, and not in dry air', () => {
  const humid = hills(8, { mist: 0.9, wet: 0.6 });
  humid.life._nextFire = 1e9;
  let firstAt = -1;
  let most = 0;
  humid.run(400, (t) => {
    const n = humid.kinds()[1] || 0;
    if (n > 0 && firstAt < 0) firstAt = t;
    most = Math.max(most, n);
  });
  assert.ok(firstAt >= 0 && firstAt < 40, 'the first wisp soon: ' + firstAt);
  assert.ok(most >= 4, 'several over the slopes: ' + most);
  // they come and go: after their time each one dissolves and others rise in its place
  const before = humid.life.smoke.filter((s) => s.kind === 1);
  humid.run(1200);
  const after = humid.life.smoke.filter((s) => s.kind === 1);
  assert.ok(!before.some((s) => after.includes(s)), 'the first ones have dissolved');
  assert.ok(after.length >= 3, 'and others have risen: ' + after.length);
  const dry = hills(13, { mist: 0.1, wet: 0 });
  dry.life._nextFire = 1e9;
  dry.run(300);
  assert.equal(dry.kinds()[1] || 0, 0, 'none in dry air');
  const heavy = hills(8, { mist: 0.9, wet: 1, rain: 0.95 });
  heavy.life._nextFire = 1e9;
  heavy.run(300);
  assert.equal(heavy.kinds()[1] || 0, 0, 'none in a downpour: it would not be seen');
});

test('village smoke rises through the day, most at cooking times, and a cooking fire glows at its foot after dark', () => {
  const morning = hills(10, { mist: 0.2 });
  seedRandom(morning.ctx, 7);
  morning.life._nextFire = 1e9;
  morning.run(200);
  const midMorning = morning.kinds()[0] || 0;
  assert.ok(midMorning >= 1, 'some smoke outside cooking times too: ' + midMorning);
  const cooking = hills(18, { mist: 0.2 });
  seedRandom(cooking.ctx, 7);
  cooking.life._nextFire = 1e9;
  cooking.run(200);
  assert.ok((cooking.kinds()[0] || 0) > midMorning, 'more at cooking time');
  const dusk = hills(19, { mist: 0.2 });
  dusk.state.astro.sunAltDeg = -10;
  dusk.life._nextFire = 1e9;
  dusk.run(200);
  const lit = dusk.life.smoke.filter((s) => s.kind === 0);
  assert.ok(lit.length && lit.every((s) => s.fire > 0.1), 'cooking fires glow after dark');
});

test('every village in view has a chimney, across the whole picture and the far side of the valley, not just the nearest', () => {
  const h = load(RENDER_FILES);
  const hfov = (140 * Math.PI) / 180;
  // a big village close by on the right (the one that used to take all ten), and smaller ones everywhere else
  const villages = [[50, 2.4, 40], [-62, 9, 5], [-48, 7.5, 4], [-30, 11, 6], [-15, 5.5, 5], [-3, 13, 3], [12, 8, 4], [28, 6.5, 6], [40, 14, 3], [60, 4, 5]];
  const houses = [];
  for (const [azDeg, km, n] of villages) {
    for (let i = 0; i < n; i++) {
      const a = ((azDeg + (i % 5) * 0.4 - 0.8) * Math.PI) / 180;
      const t = km + Math.floor(i / 5) * 0.05;
      houses.push({ t, a, x: Math.sin(a) * t, y: 2.4, z: Math.cos(a) * t });
    }
  }
  const chimneys = h.LE.Renderer.villageChimneys(houses, hfov);
  assert.equal(chimneys.length, villages.length, 'one for each village, and only one: ' + chimneys.length);
  for (const [azDeg, km] of villages) {
    const near = chimneys.filter((c) => Math.abs((Math.atan2(c.x, c.z) * 180) / Math.PI - azDeg) < 2 && Math.abs(Math.hypot(c.x, c.z) - km) < 0.6);
    assert.equal(near.length, 1, `the village at ${azDeg}°, ${km} km`);
  }
  // many villages: no more than 14, but still from every part of the view
  const many = [];
  for (let k = 0; k < 60; k++) {
    const a = ((-66 + k * 2.2) * Math.PI) / 180;
    const t = 2 + (k % 7) * 1.7;
    many.push({ t, a, x: Math.sin(a) * t, y: 2.4, z: Math.cos(a) * t });
  }
  const some = h.LE.Renderer.villageChimneys(many, hfov);
  assert.equal(some.length, 14);
  const parts = new Set(some.map((c) => Math.floor(((Math.atan2(c.x, c.z) / hfov) + 0.5) * 7)));
  assert.equal(parts.size, 7, 'all seven slices of the view');
  // the finder hands over what this gives, out to 16 km
  const src = readSrc('engine/renderer.js');
  assert.ok(src.includes('this.smokeSources = Renderer.villageChimneys(found, w * v.pxAng);') && src.includes('if (!(t > 1.5 && t < 16)) continue;'));
});

test('village smoke across the valley: each village its own hours, lit one after another, none flickering, all in a day', () => {
  const h = hills(5, { mist: 0.1 });
  seedRandom(h.ctx, 3);
  h.life._nextFire = 1e9;
  h.state.astro.dayOfYear = 15;
  const start = new Date(2026, 0, 15, 5, 0, 0).getTime();
  const smoked = new Set();
  const firstLit = new Map();
  const changes = [];
  const seen = new Set();
  let midday = [99, 0, 0, 0]; // fewest, most, sum, samples
  let supper = 0;
  for (let t = 0; t < 17 * 3600; t++) {
    const hr = 5 + t / 3600;
    h.state.now = new Date(start + t * 1000);
    h.state.astro.sunAltDeg = hr > 7 && hr < 17.5 ? 30 : -10;
    for (const s of h.life.smoke) if (s.kind === 0 && s.fading && !s.out) {
      s.out = true;
      changes.push(t);
      assert.ok(s.age >= 479 || s.age > s.life, 'a fire burns a good while once lit: ' + Math.round(s.age));
    }
    h.life.update(1, h.state, h.view);
    const on = h.life.smoke.filter((s) => s.kind === 0 && !s.fading);
    for (const s of on) {
      smoked.add(s.src);
      if (seen.has(s)) continue;
      seen.add(s);
      if (t > 0) changes.push(t);
      if (t > 0 && hr < 9.5 && !firstLit.has(s.src)) firstLit.set(s.src, hr);
    }
    if (hr > 10 && hr < 16) midday = [Math.min(midday[0], on.length), Math.max(midday[1], on.length), midday[2] + on.length, midday[3] + 1];
    if (hr > 18 && hr < 19) supper = Math.max(supper, on.length);
  }
  assert.equal(smoked.size, 8, 'every village smokes some time in the day: ' + smoked.size);
  const mornings = [...firstLit.values()];
  assert.ok(mornings.length >= 3 && Math.max(...mornings) - Math.min(...mornings) > 0.5, 'the morning fires lit over the best part of an hour or more: ' + mornings.map((x) => x.toFixed(2)));
  changes.sort((p, q) => p - q);
  const gaps = changes.slice(1).map((c, i) => c - changes[i]).filter((g) => g < 14);
  assert.ok(gaps.length <= changes.length * 0.05, 'one village at a time, not together: ' + gaps.length + ' of ' + changes.length + ' within 14 s');
  // in January a village keeps a fire in much of the day, some more than others, and they come and go
  const mean = midday[2] / midday[3];
  assert.ok(midday[0] >= 1 && midday[1] - midday[0] >= 2 && mean >= 2.5 && mean <= 6.5, 'through the day, coming and going: ' + midday.slice(0, 2) + ', ' + mean.toFixed(1) + ' on average');
  assert.ok(supper >= 6, 'nearly all at supper in winter: ' + supper);
  // each its own: not one look for all of them
  const looks = new Set([...seen].map((s) => [s.rise, s.width, s.target, s.seed].map((x) => x.toFixed(3)).join()));
  assert.equal(looks.size, seen.size, 'no two alike');
  // when the scene first shows, those already smoking are each at their own stage
  const first = hills(18, { mist: 0.1 });
  seedRandom(first.ctx, 5);
  first.life._nextFire = 1e9;
  first.state.astro.dayOfYear = 15;
  first.run(2);
  const ages = first.life.smoke.filter((s) => s.kind === 0).map((s) => s.age).sort((p, q) => p - q);
  assert.ok(ages.length >= 4 && ages[ages.length - 1] - ages[0] > 600, 'already going, each at its own stage: ' + ages.map(Math.round));
});

test('now and then a field burns on a hill: a tall plume, glowing by night, and put out by rain', () => {
  const h = hills(14, { mist: 0.1, wet: 0 });
  h.life._nextFire = 5;
  let seen = null;
  for (let tries = 0; tries < 20 && !seen; tries++) {
    h.run(10);
    seen = h.life.smoke.find((s) => s.kind === 2);
    if (!seen) h.life._nextFire = 1;
  }
  assert.ok(seen, 'a fire started');
  assert.ok(seen.rise >= 0.45 && seen.fire === 1, 'tall, with a fire at its foot');
  assert.equal(h.life.smoke.filter((s) => s.kind === 2).length, 1, 'one at a time');
  // drawn in 3D as smoke of its own kind, with its fire, and the glow where it burns as a small picture
  h.life._write(h.state);
  const codes = Array.from({ length: h.life.plumeCount }, (_, i) => h.life.plumeC[i * 4 + 3]);
  assert.ok(codes.some((c) => Math.floor(c) === 2 && Math.abs((c % 1) * 2 - 1) < 1e-6), 'the volume pass is told it is a burning field, on fire: ' + codes);
  const glow = sprites(h.life).find((x) => x.type === 5 && x.f[11] === 2);
  assert.ok(glow && glow.f[12] === 1 && glow.f[2] <= 30, 'and a small patch for the glow of its fire');
  h.state.weather.rain = 0.6;
  h.run(400);
  assert.ok(!h.life.smoke.some((s) => s.kind === 2), 'rain puts it out');
});

// The chance of a fire had a floor of a quarter in any weather, and only rain over 0.3 put one out: in drizzle a field
// caught and burned on (the user: "during rain forest fire should not trigger", 2026-11-22).
test('no field catches fire in drizzle, rain or snow, or on soaked ground, and drizzle puts a burning one out', () => {
  for (const [what, weather] of [
    ['light drizzle', { rain: 0.12 }],
    ['drizzle', { rain: 0.3 }],
    ['rain', { rain: 0.6 }],
    ['snow', { snow: 0.4 }],
    ['ground soaked after rain', { wet: 0.8 }],
  ]) {
    const h = hills(14, { mist: 0.1, wet: 0, ...weather });
    seedRandom(h.ctx, 11);
    for (let tries = 0; tries < 60; tries++) {
      h.life._nextFire = 1;
      h.run(3);
    }
    assert.ok(!h.life.smoke.some((s) => s.kind === 2), what + ': none in 60 chances');
  }
  // the same chances in dry weather do bring one, so the check above can fail
  const dry = hills(14, { mist: 0.1, wet: 0 });
  seedRandom(dry.ctx, 11);
  for (let tries = 0; tries < 60 && !dry.life.smoke.some((s) => s.kind === 2); tries++) {
    dry.life._nextFire = 1;
    dry.run(3);
  }
  assert.ok(dry.life.smoke.some((s) => s.kind === 2), 'dry: a fire starts');
  dry.state.weather.rain = 0.12;
  dry.run(600);
  assert.ok(!dry.life.smoke.some((s) => s.kind === 2), 'light drizzle puts it out');
});

test('mist off the forest is drawn in 3D: low patches for the volume pass, nearest first, carried downwind, no pictures', () => {
  const h = hills(8, { mist: 0.9, wet: 0.6 });
  h.life._nextFire = 1e9;
  const toward = 1; // radians from the view's axis
  h.state.windVel = [(Math.sin(toward) * 7) / 3600, 0, (Math.cos(toward) * 7) / 3600];
  h.life.summon('mist');
  h.run(120);
  h.life._write(h.state);
  const L = h.life;
  const isMist = (i) => L.plumeC[i * 4 + 3] === 0;
  const mists = Array.from({ length: L.plumeCount }, (_, i) => i).filter(isMist);
  assert.ok(mists.length >= 3 && mists.length <= 8 && L.plumeCount <= 16, 'patches: ' + mists.length + ' of ' + L.plumeCount);
  assert.ok(!sprites(L).some((x) => x.type === 5 && x.f[11] === 1), 'no flat pictures of mist');
  let last = 0;
  for (let i = 0; i < L.plumeCount; i++) {
    const [x, y, z, H] = L.plumeA.slice(i * 4, i * 4 + 4);
    const [r, amt, sx, sz] = L.plumeB.slice(i * 4, i * 4 + 4);
    const d = Math.hypot(x, y - h.view.camY, z);
    assert.ok(d >= last - 0.02, 'nearest first'); // (mist's foot is set 15 m into the canopy)
    last = d;
    if (!isMist(i)) continue;
    assert.ok(H > 0.03 && H <= 0.33, 'height ' + H);
    assert.ok(r >= 0.15 && r <= 0.35, 'radius ' + r);
    assert.ok(2 * r > H, 'wider than it is tall, as mist lies on a forest: ' + r + ', ' + H);
    assert.ok(amt > 0 && amt <= 1, 'amount ' + amt);
    assert.ok(sx * Math.sin(toward) + sz * Math.cos(toward) > 0, 'its top is carried downwind');
    const [, fx, fy] = L.plumeC.slice(i * 4, i * 4 + 4);
    assert.ok(Number.isFinite(fx) && Number.isFinite(fy), 'its foot on the picture');
  }
  // it forms low over the canopy, then rises: one place on the forest, so the one column is that one
  const one = hills(8, { mist: 0.9, wet: 0.6 });
  one.life._nextFire = 1e9;
  one.life.setForestSources([one.life.forestSources[4]]);
  one.life.villageSmoke = false; // smoke is drawn the same way: only the mist here
  one.life.summon('mist');
  for (const m of one.life.smoke) m.age = 0; // summoned ones are put up part way through their lives
  one.life._write(one.state);
  assert.equal(one.life.plumeCount, 1);
  const low = one.life.plumeA[3];
  one.run(200);
  one.life._write(one.state);
  assert.equal(one.life.plumeCount, 1);
  assert.ok(one.life.plumeA[3] > low * 2.2, 'starts low and rises: ' + low + ' then ' + one.life.plumeA[3]);
  h.life.enabled = false;
  h.run(400);
  h.life._write(h.state);
  assert.equal(h.life.plumeCount, 0, 'gone when it has dissolved');
});

test("by night a village's smoke is a pale haze lit by the lamps below it, not a black veil over them", () => {
  const vol = readSrc('engine/shaders/volume.js');
  // it hides less in the dark, turns from daylight blue to pale grey, and is not dimmed as the mist is
  assert.ok(vol.includes('kind == 1 ? mix(12.0, 4.5, dark)'), 'thinner by night');
  assert.ok(vol.includes('mix(vec3(0.4, 0.45, 0.56), vec3(0.74, 0.77, 0.83), dark)'), 'pale by night, the day colour kept');
  assert.ok(vol.includes('(kind == 1 ? mix(1.0, 0.7, dark) : nightDim)'), 'only mist and field smoke take the night dimming');
  assert.ok(vol.includes('if (kind == 1) Sc += vec3(1.0, 0.62, 0.3) * uHeadE * uLampGlow'), 'lit warm from below');
  // the lamps' share comes from the environment, and is none with the lights or the life switched off
  assert.ok(readSrc('engine/renderer.js').includes("p.set('uLampGlow', this.cfg.life === false || this.cfg.lights === false ? 0 : state.lampGlow || 0);"));
  assert.ok(readSrc('engine/environment.js').includes('s.lampGlow = smooth(-1, -7, sunAlt);'));
});

test('smoke is drawn in 3D and leans the way the weather blows, and a field fire is lit a few km off where it shows', () => {
  for (const toward of [Math.PI / 2, -Math.PI / 2, 0, 2.5]) {
    const h = hills(13, { mist: 0.1, wet: 0 });
    h.life._nextFire = 1e9;
    h.state.windVel = [(Math.sin(toward) * 12) / 3600, 0, (Math.cos(toward) * 12) / 3600];
    h.life.summon('smoke');
    h.life.summon('fire');
    h.life._write(h.state);
    const L = h.life;
    let smoke = 0;
    for (let i = 0; i < L.plumeCount; i++) {
      const code = Math.floor(L.plumeC[i * 4 + 3]);
      if (code === 0) continue;
      smoke++;
      const H = L.plumeA[i * 4 + 3];
      const [r, amt, sx, sz] = L.plumeB.slice(i * 4, i * 4 + 4);
      assert.ok(sx * Math.sin(toward) + sz * Math.cos(toward) > 0.5 * H, 'its top carried downwind: ' + [toward, sx, sz, H]);
      assert.ok(r > 0.01 && r <= 0.16 && amt > 0 && H > 0.03, 'a column, not a sheet: ' + [r, amt, H]);
    }
    assert.ok(smoke >= 2, 'houses and the field: ' + smoke);
    assert.ok(!sprites(L).some((x) => x.type === 5 && x.f[2] > 30), 'no flat pictures of smoke');
  }
  // the fire: on a slope 2.5 to 9 km off whenever there are a few places there
  for (let i = 0; i < 20; i++) {
    const h = hills(13, { mist: 0.1, wet: 0 });
    const near = h.life.forestSources.filter((s) => {
      const d = Math.hypot(s.x, s.y - h.view.camY, s.z);
      return d > 2.5 && d < 9;
    }).length;
    h.life.summon('fire');
    const f = h.life.smoke.find((s) => s.kind === 2);
    assert.ok(f, 'a fire');
    const d = Math.hypot(f.src.x, f.src.y - h.view.camY, f.src.z);
    if (near >= 4) assert.ok(d > 2.5 && d < 9, 'a few km off: ' + d);
  }
});

// 2026-11-26 the user, of 2.9.0: "forest fire looks like start from same place everyday it should be random". With no
// forest 3 to 8 km off, every fire took the one place nearest 5 km; with one or two there, it came back to them.
test('a field fire is somewhere else each time: never where either of the last two burned, and never one fixed place', () => {
  const kmOf = (h, s) => Math.hypot(s.x, s.y - h.view.camY, s.z);
  const fires = (h, n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      h.life.smoke = h.life.smoke.filter((s) => s.kind !== 2); // the last one has burned out
      h.life.summon('fire');
      const f = h.life.smoke.find((s) => s.kind === 2);
      assert.ok(f, 'a fire');
      out.push(f.src);
    }
    return out;
  };
  // the usual case: plenty of forest a few km off
  const h = hills(13, { mist: 0.1, wet: 0 });
  h.life._nextFire = 1e9;
  seedRandom(h.ctx, 11);
  const many = fires(h, 60);
  for (let i = 2; i < many.length; i++) assert.ok(many[i] !== many[i - 1] && many[i] !== many[i - 2], 'not where either of the last two burned: fire ' + i);
  const places = new Set(many);
  assert.ok(places.size >= 6, 'all over the slopes: ' + places.size + ' places in 60 fires');
  for (const p of places) assert.ok(kmOf(h, p) > 2.5 && kmOf(h, p) < 9, 'each a few km off: ' + kmOf(h, p).toFixed(1));
  const counts = [...places].map((p) => many.filter((q) => q === p).length);
  assert.ok(Math.max(...counts) <= 20, 'none of them every other time: ' + counts);
  // the case that always gave the same place: no forest 3 to 8 km off at all
  const far = hills(13, { mist: 0.1, wet: 0 });
  far.life._nextFire = 1e9;
  seedRandom(far.ctx, 5);
  const at = (azDeg, km) => ({ x: Math.sin((azDeg * Math.PI) / 180) * km, y: far.view.camY - 0.4, z: Math.cos((azDeg * Math.PI) / 180) * km });
  far.life.setForestSources([at(-40, 1.2), at(-10, 1.6), at(20, 2.2), at(50, 11), at(-55, 13), at(35, 16), at(0, 19)]);
  const sparse = fires(far, 20);
  assert.ok(new Set(sparse).size >= 3, 'not one fixed place: ' + new Set(sparse).size);
  for (let i = 1; i < sparse.length; i++) assert.ok(sparse[i] !== sparse[i - 1], 'never twice running in the same place');
  const nearest4 = far.life.forestSources.slice().sort((a, b) => Math.abs(Math.log(kmOf(far, a) / 5)) - Math.abs(Math.log(kmOf(far, b) / 5))).slice(0, 4);
  assert.ok(sparse.every((p) => nearest4.includes(p)), 'and only the four nearest a good distance');
  // two places only: it takes turns, and one place alone still burns
  const two = hills(13, { mist: 0.1, wet: 0 });
  two.life._nextFire = 1e9;
  two.life.setForestSources([two.life.forestSources[5], two.life.forestSources[6]]);
  const turns = fires(two, 6);
  for (let i = 1; i < turns.length; i++) assert.ok(turns[i] !== turns[i - 1], 'two places take turns');
  const lone = hills(13, { mist: 0.1, wet: 0 });
  lone.life._nextFire = 1e9;
  lone.life.setForestSources([lone.life.forestSources[5]]);
  assert.equal(new Set(fires(lone, 3)).size, 1, 'one place alone still burns');
  // a fire lit by the clock is chosen the same way as one called up
  const life = readSrc('engine/life.js');
  assert.ok(life.includes('if (kind === SMOKE.fire) this._recentFires = [src, ...this._recentFires].slice(0, 2);'));
});

test('mist, smoke and a fire put up from the debug panel stay in dry air for their time, then go', () => {
  const h = hills(13, { mist: 0.1, wet: 0 });
  h.life._nextFire = 1e9;
  h.life.summon('mist');
  h.life.summon('smoke');
  for (const s of h.life.smoke) s.age = 0;
  const kinds = h.kinds();
  assert.ok((kinds[1] || 0) >= 3 && (kinds[0] || 0) >= 1, 'put up: ' + JSON.stringify(kinds));
  h.run(60);
  const still = h.kinds();
  assert.equal(still[1] || 0, kinds[1], 'the mist is not taken away by the dry air');
  assert.ok((still[0] || 0) >= kinds[0], 'nor the smoke by the hour');
  h.life._write(h.state);
  assert.ok(h.life.plumeCount >= 3, 'and the mist is drawn');
  h.run(800);
  assert.equal(h.kinds()[1] || 0, 0, 'gone at the end of its time');
});

test('mist, smoke and fire all go when life is turned off', () => {
  const h = hills(8, { mist: 0.9, wet: 0.6 });
  h.life.summon('mist');
  h.life.summon('fire');
  assert.ok((h.kinds()[1] || 0) > 0 && (h.kinds()[2] || 0) === 1, 'summoned for tests');
  h.life.enabled = false;
  h.run(400);
  assert.equal(h.life.smoke.length, 0);
});

test('the rock at the left has its own switch: off, the land is baked again without it, and the tree, flags and goats go with it', () => {
  // the address, Lively, the app's state.js and settings.ini
  assert.equal(load(['config.js']).LE.config.render.rock, true, 'on to start with');
  assert.equal(load(['config.js'], { search: '?rock=0' }).LE.config.render.rock, false, 'off from the address');
  const read = (f) => readFileSync(new URL(f, new URL('../', import.meta.url)), 'utf8');
  const lively = JSON.parse(read('LivelyProperties.json'));
  assert.equal(lively.rock && lively.rock.type, 'checkbox');
  assert.equal(lively.rock.value, true);
  assert.ok(read('src/main.js').includes("case 'rock':"), 'main.js handles rock');
  const cs = read('host/LivingEarthHost.cs');
  for (const s of ['"rock="', 'TryGetValue("rock"', '"&rock=0"', '", rock: "', 'Check("Rock (left hill)"']) assert.ok(cs.includes(s), 'the app: ' + s);
  const a = load(['config.js', 'services/host.js'], { search: '?host=1' });
  a.ctx.document.createElement = () => ({ remove() {} });
  a.ctx.document.head = { appendChild: (x) => x.onload() };
  const calls = [];
  a.ctx.livelyPropertyListener = (name, v) => calls.push([name, v]);
  a.ctx.leHostState('live', { quality: 'auto', rock: true });
  a.tick();
  assert.deepEqual(calls, [], 'no change, nothing passed on');
  a.ctx.leHostState('live', { quality: 'auto', rock: false });
  a.tick();
  assert.deepEqual(calls, [['rock', false]]);

  // the renderer: a new bake, no rock in it, no grass to blow, no ledge for the goats
  const { LE } = load(RENDER_FILES);
  const cfg = LE.config;
  const r = new LE.Renderer({}, cfg);
  const key = r.sceneKey();
  assert.equal(r.rockOn(), true);
  cfg.render.rock = false;
  assert.equal(r.rockOn(), false);
  assert.notEqual(r.sceneKey(), key, 'turning it off bakes the land again');
  cfg.render.rock = true;
  assert.equal(r.sceneKey(), key, 'and on again, as it was');
  cfg.render.rock = false;
  const told = [];
  r.life = { setLedge: (l) => told.push(l) };
  r.ledge = { old: true };
  r._findLedge();
  assert.equal(r.ledge, null, 'no ledge map');
  assert.deepEqual(told, [null], 'the goats are told there is nowhere to graze');
  r._grassWind = [0, 0, 0, 1];
  assert.equal(r.grassMoving(), false, 'no grass to draw between scenes');
  cfg.render.rock = true;
  assert.equal(r.grassMoving(), true, 'with the rock, its grass blows');

  // the tree stands on it: off with the rock, whatever the tree switch says
  const f = newForeground();
  assert.equal(f.fg.enabled, true);
  f.fg.r.cfg.render.rock = false;
  assert.equal(f.fg.enabled, false, 'the tree goes with the rock');
  assert.equal(f.fg.perchCount(), 0, 'nowhere for the falcon to sit');
  f.fg.r.cfg.render.rock = true;
  f.fg.r.cfg.render.tree = false;
  assert.equal(f.fg.enabled, false, 'the tree alone can still be turned off');

  // the shaders: one uniform takes the rock out of the bake, the shadows and the tree's light
  const ledge = read('src/engine/shaders/ledge.js');
  assert.ok(/float ledgeMarch\(vec3 rd\) \{\s*if \(uNoRock > 0\.5\) return -1\.0;/.test(ledge), 'not marched');
  assert.ok(/float ledgeHeightKm\(vec3 pKm\) \{\s*if \(uNoRock > 0\.5\) return -1e3;/.test(ledge), 'casts no shadow');
  const rs = read('src/engine/renderer.js');
  assert.equal(rs.split("p.set('uNoRock', this.rockOn() ? 0 : 1);").length - 1, 2, 'set for the bake and the shadows');
  assert.ok(read('src/engine/foreground.js').includes("p.set('uNoRock', R.rockOn() ? 0 : 1);"), 'and for the light on the tree');
});

test('everything in the scene can be turned off, from the address, the app and Lively, and the scene follows', () => {
  const on = load(['config.js']).LE.config;
  for (const k of ['mist', 'banners', 'smoke', 'fires', 'lights', 'shootingStars', 'planes', 'rainbow', 'road', 'birds', 'leaves']) assert.equal(on[k], true, k + ' on to start with');
  assert.equal(on.render.tree, true);
  assert.equal(on.ui.showPanel, true);
  const off = load(['config.js'], { search: '?mist=0&banners=0&smoke=0&fires=0&lights=0&stars=0&planes=0&rainbow=0&tree=0&panel=0' }).LE.config;
  for (const k of ['mist', 'banners', 'smoke', 'fires', 'lights', 'shootingStars', 'planes', 'rainbow']) assert.equal(off[k], false, k + ' off from the address');
  assert.equal(off.render.tree, false);
  assert.equal(off.ui.showPanel, false);

  // from the app: each switch passed on once, on a change, under Lively's name for it
  const a = load(['config.js', 'services/host.js'], { search: '?host=1' });
  a.ctx.document.createElement = () => ({ remove() {} });
  a.ctx.document.head = { appendChild: (x) => x.onload() };
  const calls = [];
  a.ctx.livelyPropertyListener = (name, v) => calls.push([name, v]);
  const all = {
    quality: 'auto', road: true, traffic: 'normal', birds: true, leaves: true, tree: true, mist: true, banners: true, smoke: true, fires: true,
    lights: true, stars: true, planes: true, rainbow: true, flags: true, animals: true, paragliders: true, panel: true, corner: 'right-bottom', panelSize: 'medium',
  };
  a.ctx.leHostState('live', all);
  a.tick();
  assert.deepEqual(calls, []);
  a.ctx.leHostState('live', { ...all, tree: false, mist: false, banners: false, smoke: false, fires: false, lights: false, stars: false, planes: false, rainbow: false, flags: false, animals: false, paragliders: false, panel: false });
  a.tick();
  const names = calls.map((c) => c[0]).sort();
  assert.deepEqual(names, ['animals', 'banners', 'fires', 'flags', 'lights', 'mist', 'paragliders', 'planes', 'rainbow', 'showPanel', 'smoke', 'stars', 'tree']);
  assert.ok(calls.every((c) => c[1] === false));

  // Lively offers each one, on to start with, and the page knows each name
  const read = (f) => readFileSync(new URL(f, new URL('../', import.meta.url)), 'utf8');
  const lively = JSON.parse(read('LivelyProperties.json'));
  const main = read('src/main.js');
  for (const k of ['tree', 'mist', 'banners', 'smoke', 'fires', 'lights', 'stars', 'planes', 'rainbow', 'flags', 'animals', 'paragliders', 'birds', 'leaves', 'road', 'showPanel']) {
    assert.equal(lively[k] && lively[k].type, 'checkbox', 'Lively has ' + k);
    assert.equal(lively[k].value, true, k + ' on in Lively');
    assert.ok(main.includes(`case '${k}':`), 'main.js handles ' + k);
  }
  // the app keeps each one, and passes it to the page at start and while running
  const cs = read('host/LivingEarthHost.cs');
  for (const k of ['tree', 'mist', 'banners', 'smoke', 'fires', 'lights', 'stars', 'planes', 'rainbow', 'flags', 'animals', 'paragliders', 'panel']) {
    assert.ok(cs.includes(`"${k}="`), 'saved: ' + k);
    assert.ok(cs.includes(`TryGetValue("${k}"`), 'read back: ' + k);
    assert.ok(cs.includes(`"&${k}=0"`), 'in the address: ' + k);
    assert.ok(cs.includes(`", ${k}: "`), 'in state.js: ' + k);
  }
  assert.ok(read('src/engine/renderer.js').includes('this.cfg.lights === false ? 0'), 'village lights off');

  // life follows: nothing of a kind that is off, not even from the test panel
  const h = hills(8, { mist: 0.9, wet: 0.6 });
  h.life.mist = false;
  h.life.villageSmoke = false;
  h.life.fires = false;
  h.life.shootingStars = false;
  for (const k of ['mist', 'smoke', 'fire', 'meteor', 'satellite']) h.life.summon(k);
  assert.equal(h.life.smoke.length, 0, 'nothing put up');
  assert.equal(h.life.meteors.length + h.life.sats.length, 0, 'no meteor or satellite');
  h.life._nextFire = 1;
  h.run(300);
  assert.equal(h.life.smoke.length, 0, 'nothing rises of itself');
  // turning one off while it is up: it dissolves
  h.life.mist = true;
  h.life.summon('mist');
  assert.ok(h.life.smoke.length > 0);
  h.life.mist = false;
  h.run(200);
  assert.equal(h.life.smoke.length, 0, 'what was up has dissolved');
  h.life._write(h.state);
  assert.equal(h.life.plumeCount, 0);
});

test('how much traffic: light, normal or busy, from the address and from the app, and the road holds that much', () => {
  assert.equal(load(['config.js']).LE.config.traffic, 'normal');
  for (const t of ['light', 'normal', 'busy']) assert.equal(load(['config.js'], { search: `?traffic=${t}` }).LE.config.traffic, t);
  assert.equal(load(['config.js'], { search: '?traffic=jam' }).LE.config.traffic, 'normal', 'an unknown amount is ignored');
  // how many the road wants at midday, for each
  const { life, state, view } = testLife(12);
  const n = {};
  for (const t of ['light', 'normal', 'busy']) {
    life.traffic = t;
    n[t] = life._trafficWanted(state);
  }
  assert.ok(n.light < n.normal * 0.6 && n.light >= 3, 'light: ' + JSON.stringify(n));
  assert.ok(n.busy > n.normal * 1.5, 'busy: ' + JSON.stringify(n));
  // a busy road fills up, and nothing drives through anything on it
  life.traffic = 'busy';
  const lanes = (c) => (c.side < 0.7 ? 1 : 0) | (c.side > 0.3 ? 2 : 0);
  let most = 0;
  for (let k = 0; k < 1500; k++) {
    life.update(0.5, state, view);
    most = Math.max(most, life.vehicles.length);
    const vs = life.vehicles;
    for (let a = 0; a < vs.length; a++)
      for (let b = a + 1; b < vs.length; b++) {
        const A = vs[a];
        const B = vs[b];
        const la = lanes(A);
        const lb = A.dir === B.dir ? lanes(B) : ((lanes(B) & 1) << 1) | ((lanes(B) & 2) >> 1);
        if (!(la & lb)) continue;
        assert.ok((A.len + B.len) / 2 - Math.abs(A.s - B.s) < 0.0005, `busy road: ${A.kind} and ${B.kind} overlap at step ${k}`);
      }
  }
  assert.ok(most > n.normal, 'more on the road than a normal day: ' + most);
  // from the app: once, on a change
  const a = load(['config.js', 'services/host.js'], { search: '?host=1' });
  a.ctx.document.createElement = () => ({ remove() {} });
  a.ctx.document.head = { appendChild: (x) => x.onload() };
  const calls = [];
  a.ctx.livelyPropertyListener = (name, v) => {
    calls.push([name, v]);
    if (name === 'traffic') a.LE.config.traffic = ['light', 'normal', 'busy'][v];
  };
  const all = { quality: 'auto', road: true, traffic: 'normal', birds: true, leaves: true, corner: 'right-bottom', panelSize: 'medium' };
  a.ctx.leHostState('live', all);
  a.tick();
  assert.deepEqual(calls, []);
  a.ctx.leHostState('live', { ...all, traffic: 'busy' });
  a.tick();
  a.tick();
  assert.deepEqual(calls, [['traffic', 2]]);
  // the same order in the app, the page and Lively
  const read = (f) => readFileSync(new URL(f, new URL('../', import.meta.url)), 'utf8');
  const words = (text, re) => text.match(re)[1].match(/[a-z]+/g);
  const app = words(read('host/LivingEarthHost.cs'), /Traffics = \{([^}]*)\}/);
  assert.deepEqual(app, ['light', 'normal', 'busy']);
  assert.deepEqual(words(read('src/main.js'), /TRAFFIC = \[([^\]]*)\]/), app, 'main.js');
  assert.deepEqual(words(read('src/services/host.js'), /TRAFFIC = \[([^\]]*)\]/), app, 'host.js');
  const lively = JSON.parse(read('LivelyProperties.json')).traffic;
  assert.deepEqual(lively.items.map((x) => x.toLowerCase()), app, 'Lively');
  assert.equal(lively.value, 1, 'Lively starts on normal');
});

test('the panel comes in three sizes: from the address, from the app, and grown from its own corner', () => {
  assert.equal(load(['config.js']).LE.config.ui.panelSize, 'medium', 'medium unless asked');
  for (const z of ['small', 'medium', 'large']) assert.equal(load(['config.js'], { search: `?panelsize=${z}` }).LE.config.ui.panelSize, z);
  assert.equal(load(['config.js'], { search: '?panelsize=huge' }).LE.config.ui.panelSize, 'medium', 'an unknown size is ignored');
  // the class the panel gets
  const h = load(['config.js', 'ui/overlay.js'], { search: '?panelsize=large&corner=left-top' });
  const root = { style: {}, className: '', querySelectorAll: () => [] };
  new h.LE.Overlay(root, h.LE.config);
  assert.equal(root.className, 'panel pos-left-top size-large');
  // from the app: once, on a change
  const a = load(['config.js', 'services/host.js'], { search: '?host=1' });
  a.ctx.document.createElement = () => ({ remove() {} });
  a.ctx.document.head = { appendChild: (x) => x.onload() };
  const calls = [];
  a.ctx.livelyPropertyListener = (name, v) => {
    calls.push([name, v]);
    if (name === 'panelSize') a.LE.config.ui.panelSize = ['small', 'medium', 'large'][v];
  };
  const all = { quality: 'auto', road: true, birds: true, leaves: true, corner: 'right-bottom', panelSize: 'medium' };
  a.ctx.leHostState('live', all);
  a.tick();
  assert.deepEqual(calls, []);
  a.ctx.leHostState('live', { ...all, panelSize: 'small' });
  a.tick();
  a.tick();
  assert.deepEqual(calls, [['panelSize', 0]]);
  a.ctx.leHostState('live', { ...all, panelSize: 'giant' });
  a.tick();
  assert.equal(calls.length, 1, 'an unknown size changes nothing');
  // the same order everywhere, and each corner scales towards itself so the panel never runs off the screen
  const read = (f) => readFileSync(new URL(f, new URL('../', import.meta.url)), 'utf8');
  const words = (text, re) => text.match(re)[1].match(/[a-z]+/g);
  const app = words(read('host/LivingEarthHost.cs'), /PanelSizes = \{([^}]*)\}/);
  assert.deepEqual(app, ['small', 'medium', 'large']);
  assert.deepEqual(words(read('src/main.js'), /PANEL_SIZE = \[([^\]]*)\]/), app, 'main.js');
  assert.deepEqual(words(read('src/services/host.js'), /PANEL_SIZE = \[([^\]]*)\]/), app, 'host.js');
  const lively = JSON.parse(read('LivelyProperties.json')).panelSize;
  assert.deepEqual(lively.items.map((x) => x.toLowerCase()), app, 'Lively');
  assert.equal(lively.value, 1, 'Lively starts on medium');
  const css = read('src/styles/main.css');
  for (const c of ['right-bottom', 'right-top', 'left-bottom', 'left-top']) {
    const rule = css.match(new RegExp(`\\.pos-${c} \\{([^}]*)\\}`))[1];
    assert.ok(rule.includes(`transform-origin: ${c.replace('-', ' ')};`), c);
  }
  assert.match(css, /\.size-small \{\s*transform: scale\(0\.\d+\);/);
  assert.match(css, /\.size-large \{\s*transform: scale\(1\.\d+\);/);
});

test('the app finds the desktop\'s wallpaper layer again each time, since Explorer can replace it after the start', () => {
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  const method = (signature) => {
    const at = host.indexOf(signature);
    assert.ok(at >= 0, signature);
    return host.slice(at, host.indexOf('\n        private ', at + signature.length));
  };
  // At sign-in on 2026-11-08 a new WorkerW came in front of the wallpaper and stayed there: the check compared
  // the order against the handle found at the start, which no longer existed
  assert.ok(method('private void Place(').includes('FindLayers()'), 'looks the layers up again');
  const order = method('private bool IsAboveWorkerW(');
  assert.ok(order.includes('ClassOf(w) == "WorkerW"'), 'any wallpaper layer counts');
  assert.ok(!order.includes('w == workerW'), 'not only the one seen first');
});

// ---- life on the road: overtaking, stops, beams, brake lights and the light thrown ahead -----------------------------
/** A quiet road with only the vehicles a test puts on it. */
function quietRoad(hour) {
  const h = testLife(hour);
  h.life._view = h.view;
  h.life.state = h.state;
  h.life._trafficSeeded = true;
  h.life._nextVehicle = 1e9;
  h.life._nextConvoy = 1e9;
  h.life._nextAmbulance = 1e9;
  h.life.birds = false; // only the road
  h.put = (kind, dir, i, over = {}) => {
    const c = Object.assign(h.life._newVehicle(kind, dir, i * h.road.step), over);
    h.life.vehicles.push(c);
    return c;
  };
  h.run = (seconds, each) => {
    for (let t = 0; t < seconds; t += 0.25) {
      h.life.update(0.25, h.state, h.view);
      if (each) each(t);
    }
  };
  return h;
}
const STRAIGHT = 740; // the start of a 0.9 km straight on the test road

test('a faster vehicle overtakes a slow bus on a straight when nothing is coming, indicating out and back in', () => {
  const h = quietRoad(12);
  const bus = h.put('bus', 1, STRAIGHT + 4, { cruise: 0.005, stopIn: Infinity });
  const bike = h.put('motorcycle', 1, STRAIGHT, { cool: 0, v: 0.005 });
  const seen = { right: false, out: false, left: false };
  h.run(60, () => {
    if (bike.blink === 2) seen.right = true;
    if (bike.side > 0.9) seen.out = true;
    if (seen.out && bike.blink === 1) seen.left = true;
    // never through the bus while both are in the same lane
    if (bike.side < 0.5) assert.ok(Math.abs(bike.s - bus.s) >= (bike.len + bus.len) / 2 - 1e-4, 'no collision');
  });
  assert.ok(seen.right, 'indicated right before pulling out');
  assert.ok(seen.out, 'went out into the other lane');
  assert.ok(seen.left, 'indicated left to come back in');
  assert.ok(bike.s > bus.s + (bike.len + bus.len) / 2, 'is now in front of the bus');
  assert.ok(bike.side < 0.05 && !bike.pass, 'and back in its own lane');
});

// each kind as it comes, without the spread every driver gets
const AS_BUILT = {
  bus: { cruise: 0.0078, bend: 0.78, accel: 0.6e-3, stopIn: Infinity },
  jeep: { cruise: 0.011, bend: 1.0, accel: 1.2e-3 },
  motorcycle: { cruise: 0.0145, bend: 1.22, accel: 2.0e-3 },
  lorry: { cruise: 0.0072, bend: 0.74, accel: 0.5e-3 },
};
/** Seconds until the last of `kinds` (a line, front first, 40 m apart, all at their pace) is past all the others, or -1. */
function secondsToPass(kinds, at, dir, limit, each) {
  const h = quietRoad(12);
  const start = dir > 0 ? at : h.road.n - 1 - at;
  const line = kinds.map((k, j) => {
    const c = h.put(k, dir, start - dir * 5 * j, AS_BUILT[k]); // the default wait before it thinks of overtaking
    c.v = Math.min(c.cruise, h.road.limit[start - dir * 5 * j] * c.bend);
    return c;
  });
  const last = line[line.length - 1];
  for (let t = 0; t < limit; t += 0.25) {
    h.life.update(0.25, h.state, h.view);
    if (each) each(h, line);
    if (line.slice(0, -1).every((o) => (last.s - o.s) * dir > (last.len + o.len) / 2)) return t;
  }
  return -1;
}

test('on an empty road a faster vehicle caught behind a slower one gets past it soon, every time and anywhere', () => {
  // the places: the far end of the road, the long straight, a winding stretch near the start; both ways
  for (const kinds of [['jeep', 'motorcycle'], ['bus', 'jeep'], ['bus', 'motorcycle']]) {
    for (const at of [150, STRAIGHT, 1250]) {
      for (const dir of [1, -1]) {
        const t = secondsToPass(kinds, at, dir, 120);
        assert.ok(t >= 0 && t < 100, `${kinds[1]} behind a ${kinds[0]} at ${at}, going ${dir}: past in ${t} s`);
      }
    }
  }
});

test('a motorcycle behind a bus with a jeep close behind it gets past both in one go', () => {
  for (const at of [150, STRAIGHT]) {
    for (const dir of [1, -1]) {
      let outs = 0;
      let wasOut = false;
      const t = secondsToPass(['bus', 'jeep', 'motorcycle'], at, dir, 120, (h, line) => {
        const bike = line[2];
        const out = bike.side > 0.5;
        if (out && !wasOut) outs++;
        wasOut = out;
      });
      assert.ok(t >= 0 && t < 100, `past both at ${at}, going ${dir}: ${t} s`);
      assert.equal(outs, 1, 'out once, not in between them');
    }
  }
});

test('overtaking never ends in a bus standing at a stop just beyond the one it passes', () => {
  // a slow jeep, and the bus far enough on that it passes the jeep alone, then near enough that it can't stop for it
  // (without the room to slow down in, the motorcycle ran into the bus in each of these)
  for (const [jv, gap] of [[0.004, 12], [0.006, 14], [0.008, 18], [0.007, 6]]) {
    const h = quietRoad(12);
    const jeep = h.put('jeep', 1, STRAIGHT + 5, { ...AS_BUILT.jeep, cruise: jv, v: jv, cool: 1e9 });
    const bus = h.put('bus', 1, STRAIGHT + 5 + gap, { ...AS_BUILT.bus, v: 0, side: -0.5, sideTarget: -0.5, stopFor: 1e9, blink: 3, blinkFor: 99 });
    const bike = h.put('motorcycle', 1, STRAIGHT, { ...AS_BUILT.motorcycle, v: jv, cool: 0 });
    h.run(90, () => {
      for (const [a, b] of [[bike, bus], [bike, jeep], [jeep, bus]]) {
        if (a.side < 0.7 && b.side < 0.7) assert.ok(Math.abs(a.s - b.s) >= (a.len + b.len) / 2 - 5e-4, `${a.kind} into the ${b.kind} (bus ${gap * 8} m on)`);
      }
    });
    assert.ok(bike.s > bus.s + (bike.len + bus.len) / 2 && bike.side < 0.05, `past the jeep and the bus, and back in (bus ${gap * 8} m on)`);
  }
});

test('nobody overtakes towards something coming the other way', () => {
  const h = quietRoad(12);
  h.put('bus', 1, STRAIGHT + 4, { cruise: 0.005, stopIn: Infinity });
  const bike = h.put('motorcycle', 1, STRAIGHT, { cool: 0, v: 0.005 });
  const jeep = h.put('jeep', -1, STRAIGHT + 40);
  h.run(30, () => {
    if ((jeep.s - bike.s) * bike.dir > 0) assert.ok(bike.side < 0.5, 'stays in its lane while the jeep is ahead');
  });
});

test('a bus stops with its hazard lights on, then indicates right and pulls out', () => {
  const h = quietRoad(12);
  const bus = h.put('bus', 1, STRAIGHT, { stopIn: 0.001 });
  let stopped = false;
  let hazards = false;
  let indicated = false;
  h.run(80, () => {
    if (bus.v < 0.0003 && bus.stopFor > 0) stopped = true;
    if (stopped && bus.blink === 3) hazards = true;
    if (hazards && bus.blink === 2) indicated = true;
  });
  assert.ok(stopped && hazards && indicated, `stopped ${stopped}, hazards ${hazards}, indicated ${indicated}`);
  assert.ok(bus.v > 0.004 && Math.abs(bus.side) < 0.05, 'and is on its way again in its lane');
});

test('a busy day on the road: nothing ever drives through anything, overtaking and stops happen, and nobody is stuck', () => {
  const { life, state, view } = testLife(12);
  let passes = 0;
  let stops = 0;
  // seconds of driving, and of those caught behind a clearly slower one with nothing coming the other way for a km
  let driving = 0;
  let stuck = 0;
  // lanes a vehicle takes up: its own, the other, or both while it moves across
  const lanes = (c) => (c.side < 0.7 ? 1 : 0) | (c.side > 0.3 ? 2 : 0);
  for (let k = 0; k < 4000; k++) {
    life.update(0.5, state, view);
    for (const c of life.vehicles) {
      if (c.pass && c.pass.phase === 1 && c.side > 0.9 && !c.counted) {
        c.counted = true;
        passes++;
      }
      if (c.stopFor > 0 && !c.stopCounted) {
        c.stopCounted = true;
        stops++;
      }
      if (c.side > 0.05 || c.stopFor > 0 || c.stopping) continue;
      driving += 0.5;
      let ahead = null;
      let gap = 1e9;
      let coming = 1e9;
      for (const o of life.vehicles) {
        const g = (o.s - c.s) * c.dir - (o.len + c.len) / 2;
        if (o === c || g <= 0) continue;
        if (o.dir !== c.dir) coming = Math.min(coming, g);
        else if (o.side < 0.7 && g < gap) [ahead, gap] = [o, g];
      }
      if (ahead && gap < 0.06 && ahead.cruise < c.cruise * 0.9 && c.v < c.cruise * 0.9 && coming > 1) stuck += 0.5;
    }
    const vs = life.vehicles;
    for (let a = 0; a < vs.length; a++) {
      for (let b = a + 1; b < vs.length; b++) {
        const A = vs[a];
        const B = vs[b];
        // the other lane for one direction is the own lane for the other
        const la = lanes(A);
        const lb = A.dir === B.dir ? lanes(B) : ((lanes(B) & 1) << 1) | ((lanes(B) & 2) >> 1);
        if (!(la & lb)) continue;
        const overlap = (A.len + B.len) / 2 - Math.abs(A.s - B.s);
        assert.ok(overlap < 0.0005, `${A.kind} and ${B.kind} overlap by ${(overlap * 1000).toFixed(1)} m at step ${k}`);
      }
    }
  }
  assert.ok(passes > 0, 'someone overtook: ' + passes);
  assert.ok(stops > 0, 'a bus stopped: ' + stops);
  // it was near a fifth of all driving when they waited for a long straight at full passing speed
  assert.ok(stuck < driving * 0.05, `stuck behind a slower one on an empty road: ${((100 * stuck) / driving).toFixed(1)}% of driving`);
});

test('at night beams are dipped for oncoming traffic and go back up on an empty road', () => {
  const h = quietRoad(22);
  const a = h.put('jeep', 1, STRAIGHT);
  const b = h.put('jeep', -1, STRAIGHT + 20); // 0.16 km away, coming towards it
  h.run(1);
  assert.ok(a.beam < 0.05 && b.beam < 0.05, 'both dipped');
  h.run(30); // past each other and well apart
  assert.ok((b.s - a.s) * a.dir < -0.3, 'they have passed');
  assert.ok(a.beam > 0.95 && b.beam > 0.95, 'main beam again');
});

test('before a blind hairpin at night the main beam flashes twice', () => {
  const h = quietRoad(22);
  const { road } = h;
  // a sharp bend on the straight, as tight as a hairpin
  for (let i = STRAIGHT + 30; i < STRAIGHT + 37; i++) road.limit[i] = 0.0035;
  assert.ok(road.limit[STRAIGHT + 12] > 0.0075, 'with faster road before it');
  const c = h.put('jeep', 1, STRAIGHT + 12, { v: road.limit[STRAIGHT + 12] });
  let flashes = 0;
  let was = false;
  h.run(12, () => {
    h.life._write(h.state);
    const v = sprites(h.life).find((x) => x.type === 6);
    const on = c.flash > 0.85 || (c.flash > 0.25 && c.flash < 0.6);
    if (on && !was) flashes++;
    was = on;
    if (on && v) assert.equal(v.f[17], 1, 'the picture gets the main beam while it flashes');
  });
  assert.equal(flashes, 2);
});

test('brake lights come on when slowing, by day as well, and tail lights glow at night', () => {
  const day = quietRoad(12);
  const c = day.put('jeep', 1, STRAIGHT, { v: 0.0115 });
  day.put('bus', 1, STRAIGHT + 3, { cruise: 0.003, v: 0.003, stopIn: Infinity });
  day.run(1.5);
  assert.ok(c.brake > 0.9, 'braking behind the slow bus: ' + c.brake);
  // by day the brake light is a small red point, well below the night's
  day.life.count = 0;
  day.life._pushVehicle(c, 0);
  const dayV = sprites(day.life).find((x) => x.type === 6);
  if (dayV) assert.ok(dayV.f[16] <= 0.31, 'dim by day: ' + dayV.f[16]);
  // cruising along an empty road the brake lights stay off: no flicker from small changes of speed
  const calm = quietRoad(12);
  const e = calm.put('jeep', 1, STRAIGHT);
  let most = 0;
  calm.run(4);
  calm.run(30, () => (most = Math.max(most, e.brake)));
  assert.ok(most < 0.05, 'no brake lights while cruising: ' + most);
  const night = quietRoad(22);
  const d = night.put('jeep', 1, STRAIGHT);
  night.run(0.5);
  assert.ok(d.brake < 0.1, 'cruising');
  // seen from behind: the level that goes to the picture
  const R = night.LE.Road;
  const lights = night.life._lightsLevel(night.state);
  near(R.taillight(-1) * Math.max(lights * 0.5, d.brake * (0.3 + 0.7 * lights)), 0.5, 0.05, 'tail lights at night');
  // and what goes to the picture: on with the headlights, brighter and wider when it brakes
  const look = (dir, i, brake) => {
    night.life.count = 0;
    night.life._pushVehicle(Object.assign(night.life._newVehicle('jeep', dir, i * night.road.step), { brake }), lights);
    return sprites(night.life).find((x) => x.type === 6);
  };
  // somewhere it drives straight away from the viewer: tail lights in full, no headlights
  let spot = null;
  for (const dir of [1, -1])
    for (let i = 5; i < night.road.n - 5 && !spot; i++) {
      const v = look(dir, i, 0);
      if (v && v.f[14] === 0 && v.f[16] > 0.49) spot = [dir, i];
    }
  assert.ok(spot, 'somewhere on the road a vehicle drives away from the viewer');
  const cruising = look(spot[0], spot[1], 0);
  const braking = look(spot[0], spot[1], 1);
  near(cruising.f[16], 0.5, 0.02, 'on with the headlights');
  assert.equal(cruising.f[19], 0, 'not braking');
  assert.ok(braking.f[16] > cruising.f[16] * 1.8, 'brighter when braking: ' + braking.f[16] + ' against ' + cruising.f[16]);
  near(braking.f[19], 1, 0.02, 'and the picture is told it brakes, for the wider glow');
});

test('the weather previews: drizzle, mist, haze and dust besides the rest, in the test panel and in Lively, each as it looks', () => {
  const { LE, targets } = airport();
  const P = LE.weatherPresets;
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  const list = JSON.parse(main.match(/const WEATHER = (\[[^\]]*\]);/)[1].replace(/'/g, '"'));
  const panel = readFileSync(new URL('ui/debugpanel.js', SRC), 'utf8');
  const lively = JSON.parse(readRepo('LivelyProperties.json')).weatherMode.items;
  assert.equal(lively.length, list.length, 'Lively names each preview');
  for (const k of Object.keys(P)) {
    assert.ok(list.includes(k), k + ' in Lively');
    assert.ok(panel.includes(`'${k}']`), k + ' in the test panel');
  }
  const clear = targets(P.clear);
  const cam = LE.config.render.cameraAltitude;
  const drizzle = targets(P.drizzle);
  assert.ok(drizzle.rain > 0.1 && drizzle.rain < 0.3 && drizzle.snow === 0 && drizzle.overcast > 0.7, 'drizzle: fine rain under grey cloud');
  const mist = targets(P.mist);
  assert.ok(mist.mist > 0.8 && mist.fogTop < cam - 0.2 && mist.overcast < 0.2, 'mist: in the valleys, under an open sky');
  const haze = targets(P.haze);
  assert.ok(haze.fog === 0 && haze.haze > clear.haze + 1 && haze.smog > 0.5, 'haze: thick air, no fog');
  const sea = targets(P.fog);
  assert.ok(sea.fog >= 0.85 && sea.fogTop < cam - 0.2 && sea.overcast < 0.3, 'fog: a sea of fog below an open sky');
  const thick = targets(P.thickfog);
  assert.ok(thick.fogTop > cam + 1 && thick.overcast > 0.85, 'thick fog: the viewpoint in it, the sky grey');
  const dust = targets(P.dust);
  assert.ok(dust.fog === 0 && dust.haze > clear.haze + 1.5 && dust.smog > 0.6 && dust.windSpeed >= 30, `dust: brown thick air in a strong wind: ${JSON.stringify({ fog: dust.fog, haze: dust.haze, clear: clear.haze, smog: dust.smog, wind: dust.windSpeed })}`);
});

test('in thick fog vehicles drive with dipped headlights, front fog lamps and a bright rear fog lamp, by day as well', () => {
  // 2026-12-13, Uttara in fog at 100 m (the user: "in this thick fog vehicles run fog light or headlights")
  const h = quietRoad(12);
  h.state.weather.fog = 0.9;
  const lights = h.life._lightsLevel(h.state);
  assert.ok(lights >= 0.75, 'headlights on at noon in fog: ' + lights);
  const a = h.put('jeep', 1, STRAIGHT);
  h.run(3);
  assert.ok(a.beam < 0.05, 'dipped on an empty road in fog: ' + a.beam);
  // seen from behind: the rear fog lamp, near a brake light's brightness
  const R = h.LE.Road;
  let spot = null;
  for (const dir of [1, -1])
    for (let i = 5; i < h.road.n - 5 && !spot; i++) {
      h.life.count = 0;
      h.life._pushVehicle(Object.assign(h.life._newVehicle('jeep', dir, i * h.road.step), { brake: 0 }), lights);
      const v = sprites(h.life).find((x) => x.type === 6);
      if (v && v.f[14] === 0 && R.taillight(-1) > 0.9 && v.f[16] > 0.75) spot = v;
    }
  assert.ok(spot, 'somewhere a vehicle drives away with its rear fog lamp bright');
  // and the front fog lamps: a warm pool of light on the road just ahead, not for a motorcycle
  const pools = (kind) => {
    h.life.count = 0;
    h.life._pushVehicle(h.life._newVehicle(kind, 1, STRAIGHT * h.road.step), lights);
    return sprites(h.life).filter((x) => x.type === 7 && x.f[15] === -2 && x.f[17] === 1.0 && Math.abs(x.f[18] - 0.86) < 1e-6);
  };
  assert.equal(pools('bus').length, 1, 'a bus has them');
  assert.equal(pools('motorcycle').length, 0, 'a motorcycle has none');
  // no fog lamps in clear air, and at night on an empty road the main beam comes up again
  const clear = quietRoad(22);
  const b = clear.put('jeep', 1, STRAIGHT);
  clear.run(3);
  assert.ok(b.beam > 0.95, 'main beam at night in clear air');
  assert.equal(clear.life._fogLamps(clear.state), 0);
});

test('at night each vehicle lights the road ahead: further on main beam, and a motorcycle much less than a bus', () => {
  const h = quietRoad(22);
  const beamOf = (kind, beam) => {
    h.life.count = 0;
    h.life._pushVehicle(Object.assign(h.life._newVehicle(kind, 1, STRAIGHT * h.road.step), { beam }), 1);
    const b = sprites(h.life).find((x) => x.type === 7);
    assert.ok(b, kind + ' throws light');
    return { strength: b.f[6], range: b.f[11], cone: b.f[15] };
  };
  const busHigh = beamOf('bus', 1);
  const busLow = beamOf('bus', 0);
  const bikeLow = beamOf('motorcycle', 0);
  assert.ok(busHigh.range > busLow.range * 2, 'main beam reaches more than twice as far');
  assert.ok(busHigh.cone > busLow.cone, 'and is narrower');
  assert.ok(bikeLow.strength < busLow.strength * 0.5 && bikeLow.range < busLow.range, 'a motorcycle throws far less');
  // by day, none
  h.life.count = 0;
  h.life._pushVehicle(h.life._newVehicle('bus', 1, STRAIGHT * h.road.step), 0);
  assert.ok(!sprites(h.life).some((x) => x.type === 7), 'nothing by day');
});

test('indicators blink at about one and a half times a second, without raising the frame rate', () => {
  const h = quietRoad(12);
  const c = h.put('jeep', 1, STRAIGHT, { blink: 2, blinkFor: 99 });
  const lit = [];
  for (let k = 0; k < 40; k++) {
    h.life.update(0.05, h.state, h.view);
    const v = sprites(h.life).find((x) => x.type === 6);
    lit.push(v && v.f[18] === 2 ? 1 : 0);
  }
  const changes = lit.slice(1).filter((x, k) => x !== lit[k]).length;
  assert.ok(changes >= 4 && changes <= 8, 'on and off over two seconds: ' + lit.join(''));
  assert.equal(h.life.movers, 0, 'it does not ask for more frames');
  assert.ok(c.blink === 2);
});

// ---- lorries, an army column, an ambulance ---------------------------------------------------------------------------
/** An army column put on the road with its first vehicle at point i, as `summon('convoy')` places it. */
function putConvoy(h, dir, i) {
  const q = h.life._newConvoy(dir);
  const members = [];
  for (let back = 0; q.left > 0; ) {
    const c = h.life._convoyMember(q, i * h.road.step - dir * back);
    back += c.len / 2 + 0.014 + (0.0075 * 1.3) / 2;
    h.life.vehicles.push(c);
    members.push(c);
  }
  return members;
}
/** Fails if anything that is not of the column drives in its lane between its first and its last vehicle. */
function columnWhole(vehicles, members, when) {
  const dir = members[0].dir;
  const along = members.map((m) => m.s * dir);
  const front = Math.max(...along);
  const rear = Math.min(...along);
  for (const o of vehicles) {
    if (members.includes(o) || o.dir !== dir || o.side > 0.3) continue;
    assert.ok(o.s * dir > front || o.s * dir < rear, `a ${o.kind} is inside the column ${when}`);
  }
}

test('a lorry is one of the ordinary traffic: slower than a bus on the bends, and about one vehicle in seven', () => {
  const h = quietRoad(12);
  seedRandom(h.ctx, 11);
  const n = { bus: 0, jeep: 0, motorcycle: 0, lorry: 0 };
  for (let k = 0; k < 4000; k++) n[h.life._pickVehicleKind()]++;
  assert.equal(n.bus + n.jeep + n.motorcycle + n.lorry, 4000, 'only these four come by themselves');
  near(n.lorry / 4000, 0.15, 0.03, 'lorries');
  near(n.bus / 4000, 0.2, 0.03, 'buses');
  const lorry = h.life._newVehicle('lorry', 1, STRAIGHT * h.road.step);
  const bus = h.life._newVehicle('bus', 1, STRAIGHT * h.road.step);
  assert.equal(lorry.code, 3);
  assert.ok(lorry.len < bus.len && lorry.hgt >= bus.hgt, 'shorter than a bus and as tall');
  assert.equal(lorry.stopIn, Infinity, 'it does not stop at bus stops');
  // the picture knows the kinds apart: a cab and a covered load, olive canvas, a red stripe
  const sh = readSrc('engine/shaders/sprites.js');
  assert.ok(sh.includes('bool lorry = kind == 3 || kind == 4;') && sh.includes('} else if (kind == 6) {'), 'drawn their own way');
});

test('an army column comes on to the road one after the other, the jeep first, and drives close together with its hazard lights on', () => {
  const { life, road, state, view, ctx } = testLife(12);
  seedRandom(ctx, 14);
  life._trafficSeeded = true; // an empty road, so it can be told apart
  life._nextVehicle = 1e9;
  life._nextAmbulance = 1e9;
  life._nextConvoy = 0;
  life.birds = false;
  for (let k = 0; k < 480; k++) life.update(0.25, state, view);
  const col = life.vehicles.filter((c) => c.group).sort((a, b) => (b.s - a.s) * a.dir);
  assert.ok(col.length >= 4 && col.length <= 7, 'a jeep and three to six lorries: ' + col.length);
  assert.equal(life.vehicles.length, col.length, 'nothing else came on to the road in between');
  assert.equal(col[0].kind, 'armyJeep', 'the jeep leads');
  assert.ok(col.slice(1).every((c) => c.kind === 'armyLorry' && c.code === 4), 'lorries behind it');
  assert.ok(col.every((c) => c.group === col[0].group && c.dir === col[0].dir && c.blink === 3), 'one column, hazard lights on');
  for (let j = 1; j < col.length; j++) {
    const gap = (col[j - 1].s - col[j].s) * col[0].dir - (col[j - 1].len + col[j].len) / 2;
    // (14 m once it has closed up. Out of a slow bend each picks up speed later than the one in front, so the column
    // stretches for a while, as a real one does)
    assert.ok(gap > 0.004 && gap < 0.06, `${(gap * 1000).toFixed(0)} m between vehicles ${j} and ${j + 1}`);
  }
  assert.ok(road.length > 1);
  // by night none sets out
  const night = testLife(2);
  night.life._nextConvoy = 0;
  night.life._nextAmbulance = 1e9;
  for (let k = 0; k < 200; k++) night.life.update(0.25, night.state, night.view);
  assert.ok(!night.life.vehicles.some((c) => c.group), 'by day only');
});

test('an army column keeps together and is never split: others pass the whole of it or wait behind it', () => {
  for (const [seed, coming] of [[1, 0], [2, 0], [3, 60], [4, 110], [5, 150]]) {
    const h = quietRoad(12);
    seedRandom(h.ctx, seed);
    const col = putConvoy(h, 1, STRAIGHT);
    const bike = h.put('motorcycle', 1, STRAIGHT - col.length * 3 - 6, { ...AS_BUILT.motorcycle, cool: 0, v: 0.0068 });
    const jeep = h.put('jeep', 1, STRAIGHT - col.length * 3 - 14, { ...AS_BUILT.jeep, cool: 2, v: 0.0068 });
    if (coming) h.put('jeep', -1, STRAIGHT + coming, AS_BUILT.jeep); // something comes the other way while they are out
    let outs = 0;
    let wasOut = false;
    h.run(240, (t) => {
      columnWhole(h.life.vehicles, col, `at ${t} s (seed ${seed})`);
      for (const m of col) {
        assert.ok(!m.pass && m.side < 0.05, 'none of the column overtakes');
        assert.equal(m.blink, 3, 'hazard lights stay on');
      }
      for (const a of [bike, jeep])
        for (const m of col) if (a.side < 0.7) assert.ok(Math.abs(a.s - m.s) >= (a.len + m.len) / 2 - 5e-4, `${a.kind} into the column at ${t} s (seed ${seed})`);
      const out = bike.side > 0.5;
      if (out && !wasOut) outs++;
      wasOut = out;
      if (t > 30) {
        const order = col.slice().sort((a, b) => b.s - a.s);
        for (let j = 1; j < order.length; j++) assert.ok(order[j - 1].s - order[j].s < 0.075, `the column has come apart at ${t} s (seed ${seed})`);
      }
    });
    assert.equal(col[0].kind, 'armyJeep');
    assert.ok(col.every((m, j) => j === 0 || m.s < col[j - 1].s), 'still in the order it set out in');
    if (!coming) {
      assert.ok(bike.s > col[0].s && bike.side < 0.05, `on an empty road the motorcycle got past the whole column (seed ${seed})`);
      assert.equal(outs, 1, 'in one go');
    }
  }
});

test('everyone makes way for an ambulance: indicates, pulls in and slows, and pulls back out when it is past', () => {
  for (const kind of ['jeep', 'bus', 'lorry', 'motorcycle']) {
    const h = quietRoad(12);
    seedRandom(h.ctx, 31); // each kind as built: a motorcycle at the top of its range is as fast as the ambulance
    const c = h.put(kind, 1, STRAIGHT + 12, { ...AS_BUILT[kind], stopIn: Infinity, cool: 0 });
    const slow = h.put('bus', 1, STRAIGHT + 22, { cruise: 0.004, v: 0.004, stopIn: Infinity }); // one it would overtake
    const amb = h.put('ambulance', 1, STRAIGHT - 14);
    assert.ok(amb.beacon && amb.code === 6 && amb.cruise > 0.0155 && amb.cruise < 0.0175, 'about 60 km/h');
    const seen = { left: false, in: false, slowed: false, right: false };
    let passedAt = -1;
    let wasPassing = false;
    h.run(90, (t) => {
      for (const [a, b] of [[amb, c], [amb, slow], [c, slow]]) {
        if (a.side < 0.7 && b.side < 0.7) assert.ok(Math.abs(a.s - b.s) >= (a.len + b.len) / 2 - 5e-4, `${a.kind} into the ${b.kind} at ${t} s`);
      }
      assert.ok(amb.v < 0.02, 'a sane speed');
      const behind = amb.s < c.s && c.s - amb.s < 0.19;
      if (behind) {
        // (one already out overtaking when it came into range finishes that)
        assert.ok(!c.pass || wasPassing, `the ${kind} does not set out to overtake with it behind`);
        if (c.blink === 1) seen.left = true;
        if (c.side < -0.3) seen.in = true;
        if (c.side < -0.3 && c.v < c.cruise * 0.6) seen.slowed = true;
      }
      wasPassing = !!c.pass;
      if (amb.s > c.s && passedAt < 0) passedAt = t;
      if (passedAt >= 0 && c.blink === 2) seen.right = true;
    });
    assert.ok(seen.left && seen.in && seen.slowed, `the ${kind} indicated left ${seen.left}, pulled in ${seen.in}, slowed ${seen.slowed}`);
    assert.ok(passedAt >= 0 && amb.s > slow.s, `the ambulance got past the ${kind} (${passedAt} s) and the bus`);
    assert.ok(seen.right && !c.yielding && c.side > -0.05, `the ${kind} indicated right and pulled back out`);
    assert.ok(amb.s > c.s && !c.pass, `and the ${kind} stays behind it: nobody overtakes an ambulance`);
  }
  // one coming towards it slows down as they meet, and picks up again after
  const h = quietRoad(12);
  const amb = h.put('ambulance', 1, STRAIGHT);
  const on = h.put('jeep', -1, STRAIGHT + 60, AS_BUILT.jeep);
  on.v = on.cruise;
  let least = 1;
  h.run(40, () => {
    if ((on.s - amb.s) * amb.dir > 0) least = Math.min(least, on.v / on.cruise);
    assert.ok(on.side < 0.05 && on.side > -0.05 && !on.yielding, 'it keeps to its own lane');
  });
  assert.ok(least < 0.75, 'slowed while it came: ' + least.toFixed(2));
  assert.ok((on.s - amb.s) * amb.dir < 0 && on.v > on.cruise * 0.9, 'and is back at its pace once they have passed');
});

test('an ambulance\'s roof light alternates red and blue about twice a second, by day too, without raising the frame rate', () => {
  for (const hour of [12, 23]) {
    const h = quietRoad(hour);
    h.put('ambulance', 1, STRAIGHT);
    const lit = [];
    let patch = 0;
    for (let k = 0; k < 40; k++) {
      h.life.update(0.05, h.state, h.view);
      const v = sprites(h.life).find((x) => x.type === 6);
      assert.ok(v, 'in view');
      assert.equal(v.f[15], 6, 'drawn as an ambulance');
      lit.push(v.f[18] & 12);
      assert.equal(v.f[18] & 3, 0, 'no indicators with it');
      patch = Math.min(v.f[2], v.f[3]);
    }
    assert.ok(lit.every((x) => x === 4 || x === 8), 'always one of the two: ' + lit.join(' '));
    const changes = lit.slice(1).filter((x, k) => x !== lit[k]).length;
    assert.ok(changes >= 6 && changes <= 9, 'four changes a second: ' + changes);
    assert.ok(patch >= 16, 'room on the picture for its glow');
    assert.equal(h.life.movers, 0, 'it does not ask for more frames');
  }
  // no other vehicle carries it
  const h = quietRoad(12);
  for (const kind of ['bus', 'jeep', 'motorcycle', 'lorry', 'armyLorry', 'armyJeep']) {
    h.life.count = 0;
    h.life._pushVehicle(h.life._newVehicle(kind, 1, STRAIGHT * h.road.step), 0);
    const v = sprites(h.life).find((x) => x.type === 6);
    assert.ok(v && v.f[18] < 4, kind);
  }
  const sh = readSrc('engine/shaders/sprites.js');
  assert.ok(sh.includes('if (blink >= 4) {') && sh.includes('if ((blink & 3) != 0) {'), 'the picture reads the two apart');
});

test('flashing lamps light what is round them at night: amber from hazard lights and indicators, red and blue from an ambulance', () => {
  const glows = (life) => sprites(life).filter((x) => x.type === 7 && x.f[15] < -1.5);
  const col = (g) => [g.f[17], g.f[18], g.f[19]].map((x) => +x.toFixed(2)).join(',');
  // an ambulance by night: one light all round its roof, the colour of the lamp that is lit
  const n = quietRoad(23);
  const amb = n.put('ambulance', 1, STRAIGHT);
  const seen = new Set();
  for (let k = 0; k < 40; k++) {
    n.life.update(0.05, n.state, n.view);
    const v = sprites(n.life).find((x) => x.type === 6);
    const g = glows(n.life);
    assert.equal(g.length, 1, 'one glow');
    assert.equal(col(g[0]), (v.f[18] & 8) ? '0.15,0.35,1' : '1,0.08,0.05', 'blue with the blue lamp, red with the red');
    seen.add(col(g[0]));
    assert.ok(Math.abs(g[0].f[11] - 0.045) < 1e-6 && g[0].f[2] > 6, 'it reaches 45 m, and there is room on the picture for that');
    const beam = sprites(n.life).find((x) => x.type === 7 && x.f[15] > 0);
    assert.ok(beam && g[0].f[6] < beam.f[6] * 0.4, 'much weaker than its headlights');
    const all = sprites(n.life);
    assert.ok(all.findIndex((x) => x.type === 7 && x.f[15] < -1.5) < all.findIndex((x) => x.type === 6), 'drawn under the vehicle');
  }
  assert.equal(seen.size, 2, 'both colours in two seconds');
  assert.equal(n.life.movers, 0, 'and no more frames for it');
  // hazard lights: amber, only while the lamps are lit, from the middle of the vehicle; an indicator from its side
  const c = quietRoad(23);
  const lorry = c.put('armyLorry', 1, STRAIGHT, { blink: 3, blinkFor: 99 });
  let on = 0;
  let off = 0;
  for (let k = 0; k < 40; k++) {
    c.life.update(0.05, c.state, c.view);
    const v = sprites(c.life).find((x) => x.type === 6);
    const g = glows(c.life);
    if (v.f[18] & 3) {
      on++;
      assert.equal(g.length, 1);
      assert.equal(col(g[0]), '1,0.55,0.1', 'amber');
      assert.ok(Math.abs(g[0].f[11] - 0.025) < 1e-6, 'it reaches 25 m');
    } else {
      off++;
      assert.equal(g.length, 0, 'dark between flashes');
    }
  }
  assert.ok(on > 8 && off > 8, 'it flashes: ' + on + ' lit, ' + off + ' dark');
  lorry.blink = 2;
  let one = null;
  let both = null;
  for (let k = 0; k < 40 && !one; k++) {
    c.life.update(0.05, c.state, c.view);
    one = glows(c.life)[0];
  }
  lorry.blink = 3;
  for (let k = 0; k < 40 && !both; k++) {
    c.life.update(0.05, c.state, c.view);
    both = glows(c.life)[0];
  }
  assert.ok(one && both && Math.abs(one.f[6] / both.f[6] - 0.5) < 0.05, 'an indicator throws half the light of both sides together');
  // by day nothing: against daylight a small bulb lights nothing
  const d = quietRoad(12);
  d.put('ambulance', 1, STRAIGHT);
  d.put('armyLorry', 1, STRAIGHT + 20, { blink: 3, blinkFor: 99 });
  for (let k = 0; k < 20; k++) {
    d.life.update(0.05, d.state, d.view);
    assert.equal(glows(d.life).length, 0);
  }
  // a dipped headlight has a cut-off: next to nothing above the lamp's own height; main beam reaches the trees
  assert.ok(readSrc('engine/shaders/sprites.js').includes('inBeam *= mix(1.0, mix(0.05, 1.0, vE.y), smoothstep(-0.01, 0.05, l.y - fwd.y));'), 'the cut-off');
  const cut = (up, main) => { const t = Math.min(Math.max((up + 0.01) / 0.06, 0), 1); const k = t * t * (3 - 2 * t); return 1 + ((0.05 + 0.95 * main) - 1) * k; };
  assert.ok(cut(-0.05, 0) === 1 && cut(0.1, 0) < 0.06 && cut(0.1, 1) === 1, 'the road in full, the treetops a twentieth, all of it on main beam');
  for (const hour of [23]) {
    const b = quietRoad(hour);
    const car = b.put('jeep', 1, STRAIGHT);
    b.life.update(0.05, b.state, b.view);
    const beam = sprites(b.life).find((x) => x.type === 7 && x.f[15] > 0);
    assert.ok(beam && Math.abs(beam.f[17] - car.beam) < 1e-6, 'the picture is told whether it is dipped');
  }
  // the picture: all round and in the lamp's colour, on whatever is there, as the headlight's patch
  const sh = readSrc('engine/shaders/sprites.js');
  assert.ok(sh.includes('if (cone < -1.5) inBeam = 1.0;') && sh.includes('vec3 tint = cone < -1.5 ? vE.yzw : vec3(1.0, 0.88, 0.72);') && sh.includes('vec3 E = tint * strength * uHeadE * inBeam * fall * ndl;'));
});

test('columns and ambulances on a busy road: nothing ever drives through anything, no column is split, nobody is stuck for long', () => {
  for (const seed of [21, 22, 23]) {
    const { life, state, view, ctx } = testLife(12);
    seedRandom(ctx, seed);
    let driving = 0;
    let stuck = 0;
    let columns = 0;
    let ambulances = 0;
    const known = new Set();
    const lanes = (c) => (c.side < 0.7 ? 1 : 0) | (c.side > 0.3 ? 2 : 0);
    for (let k = 0; k < 4800; k++) {
      // far more often than they really come
      life._nextConvoy = Math.min(life._nextConvoy, 300);
      life._nextAmbulance = Math.min(life._nextAmbulance, 150);
      life.update(0.5, state, view);
      const vs = life.vehicles;
      const groups = new Map();
      for (const c of vs) {
        if (c.group) groups.set(c.group, (groups.get(c.group) || []).concat(c));
        if (!known.has(c)) {
          known.add(c);
          if (c.beacon) ambulances++;
          if (c.kind === 'armyJeep') columns++;
        }
        assert.ok(c.v >= 0 && c.v < 0.02, 'a sane speed: ' + c.v);
        if (c.side > 0.05 || c.stopFor > 0 || c.stopping || c.group || c.yielding) continue;
        driving += 0.5;
        let ahead = null;
        let gap = 1e9;
        let coming = 1e9;
        for (const o of vs) {
          const g = (o.s - c.s) * c.dir - (o.len + c.len) / 2;
          if (o === c || g <= 0) continue;
          if (o.dir !== c.dir) coming = Math.min(coming, g);
          else if (o.side < 0.7 && g < gap) [ahead, gap] = [o, g];
        }
        // (with an ambulance about nobody pulls out: that wait is not being stuck)
        const siren = vs.some((o) => o.beacon && Math.abs(o.s - c.s) < 0.3);
        if (ahead && gap < 0.06 && ahead.cruise < c.cruise * 0.9 && c.v < c.cruise * 0.9 && coming > 1 && !siren) stuck += 0.5;
      }
      for (const members of groups.values()) columnWhole(vs, members, `at step ${k} (seed ${seed})`);
      for (let a = 0; a < vs.length; a++) {
        for (let b = a + 1; b < vs.length; b++) {
          const A = vs[a];
          const B = vs[b];
          const la = lanes(A);
          const lb = A.dir === B.dir ? lanes(B) : ((lanes(B) & 1) << 1) | ((lanes(B) & 2) >> 1);
          if (!(la & lb)) continue;
          const overlap = (A.len + B.len) / 2 - Math.abs(A.s - B.s);
          assert.ok(overlap < 0.0005, `${A.kind} and ${B.kind} overlap by ${(overlap * 1000).toFixed(1)} m at step ${k} (seed ${seed})`);
        }
      }
    }
    assert.ok(columns >= 3 && ambulances >= 8, `columns ${columns}, ambulances ${ambulances}`);
    assert.ok(stuck < driving * 0.08, `stuck behind a slower one on an empty road: ${((100 * stuck) / driving).toFixed(1)}% of driving (seed ${seed})`);
  }
});

// ---- an airliner and its contrail -----------------------------------------------------------------------------------
/** Life with a sky to fly in: the view set, and the upper air dry (no high cloud) or moist. */
function skyLife(hour, cirrus, wind = [0, 0]) {
  const h = testLife(hour, { cirrus, cirrusE: wind[0], cirrusN: wind[1] });
  h.life._view = h.view;
  h.life.state = h.state;
  h.life._trafficSeeded = true;
  h.life._nextVehicle = h.life._nextConvoy = h.life._nextAmbulance = 1e9;
  h.life.birds = false;
  h.trail = () => sprites(h.life).filter((x) => x.type === 8 && x.f[15] === 0);
  h.craft = () => sprites(h.life).filter((x) => x.type === 8 && x.f[15] === 1);
  return h;
}

test('an airliner crosses high and far off, straight and level, at an airliner\'s speed, and is followed only while in sight', () => {
  const h = skyLife(12, 0.5);
  seedRandom(h.ctx, 5);
  let radials = 0;
  let climbing = 0;
  for (let k = 0; k < 40; k++) {
    const p = h.life._newPlane(h.state, false);
    assert.ok(p.alt >= 10 && p.alt <= 11.5, 'cruising height: ' + p.alt);
    near(Math.hypot(p.dir[0], p.dir[1]), 1, 1e-9, 'a heading');
    const at = (t) => [p.C[0] + p.dir[0] * (p.s0 + 0.23 * t), p.C[1] + p.dir[1] * (p.s0 + 0.23 * t)];
    let nearest = 1e9;
    for (let t = 0; t <= p.cross; t += 1) nearest = Math.min(nearest, Math.hypot(...at(t)));
    // where the top edge of the picture is: a flight that passes nearly overhead leaves over it, or comes in there
    const top = (1 - h.view.horizonY) * h.view.h * h.view.pxAng;
    const steep = ([x, z]) => (p.alt - h.view.camY - (x * x + z * z) / 12742) / Math.hypot(x, z);
    if (p.radial) {
      radials++;
      assert.ok(nearest < 22, 'towards the viewer or away: it comes as near as ' + nearest.toFixed(0) + ' km');
      // on the picture it goes up or down far more than it goes sideways
      const px = (t) => h.life._projectDir([at(t)[0], steep(at(t)) * Math.hypot(...at(t)), at(t)[1]]);
      const a = px(1);
      const b = px(p.cross - 1);
      assert.ok(Math.abs(b[1] - a[1]) > 150 && Math.abs(b[1] - a[1]) > Math.abs(b[0] - a[0]), `up or down the picture: ${(b[0] - a[0]).toFixed(0)} across, ${(b[1] - a[1]).toFixed(0)} up`);
      if (b[1] > a[1]) climbing++;
    } else assert.ok(nearest > 20 && nearest < 56, 'passes ' + nearest.toFixed(0) + ' km off: above the peaks on the picture');
    assert.ok(p.cross > 30 && p.cross < 1100, 'in sight for ' + p.cross.toFixed(0) + ' s');
    // it comes in from out of sight, and leaves out of sight: beyond the edge of the widest view, too far to see, or
    // over the top of the picture
    for (const t of [-10, p.cross + 10]) {
      const [x, z] = at(t);
      assert.ok(Math.hypot(x, z) > 115 || Math.abs(Math.atan2(x, z)) > h.view.hfov / 2 + 0.1 || steep([x, z]) > top, 'out of sight at ' + t);
    }
    // on the picture it is in the sky, above the horizon line, while it is anywhere near
    h.life.aircraft = [Object.assign(p, { t: p.cross / 2 })];
    h.life._write(h.state);
    for (const c of h.craft()) assert.ok(c.f[1] > h.view.horizonY * h.view.h, 'above the horizon');
  }
  assert.ok(radials >= 8 && radials <= 26, 'about two in five fly up or down the picture: ' + radials + ' of 40');
  assert.ok(climbing >= 2 && radials - climbing >= 2, 'some up it, some down: ' + climbing + ' up of ' + radials);
  // they come by themselves, one every 5 to 15 minutes by day and a third as many in the small hours; never more
  // than two in sight, and a few trails of ones gone by at most
  const day = skyLife(12, 0.5);
  seedRandom(day.ctx, 6);
  // airliners only: the helicopter (every 15-40 min by day since 2.8.1) or a kite in sight at the last step asked
  // for frames now and then (2026-11-26, 1 run in 2), as in the perch test
  day.life._nextHeli = day.life._nextKite = 1e9;
  let seen = 0;
  const known = new Set();
  for (let k = 0; k < 14400; k++) {
    day.life.update(0.5, day.state, day.view);
    assert.ok(day.life.aircraft.filter((p) => p.t < p.cross).length <= 2 && day.life.aircraft.length <= 4);
    for (const p of day.life.aircraft) if (!known.has(p)) { known.add(p); seen++; }
  }
  assert.ok(seen >= 7 && seen <= 24, 'in two hours of day: ' + seen);
  const waits = (hour) => {
    const n = skyLife(hour, 0.5);
    seedRandom(n.ctx, 6);
    let sum = 0;
    for (let k = 0; k < 40; k++) {
      n.life._nextPlane = 0;
      n.life._stepPlanes(0.001, n.state);
      sum += n.life._nextPlane;
    }
    return sum / 40;
  };
  const dayWait = waits(12);
  const nightWait = waits(2);
  assert.ok(dayWait > 450 && dayWait < 750, 'by day one comes about every ten minutes: ' + dayWait.toFixed(0) + ' s');
  assert.ok(nightWait > 1350 && nightWait < 2250, 'at 2 in the morning a third as often: ' + nightWait.toFixed(0) + ' s');
  assert.equal(day.life.movers, 0, 'and it does not ask for more frames');
});

test('held still while you work, aircraft keep real time: a picture a minute later has the flight further on, and new ones come', () => {
  // (2026-11-22, the user: "no single plane flown in wallpaper": with an app in front the scene's own time stood still,
  // and the planes counted only that)
  const h = skyLife(12, 0.2);
  seedRandom(h.ctx, 11);
  const p = h.life._newPlane(h.state, false);
  p.t = p.cross * 0.3;
  h.life.aircraft = [p];
  h.life._nextPlane = 1e9;
  h.life._write(h.state);
  const a = h.craft()[0];
  const birdsBefore = h.life.t;
  h.life.catchUpAir(60, h.state, h.view);
  const b = h.craft()[0];
  near(p.t, p.cross * 0.3 + 60, 1e-9, 'a minute further along');
  assert.ok(a && b && Math.hypot(b.f[0] - a.f[0], b.f[1] - a.f[1]) > 5, 'and that far across the picture');
  assert.equal(h.life.t, birdsBefore, 'the rest of the scene keeps its own time');
  // one that was due part of the way through the minute is as far along as if it had set off then
  h.life.aircraft = [];
  h.life._nextPlane = 20;
  h.life.catchUpAir(60, h.state, h.view);
  assert.equal(h.life.aircraft.length, 1, 'a new one starts');
  near(h.life.aircraft[0].t, 40, 1e-9, 'forty seconds on');
  assert.ok(h.life._nextPlane >= 300 - 40 && h.life._nextPlane <= 900 - 40, 'and the next is counted from when it set off');
  // the long trails of two flights gone by do not keep a new one back
  const gone = () => {
    const q = h.life._newPlane(h.state, false);
    q.life = 600;
    q.t = q.cross + 30;
    return q;
  };
  h.life.aircraft = [gone(), gone()];
  h.life._nextPlane = 20;
  h.life.catchUpAir(60, h.state, h.view);
  assert.equal(h.life.aircraft.length, 3, 'two long trails and a new flight');
  assert.equal(h.life.aircraft.filter((q) => q.t < q.cross).length, 1, 'one of them in sight');
  // an hour held, one picture a minute, has flights in sight; a long gap is caught up in one go
  for (const seed of [1, 2, 3]) {
    const m = skyLife(12, 0.2);
    seedRandom(m.ctx, seed);
    let pictures = 0;
    let shown = 0;
    for (let k = 0; k < 60; k++) {
      m.life.catchUpAir(60, m.state, m.view);
      pictures++;
      if (m.craft().length) shown++;
    }
    assert.ok(shown >= 15, `seed ${seed}: an aircraft in ${shown} of ${pictures} pictures in an hour held`);
  }
  const g = skyLife(12, 0.2);
  g.life.catchUpAir(1800, g.state, g.view);
  assert.ok(g.life.aircraft.every((x) => x.t < x.cross + x.life) && g.life._nextPlane > 0, 'half an hour in one step');
  // switched off, none
  g.life.planes = false;
  g.life.catchUpAir(600, g.state, g.view);
  assert.equal(g.life.aircraft.length, 0);
  assert.equal(g.life.heli, null);
});

test('a contrail is a stub or long at random, long more often where there is high cloud, grows from the aircraft, widens with age and drifts with the wind up there', () => {
  // (2026-11-24, the user: "keep both short and long smoke but should appear randomly": under a clear sky every
  // trail was a stub)
  const lifeOf = (cirrus) => {
    const h = skyLife(12, cirrus);
    seedRandom(h.ctx, 9);
    let short = 0;
    let long = 0;
    for (let k = 0; k < 200; k++) {
      const p = h.life._newPlane(h.state, false);
      if (p.life >= 20 && p.life <= 60) short++;
      else if (p.life >= 240 && p.life <= 660) long++;
      else assert.fail('a trail neither short nor long: ' + p.life.toFixed(0) + ' s');
    }
    return long / 200;
  };
  const dry = lifeOf(0);
  const moist = lifeOf(0.7);
  assert.ok(dry > 0.35 && dry < 0.65, 'dry air: about half long, ' + (dry * 100).toFixed(0) + ' %');
  assert.ok(moist > 0.8 && moist < 0.97, 'moist air: most long, some short, ' + (moist * 100).toFixed(0) + ' %');

  const h = skyLife(12, 0.7);
  seedRandom(h.ctx, 3);
  let p;
  do p = h.life._newPlane(h.state, true);
  while (p.life < 240); // a long one
  h.life.aircraft = [p];
  p.t = Math.max(p.t, p.life + 5);
  h.life._write(h.state);
  const pieces = h.trail();
  assert.ok(pieces.length >= 2 && pieces.length <= 16, 'pieces on the picture: ' + pieces.length);
  assert.equal(h.craft().length, p.t < p.cross ? 1 : 0, 'and the aircraft at its head');
  let prevEnd = null;
  for (const q of pieces) {
    const [cx, cy, hx] = q.f;
    const ang = q.f[4];
    const half = q.f[14];
    assert.ok(half > 0 && hx >= half, 'the patch holds the piece');
    assert.ok(q.f[8] > q.f[9], 'older towards its far end');
    near(q.f[10], p.t, 1e-3, 'the time now');
    near(q.f[11], p.life, 1e-3, 'how long it lasts');
    assert.ok(q.f[10] - q.f[9] <= p.life + 1e-3, 'nothing older than it lasts');
    // wider in km with age (on the picture it also depends on how far off that part is)
    const start = [cx - Math.cos(ang) * half, cy - Math.sin(ang) * half];
    const end = [cx + Math.cos(ang) * half, cy + Math.sin(ang) * half];
    if (prevEnd) near(Math.hypot(start[0] - prevEnd[0], start[1] - prevEnd[1]), 0, 0.01, 'each piece starts where the last ended');
    prevEnd = end;
  }
  const young = h.life._trailAt(p, 0);
  const old = h.life._trailAt(p, p.life);
  const km = (age, q) => (0.01 + 0.0008 * age);
  assert.ok(km(p.life) > km(0) * 15, 'much wider at the end of its time');
  assert.ok(young.dist > 20 && old.dist > 10);
  // a fresh one grows: nothing behind an aircraft that has only just come into sight
  const fresh = skyLife(12, 0.7);
  const f = fresh.life._newPlane(fresh.state, false);
  fresh.life.aircraft = [f];
  fresh.life._write(fresh.state);
  assert.equal(fresh.trail().length, 0, 'no trail at the start');

  // the wind aloft carries the old end of it along, and leaves the aircraft where it is
  const still = skyLife(12, 0.7, [0, 0]);
  const windy = skyLife(12, 0.7, [180, 0]); // 180 km/h towards the east
  seedRandom(still.ctx, 4);
  seedRandom(windy.ctx, 4);
  const a = still.life._newPlane(still.state, true);
  const b = windy.life._newPlane(windy.state, true);
  a.t = b.t = Math.max(a.t, 200);
  near(Math.hypot(b.wind[0], b.wind[1]), 0.05, 1e-6, '180 km/h is 0.05 km/s');
  const headA = still.life._trailAt(a, 0);
  const headB = windy.life._trailAt(b, 0);
  near(headA.sx, headB.sx, 1e-6, 'the aircraft is where it flies');
  const oldA = still.life._trailAt(a, 200);
  const oldB = windy.life._trailAt(b, 200);
  assert.ok(Math.abs(oldA.sx - oldB.sx) > 5, 'its trail 200 s back has drifted: ' + (oldB.sx - oldA.sx).toFixed(1) + ' px');
});

test('aircraft can be switched off, show their lights only at night, and are drawn against the sky only', () => {
  const h = skyLife(12, 0.5);
  h.life.summon('plane');
  assert.equal(h.life.aircraft.length, 1, 'called up from the test panel');
  h.life.planes = false;
  h.life.update(0.1, h.state, h.view);
  assert.equal(h.life.aircraft.length, 0, 'gone at once when switched off');
  h.life.summon('plane');
  h.life._nextPlane = 0;
  h.life.update(0.1, h.state, h.view);
  assert.equal(h.life.aircraft.length, 0, 'and none comes while it is off');
  assert.equal(sprites(h.life).filter((x) => x.type === 8).length, 0);
  // by day no lights, by night the steady light and a flash now and then
  const levels = (hour) => {
    const n = skyLife(hour, 0.5);
    seedRandom(n.ctx, 2);
    n.life.summon('plane');
    const p = n.life.aircraft[0];
    const got = [];
    for (let k = 0; k < 40 && p.t < p.cross - 5; k++) {
      n.life.update(0.05, n.state, n.view);
      const c = n.craft()[0];
      if (c) got.push([c.f[8], c.f[9]]);
    }
    return got;
  };
  const day = levels(12);
  const night = levels(23);
  assert.ok(day.length > 10 && night.length > 10, 'in view');
  assert.ok(day.every((x) => x[1] === 0), 'no lights by day');
  assert.ok(night.every((x) => x[1] === 1), 'lights by night');
  const flashes = night.filter((x) => x[0] === 1).length;
  assert.ok(flashes >= 1 && flashes < night.length / 3, 'a short flash now and then: ' + flashes + ' of ' + night.length);
  const sh = readSrc('engine/shaders/sprites.js');
  const at = sh.indexOf('if (type == 8) {');
  assert.ok(at > 0 && sh.slice(at, at + 400).includes('if (t > 0.0) discard;') && sh.slice(at, at + 400).includes('volT()'), 'behind the mountains and the cloud');
});

// ---- a rainbow ------------------------------------------------------------------------------------------------------
test('a rainbow comes only with rain in the air and the sun shining on it from low enough, and stands opposite the sun', () => {
  const { LE } = load(['engine/environment.js']);
  const bow = LE.Environment.bowAmount;
  // a shower clearing in the late afternoon: rain still in the air, the cloud mostly gone, the sun 20 degrees up
  assert.ok(bow(0.5, 0.2, 20) > 0.7, 'a clearing shower: ' + bow(0.5, 0.2, 20));
  assert.equal(bow(0, 0.2, 20), 0, 'none without rain');
  assert.equal(bow(0.8, 0.9, 20), 0, 'none under a closed sky: the sun does not reach the rain');
  assert.equal(bow(0.8, 0.2, 45), 0, 'none with the sun above 42 degrees: the whole bow is below the horizon');
  assert.equal(bow(0.8, 0.2, -2), 0, 'none after sunset');
  assert.ok(bow(0.8, 0.2, 39) < bow(0.8, 0.2, 30), 'fading as the sun climbs towards 42 degrees');
  assert.ok(bow(0.1, 0.2, 20) < bow(0.5, 0.2, 20), 'fainter in thin rain');
  for (const [r, o, a] of [[2, -1, 20], [1, 0, 10], [0.3, 0.5, 5]]) assert.ok(bow(r, o, a) >= 0 && bow(r, o, a) <= 1, 'between 0 and 1');
  // the rain lingers in the air for the bow: quick to come, minutes to go, and the scene's state carries the amount
  const env = readSrc('engine/environment.js');
  assert.ok(env.includes('const bowTau = (w.rain > this.bowRain ? 30 : 300) / this.pace;'), 'half a minute up, five minutes down');
  assert.ok(env.includes('s.bow = LE.Environment.bowAmount(this.bowRain, w.overcast, sunAlt);'));
  // drawn from the sun's place alone: 42 degrees from the point opposite it, red outside; the second bow at 51, reversed
  const sh = readSrc('engine/shaders/composite.js');
  assert.ok(sh.includes('float ang = degrees(acos(clamp(dot(rd, -uSunDir), -1.0, 1.0)));'), 'measured from opposite the sun');
  assert.ok(sh.includes('bowColours((ang - 40.3) / 2.2)') && sh.includes('bowColours(1.0 - (ang - 50.2) / 3.4) * 0.28'), 'two bows, the second reversed and fainter');
  assert.ok(sh.includes('float inRain = t < 0.0 ? 1.0 : smoothstep(2.5, 12.0, t);'), 'not in front of near ground');
  assert.ok(sh.indexOf('if (uBow > 0.002) col += rainbow(rd, t)') > sh.indexOf('if (uMeter == 1) {'), 'added after metering: it does not change the exposure');
  // the colour ramp, worked out here as the shader does: violet inside, red outside, nothing beyond either edge
  const colours = (x) => {
    const st = (a, b, v) => { const t = Math.min(Math.max((v - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
    const e = st(-0.2, 0.08, x) * (1 - st(0.92, 1.2, x));
    return [Math.exp(-(((x - 0.86) / 0.3) ** 2)) * e, Math.exp(-(((x - 0.5) / 0.24) ** 2)) * e, Math.exp(-(((x - 0.14) / 0.26) ** 2)) * e];
  };
  const [vr, , vb] = colours(0.1);
  const [rr, , rb] = colours(0.9);
  assert.ok(vb > vr * 3 && rr > rb * 3, 'violet at 40 degrees, red at 42');
  assert.ok(colours(0.5)[1] > 0.9, 'green between');
  assert.ok(Math.max(...colours(-0.3), ...colours(1.3)) < 1e-6, 'nothing outside the band');
  // the switch, and the test panel's two-minute bow
  assert.ok(readSrc('engine/renderer.js').includes("p.set('uBow', this.cfg.rainbow === false ? 0 : Math.max(state.bow || 0, this.bowForce || 0));"));
});

// ---- the bird of prey that sits on the tree --------------------------------------------------------------------------
test('the tree has places to perch on the top of its crown and round it facing the eye, grown last, found on the CPU where the shader puts them', () => {
  const { LE } = load(['engine/gl.js', 'engine/foreground.js']);
  const away = [-0.8, 0, 0.6];
  const T = LE.growTree(7936, away);
  const snags = T.branches.filter((b) => b.snag);
  assert.ok(T.perches.length >= 3 && T.perches.length <= 5, T.perches.length + ' places');
  assert.equal(snags.length, T.perches.length, 'a shoot to each');
  assert.deepEqual(T.branches.slice(-snags.length), snags, 'grown after everything else');
  assert.equal(T.perch, T.perches[0], 'the top one first');
  // each a different place, apart from the others, on the eye's side of the crown or its top
  const toEye = [-away[0], 0, -away[2]];
  T.perches.forEach((s, i) => {
    assert.deepEqual(Array.from(s.p), Array.from(snags[i].nodes[snags[i].nodes.length - 1].p), 'place ' + i + ' is the tip of its shoot');
    assert.ok(Math.abs(Math.hypot(...s.out) - 1) < 1e-9, 'a way out of the crown');
    // (the very top is seen whichever way it leans)
    if (i > 0) assert.ok(s.out[0] * toEye[0] + s.out[2] * toEye[2] >= -0.1 * Math.hypot(toEye[0], toEye[2]), 'not behind the leaves seen from the eye');
    assert.ok(s.p[1] > T.crownC[1], 'in the upper crown');
    for (let j = 0; j < i; j++) assert.ok(Math.hypot(...s.p.map((x, k) => x - T.perches[j].p[k])) >= 1.2, 'places ' + j + ' and ' + i + ' are apart');
  });
  const nodes = snags[0].nodes;
  const tip = nodes[nodes.length - 1];
  assert.deepEqual(Array.from(T.perch.p), Array.from(tip.p), 'the perch is its tip');
  // on top of the leaves, and hardly above them: a long bare stick standing out of the crown looked stuck on
  let topY = -1e9;
  for (let i = 0; i < T.leafCount; i++) topY = Math.max(topY, T.leaves[i * 21 + 1] + Math.max(T.leaves[i * 21 + 4], 0));
  assert.ok(tip.p[1] > topY && tip.p[1] < topY + 0.1, `${((tip.p[1] - topY) * 100).toFixed(0)} cm above the topmost leaf`);
  assert.ok(tip.p[1] <= T.boundHi[1], 'inside what is drawn of the tree');
  assert.ok(nodes.every((n) => n.w[2] === 0), 'no twig flex: it moves with its limb only');
  for (let i = 1; i < nodes.length; i++) {
    assert.ok(nodes[i].w[0] > nodes[i - 1].w[0], 'bends more towards its tip');
    assert.ok(nodes[i].r <= nodes[i - 1].r, 'and tapers');
  }
  // it starts on wood that is there: some other branch has a node at its foot, moving the same way
  const foot = nodes[0];
  const joined = T.branches.some((b) => !b.snag && b.nodes.some((n) => Math.hypot(n.p[0] - foot.p[0], n.p[1] - foot.p[1], n.p[2] - foot.p[2]) < 1e-9 && Math.abs(n.w[0] - foot.w[0]) < 1e-6));
  assert.ok(joined, 'joined to the limb it rises from');
  // the rest of the tree is as it was: the snag takes nothing from the random sequence (same leaves for the same seed,
  // and no leaf on the snag)
  const again = LE.growTree(7936, [-0.8, 0, 0.6]);
  assert.equal(again.leafCount, T.leafCount);
  assert.deepEqual(again.perches.map((s) => Array.from(s.p)), T.perches.map((s) => Array.from(s.p)));

  // moved by the wind as the vertex shader moves it
  const move = LE.Foreground.windMoved;
  const P = [0.4, 5, -0.2];
  const still = move(P, [0.8, 2.3, 0, 1], [1, 0, 0], [0, 0], new Float32Array(8), 5);
  assert.deepEqual(Array.from(still), P, 'still air leaves it where it is');
  // by hand: lean 0.3 m downwind and 0.1 across at the top (h = 1), wind along +x so across is +z
  const limbs = new Float32Array([0.02, 0.01, 0.05, -0.03, 0, 0, 0, 0]);
  const A = [0.8, 0.5 / 0.6366198, 0, 0]; // half way between the first two swings
  const got = move(P, A, [1, 0, 0], [0.3, 0.1], limbs, 5);
  const lx = 0.035;
  const ly = -0.01 * (((A[1] * 5.1) % 1) > 0.5 ? 1 : -1);
  near(got[0], P[0] + 0.3 + lx * 0.8, 1e-9, 'downwind');
  near(got[1], P[1] + 0.6 * ly * 0.8, 1e-9, 'up and down with the swing across');
  near(got[2], P[2] + 0.1 + ly * 0.8, 1e-9, 'across');
  near(move([0, 2.5, 0], [0, 0, 0, 0], [1, 0, 0], [0.4, 0], limbs, 5)[0], 0.1, 1e-9, 'half way up it leans a quarter as far');
  // the same sums as the shader's, line for line
  const sh = readSrc('engine/shaders/tree.js');
  for (const line of ['float h = clamp(P.y / uTreeH, 0.0, 1.2);', 'vec3 d = (W * uLean.x + side * uLean.y) * h * h;', 'float m = A.y * 0.6366198;', 'l.y *= fract(A.y * 5.1) > 0.5 ? 1.0 : -1.0;', 'd += (W * l.x + side * l.y + vec3(0.0, 0.6 * l.y, 0.0)) * A.x;']) {
    assert.ok(sh.includes(line), 'the shader still does: ' + line);
  }
});

/**
 * Life with a tree to sit on: its perch sways a little, as the snag does in the wind. With `sites` > 1 it has that many
 * places (at most 4): the top, and others on the sides of the crown that face the eye.
 */
function perchLife(over = {}, sites = 1, seed = null) {
  const h = testLife(12, { windSpeed: 6, ...over }, seed);
  h.life._view = h.view;
  h.life.state = h.state;
  h.life._trafficSeeded = true;
  h.life._nextVehicle = h.life._nextConvoy = h.life._nextAmbulance = h.life._nextPlane = 1e9;
  // (and no helicopter or kites: one crossing or gliding in by chance asked for frames while the bird sat, and failed
  // a run in 25 or so)
  h.life._nextHeli = h.life._nextKite = 1e9;
  h.life._nextPerch = 1e9;
  h.life._nextRaptorCheck = 1e9;
  h.life._nextFlock = h.life._nextGeese = 1e9;
  // the tree stands 28 m off to the left, its top a little below the eye
  h.perch = () => [-0.0245 + 0.0001 * Math.sin(h.life.t * 2.1), h.view.camY - 0.0004 + 0.00003 * Math.sin(h.life.t * 3.3), 0.0135];
  h.life.perchAt = h.perch;
  if (sites > 1) {
    // offset from the top (km) and the way out of the crown there
    const places = [[0, 0, 0, 0, 1, 0], [0.0015, -0.0006, 0.0008, 0.8, 0.3, 0.5], [0.0003, -0.0007, -0.0014, 0.2, 0.3, -0.9], [-0.0009, -0.0005, -0.0013, 0.4, 0.4, -0.8]].slice(0, sites);
    h.places = places;
    h.life.perchAt = (i = 0) => (places[i] ? h.perch().map((x, k) => x + places[i][k]) : null);
    h.life.perchCount = () => places.length;
    h.life.perchOut = (i = 0) => {
      const o = places[i].slice(3);
      const l = Math.hypot(...o);
      return o.map((x) => x / l);
    };
  }
  h.run = (seconds, each) => {
    for (let t = 0; t < seconds; t += 0.05) {
      h.life.update(0.05, h.state, h.view);
      if (each) each(t);
    }
  };
  h.bird = () => h.life.raptors.find((r) => r.mode === 'approach' || r.mode === 'settle' || r.mode === 'perched');
  /** Runs until `done()` or for `most` seconds; returns the seconds it took, or -1. */
  h.until = (done, most, each) => {
    for (let t = 0; t < most; t += 0.05) {
      h.life.update(0.05, h.state, h.view);
      if (each) each(t);
      if (done()) return t;
    }
    return -1;
  };
  return h;
}

test('a bird of prey comes down to the snag, sits exactly on it while it sways, turns its head, and flies off again', () => {
  const h = perchLife();
  seedRandom(h.ctx, 8);
  h.life.summon('perch');
  const r = h.bird();
  assert.ok(r && r.mode === 'approach', 'on its way in');
  let fastest = 0;
  let slowestNear = 1;
  const landedAt = h.until(() => r.mode === 'perched', 60, () => {
    const at = h.perch();
    const d = Math.hypot(r.pos[0] - at[0], r.pos[1] - at[1], r.pos[2] - at[2]);
    const v = Math.hypot(...r.vel);
    fastest = Math.max(fastest, v);
    if (d < 0.004 && r.mode === 'approach') slowestNear = Math.min(slowestNear, v);
  });
  assert.ok(landedAt > 3 && landedAt < 45, 'down after ' + landedAt.toFixed(1) + ' s');
  assert.ok(fastest < 0.015, 'at a bird\'s speed: ' + (fastest * 3600).toFixed(0) + ' km/h at most');
  assert.ok(slowestNear < 0.004, 'slowed right down for the last metres: ' + (slowestNear * 3600).toFixed(0) + ' km/h');
  assert.ok(r.sit >= 6 && r.sit <= 50, 'it will sit ' + r.sit.toFixed(0) + ' s');
  assert.ok(r.sp.span < 0.001, 'a small falcon, not one of the big soaring birds: ' + r.sp.span * 1000 + ' m across');
  // sitting: exactly on the moving perch, wings still, drawn sitting and after the tree, asking for no more frames
  const looks = new Set();
  let sat = 0;
  h.run(Math.min(r.sit - 0.5, 20), () => {
    if (r.mode !== 'perched') return;
    sat++;
    assert.deepEqual(r.pos, h.perch(), 'on the perch wherever it is');
    assert.equal(r.amp, 0, 'wings folded');
    looks.add(r.look);
    const all = sprites(h.life);
    const k = all.findIndex((x) => x.type === 9);
    assert.ok(k >= 0, 'drawn sitting');
    assert.ok(k >= h.life.nearFrom, 'after the tree, in front of it');
    assert.ok(all[k].f[10] > 8 && all[k].f[10] < 30, 'about ' + all[k].f[10].toFixed(0) + ' px tall on a 3840 px picture');
    assert.ok(Math.abs(all[k].f[8]) === 1, 'facing one way or the other');
    assert.equal(h.life.movers, 0, 'no more frames for a sitting bird: ' + (h.life.movers ? JSON.stringify({ raptors: h.life.raptors.map((x) => [x.sp.span, x.mode]), flock: !!h.life.flock, geese: !!h.life.geese, heli: !!h.life.heli, sats: h.life.sats.length, meteors: h.life.meteors.length, birds: h.life.birds }) : ''));
  });
  assert.ok(sat > 50 && looks.size >= 2, 'its head turned: ' + looks.size + ' ways in ' + (sat * 0.05).toFixed(0) + ' s');
  // and off: it drops forward, beats its wings, and is a soaring bird again
  h.run(r.sit + 1);
  assert.equal(r.mode, 'leave', 'flown off, out of the picture');
  assert.ok(r.flapLeft > 0 || r.amp > 0, 'beating its wings');
  const at = h.perch();
  h.run(4);
  assert.ok(Math.hypot(r.pos[0] - at[0], r.pos[1] - at[1], r.pos[2] - at[2]) > 0.01, 'and away from the tree');
  assert.ok(!sprites(h.life).some((x) => x.type === 9));
});

test('the bird comes in to the tree and leaves it in one smooth movement: low, swooping up, braking evenly, and never a jump', () => {
  const h = perchLife();
  seedRandom(h.ctx, 8);
  h.life.summon('perch');
  const r = h.bird();
  let prev = r.pos.slice();
  let pv = null;
  let worst = 0;
  let worstAt = '';
  let sitWas = null;
  let hop = 0;
  let fade = 0;
  let lowest = 1e9;
  let upAtTouch = 0;
  let foldAtSit = -1;
  let leftFor = 0;
  let was = r.mode;
  for (let k = 0; k < 2400 && leftFor < 3; k++) {
    h.life.update(0.05, h.state, h.view);
    const at = h.perch();
    const v = r.pos.map((x, i) => (x - prev[i]) / 0.05);
    // (sitting, it moves with the tree; the step on to it is covered by the settling)
    const jerk = pv && r.mode !== 'perched' && was !== 'perched' ? Math.hypot(...v.map((x, i) => x - pv[i])) / 0.05 : 0;
    if (jerk > worst) [worst, worstAt] = [jerk, r.mode + ' after ' + was + ', step ' + k];
    if (r.mode === 'approach') lowest = Math.min(lowest, r.pos[1] - at[1]);
    // on the picture: the sitting bird fades in where the flying one's body is and does not move as it takes over,
    // and the two together are always one whole bird
    const all = sprites(h.life);
    const sit = all.find((x) => x.type === 9);
    const fly = all.find((x) => x.type === 0);
    if (sit) {
      if (sitWas && r.mode !== 'leave') hop = Math.max(hop, Math.hypot(sit.f[0] - sitWas.f[0], sit.f[1] - sitWas.f[1]));
      if (sitWas) fade = Math.max(fade, Math.abs(sit.f[6] - sitWas.f[6]));
      else fade = Math.max(fade, sit.f[6]);
      if (fly) assert.ok(Math.abs(sit.f[6] + fly.f[6] - 1) < 0.02, 'one whole bird: ' + sit.f[6] + ' + ' + fly.f[6]);
      else assert.ok(sit.f[6] > 0.98 || r.mode !== 'perched');
    }
    sitWas = sit;
    if (r.mode === 'settle' && was === 'approach') upAtTouch = v[1];
    if (r.mode === 'perched' && was === 'settle') foldAtSit = r.fold;
    if (r.mode === 'perched' && r.sit > 1) r.sit = 1;
    if (r.mode === 'leave') leftFor += 0.05;
    // (leaving, it is followed by its body again, not its feet: that step is not a movement)
    pv = was === 'perched' ? null : v;
    was = r.mode;
    prev = r.pos.slice();
  }
  assert.ok(leftFor >= 3, 'it came, sat and left');
  assert.ok(worst < 0.02, 'never a jerk: ' + (worst * 1000).toFixed(1) + ' m/s2 at most (' + worstAt + ')');
  assert.ok(lowest < -0.0002 && lowest > -0.002, 'it comes in ' + (-lowest * 1000).toFixed(1) + ' m below its perch');
  assert.ok(upAtTouch > 0.0003, 'and is rising as its feet touch: ' + (upAtTouch * 1000).toFixed(2) + ' m/s');
  assert.equal(foldAtSit, 1, 'its wings are shut before it sits still');
  assert.ok(hop < 1.5, 'the sitting bird does not hop as it takes over: ' + hop.toFixed(2) + ' px at most on a 3840 px picture');
  assert.ok(fade < 0.3, 'and comes and goes by degrees: ' + fade.toFixed(2) + ' a step at most');
  assert.ok(r.fold === 0, 'and open again on the way out');
});

test('the falcon comes in from every side and leaves to every side, sits in different places, and never pops in or out of sight', () => {
  // (the user, 2026-11-18: "its come from same direction and go to same direction it shold be random like it may come
  // from any direction and fly to any direction seat diffrent place")
  const seed = +(process.env.LE_FALCON_SEED || 5);
  const h = perchLife({}, 4, seed);
  const { w, h: H } = h.view;
  const sector = (from, to) => Math.floor((((Math.atan2(to[0] - from[0], to[2] - from[2]) / (2 * Math.PI)) % 1) + 1) * 8) % 8;
  const edge = (f) => f[0] < 60 || f[0] > w - 60 || f[1] < 60 || f[1] > H - 60;
  const arrive = new Set();
  const leave = new Set();
  const places = [];
  let closest = 1;
  let closestAt = '';
  let worst = 0;
  let worstAt = '';
  const pops = [];
  for (let visit = 0; visit < 40; visit++) {
    h.life._nextPerch = 0;
    h.run(0.05);
    const r = h.life.raptors.find((x) => x.sp.span < 0.001 && x.mode === 'approach');
    assert.ok(r, 'visit ' + visit + ': a falcon sets out');
    places.push(r.site);
    arrive.add(sector(h.life.perchAt(r.site), r.pos));
    let prev = r.pos.slice();
    let pv = null;
    let was = r.mode;
    let shown = null; // the bird as last drawn flying: [x, y, alpha]
    for (let k = 0; k < 12000 && !r.dead; k++) {
      h.life.update(0.05, h.state, h.view);
      if (r.mode === 'perched' && r.sit > 1) r.sit = 1;
      if (r.mode === 'leave' && was !== 'leave') leave.add(sector(h.life.perchAt(r.site), r.target));
      const eye = Math.hypot(r.pos[0], r.pos[1] - h.view.camY, r.pos[2]);
      if (eye < closest) [closest, closestAt] = [eye, `visit ${visit}, ${r.mode}, place ${r.site}`];
      const v = r.pos.map((x, i) => (x - prev[i]) / 0.05);
      const jerk = pv && r.mode !== 'perched' && was !== 'perched' ? Math.hypot(...v.map((x, i) => x - pv[i])) / 0.05 : 0;
      if (jerk > worst) [worst, worstAt] = [jerk, `visit ${visit}, ${r.mode} after ${was}`];
      // on the picture: it comes into sight faint or at an edge of it, and goes the same way
      const all = sprites(h.life);
      const fly = all.find((x) => x.type === 0 && x.f[8] === r.phase);
      const now = fly ? [fly.f[0], fly.f[1], fly.f[6]] : null;
      if (now && !shown && was !== 'perched' && r.mode !== 'leave' && now[2] > 0.3 && !edge(now)) pops.push(`visit ${visit}: appeared at ${now.map((x) => x.toFixed(2))}`);
      if (!now && shown && r.mode === 'leave' && shown[2] > 0.3 && !edge(shown)) pops.push(`visit ${visit}: vanished at ${shown.map((x) => x.toFixed(2))}`);
      shown = now || (r.mode === 'perched' || r.mode === 'settle' ? shown : null);
      pv = was === 'perched' ? null : v;
      was = r.mode;
      prev = r.pos.slice();
    }
    assert.ok(r.dead, 'visit ' + visit + ' ended: ' + r.mode);
    h.life.raptors = h.life.raptors.filter((x) => x !== r);
  }
  assert.ok(arrive.size >= 6, 'came in from ' + arrive.size + ' of 8 sides: ' + [...arrive]);
  assert.ok(leave.size >= 6, 'flew off to ' + leave.size + ' of 8 sides: ' + [...leave]);
  assert.ok(new Set(places).size >= 3, 'sat in ' + new Set(places).size + ' places: ' + places);
  assert.ok(places.every((p, i) => i === 0 || p !== places[i - 1]), 'never the same place twice running: ' + places);
  assert.ok(closest >= 0.0149, 'never nearer the eye than 15 m: ' + (closest * 1000).toFixed(1) + ' m (' + closestAt + ')');
  assert.ok(worst < 0.02, 'never a jerk: ' + (worst * 1000).toFixed(1) + ' m/s2 (' + worstAt + ')');
  assert.deepEqual(pops, [], 'nothing pops in or out of sight');
});

test('a bird sits on the tree only in fair weather, only when one is about, one at a time, and not without a tree', () => {
  // rain: none comes in, and one that is sitting leaves at once
  const wet = perchLife();
  wet.life.summon('perch');
  const r = wet.bird();
  assert.ok(wet.until(() => r.mode === 'perched', 60) >= 0, 'it came down');
  r.sit = 1e6;
  wet.state.weather.rain = 0.4;
  wet.life.birds = true;
  wet.run(0.2);
  assert.notEqual(r.mode, 'perched', 'off when the rain starts');
  // a gale: the one on its way in gives up
  const gale = perchLife({ windSpeed: 45 });
  gale.life.summon('perch');
  const g = gale.life.raptors[0];
  gale.run(1);
  assert.ok(g && g.mode !== 'approach' && g.mode !== 'perched', 'no perching in a gale: ' + (g && g.mode));
  // by itself: only a bird that is already about, near enough, and only one
  const h = perchLife();
  seedRandom(h.ctx, 12);
  h.life._nextPerch = 0;
  h.run(0.1);
  assert.equal(h.life.raptors.filter((x) => x.mode === 'approach' && x.sp.span < 0.001).length, 1, 'a falcon comes in by itself');
  assert.ok(h.life._nextPerch >= 300, 'and it is minutes before the next chance');
  for (let i = 0; i < 3; i++) h.life.summon('raptor');
  assert.ok(h.life.raptors.filter((x) => x.sp.span > 0.002).every((x) => x.mode !== 'approach'), 'the big soaring birds stay up');
  const dark = perchLife();
  dark.state.astro.sunAltDeg = -20;
  dark.life._nextPerch = 0;
  dark.run(0.1);
  assert.equal(dark.life.raptors.length, 0, 'none at night');
  h.life._nextPerch = 0;
  h.run(0.1);
  assert.equal(h.life.raptors.filter((x) => x.mode === 'approach' || x.mode === 'perched').length, 1, 'never two');
  // no tree (switched off): nothing to sit on
  const bare = perchLife();
  bare.life.perchAt = () => null;
  bare.life.summon('perch');
  bare.life.summon('raptor');
  bare.life._nextPerch = 0;
  bare.run(0.5);
  assert.ok(!bare.life.raptors.some((x) => x.mode === 'approach' || x.mode === 'perched'));
  // main.js gives life the perch from the tree, and the renderer draws the near bird after the tree
  assert.ok(readSrc('main.js').includes('const p = renderer.fg && renderer.fg.perchEye(i);'));
  assert.ok(readSrc('main.js').includes('life.perchCount = () => (renderer.fg ? renderer.fg.perchCount() : 0);'));
  const rn = readSrc('engine/renderer.js');
  assert.ok(/this\.fg\.draw\(state\);[^}]*\}\n      this\._setClip\(clip\);\n      this\._spritePass\(state, true\);/.test(rn) && rn.includes('this.fg.draw(state);\n          this._spritePass(state, true);'), 'in both kinds of frame');
});

// ---------------------------------------------------------------- the motion's clock (birds, leaves, the tree)
// A frame that came seconds late moved every bird across the whole gap at once, and a gap over 2 s made the falling
// leaves start over: on screen, birds and leaves vanished and appeared somewhere else.
function steady(c, from, n, ms) {
  let now = from;
  for (let i = 0; i < n; i++) c.tick((now += ms));
  return now;
}

test('a late frame moves birds and leaves on a little, never across the whole gap', () => {
  const { LE } = load(['services/clock.js']);
  const c = new LE.SceneClock(0);
  let now = steady(c, 0, 100, 50);
  near(c.t, 5, 1e-9, 'frames 50 ms apart keep real time');
  const before = c.t;
  c.tick((now += 3000)); // the PC busy for 3 s
  const moved = c.t - before;
  assert.ok(moved <= LE.SceneClock.MIN_CAP_MS / 1000 + 1e-9, `3 s late: ${moved} s of motion in one frame`);
  assert.ok(moved >= 0.05, 'but it does move on');
  const after = c.t;
  steady(c, now, 20, 50);
  near(c.t - after, 1, 1e-9, 'and keeps real time again at once');
});

test('a pause moves nothing on: the next frame goes on from the held picture', () => {
  const { LE } = load(['services/clock.js']);
  const c = new LE.SceneClock(0);
  let now = steady(c, 0, 40, 50);
  const held = c.t;
  now += 10 * 60e3; // ten minutes in an app
  c.resume(now);
  c.tick((now += 50));
  near(c.t - held, 0.05, 1e-9, 'one frame on');
});

test('a chip that is slow all the time keeps real time', () => {
  const { LE } = load(['services/clock.js']);
  const c = new LE.SceneClock(0);
  const now = steady(c, 0, 15, 600);
  const t = c.t;
  steady(c, now, 10, 600);
  near(c.t - t, 6, 1e-9, 'frames 0.6 s apart, after a few of them');
  const d = new LE.SceneClock(0);
  steady(d, 0, 20, 120); // rest mode on a slow chip: fades 120 ms apart
  near(d.t, 2.4, 1e-9, 'frames 120 ms apart from the first');
});

test('the page moves birds and leaves on the motion clock, and a pause resumes it', () => {
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(!main.includes('simStart'), 'no clock that runs on through a pause');
  assert.ok(/lastState\.time = sceneClock\.tick\(now\);\s*stepLife\(lastState\);/.test(main), 'a fade sets the time first, then moves life');
  assert.ok(main.includes('const timeSec = sceneClock.tick(nowReal);'), 'a scene frame too');
  assert.ok(/sceneClock\.resume\(lastReal\);\s*env\.refreshSky\(\);/.test(main), 'a resume goes on from the held picture, with the sun where it is now');
  assert.ok(/renderer\.refreshSky\(\);\s*renderer\.forgetFrame\(\);/.test(main), 'and does not time the pause as a frame on the GPU');
  assert.ok(/renderer\.forgetFrame\(\);[^}]*renderer\.forgetPictures\(\);/.test(main), 'and draws the next scene whole, not from pictures kept before it');
  assert.ok(/renderer\.setArea\(restMs \? restArea : null\);\s*renderer\.onStill = showStill;\s*const drew = renderer\.render\(state, dt\);/.test(main),
    'the free screen\'s part of the width reaches the renderer, in the app\'s rest only');
  // measured on the UHD 730: at 20 fades a second the free screen took 14–16 % of the chip, as much as the old rest
  assert.ok(/if \(restMs && restArea\) rate = Math\.min\(rate, FADE_FPS\);/.test(main), 'and its fades come at the dissolve\'s rate, 10 a second');
});

// Two screens, an app in front on one: the other screen stood still too, and a whole screen of desktop not moving
// beside the app looked wrong (2026-11-10), so from 2.3.0 to 2.6.0 it moved gently, drawn again on its own. Since
// 2026-11-22 the app holds every screen still instead (the next tests); the page still draws a part of the width when asked.
test('rest with a part of the width draws the scene again only there', () => {
  const { r, gl } = newRendererWithFence();
  const calls = [];
  Object.assign(gl, {
    READ_FRAMEBUFFER: 10,
    DRAW_FRAMEBUFFER: 11,
    FRAMEBUFFER: 12,
    COLOR_BUFFER_BIT: 1,
    NEAREST: 2,
    bindFramebuffer: (t, f) => calls.push(['bind', t, f]),
    blitFramebuffer: (...a) => calls.push(['blit', ...a]),
  });
  r.w = 3840;
  r.h = 1080;
  r.pictureBands = 8;
  r.pictureA = { fbo: 'A' };
  r.pictureB = { fbo: 'B' };
  r.pictureNext = { fbo: 'N' };
  const bands = [];
  r._compositePass = (s, meter, band) => bands.push(band);
  const picture = () => {
    calls.length = 0;
    bands.length = 0;
    r._pictureJob = { state: { time: 5 }, time: 5, y: 0, fresh: true };
    r._pictureStep(); // the frame it begins
    assert.equal(bands.length, 0, 'nothing drawn in the frame that begins it');
    while (r._pictureJob.y < r.h) r._pictureStep();
  };

  r.setArea([0.5, 1]);
  picture();
  const blits = calls.filter((c) => c[0] === 'blit');
  assert.equal(blits.length, 1, 'the latest picture is copied into the next one, once');
  assert.deepEqual(blits[0].slice(1, 9), [0, 0, 3840, 1080, 0, 0, 3840, 1080], 'whole');
  assert.ok(calls.some((c) => c[0] === 'bind' && c[1] === 10 && c[2] === 'B') && calls.some((c) => c[0] === 'bind' && c[1] === 11 && c[2] === 'N'), 'from the latest, into the next');
  assert.ok(bands.length >= 8, `${bands.length} bands`);
  for (const b of bands) assert.deepEqual([b.x, b.w], [1920, 1920], 'only the right-hand screen');
  assert.equal(bands.reduce((s, b) => s + b.h, 0), 1080, 'all of its height');

  r.setArea([0, 0.5]);
  picture();
  for (const b of bands) assert.deepEqual([b.x, b.w], [0, 1920], 'the app went to the other screen');

  r.setArea(null);
  picture();
  assert.equal(calls.filter((c) => c[0] === 'blit').length, 0, 'drawn whole: nothing to copy');
  for (const b of bands) assert.deepEqual([b.x, b.w], [0, 3840], 'all of the width');

  r.setArea([0.7, 0.2]);
  assert.equal(r._area, null, 'an empty part is no part');

  r._pictureReady = true;
  r._pictureJob = { y: 0 };
  r.forgetPictures();
  assert.equal(r._pictureReady, false, 'after a pause the kept pictures are old');
  assert.equal(r._pictureJob, null);
});

test('the page takes the part of the width to draw again in rest, and nothing else', () => {
  const h = load(['config.js', 'services/host.js'], { search: '?host=1' });
  h.ctx.document.createElement = () => ({ remove() {} });
  h.ctx.document.head = { appendChild: (s) => s.onload() };
  let now = 1; // the page's clock never reads 0
  h.ctx.performance = { now: () => now };
  const got = [];
  h.ctx.leSetArea = (a) => got.push(['area', a && [...a]]);
  h.ctx.leSetSlowFrames = (ms) => got.push(['slow', ms]);
  h.ctx.livelyWallpaperPlaybackChanged = (p) => got.push(['paused', p.IsPaused]);
  h.ctx.__leReady = true;
  h.tick();
  now = 7000; // settled
  const say = (pace, opts) => {
    got.length = 0;
    h.ctx.leHostState(pace, opts);
    h.tick();
    return got;
  };
  assert.deepEqual(say('rest', { area: [0.5, 1] }), [['area', [0.5, 1]], ['slow', 2000], ['paused', false]]);
  assert.deepEqual(say('rest', { area: [0.5, 1] }), [], 'the same again changes nothing');
  assert.deepEqual(say('rest', { area: [0, 0.5] }), [['area', [0, 0.5]], ['slow', 2000], ['paused', false]], 'the app went to the other screen');
  assert.deepEqual(say('rest', {})[0], ['area', null], 'rest while the PC is busy draws all of it');
  assert.deepEqual(say('still', {}), [['area', null], ['slow', 0], ['paused', true]], 'an app in front with no free screen');
  assert.deepEqual(say('live', { area: [0.5, 1] }), [['area', null], ['slow', 0], ['paused', false]], 'an area means nothing outside rest');
  for (const bad of [[0.6, 0.4], [0, 2], ['a', 1], [0.5], 'left']) {
    say('rest', { area: [0.25, 0.75] });
    assert.deepEqual(say('rest', { area: bad })[0], ['area', null], JSON.stringify(bad));
  }
});

// The free second screen moving gently while you worked looked like the wallpaper never stopped (the user, 2026-11-22:
// "when screen one is blocked the other monitor keeps going"). They chose every screen still while an app is in front,
// with the light redrawn once a minute.
test('an app in front holds every screen still, with a new picture once a minute; locked or paused, none at all', () => {
  const h = load(['config.js', 'services/host.js'], { search: '?host=1' });
  h.ctx.document.createElement = () => ({ remove() {} });
  h.ctx.document.head = { appendChild: (s) => s.onload() };
  let now = 1;
  h.ctx.performance = { now: () => now };
  const got = [];
  h.ctx.leSetArea = (a) => got.push(['area', a && [...a]]);
  h.ctx.leSetSlowFrames = (ms) => got.push(['slow', ms]);
  h.ctx.leSetHold = (ms) => got.push(['hold', ms]);
  h.ctx.livelyWallpaperPlaybackChanged = (p) => got.push(['paused', p.IsPaused]);
  h.ctx.__leReady = true;
  h.tick();
  now = 7000;
  const say = (pace) => {
    got.length = 0;
    h.ctx.leHostState(pace, {});
    h.tick();
    return got;
  };
  assert.deepEqual(say('hold'), [['area', null], ['slow', 0], ['hold', 60000], ['paused', true]], 'an app in front');
  assert.deepEqual(say('still'), [['area', null], ['slow', 0], ['hold', 0], ['paused', true]], 'locked or paused: no new pictures');
  assert.deepEqual(say('live'), [['area', null], ['slow', 0], ['hold', 0], ['paused', false]], 'back on the desktop');
  assert.deepEqual(say('rest'), [['area', null], ['slow', 2000], ['hold', 0], ['paused', false]], 'busy PC, desktop in front');
  // the page: pausing starts the minute, coming back stops it, and the picture is begun and drawn by the renderer
  const main = readSrc('main.js');
  assert.ok(/pausedPanelTimer = setInterval\(updateIfPaused, 5000\);\s*planHold\(\);/.test(main), 'a pause plans the next picture');
  assert.ok(/\} else \{\s*stopHold\(\);/.test(main), 'a resume stops it');
  assert.ok(/sceneClock\.resume\(nowReal\);\s*env\.refreshSky\(\);\s*updateMoonView\(\);\s*const state = env\.update\(LE\.clock\.now\(\), dt, sceneClock\.t, Math\.min\(gap, 600\)\);/.test(main),
    'the light and weather now, the scene\'s own time standing');
  assert.ok(main.includes('if (!renderer.holdBegin(state, dt)) return planHold();') && main.includes('renderer.frameDone() && renderer.holdStep(lastState)'),
    'one band a frame, each after the GPU has finished the last');
  // the app's side: an app in front is "hold", never the old gentle rest on a free screen
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(/if \(work\) return Hold;/.test(cs) && !cs.includes('FreeArea') && !cs.includes('area: ['), 'the app asks for hold, with no free screen');
});

test('held still, the new picture is drawn a band at a time off the screen and shown in one frame', () => {
  const { r, gl, advance, signal } = newRendererWithFence();
  const draws = [];
  r.status = 'running';
  r.w = 3840;
  r.h = 1080;
  r.pictureBands = 8;
  r.pictureA = { fbo: 'A', tex: ['a'] };
  r.pictureB = { fbo: 'B', tex: ['b'] };
  r.pictureNext = { fbo: 'N', tex: ['n'] };
  r._compositePass = (s, meter, band) => draws.push(['band', band && band.y, band && band.h]);
  r.drawFade = (f) => draws.push(['screen', f, r.pictureB.fbo]);
  r._volumePass = () => draws.push(['volume']);
  r._shadow = { y: 0 };
  let shadowSteps = 0;
  r._shadowStep = () => shadowSteps++;
  r._pictureJob = { state: { time: 5 }, time: 5, y: 0, fresh: true };
  r._holdVolPasses = 3; // as holdBegin leaves it
  let frames = 0;
  while (!r.holdStep({ time: 5 })) {
    frames++;
    assert.ok(frames < 40, 'it ends');
    assert.ok(!draws.some((d) => d[0] === 'screen'), 'nothing on the screen while the bands are drawn');
  }
  const bands = draws.filter((d) => d[0] === 'band');
  assert.deepEqual(draws.slice(0, 3).map((d) => d[0]), ['volume', 'volume', 'volume'], 'first the clouds catch up, one pass a frame');
  assert.equal(draws.filter((d) => d[0] === 'volume').length, 3, 'three of them');
  assert.equal(bands.reduce((s, b) => s + b[2], 0), 1080, 'the bands cover the whole height');
  assert.ok(bands.every((b) => b[2] <= 1080 / 8 + 1), 'each an eighth of it at most');
  assert.deepEqual(draws[draws.length - 1], ['screen', 1, 'N'], 'then the new picture goes on the screen whole, at once');
  assert.equal(draws.filter((d) => d[0] === 'screen').length, 1, 'in one frame');
  assert.ok(shadowSteps >= bands.length, 'a shadow refresh moves on with the bands');
  assert.equal(r._pictureJob, null);
  assert.ok(r.holdStep({ time: 5 }), 'nothing more to draw');
  // a shadow chunk while held is a small one, as on the desktop: the app in front must never wait
  r._bgPacer = { targetMs: 0, maxPx: 0 };
  r.setSlowMode(true, true, true);
  assert.equal(r._bgPacer.targetMs, 4);
  r.setSlowMode(true, true);
  assert.equal(r._bgPacer.targetMs, 25, 'rest keeps its bigger chunks');
});

test('a long step keeps the falling leaves going instead of starting them over', () => {
  const { fg, run } = newForeground();
  run(12, 36, [1, 0]);
  const seeds = fg.drift.map((L) => L.seed);
  assert.ok(seeds.length > 5, 'leaves in the air');
  const st = { time: 12 + 2.4, treeKmh: 36, gustDir: [1, 0], season: [0, 1, 0, 0], astro: { dayOfYear: 310 } };
  fg.update(st); // a chip that draws about once a second: a late frame moves on 2.4 s
  const still = seeds.filter((k) => fg.drift.some((L) => L.seed === k)).length;
  assert.ok(still >= seeds.length * 0.5, `${still} of ${seeds.length} still falling, not all gone at once`);
});

// Measured across a pause, one frame seemed to take many seconds on the GPU, and the frames after it were spaced
// that far apart: after every return to the desktop the wallpaper stood nearly still for minutes (seen 2026-11-10).
test('a pause is not counted as time on the GPU', () => {
  const { r, advance, signal } = newRendererWithFence();
  r.gpuBusyMs = 12;
  r._fenceFrame();
  advance(10);
  assert.equal(r.frameDone(), false, 'on the GPU when the wallpaper paused');
  signal(true);
  advance(60000); // a minute in an app: nobody looks
  r.forgetFrame(); // the page goes on
  assert.equal(r.frameDone(), true, 'finished long ago');
  near(r.gpuBusyMs, 12, 1e-9, 'the minute away is not the frame’s cost');
  r._fenceFrame();
  advance(16);
  assert.equal(r.frameDone(), true);
  near(r.gpuBusyMs, 12 + (8 - 12) * 0.2, 1e-9, 'the next frame is measured as usual');
});

test('a slow frame watched at every refresh still counts in full', () => {
  const { r, advance, signal } = newRendererWithFence();
  r._fenceFrame();
  for (let t = 0; t < 400; t += 16) {
    assert.equal(r.frameDone(), false);
    advance(16);
  }
  signal(true);
  assert.equal(r.frameDone(), true);
  near(r.gpuBusyMs, 400 - 8, 1e-9, 'the GPU really was busy that long');
});

// ---------------------------------------------------------------- 2.4.0 steps 10 to 12
/** A small baked view for the place finders: 400 by 200, a degree to nine pixels, level ground 5 km off unless told otherwise. */
function bakedView(over = {}) {
  const v = { w: 400, h: 200, pxAng: 0.002, horizonY: 0.5, camY: 2.8 };
  return { v, dist: () => 5, normalY: () => 0.95, bare: () => true, ...over };
}

test('the waterfall is put on the tallest steep bare rock face in view, below the snow, and carries more water after rain', () => {
  const { LE } = load(RENDER_FILES);
  const R = LE.Renderer;
  const cliff = (x, y) => x >= 198 && x <= 202 && y >= 80 && y < 140;
  const b = bakedView({ normalY: (x, y) => (cliff(x, y) ? 0.2 : 0.95) });
  const pick = (o = {}, maxY = 3.9) => R.pickFall(400, 40, 170, o.dist || b.dist, o.normalY || b.normalY, o.bare || b.bare, b.v, maxY);
  const f = pick();
  assert.ok(f, 'found');
  near(f.x, 0, 0.02, 'straight ahead');
  near(f.z, 5, 0.03, '5 km off');
  near(f.y, 2.8 + 39 * 0.002 * 5, 0.02, 'its top is the top of the face');
  near(f.foot, 2.8 - 20 * 0.002 * 5, 0.02, 'its foot the foot of the face');
  assert.equal(pick({ normalY: () => 0.95 }), null, 'no steep face, no fall');
  assert.equal(pick({ bare: () => false }), null, 'not down a forested slope');
  assert.equal(pick({}, 3.0), null, 'not above the snow, where it would be frozen all year');
  assert.equal(pick({ normalY: (x, y) => (cliff(x, y) && y < 90 ? 0.2 : 0.95) }), null, 'a face 100 m high is too small to carry one');
  assert.equal(pick({ dist: () => 14 }), null, 'nor one too far off to see');
  // a face broken by a nearer ridge half way up is two faces, not one
  const split = pick({ dist: (x, y) => (y < 110 ? 5 : 6.5) });
  assert.ok(split && split.y - split.foot < 0.35, 'two faces: ' + (split.y - split.foot).toFixed(2));
  // of two faces the one that stands taller in the picture
  const two = pick({ normalY: (x, y) => (cliff(x, y) || (x >= 98 && x <= 102 && y >= 100 && y < 130) ? 0.2 : 0.95) });
  near(two.x, 0, 0.02, 'the taller of two');
  assert.equal(R.fallFlow(0), 0.3, 'a thread in dry weather');
  assert.equal(R.fallFlow(1), 1, 'in spate after rain');
  assert.ok(R.fallFlow(0.5) > R.fallFlow(0.2) && R.fallFlow(7) === 1);
  const sh = readSrc('engine/shaders/composite.js');
  assert.ok(sh.includes('float wide = mix(0.0012, 0.0045, uFallFlow) * (0.6 + 0.8 * along);'), 'wider with more water, and towards its foot');
  assert.ok(sh.includes('if (uFallFlow > 0.0 && !ledge) alb = mix(alb, vec3(0.78, 0.83, 0.88), waterfall(pos) * (1.0 - snow) * (1.0 - canopy));'), 'white water on the rock; hidden under snow');
  assert.ok(sh.includes('abs(dot(rel, sight)) > 0.4'), 'only on its own face, not on ridges in front of it or behind');
  const src = readSrc('engine/renderer.js');
  assert.ok(src.includes('this._findFall();') && src.includes("p.set('uFallFlow', fall && this.cfg.waterfall !== false ? Renderer.fallFlow(w.wet) : 0);"));
  // cloud shadows crossing the hills were there already: the deck's own density along the way to the sun
  assert.ok(sh.includes('float cloudShadow(vec3 pos) {') && sh.includes('vec3 p = pos + L / ly * (hMid - pos.y);'));
});

test('festival nights: Tihar and Diwali by the year, every house lit with oil lamps, fireworks over the villages', () => {
  const { LE } = load(['engine/environment.js']);
  const fest = (y, m, d, h) => LE.Environment.festival(new Date(y, m - 1, d, h, 0, 0));
  assert.equal(fest(2026, 11, 8, 20), 1, 'the night of Laxmi Puja');
  assert.equal(fest(2026, 11, 9, 3), 1, 'still that night after midnight');
  assert.equal(fest(2026, 11, 7, 21), 0.5, 'the evening before');
  assert.equal(fest(2026, 11, 9, 20), 0.7, 'the evening after');
  assert.equal(fest(2026, 11, 10, 20), 0.5, 'Bhai Tika');
  assert.equal(fest(2026, 11, 11, 20), 0, 'over');
  assert.equal(fest(2026, 11, 6, 20), 0, 'not yet');
  assert.equal(fest(2026, 5, 15, 22), 0, 'an ordinary night');
  assert.equal(fest(2027, 10, 29, 22), 1, 'it moves with the moon: 2027');
  assert.equal(fest(2025, 10, 20, 22), 1, '2025');
  assert.equal(fest(2050, 11, 1, 22), 0, 'a year not in the table: no festival, never a guess');
  assert.ok(readSrc('engine/environment.js').includes('s.festival = Environment.festival(s.now);'));
  // the lamps
  const sh = readSrc('engine/shaders/composite.js');
  assert.ok(sh.includes('float fest = uFestival > 0.001 ? step(fract(id * 9.1), uFestival) : 0.0;'), 'that share of the houses');
  assert.ok(sh.includes('float on = clamp(evening + allNight + earlyRiser + fest, 0.0, 1.0);') && sh.includes('on *= max(lit, max(allNight, fest));'), 'lit all night');
  assert.ok(sh.includes('c = mix(c, vec3(1.0, 0.56, 0.22), fest);') && sh.includes('* (1.0 + 1.5 * fest);'), 'warmer and brighter');
  assert.ok(readSrc('engine/renderer.js').includes("p.set('uFestival', this.cfg.life === false || this.cfg.lights === false ? 0 : Math.max(state.festival || 0, this.festForce || 0));"), 'part of the village lights');
  // the fireworks
  const night = (over = {}, festival = 1) => {
    const h = hills(21, over);
    h.state.festival = festival;
    h.life.villageSmoke = false;
    seedRandom(h.ctx, 11);
    return h;
  };
  const count = (h, seconds = 900) => {
    const seen = new Set();
    h.run(seconds, () => h.life.fireworks.forEach((f) => seen.add(f)));
    return seen.size;
  };
  const main = count(night());
  assert.ok(main >= 20 && main <= 90, 'on the night itself, in 15 minutes: ' + main);
  const beside = count(night({}, 0.5));
  assert.ok(beside >= 2 && beside < main, 'fewer on the evenings around it: ' + beside);
  assert.equal(count(night({}, 0)), 0, 'none on an ordinary night');
  assert.equal(count(night({ rain: 0.5 })), 0, 'none in rain');
  assert.equal(count(night({ fog: 0.9 })), 0, 'none in fog');
  const dark = night();
  dark.life.lights = false;
  assert.equal(count(dark), 0, 'none with the village lights turned off');
  const day = hills(12);
  day.state.festival = 1;
  assert.equal(count(day), 0, 'none by day');
  // one rocket: up from a village, slowing to the top of its rise, then a ball of sparks there
  const h = night();
  const f = h.life._newFirework();
  const home = h.life.smokeSources.reduce((a, b) => (Math.hypot(b.x - f.at[0], b.z - f.at[2]) < Math.hypot(a.x - f.at[0], a.z - f.at[2]) ? b : a));
  assert.ok(Math.hypot(home.x - f.at[0], home.z - f.at[2]) < 0.045, 'from a village');
  assert.ok(f.height >= 0.25 && f.height <= 0.4 && f.radius >= 0.15 && f.radius <= 0.2 && f.life <= 3.4, 'big enough to see its sparks from 9 to 16 km');
  const yAt = (age) => h.LE.Life.fireworkAt({ ...f, age })[1];
  near(yAt(-f.rise), f.at[1], 1e-9, 'from the ground');
  near(yAt(0), f.at[1] + f.height, 1e-9, 'to its height');
  assert.ok(yAt(-f.rise * 0.5) - yAt(-f.rise) > yAt(0) - yAt(-f.rise * 0.5), 'slowing as it climbs');
  near(yAt(1), yAt(0), 1e-9, 'the burst stays where it went off');
  h.life.fireworks = [Object.assign(f, { age: 0.5 })];
  h.life._write(h.state);
  const sp = sprites(h.life).filter((x) => x.type === 10);
  assert.equal(sp.length, 1);
  const p = h.LE.Life.fireworkAt(f);
  const dist = Math.hypot(p[0], p[1] - h.view.camY, p[2]);
  near(sp[0].f[11], f.radius / dist / h.view.pxAng, 1e-3, 'as big on the picture as a burst that size, that far off');
  assert.ok(sp[0].f[2] >= sp[0].f[11] * 2.2, 'with room for the sparks to sink');
  const ss = readSrc('engine/shaders/sprites.js');
  assert.ok(ss.includes('if (type == 10) {') && ss.includes('float outA = 1.0 - exp(-age * 3.0);') && ss.includes('vec2 sinkA = vec2(0.0, 0.1 * R * age * age);'));
  assert.ok(ss.includes('vec2 back = dir * outB - sinkB;') && ss.includes('vec2 dd = vLocal - back - ab * h;'), 'each spark a streak');
  assert.ok(ss.includes('if (t > 0.0 && t < dist) discard;'), 'a nearer ridge hides it');
  assert.ok(ss.includes('float few = clamp(R * R / 1200.0, 0.0025, 0.5);') && ss.includes('c *= fade * few * clamp(outA * outA * 2.5, 0.25, 1.0);'), 'far off it keeps its colour');
  // from the test panel: one every few seconds, and by day it first sets the clock to the evening
  const forced = night({}, 0);
  forced.life.festForce = 1;
  const many = count(forced, 120);
  assert.ok(many >= 15, 'the test panel: many in two minutes: ' + many);
  const panel = readSrc('ui/debugpanel.js');
  assert.ok(panel.includes("if (!s || s.sunAltDeg > -8) this._clock({ time: '20:30' }); R.festForce = life.festForce = 1;"), 'by day the panel makes it night');
});

test('more life: black kites over a near village or the slopes below, herds on the meadows by day, a monastery lamp at night, a helicopter now and then', () => {
  // kites
  const h = hills(12);
  h.life.birds = true;
  h.life.villageSmoke = false;
  const villageAt = { x: 0.3, y: 2.3, z: 0.9 };
  h.life.setSmokeSources([villageAt, { x: -3, y: 2.4, z: 8 }]);
  seedRandom(h.ctx, 21);
  const isKite = (r) => r.sp.span === 0.0015;
  let most = 0;
  let circled = 0;
  h.run(1500, () => {
    const kites = h.life.raptors.filter(isKite);
    most = Math.max(most, kites.filter((k) => k.mode !== 'leave').length); // (one on its way out does not count)
    for (const k of kites) {
      if (k.mode !== 'circle') continue;
      circled++;
      assert.ok(Math.hypot(k.pos[0] - villageAt.x, k.pos[2] - villageAt.z) < 0.17, 'over the village');
      assert.ok(k.pos[1] - villageAt.y >= 0.049 && k.pos[1] - villageAt.y <= 0.18, 'low over its roofs: ' + (k.pos[1] - villageAt.y).toFixed(3));
    }
  });
  assert.ok(most >= 1 && most <= 3, 'one or two: ' + most);
  assert.ok(circled > 100, 'and they circle there: ' + circled);
  const far = hills(12);
  far.life.birds = true;
  far.life.villageSmoke = false;
  far.life.setSmokeSources([{ x: -3, y: 2.4, z: 8 }]);
  seedRandom(far.ctx, 21);
  // a village too far off to see a kite over it: they hang over the slopes just below the viewpoint instead, where one
  // is five to nine pixels across (2026-11-18: with no village near, there were none, not even from the test panel)
  let overSlopes = 0;
  far.run(900, () => {
    for (const k of far.life.raptors.filter(isKite)) {
      if (k.mode !== 'circle') continue;
      overSlopes++;
      const d = Math.hypot(k.pos[0], k.pos[2]);
      assert.ok(d > 0.15 && d < 0.5, 'out from the viewpoint: ' + d.toFixed(2));
      assert.ok(k.pos[1] < far.view.camY - 0.04 && k.pos[1] > far.view.camY - 0.17, 'below the eye: ' + (k.pos[1] - far.view.camY).toFixed(3));
      const span = 0.0015 / Math.hypot(k.pos[0], k.pos[1] - far.view.camY, k.pos[2]) / far.view.pxAng;
      assert.ok(span > 4.5, 'big enough to see: ' + span.toFixed(1) + ' px');
    }
  });
  assert.ok(overSlopes > 50, 'they come all the same: ' + overSlopes);
  far.life.raptors = far.life.raptors.filter((r) => !isKite(r));
  far.life.summon('kite');
  assert.equal(far.life.raptors.filter(isKite).length, 1, 'and the test panel calls one up');
  const nightK = hills(23);
  nightK.life.birds = true;
  nightK.life.villageSmoke = false;
  nightK.life.setSmokeSources([villageAt]);
  nightK.run(300, () => assert.equal(nightK.life.raptors.filter(isKite).length, 0, 'none at night'));

  // herds
  const g = hills(12);
  g.life.villageSmoke = false;
  const n = [0.12, 0, 0.1];
  n[1] = Math.sqrt(1 - n[0] * n[0] - n[2] * n[2]);
  const meadow = { x: 0.3, y: 2.5, z: 1.4, n };
  seedRandom(g.ctx, 31);
  g.life.setPastures([meadow]);
  const herd = g.life.herds[0];
  assert.ok(herd.animals.length >= 4 && herd.animals.length <= 8, herd.animals.length + ' animals');
  let moved = 0;
  let last = herd.animals.map((a) => [a.x, a.z]);
  g.run(1200, () => {
    herd.animals.forEach((a, i) => {
      const step = Math.hypot(a.x - last[i][0], a.z - last[i][1]);
      assert.ok(step <= 0.00025 + 1e-9, 'a slow walk at most');
      moved += step;
      assert.ok(Math.hypot(a.x, a.z) <= 0.0301, 'within 30 m of the middle of the herd');
      const p = g.LE.Life.animalAt(herd, a);
      near((p[0] - meadow.x) * n[0] + (p[1] - meadow.y) * n[1] + (p[2] - meadow.z) * n[2], 0, 1e-9, 'on the slope of the meadow');
    });
    last = herd.animals.map((a) => [a.x, a.z]);
  });
  assert.ok(moved > 0.05, 'they wander: ' + (moved * 1000).toFixed(0) + ' m between them in 20 minutes');
  g.state.snowLine = 5;
  g.life._write(g.state);
  const beasts = () => sprites(g.life).filter((x) => x.type === 11 && x.f[8] === 0);
  assert.equal(beasts().length, herd.animals.length, 'each one drawn');
  for (const b of beasts()) assert.ok(b.f[2] >= 1.2 && b.f[6] > 0 && b.f[6] <= 1, 'at least a pixel wide, fainter when really smaller');
  g.state.snowLine = 2.4;
  g.life._write(g.state);
  assert.equal(beasts().length, 0, 'not on snow');
  g.state.snowLine = 5;
  g.life.animals = false;
  g.life.update(1, g.state, g.view);
  assert.equal(beasts().length, 0, 'the switch');
  const dusk = hills(22);
  dusk.life.villageSmoke = false;
  dusk.life.setPastures([meadow]);
  dusk.state.snowLine = 5;
  dusk.life.update(1, dusk.state, dusk.view);
  assert.equal(sprites(dusk.life).filter((x) => x.type === 11 && x.f[8] === 0).length, 0, 'taken in at night');

  // the monastery
  const lamp = (hh, glow, lights = true) => {
    const m = hills(hh);
    m.life.villageSmoke = false;
    m.life.lights = lights;
    m.life.setGompa({ x: 1, y: 3.1, z: 6 });
    m.state.lampGlow = glow;
    m.state.snowLine = 5;
    m.life.update(1, m.state, m.view);
    return sprites(m.life).filter((x) => x.type === 11 && x.f[8] === 1);
  };
  assert.equal(lamp(22, 1).length, 1, 'its lamp at night');
  assert.equal(lamp(12, 0).length, 0, 'not by day');
  assert.equal(lamp(22, 1, false).length, 0, 'it goes with the village lights');

  // the helicopter
  const s = skyLife(12, 0);
  seedRandom(s.ctx, 41);
  for (let k = 0; k < 30; k++) {
    const c = s.life._newHeli(false);
    const at = (c2) => s.LE.Life.heliAt(c2);
    const p0 = at(c);
    assert.ok(Math.abs(Math.atan2(p0[0], p0[2])) > s.view.hfov / 2, 'it comes in from out of sight');
    let nearest = 1e9;
    for (let q = c.s; q <= c.s1; q += 0.05) nearest = Math.min(nearest, Math.hypot(c.C[0] + c.dir[0] * q, c.C[1] + c.dir[1] * q));
    // near enough to be seen for what it is: at 2.5 to 7 km it was a dot 6 px long (the user, 2026-11-17)
    assert.ok(nearest > 0.7 && nearest <= 2.21, 'a km or two off: ' + nearest.toFixed(1));
    assert.ok(c.y >= s.view.camY - 0.09 * nearest / 0.95 && c.y <= s.view.camY + 0.21 * nearest / 0.95, 'about the height of the eye, inside the picture');
    assert.ok([0, 1, 2].includes(c.paint), 'in one of three paints');
  }
  // on the picture: tens of pixels long, with room in its patch for its lights; by day they are off, by night on,
  // the red one flashing; and it is drawn at the birds' frame rate while it crosses
  const heliSprite = (hour) => {
    const n = skyLife(hour, 0);
    seedRandom(n.ctx, 3);
    n.life.summon('helicopter');
    const flashes = new Set();
    let f = null;
    for (let k = 0; k < 40; k++) {
      n.life.update(0.05, n.state, n.view);
      f = sprites(n.life).find((x) => x.type === 11 && x.f[8] === 2).f;
      flashes.add(f[14]);
    }
    return { f, flashes, movers: n.life.movers };
  };
  const hd = heliSprite(12);
  assert.ok(hd.f[12] * 2 >= 17 && hd.f[12] * 2 <= 60, 'its length on the picture: ' + (hd.f[12] * 2).toFixed(0) + ' px');
  assert.ok(hd.f[2] > hd.f[12] + 5 && hd.f[3] > hd.f[12] * 0.45 + 5, 'room for the rotor and the lights');
  assert.equal(hd.f[13], 0, 'no lights by day');
  assert.ok(hd.movers >= 1, 'it moves, so it is drawn often');
  const hn = heliSprite(23);
  assert.equal(hn.f[13], 1, 'lights on at night');
  assert.ok(hn.flashes.has(0) && hn.flashes.has(1), 'the red light flashes');
  const sp = readSrc('engine/shaders/sprites.js');
  assert.ok(sp.includes('float cabin = ') && sp.includes('float boom = ') && sp.includes('float fin = ') && sp.includes('float disc = ') && sp.includes('float tailRotor = '), 'cabin, tail boom, fin, rotor and tail rotor');
  assert.ok(sp.includes('fragColor = vec4(grade(L * T + skyH * (1.0 - T)) * a + lamps, a);'), 'its lights are added to it');
  // the contrail by night: it was a black line over the stars; it hides less in the dark and is never darker than the sky
  assert.ok(sp.includes('* seen * alpha * mix(1.0, 0.4, uNight);') && sp.includes('lightC = max(lightC, skyLUT(rd) * 1.15);'), 'a trail is never darker than the sky behind it');
  {
  s.life.heli = s.life._newHeli(false);
  const before = s.LE.Life.heliAt(s.life.heli);
  s.life.update(1, s.state, s.view);
  const after = s.LE.Life.heliAt(s.life.heli);
  near(Math.hypot(after[0] - before[0], after[2] - before[2]), 0.045, 1e-6, '45 m/s');
  near(after[1], before[1], 1e-12, 'level');
  }
  let gone = false;
  for (let k = 0; k < 2000 && !gone; k++) {
    s.life.update(1, s.state, s.view);
    gone = !s.life.heli;
  }
  assert.ok(gone, 'and it leaves');
  s.life.summon('helicopter');
  assert.ok(s.life.heli, 'the test panel calls one up');
  s.life._write(s.state);
  assert.equal(sprites(s.life).filter((x) => x.type === 11 && x.f[8] === 2).length, 1);
  s.life.planes = false;
  s.life.update(1, s.state, s.view);
  assert.equal(s.life.heli, null, 'it goes with the aircraft switch');
  const wet = skyLife(12, 0);
  wet.state.weather.rain = 0.6;
  wet.life._nextHeli = 0;
  wet.life.update(1, wet.state, wet.view);
  assert.equal(wet.life.heli, null, 'none sets out in rain');
  // (2026-11-24, the user: "also i dont see any helicopter") one every 15 to 40 minutes by day, under a broken deck
  // too, and seen in the pictures held still while you work
  for (const seed of [1, 2, 3]) {
    const m = skyLife(12, 0);
    seedRandom(m.ctx, seed);
    m.life._nextHeli = 600;
    m.state.weather.coverage = 0.85;
    const flights = new Set();
    let shown = 0;
    for (let k = 0; k < 120; k++) {
      m.life.catchUpAir(60, m.state, m.view);
      if (m.life.heli) flights.add(m.life.heli);
      if (sprites(m.life).some((x) => x.type === 11 && x.f[8] === 2)) shown++;
    }
    assert.ok(flights.size >= 3 && flights.size <= 8, `seed ${seed}: ${flights.size} helicopters in two hours held`);
    assert.ok(shown >= flights.size, `seed ${seed}: in ${shown} pictures`);
  }

  // their places, found in the baked view
  const { LE } = load(RENDER_FILES);
  const R = LE.Renderer;
  const b = bakedView();
  const flat = () => [0, 1, 0];
  const grassAt = (x, y) => y >= 60 && y < 90 && ((x > 40 && x < 120) || (x > 280 && x < 360));
  const near2 = { ...b, dist: (x, y) => (y < 90 ? 2 : 6) };
  const P = R.pickPastures(400, 40, 170, near2.dist, flat, grassAt, b.v);
  assert.ok(P.length >= 2 && P.length <= 3, P.length + ' meadows');
  for (let i = 0; i < P.length; i++) for (let j = 0; j < i; j++) assert.ok(Math.hypot(P[i].x - P[j].x, P[i].z - P[j].z) > 0.4, 'apart');
  assert.equal(R.pickPastures(400, 40, 170, () => 6, flat, grassAt, b.v).length, 0, 'not so far off that an animal would not show');
  assert.equal(R.pickPastures(400, 40, 170, near2.dist, () => [0.6, 0.8, 0], grassAt, b.v).length, 0, 'not on a steep slope');
  assert.equal(R.pickPastures(400, 40, 170, near2.dist, flat, () => false, b.v).length, 0, 'only on grass');
  // a ridge 5 km off against land 12 km off, up to row 120; above it the far land, then sky
  const ridge = R.pickRidge(400, 40, 170, (x, y) => (y <= 120 ? 5 : y < 150 ? 12 : 0), b.v, 3.9);
  assert.ok(ridge, 'a ridge found');
  near(ridge.t, 5, 1e-9, 'on the nearer ridge');
  near(ridge.y, 2.8 + 20 * 0.002 * 5, 0.03, 'at its crest');
  assert.equal(R.pickRidge(400, 40, 170, () => 5, b.v, 3.9), null, 'a plain slope has no ridge line');
  assert.equal(R.pickRidge(400, 40, 170, (x, y) => (y <= 120 ? 5 : 0), b.v, 2.9), null, 'not above the snow');
  const src = readSrc('engine/renderer.js');
  assert.ok(src.includes('this.life.setPastures(this.pastures);') && src.includes('this.life.setGompa(this.gompa);'));
  const ss = readSrc('engine/shaders/sprites.js');
  assert.ok(ss.includes('if (type == 11) {') && ss.includes('if (t > 0.0 && t < dist * 0.985 - 0.03) discard;'), 'only a ridge clearly nearer hides them');
  // the switch for the animals, like the others
  assert.equal(load(['config.js']).LE.config.animals, true);
  assert.equal(load(['config.js'], { search: '?animals=0' }).LE.config.animals, false);
  assert.ok(readSrc('services/host.js').includes("animals: [c.animals, 'animals'],") && readSrc('main.js').includes('life.animals = cfg.animals !== false;'));
});

test('goats graze on the rock by the tree by day, stand on its top, walk off at dusk and in heavy rain, and come back from the left', () => {
  // 2026-11-18: "grazing animals is marked but i cant see any": the near slopes are all forest and a meadow far off
  // holds an animal under a pixel, so they graze where the eye can see them, on the rock with the tree
  const { LE } = load(RENDER_FILES);
  const h = testLife(12);
  const v = h.view;
  const a0 = (-0.672 * v.hfov) / 2;
  const site = [Math.sin(a0) * 28, -3.6, Math.cos(a0) * 28, 1.4]; // renderer.js TREE, treeSite()
  const al = Math.hypot(site[0], site[2]);
  const [ax, az] = [site[0] / al, site[2] / al];
  // a baked view of a level top at the foot of the tree, from 12 m to its left to the point, 5 m either side; beyond it
  // far land
  const W = Math.ceil(v.w * 0.32);
  const H = Math.ceil(v.h * 0.5);
  const dist = (x, y) => {
    const a = (x - 0.5 * v.w) * v.pxAng;
    const ty = (y - v.horizonY * v.h) * v.pxAng;
    const len = Math.hypot(Math.sin(a), ty, Math.cos(a));
    const T = site[1] / ty;
    if (!(T > 0)) return 6;
    const qx = Math.sin(a) * T - site[0];
    const qz = Math.cos(a) * T - site[2];
    const X = qx * az - qz * ax;
    const D = qx * ax + qz * az;
    if (X > -12 && X < 2.6 && D > -5 && D < 5) return (T * len) / 1000;
    return 6;
  };
  const M = LE.Renderer.ledgeMap(W, H, dist, () => 0.7, v, site);
  let seen = 0;
  for (let c = 0; c < M.h.length; c++) {
    if (M.h[c] !== M.h[c]) continue;
    if (M.h[c] > -1) {
      seen++;
      near(M.h[c], 0, 0.02, 'the top is level at the foot of the tree');
      near(M.grass[c], 0.7, 1e-5, 'and as grassy as it looked');
    }
  }
  assert.ok(seen > 200, seen + ' cells of the top seen');
  assert.ok(M.minX > -12.5 && M.minX < -5, 'seen from its left edge on the picture: ' + M.minX);

  const life = h.life;
  life._view = v;
  life.state = h.state;
  life.birds = false;
  life.setLedge(M);
  seedRandom(h.ctx, 4);
  const onTop = (g) => Math.abs(g.Y) < 0.02 && life._goatGround(g.X, g.D);
  life.update(1, h.state, v);
  assert.ok(life.goats.length >= 2 && life.goats.length <= 4, 'a herd there at once by day: ' + life.goats.length);
  let walked = 0;
  let grazed = 0;
  for (let t = 0; t < 1800; t++) {
    life.update(1, h.state, v);
    for (const g of life.goats) {
      if (g.mode === 'arrive' || g.mode === 'leave') continue;
      assert.ok(onTop(g), `on the top: ${g.X.toFixed(2)}, ${g.D.toFixed(2)}, ${g.Y.toFixed(3)} (${g.mode})`);
      assert.ok(Math.hypot(g.X, g.D) >= 2.1, 'clear of the trunk');
      if (g.stride > 0.5) walked++;
      if (g.head > 0.8) grazed++;
    }
  }
  assert.ok(grazed > walked * 2 && walked > 50, `mostly grazing (${grazed}), walking now and then (${walked})`);
  // no flat sprites any more (goats.js draws them in 3D); a walking goat in view still asks for the birds' frame rate
  life._write(h.state);
  assert.equal(sprites(life).filter((x) => x.type === 12).length, 0, 'not drawn as sprites');
  const g0 = life.goats[0];
  const was = g0.stride;
  g0.stride = 1;
  assert.ok(life._goatsWalking() >= 1, 'a walking goat counts as moving');
  g0.stride = was;
  // dusk: they walk off to the left and are gone; none comes by night
  h.state.astro.sunAltDeg = 0;
  life.update(1, h.state, v);
  assert.ok(life.goats.every((g) => g.mode === 'leave'), 'off at dusk');
  for (let t = 0; t < 300; t++) life.update(1, h.state, v);
  assert.equal(life.goats.length, 0, 'gone');
  h.state.astro.sunAltDeg = -20;
  for (let t = 0; t < 3600; t++) life.update(1, h.state, v);
  assert.equal(life.goats.length, 0, 'none by night');
  // by day again they come back, walking in from beyond the left of the picture
  h.state.astro.sunAltDeg = 30;
  let back = null;
  for (let t = 0; t < 2000 && !back; t++) {
    life.update(1, h.state, v);
    if (life.goats.length) back = life.goats[0];
  }
  assert.ok(back && back.mode === 'arrive', 'back by day');
  const pr = life._project(...life._goatWorld(back.X, back.D, back.Y));
  assert.ok(pr.sx < 0, 'from off the picture: ' + pr.sx.toFixed(0));
  for (let t = 0; t < 120; t++) life.update(1, h.state, v);
  assert.ok(life.goats.some((g) => g.mode !== 'arrive'), 'and on to the grass');
  // heavy rain sends them off; the switch takes them at once
  h.state.weather.rain = 0.6;
  life.update(1, h.state, v);
  assert.ok(life.goats.every((g) => g.mode === 'leave'), 'off in the rain');
  h.state.weather.rain = 0;
  life.summon('goats');
  assert.ok(life.goats.length >= 2 && life.goats.every((g) => g.mode === 'graze'), 'the test panel puts a herd there');
  life.animals = false;
  life.update(1, h.state, v);
  assert.equal(life.goats.length, 0, 'Grazing animals off: none');
  // the renderer finds the rock after the bake and hands it over; the sprite: rock in front hides it
  const src = readSrc('engine/renderer.js');
  assert.ok(src.includes('this._findLedge();') && src.includes('if (this.life) this.life.setLedge(this.ledge);'));
  assert.ok(readSrc('main.js').includes('life.setLedge(renderer.ledge);'));
  assert.ok(!readSrc('engine/shaders/sprites.js').includes('type == 12'), 'the flat goat is gone');
});

test('a goat is a lit 3D body: it stands on its hooves, grazes with its mouth at the grass, walks with each foot in turn, and kids have no horns', () => {
  // 2026-11-18, the user on the flat goat: "goat is in 2nd mode itr should be 3d", "goat looks like cardboard"
  const { LE } = load(['engine/gl.js', 'engine/goats.js']);
  const FL = LE.Goats.FLOATS;
  const base = { X: 0, D: 0, Y: 0, h: 0, head: 0, stride: 0, phase: 0, clock: 3, seed: 0.5, size: 1 };
  const build = (g, ground = () => 0) => {
    const out = new Float32Array(4096 * FL);
    const lofts = [];
    const pose = LE.goatPose({ ...base, ...g }, ground);
    const n = LE.goatMesh(pose, out, 0, LE.goatMesh.IDENTITY, lofts);
    return { pose, out, n, lofts };
  };
  const ref = build({});
  assert.ok(ref.n > 800 && ref.n < 2000, 'a body of ' + ref.n + ' points');
  // the same rings in every pose and for every goat, so one index list serves them all
  for (const g of [{ head: 1 }, { stride: 1, phase: 2 }, { seed: 0.05, size: 0.6 }, { seed: 0.95 }, { clock: 77 }]) {
    const b = build(g);
    assert.equal(b.n, ref.n, 'same number of points: ' + JSON.stringify(g));
    assert.deepEqual(b.lofts, ref.lofts);
    for (let i = 0; i < b.n; i++) {
      const o = i * FL;
      for (let k = 0; k < 14; k++) assert.ok(Number.isFinite(b.out[o + k]), 'finite');
      near(Math.hypot(b.out[o + 3], b.out[o + 4], b.out[o + 5]), 1, 1e-3, 'unit normals');
    }
  }
  // standing: all four soles on the ground, each under its knee or hock, a grown goat about 0.7 m at the withers
  const top = Math.max(...Array.from({ length: ref.n }, (_, i) => (ref.out[i * FL + 6] === 0 && ref.out[i * FL + 12] === 0 ? ref.out[i * FL + 1] : -1)));
  near(top, 0.69, 0.03, 'height at the withers');
  for (const L of ref.pose.legs) {
    near(L.G[1], 0, 1e-6, 'sole on the ground');
    assert.ok(L.M[1] > L.F[1] && L.T[1] > L.M[1], 'joints one above the other');
    assert.ok(L.fore ? L.M[0] > L.F[0] - 0.03 : L.M[0] < L.F[0], 'the hock behind the foot, the knee over it');
  }
  // grazing its mouth is at the grass; looking up its head is high
  const graze = build({ head: 1 }).pose;
  assert.ok(graze.muzzle[1] < 0.09, 'mouth at the grass: ' + graze.muzzle[1].toFixed(3));
  assert.ok(build({ head: 0 }).pose.muzzle[1] > 0.55, 'head up');
  // walking: each foot in turn; at any moment at least two on the ground, and a lifted one clear of it
  let minDown = 4;
  let maxLift = 0;
  for (let ph = 0; ph < Math.PI * 2; ph += 0.1) {
    const legs = build({ stride: 1, phase: ph }).pose.legs;
    minDown = Math.min(minDown, legs.filter((L) => L.G[1] < 1e-6).length);
    maxLift = Math.max(maxLift, ...legs.map((L) => L.G[1]));
  }
  assert.ok(minDown >= 2 && maxLift > 0.05, `feet down ${minDown}, highest lift ${maxLift.toFixed(3)} m`);
  // on a slope each foot stands on the rock under it
  const slope = build({}, (x) => 0.2 * x).pose.legs;
  for (const L of slope) near(L.G[1], 0.2 * L.G[0], 0.02, 'on the slope');
  // a kid has no horns and no beard; a buck has long horns
  assert.equal(build({ seed: 0.05 }).pose.hornL, 0);
  assert.equal(build({ seed: 0.05 }).pose.beard, false);
  assert.ok(build({ seed: 0.9 }).pose.hornL > build({ seed: 0.3 }).pose.hornL);
  // drawn in 3D, lit as the tree is, beyond the tree before it and nearer than the tree after it, in every frame path
  const rs = readSrc('engine/renderer.js');
  assert.equal(rs.split('this.goats.draw(state, false);').length - 1, 2);
  assert.equal(rs.split('this.goats.draw(state, true);').length - 1, 2);
  assert.ok(rs.indexOf('this.goats.draw(state, false);') < rs.indexOf('this.fg.draw(state);'));
  const gs = readSrc('engine/shaders/goat.js');
  assert.ok(gs.includes('uTreeL[7]') && gs.includes('capsLight(') && gs.includes('discard'), "the tree's light, its own shadow, hidden by nearer rock");
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('src/engine/shaders/goat.js') > 0 && html.indexOf('src/engine/goats.js') > html.indexOf('src/engine/foreground.js'));
});

// ---- 2026-11-22 evening: the moon in view, the airport's cloud, weather while held, fresh data, the still, headlights --
// (the user, Uttara: "outside is dark and i can see the moon now", "no single plane flown in wallpaper", "golden hour
// wallpaper become morning for half sec", "make sure every 15 min fetch weather data they make impact on scenario",
// "weather cache should reset old data every new fetch", "there is big light in village")
const MOON_VIEW = (() => {
  const hfov = (140 * Math.PI) / 180;
  return { w: 3840, h: 1080, hfov, pxAng: hfov / 3840, horizonY: 0.4, camY: 2.8 };
})();
const PANEL_RT = { x0: 3531 / 3840, y0: 40 / 1080, x1: 3796 / 3840, y1: 275 / 1080 }; // right-top, small, on 3840×1080
const DEG = Math.PI / 180;
function moonEnv(keep = PANEL_RT) {
  const h = newEnv();
  h.cfg.render.heading = 50;
  h.env.setLocation({ lat: 23.867, lon: 90.4, name: 'Uttara' });
  h.env.setMoonView(MOON_VIEW, keep);
  return h;
}
/** Where the moon's disk is on the picture: x, and y from the top, in pixels. */
const moonPx = (s, v = MOON_VIEW) => {
  const d = s.moonShowDir;
  return [v.w / 2 + Math.atan2(d[0], d[2]) / v.pxAng, v.h - (v.horizonY * v.h + d[1] / Math.hypot(d[0], d[2]) / v.pxAng)];
};
const TOP_EDGE = Math.atan((1 - MOON_VIEW.horizonY) * MOON_VIEW.h * MOON_VIEW.pxAng);

test('the moon is drawn where the picture can show it: as it is low down in view, squeezed under the top edge higher up', () => {
  const { LE } = newEnv();
  const show = (rel, alt, side = 0, keep = null) => [...LE.Environment.moonShown(rel * DEG, alt * DEG, MOON_VIEW, side, keep)].map((x) => x / DEG);
  const same = (a, b, msg) => a.forEach((x, i) => near(x, b[i], 1e-9, msg));
  same(show(20, 5), [20, 5], 'in the picture and low: where it is');
  same(show(-60, 11.9), [-60, 11.9]);
  near(TOP_EDGE / DEG, 22.4, 0.1, 'the sky reaches 22.4 degrees up');
  let was = 12;
  for (const alt of [13, 20, 30, 50, 70, 89]) {
    const up = show(0, alt)[1];
    assert.ok(up > was && up < TOP_EDGE / DEG - 3 + 1e-9, `${alt} degrees up is drawn at ${up.toFixed(2)}`);
    was = up;
  }
  near(show(0, 12.001)[1], 12.001, 1e-3, 'no kink where the squeeze begins');
  // out of the picture, at the side it left by
  near(show(100, 30, 1)[0], 66, 1e-9, 'held 4 degrees in from the right edge');
  near(show(-170, 30, 1)[0], 66, 1e-9, 'behind the viewer it stays at the side it left by');
  near(show(100, 30, -1)[0], -66, 1e-9);
  // the panel: kept out from under it
  const [rel, alt] = show(64, 40, 0, PANEL_RT);
  const x = MOON_VIEW.w / 2 + (rel * DEG) / MOON_VIEW.pxAng;
  assert.ok(x < PANEL_RT.x0 * MOON_VIEW.w - 20, 'beside the panel, not under it: ' + x.toFixed(0));
  near(show(64, 2, 0, PANEL_RT)[0], 64, 1e-9, 'well under the panel it is where it is');
  assert.ok(show(64, 5, 0, PANEL_RT)[0] < 64 && show(64, 5, 0, PANEL_RT)[0] > show(64, 9, 0, PANEL_RT)[0], 'and eased aside as it rises towards it');
  near(alt, show(64, 40)[1], 1e-9, 'its height is not changed');
});

test('2026-11-22 19:00 at Uttara the moon is on the right screen, at its true bearing, high under the top edge; its light stays true', () => {
  const { env } = moonEnv();
  const s = env.update(new Date('2026-11-22T13:00:00Z'), 0.5, 1);
  near(s.astro.moonAzDeg, 93.3, 0.3, 'its bearing');
  near(s.astro.moonAltDeg, 50.4, 0.3, 'and height');
  const d = s.moonShowDir;
  near((Math.atan2(d[0], d[2]) / DEG + 50), 93.3, 1.5, 'drawn at its bearing');
  const up = Math.asin(d[1]) / DEG;
  assert.ok(up > 12 && up < TOP_EDGE / DEG - 2.9, 'under the top edge, above 12 degrees: ' + up.toFixed(2));
  const [x, y] = moonPx(s);
  assert.ok(x > 1920 && x < PANEL_RT.x0 * 3840 && y > 60 && y < 200, `on the right screen at ${x.toFixed(0)}, ${y.toFixed(0)}`);
  near(Math.asin(s.moonDir[1]) / DEG, 50.4, 0.3, 'the light comes from where it really is');
  assert.ok(s.moonVis > 0.99);
  // the sun as seen from the drawn disk is turned with it: the same phase and lit side
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  near(dot(s.moonShowSun, s.moonShowDir), dot(s.sunDir, s.moonDir), 1e-5, 'the lit fraction is kept');
  near(Math.hypot(...s.moonShowSun), 1, 1e-5);
  // with no view yet (the renderer not running) it is drawn where it is
  const bare = newEnv();
  bare.env.setLocation({ lat: 23.867, lon: 90.4, name: 'Uttara' });
  const b = bare.env.update(new Date('2026-11-22T13:00:00Z'), 0.5, 1);
  for (let i = 0; i < 3; i++) near(b.moonShowDir[i], b.moonDir[i], 1e-6);
});

test('after leaving the picture the moon stays at that edge until it sets, never jumping across behind the viewer', () => {
  // 2026-11-22: it passes south of the zenith and leaves over the right edge at about 21:00
  const { env } = moonEnv(null);
  let held = 0;
  for (let m = 0; m <= 330; m += 10) {
    const s = env.update(new Date(Date.parse('2026-11-22T17:00:00Z') + m * 60e3), 0.5, m + 1); // 23:00 to 04:30
    if (s.astro.moonAltDeg < 0.5) break;
    const [x] = moonPx(s);
    near(x, 1920 + (66 * DEG) / MOON_VIEW.pxAng, 2, 'at the right edge at ' + m);
    held++;
  }
  assert.ok(held > 25, 'all night: ' + held);
  // 2026-11-26 after midnight it passes just north of the zenith (its declination over the latitude) and goes down
  // in the north-west: it leaves over the left edge, and stays there
  const north = moonEnv(null);
  let seen = 0;
  for (let m = 0; m <= 300; m += 10) {
    const s = north.env.update(new Date(Date.parse('2026-11-25T21:30:00Z') + m * 60e3), 0.5, m + 1);
    if (s.astro.moonAltDeg < 0.5) break;
    assert.ok(moonPx(s)[0] < 120, 'held at the left edge: ' + moonPx(s)[0].toFixed(0));
    seen++;
  }
  assert.ok(seen > 10, 'until it sets: ' + seen);
});

test('night after night the drawn moon glides: never more than 30 px in a minute, never under the panel', () => {
  for (const start of ['2026-11-22T09:00:00Z', '2026-11-25T09:00:00Z', '2026-06-14T21:00:00Z']) {
    const { env } = moonEnv();
    let prev = null;
    let worst = 0;
    let up = 0;
    for (let m = 0; m < 22 * 60; m++) {
      const s = env.update(new Date(Date.parse(start) + m * 60e3), 0.5, m + 1);
      if (s.moonVis <= 0) {
        prev = null;
        continue;
      }
      up++;
      const [x, y] = moonPx(s);
      if (prev) worst = Math.max(worst, Math.hypot(x - prev[0], y - prev[1]));
      prev = [x, y];
      const under = x + 10 > PANEL_RT.x0 * 3840 && x - 10 < PANEL_RT.x1 * 3840 && y + 10 > PANEL_RT.y0 * 1080 && y - 10 < PANEL_RT.y1 * 1080;
      assert.ok(!under, `${start}: under the panel at minute ${m} (${x.toFixed(0)}, ${y.toFixed(0)})`);
      assert.ok(y > 60, `${start}: clear of the top edge at minute ${m}`);
    }
    assert.ok(up > 300, `${start}: the moon was up ${up} minutes`);
    assert.ok(worst <= 30, `${start}: at most ${worst.toFixed(1)} px in a minute`);
  }
  // the renderer is told: both programs that draw it get the drawn direction and the sun as seen from it
  const r = readSrc('engine/renderer.js');
  assert.ok(r.includes("p.set('uMoonShowDir', state.moonShowDir);") && r.includes("p.set('uMoonShowSun', state.moonShowSun);"));
  const comp = readSrc('engine/shaders/composite.js');
  assert.ok(comp.includes('float cm = dot(rd, uMoonShowDir);') && comp.includes('vec3 Tm = transmittance(uCamPos.y, uMoonDir.y);'), 'drawn there, as bright as its true height lets it be');
  assert.ok(comp.includes('dot(n, uMoonShowSun)'), 'lit as in the sky');
  assert.ok(readSrc('engine/shaders/volume.js').includes('float cosM = dot(rd, uMoonShowDir);'), "the clouds' bright edges round it");
  assert.ok(readSrc('main.js').includes('env.setMoonView(renderer.viewInfo(), keep.length ? keep : null);'), 'main.js gives the view and the panel');
});

test("the close airport's sky groups decide the cloud: 2026-11-22 evening, FEW015 SCT100 over WeatherAPI's 74 %", () => {
  const { LE, merge, targets } = airport();
  const now = Date.now();
  const forecast = { code: 0, cloud: 6, cloudLow: 4, cloudMid: 4, cloudHigh: 0, humidity: 74, visibility: 7300, windSpeed: 5, windDir: 240, precip: 0, temp: 26.5, source: 'live' };
  const wapi = { t: now - 15 * 60e3, code: 1063, text: 'Patchy rain nearby', cloud: 74, vis: 10000, temp: 27, dewp: 22, hum: 74, wind: 5, dir: 240, precip: 0.07 };
  const vghs = { id: 'VGHS', name: 'Dhaka', km: 2.3, t: now - 20 * 60e3, temp: 27, dewp: 22, vis: 3500, wx: 'HZ', sky: 'FEW015 SCT100' };
  const before = merge(LE.withWeatherApi(forecast, wapi, now), { ...vghs, sky: '' }, now);
  near(before.cloud, 74, 0.01, "without the sky groups, WeatherAPI's cloud");
  const r = merge(LE.withWeatherApi(forecast, wapi, now), vghs, now);
  near(r.cloudLow, 19, 0.5, 'FEW at 1,500 ft: low');
  near(r.cloudMid, 31, 0.5, "SCT at 10,000 ft: middle, what it adds over the FEW below it");
  near(r.cloudHigh, 0, 1e-9, 'no high cloud: as the forecast had');
  near(r.cloud, 44, 0.5);
  assert.equal(r.code, 1);
  assert.equal(LE.weatherLabel(r), 'Haze');
  assert.equal(r.wapiText, undefined, "WeatherAPI's words were about its own cloud");
  assert.equal(r.obs.sky, 'FEW015 SCT100');
  assert.ok(targets(r).coverage < targets(before).coverage, 'less cloud drawn');
  // SKC: none at all; CLR and NCD: none up to the middle, the forecast's cirrus stays; NSC and CAVOK: no low cloud
  const cirrus = { ...forecast, cloud: 70, cloudLow: 50, cloudMid: 30, cloudHigh: 40 };
  const skc = merge(cirrus, { ...vghs, wx: '', sky: 'SKC' }, now);
  assert.deepEqual([skc.cloudLow, skc.cloudMid, skc.cloudHigh, skc.cloud, skc.code], [0, 0, 0, 0, 0]);
  const clr = merge(cirrus, { ...vghs, wx: '', sky: 'NCD' }, now);
  assert.deepEqual([clr.cloudLow, clr.cloudMid, clr.cloudHigh, clr.cloud], [0, 0, 40, 40]);
  for (const sky of ['NSC', 'CAVOK']) {
    const n = merge(cirrus, { ...vghs, wx: '', sky }, now);
    assert.deepEqual([n.cloudLow, n.cloudMid, n.cloudHigh], [0, 30, 40], sky + ' keeps the middle and high cloud');
  }
  // overcast low down over a forecast of 5 %; a high layer listed replaces the forecast's
  const ovc = merge({ ...forecast, cloud: 5, cloudLow: 5, cloudMid: 0, cloudHigh: 0 }, { ...vghs, wx: '', sky: 'OVC008' }, now);
  assert.equal(ovc.code, 3);
  assert.equal(ovc.cloud, 100);
  assert.equal(LE.weatherLabel(ovc), 'Overcast');
  const high = merge(cirrus, { ...vghs, wx: '', sky: 'FEW030CB BKN250' }, now);
  near(high.cloudLow, 19, 0.5);
  assert.equal(high.cloudMid, 0, 'none listed in the middle');
  near(high.cloudHigh, 69, 0.5, 'BKN over FEW: what it adds');
  // a report too far off, too old, or with the sky hidden (VV, which the fog has) leaves the cloud alone
  assert.equal(merge(cirrus, { ...vghs, km: 30 }, now).cloud, 70, '30 km off');
  assert.equal(merge(cirrus, { ...vghs, t: now - 70 * 60e3 }, now).cloud, 70, '70 minutes old');
  const fog = merge(cirrus, { ...vghs, wx: 'FG', vis: 200, sky: 'VV002' }, now);
  assert.equal(fog.cloud, 70);
  assert.equal(fog.code, 45);
  // and a close airport seeing rain under OVC keeps it raining, as light as it says (3.1.2: its -RA over the forecast's 63)
  const rain = merge({ ...forecast, code: 63, precip: 2, rain: 2, cloud: 90 }, { ...vghs, wx: '-RA', sky: 'BKN012 OVC080' }, now);
  assert.equal(rain.code, 61);
  assert.equal(rain.precip, 1);
  assert.equal(rain.cloud, 100);
  // the Windows app sends the groups: read from the report's text up to its trend, CB and TCU kept
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(cs.includes('", wx: " + Q(Wx) + ", sky: " + Q(Sky) + ", trend: " + Q(Trend) + " }"') && cs.includes('Sky = Clip(SkyOf(d), 60),'));
  // and what it says is on the way (2026-12-13: FG with TEMPO RA at 13:30, pouring by 13:40)
  assert.ok(cs.includes('Trend = Clip(TrendOf(d), 40),') && /if \(tok == "TEMPO" \|\| tok == "BECMG" \|\| tok == "NOSIG"\) on = true;/.test(cs));
});

test('held still while you work, the weather comes in at the pace it would with the desktop in sight', () => {
  const GOAL = { ...CLEAR, code: 3, cloud: 80, cloudLow: 80 };
  const goal = settledOn(GOAL).env.state.weather.coverage;
  assert.ok(goal > 0.5);
  const when = new Date('2026-11-03T06:00:00Z');
  // seconds until the cover is 90 % of the way there: frames every half second, or one picture a minute (dt 25 s, as
  // main.js holdPicture caps it, and the real minute for the weather)
  const timeTo = (held, weatherDt = 60) => {
    const { env } = settledOn(CLEAR);
    env.setWeather(GOAL, 'live');
    let t = 10;
    for (let sec = 0; sec < 3600; ) {
      if (held) {
        sec += weatherDt;
        t += 25;
        env.update(when, 25, t, weatherDt);
      } else {
        sec += 0.5;
        t += 0.5;
        env.update(when, 0.5, t);
      }
      if (env.state.weather.coverage >= 0.9 * goal) return sec;
    }
    return Infinity;
  };
  const live = timeTo(false);
  const held = timeTo(true);
  assert.ok(live < 15 * 60, 'in sight it comes in within the quarter of an hour: ' + live + ' s');
  assert.ok(Math.abs(held - live) <= 90, `held, as fast as in sight: ${held} s against ${live} s`);
  assert.ok(held < 15 * 60, 'each 15-minute fetch is on the screen before the next');
  // the old way, the weather eased only by the 25 s each picture: 2.4 times slower
  assert.ok(timeTo(true, 25) * (60 / 25) > live * 1.8, 'before');
  // a long gap is eased through in steps: no snap, and where it would be in that much real time
  for (const gap of [120, 600]) {
    const { env } = settledOn(CLEAR);
    env.setWeather(GOAL, 'live');
    env.update(when, 25, 40, gap);
    const once = env.state.weather.coverage;
    const step = settledOn(CLEAR);
    step.env.setWeather(GOAL, 'live');
    let t = 10;
    for (let i = 0; i < gap * 2; i++) step.env.update(when, 0.5, (t += 0.5));
    near(once, step.env.state.weather.coverage, 0.06, `${gap} s of weather in one picture, as ${gap} s in sight`);
    if (gap === 120) assert.ok(once < goal * 0.8 && once > 0.02, 'two minutes: part of the way, not snapped: ' + once.toFixed(3));
  }
  // the page passes the real gap, up to ten minutes; the clouds' drift keeps to dt
  const main = readSrc('main.js');
  assert.ok(main.includes('const state = env.update(LE.clock.now(), dt, sceneClock.t, Math.min(gap, 600));'));
});

test('each fetch replaces what the last one gave, in memory and in storage; only a failed fetch keeps old data', async () => {
  let n = 0;
  const answers = [
    { cloud_cover_low: 10, cloud_cover_mid: 33, visibility: 9000, temperature_2m: 20 },
    { cloud_cover_low: 20, temperature_2m: 21 }, // no middle cloud or visibility this time
  ];
  const { weather, store } = newWeather(async () => ok(answers[Math.min(n++, 1)]), { refreshMinutes: 100 });
  let told = 0;
  weather.onUpdate(() => told++);
  weather.start(23.7, 90.4);
  await sleep(30);
  assert.equal(weather.current().cloudMid, 33);
  const afterFirst = told;
  weather.refreshNow();
  await sleep(30);
  weather.stop();
  assert.equal(n, 2);
  const r = weather.current();
  assert.equal(r.cloudLow, 20);
  assert.equal(r.temp, 21);
  assert.notEqual(r.cloudMid, 33, "the old middle cloud is gone (the same answer's hourly row stands in)");
  assert.notEqual(r.visibility, 9000, 'and the old visibility');
  assert.ok(told > afterFirst, 'the scene is told after each fetch');
  const saved = JSON.parse(store.get('le3840.weather.v2'));
  assert.equal(saved.current.cloudLow, 20, 'the saved copy is the new one');
  assert.notEqual(saved.current.visibility, 9000);
  // WeatherAPI turned off in the app: nothing of it stays
  const w = newWeather(async () => ok({ cloud_cover_low: 5 }), { refreshMinutes: 100 }).weather;
  w.setWeatherApi(WAPI_1118(Date.now()));
  w.start(23.7, 90.4);
  await sleep(30);
  w.stop();
  assert.equal(w.current().wapiText, 'Smoky haze');
  assert.equal(w.setWeatherApi(null), true);
  const gone = w.current();
  assert.equal(gone.wapi, undefined);
  assert.equal(gone.wapiText, undefined);
  assert.equal(gone.cloudLow, 5);
  assert.equal(gone.pm25, undefined);
  assert.ok(readSrc('services/weather.js').includes("const res = await fetch(this.url(), { signal: ctrl.signal, cache: 'no-store' });"), 'never an old copy from the browser cache');
});

test("the still under a resized or reset scene is the one for the sun now, as the Windows app's", () => {
  const h = load(['services/astronomy.js']);
  const A = h.LE.astronomy;
  // Dhaka, 2026-11-22 (UTC+6): the bands of WindowsBackground.StillFor in host/LivingEarthHost.cs
  const at = (hm) => A.stillFor(new Date(`2026-11-22T${hm}:00+06:00`), 23.7104, 90.4074);
  assert.equal(at('03:00'), 'night');
  assert.equal(at('06:00'), 'dawn');
  assert.equal(at('07:00'), 'morning');
  assert.equal(at('12:00'), 'day');
  assert.equal(at('16:00'), 'golden');
  assert.equal(at('17:30'), 'dusk');
  assert.equal(at('19:00'), 'night');
  const main = readSrc('main.js');
  assert.ok(main.includes('const still = LE.astronomy.stillFor(LE.clock.now(), location.lat, location.lon);'), 'the veil shows it');
  // and the app changes the Windows background only while nobody can see the desktop
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(cs.includes('if (attached && !background.Shows(still) && !DesktopHidden())'), 'it waits while the scene is up and the desktop shows');
  assert.ok(cs.includes('if (!attached && backgroundWaiting != null) UpdateBackground(now);'), 'and goes up before the scene starts again');
});

test('a far car is a small point of light, not a flare: the glow and its patch shrink with distance', () => {
  const { LE } = testLife(22);
  const G = LE.Life.headGlow;
  const at1 = G(1, 1, 1);
  const at3 = G(3, 1, 1);
  const at8 = G(8, 1, 1);
  assert.ok(at1.fall === 1 && at3.fall < at1.fall && at8.fall < at3.fall && at8.fall >= 0.15, 'dimmer further off');
  assert.ok(at1.near === 1 && at3.near < 1 && at8.near === 0.25, 'and smaller');
  // the patch a glow needs, as _pushVehicle makes it room: main beam at 8 km is no bigger than dipped at 1 km
  const room = (g) => Math.max((12 + 8 * g.glare) * g.near, 3);
  assert.ok(room(G(8, 1, 1)) <= room(G(1, 1, 0)), 'main beam 8 km off against dipped 1 km off');
  assert.ok(room(G(1, 1, 1)) > room(G(3, 1, 1)) && room(G(3, 1, 1)) > room(G(8, 1, 1)));
  // the dazzle of main beam only when it points almost straight at the eye; a flash always
  assert.equal(G(1, 0.8, 1).glare, 0);
  assert.equal(G(1, 0.99, 1).glare, 1);
  assert.equal(G(1, 0.8, 1, 1).glare, 1);
  // in the shader the halo shrinks the same way
  const sp = readSrc('engine/shaders/sprites.js');
  assert.ok(sp.includes('float near = clamp(1.5 / dist, 0.25, 1.0);') && sp.includes('float halo = mix(12.0, 28.0, beam) * near * near;'));
  assert.ok(readSrc('engine/shaders/composite.js').includes('vec3 led = vec3(0.92, 0.95, 1.0) * 0.6;'), 'a white LED window no brighter than a warm one');
});

// ---------------------------------------------------------------- a quick start: the shaders from the cache
// 2026-11-24 the user waited ~13 minutes on "Preparing the renderer" at every start: "if same version cache should
// stay for next start faster if new version then cache should be new and also mention in making wallpaper live new
// version found it will take much time than before"
test('while the shaders compile the start screen counts them, and the times of each are kept', () => {
  const h = load(RENDER_FILES);
  const r = new h.LE.Renderer({}, h.LE.config);
  let left = { bake: 3, volume: 2, sky: 0, fade: 1 }; // polls until each one is done
  r.prog = {};
  const finalized = [];
  for (const k of Object.keys(left)) r.prog[k] = { ready: () => left[k] <= 0, finalize: () => finalized.push(k) };
  r._makeNoise = () => {};
  r._compileT0 = Date.now();
  r.status = 'compiling';
  const seen = [];
  r.onStatus = (s, p) => seen.push([s, p]);
  let compiled = null;
  r.onCompiled = (times, ms) => (compiled = { times, ms });
  for (let i = 0; i < 6 && !r._pollCompile(); i++) for (const k in left) left[k]--;
  assert.ok(r._compiled && compiled, 'done');
  assert.deepEqual(seen.map(([s]) => s), seen.map(() => 'compiling'));
  const ps = seen.map(([, p]) => p);
  assert.ok(ps.length >= 2 && ps.every((p, i) => !i || p > ps[i - 1]) && ps[ps.length - 1] < 1, 'a count that keeps moving: ' + ps);
  assert.equal(r.compileDone, 4);
  assert.equal(r.compileTotal, 4);
  assert.deepEqual(Object.keys(compiled.times).sort(), ['bake', 'fade', 'sky', 'volume']);
  assert.ok(compiled.times.sky <= compiled.times.fade && compiled.times.fade <= compiled.times.volume && compiled.times.volume <= compiled.times.bake, 'in the order they were done');
  assert.deepEqual(finalized.sort(), ['bake', 'fade', 'sky', 'volume'], 'all checked once every one is done');
  assert.ok(r._pollCompile(), 'and stays done');
});

test('the first start of a new version says it takes longer; a start of the same version just counts', () => {
  const main = readSrc('main.js');
  const src = main.slice(main.indexOf('  function compileText('), main.indexOf('  LE.compileText = compileText;'));
  const compileText = vm.runInNewContext(src + '; compileText', {});
  const upd = compileText(7, 21, 'update', 5000, '2.9.0');
  assert.equal(upd, 'New version 2.9.0 found: this first start takes longer, up to 15 min. Later starts are much quicker. 7 of 21');
  assert.equal(compileText(7, 21, 'fresh', 5000, '2.9.0'), 'First start: preparing it for this PC, up to 15 min. Later starts are much quicker. 7 of 21');
  assert.equal(compileText(7, 21, null, 5000, '2.9.0'), 'Preparing the renderer… 7 of 21');
  assert.equal(compileText(7, 21, null, 61000, '2.9.0'), 'Preparing the renderer… 7 of 21, this can take a few minutes', 'a slow start of the same version never says "new version"');
  assert.ok(upd.length <= 110, 'one line on the small panel: ' + upd.length);
  // the Windows app says which start it is; Lively and a browser compare with the version that last went live
  for (const [q, want] of [['?host=1&firststart=update', 'update'], ['?host=1&firststart=fresh', 'fresh'], ['?host=1', null], ['?firststart=nonsense', null]]) {
    const c = load(['config.js'], { search: q }).LE.config;
    assert.equal(c.firstStart, want, q);
    assert.equal(c.hosted, q.includes('host=1'), q);
  }
  assert.ok(main.includes("const firstStart = cfg.firstStart || (!cfg.hosted && LE.storage.get(LIVE_KEY, cfg.version) !== cfg.version ? 'update' : null);"));
  assert.ok(main.includes("if (!cfg.hosted) LE.storage.set(LIVE_KEY, cfg.version);"), 'noted when it goes live');
  // the page tells the Windows app, through its title, how long the shaders took and when it is live (host.log)
  assert.ok(main.includes("if (cfg.hosted) document.title = 'LE ' + compiledNote;") && main.includes("if (cfg.hosted) document.title = 'LE ready ' + cfg.version + (compiledNote ? '; ' + compiledNote : '');"), 'only for the Windows app');
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(host.includes('string firstStart = saveSettings ? PrepareShaderCache(dataDir, AboutForm.VersionText, Log) : null;') && host.includes('if (firstStart != null) url += "&firststart=" + firstStart;'));
  assert.ok(host.includes('internal static readonly string[] ShaderCacheDirs = { @"Default\\GPUCache", "ShaderCache", "GrShaderCache", "GPUPersistentCache" };'));
  assert.ok(host.includes('StopEdge(true, handover ? 2000 : CleanCloseMs);') && host.includes('Native.PostMessage(wallpaper, Native.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);'), 'Edge is asked to close before it is ended');
  // (3.0.0) and let have the processor while it closes: starved, it was ended and its shader cache lost
  assert.ok(/if \(!LetEdgeClose\(\)\)[^\n]*\n\s*var sw = Stopwatch\.StartNew\(\);\n\s*Native\.PostMessage\(wallpaper, Native\.WM_CLOSE/.test(host), 'its limits lifted first');
  assert.ok(host.includes('info.BasicLimitInformation.PriorityClass = Native.NORMAL_PRIORITY_CLASS;') && host.includes('internal const int CleanCloseMs = 10000;'));
  // the cause: Edge's own kiosk (--edge-kiosk-type=fullscreen) is InPrivate and kept nothing; plain --kiosk keeps the
  // profile (start-probe.mjs, 2026-11-26: what the page stored was gone at the next start only with the kiosk type)
  assert.ok(host.includes(`cmd.Append(" --kiosk \\"").Append(url).Append('"');`) && !/cmd\.Append\([^)]*--edge-kiosk-type/.test(host), 'not InPrivate');
});

// ---- the sky picture (3.0.0) ----------------------------------------------------------------------------------------
test('the sky picture: its settings stay in range, and it lies over the sky above the horizon as asked', () => {
  const { LE } = load(['engine/skypic.js']);
  const P = LE.SkyPic;
  const d = P.sanitize(null);
  assert.equal(d.opacity, 0.6);
  assert.equal(d.fit, 'fill');
  assert.equal(d.light, 'sky');
  assert.equal(d.on, true);
  const s = P.sanitize({ opacity: 3, zoom: 0.1, x: -5, fit: 'tile', light: 'own', blend: 'glow', show: 'night', flip: '1', on: 'false', bright: 'x' });
  assert.deepEqual([s.opacity, s.zoom, s.x, s.fit, s.light, s.blend, s.show, s.flip, s.on, s.bright], [1, 0.5, -1, 'fill', 'own', 'glow', 'night', true, false, 0]);
  assert.equal(P.screens(3840, 1080), 2);
  assert.equal(P.screens(1920, 1080), 1);
  assert.equal(P.screens(5760, 1080), 3);
  const W = 3840;
  const H = 1080;
  const hy = 0.4;
  const by = hy * H;
  // the shader's own way from a view direction back to the screen (composite.js skyPicture) undoes cameraRay exactly
  const pa = (140 * Math.PI) / 180 / W;
  for (const [fx, fy] of [[10, 500], [1919.5, 1079.5], [3830, by + 1]]) {
    const a = (fx - 0.5 * W) * pa;
    const y = (fy - hy * H) * pa;
    const n = Math.hypot(Math.sin(a), y, Math.cos(a));
    const rd = [Math.sin(a) / n, y / n, Math.cos(a) / n];
    const back = [Math.atan2(rd[0], rd[2]) / pa + 0.5 * W, rd[1] / Math.hypot(rd[0], rd[2]) / pa + hy * H];
    assert.ok(Math.abs(back[0] - fx) < 1e-6 && Math.abs(back[1] - fy) < 1e-6, `pixel ${fx},${fy} back at ${back}`);
  }
  const uvAt = (L, x, y) => [((x % L.tileW) - L.map[2]) * L.map[0], (y - L.map[3]) * L.map[1]];
  const inside = ([u, v]) => u >= -1e-9 && u <= 1 + 1e-9 && v >= -1e-9 && v <= 1 + 1e-9;
  // fill, across both screens: a 16:9 picture covers the whole sky, centred, not squashed
  let L = P.layout(P.sanitize({}), 1920, 1080, W, H, hy);
  for (const [x, y] of [[0, by], [W - 1e-3, by], [0, H], [W - 1e-3, H]]) assert.ok(inside(uvAt(L, x, y)), `covers ${x},${y}`);
  assert.ok(Math.abs(L.dw / L.dh - 16 / 9) < 1e-9, 'not squashed');
  const c = uvAt(L, W / 2, (by + H) / 2);
  assert.ok(Math.abs(c[0] - 0.5) < 1e-9 && Math.abs(c[1] - 0.5) < 1e-9, 'centred');
  assert.ok(Math.abs(uvAt(P.layout(P.sanitize({ y: 1 }), 1920, 1080, W, H, hy), 0, H)[1] - 1) < 1e-9, 'moved up: its top at the top of the screen');
  assert.ok(Math.abs(uvAt(P.layout(P.sanitize({ y: -1 }), 1920, 1080, W, H, hy), 0, by)[1]) < 1e-9, 'moved down: its bottom on the horizon');
  assert.ok(Math.abs(uvAt(P.layout(P.sanitize({ x: -1 }), 1000, 100, W, H, hy), 0, 700)[0]) < 1e-9, 'moved left: its left edge at the left');
  // each screen: the same picture on each, filling that screen's sky
  L = P.layout(P.sanitize({ spread: 'each' }), 1920, 1080, W, H, hy);
  assert.equal(L.tileW, 1920);
  assert.equal(L.screens, 2);
  assert.deepEqual(uvAt(L, 100, 700).map((v) => v.toFixed(6)), uvAt(L, 2020, 700).map((v) => v.toFixed(6)));
  // all of it: whole, inside the sky, touching two of its sides
  L = P.layout(P.sanitize({ fit: 'fit' }), 1920, 1080, W, H, hy);
  assert.ok(L.dw <= W + 1e-6 && L.dh <= H - by + 1e-6 && Math.abs(L.dh - (H - by)) < 1e-6);
  // stretched: corner to corner
  L = P.layout(P.sanitize({ fit: 'stretch' }), 1000, 1000, W, H, hy);
  assert.ok(Math.abs(L.dw - W) < 1e-6 && Math.abs(L.dh - (H - by)) < 1e-6);
  // a picture far larger than its place is read from a smaller copy of itself (mipmap), a texel to a pixel
  L = P.layout(P.sanitize({}), 8000, 4500, W, H, hy);
  assert.ok(Math.abs(L.lod - Math.log2(8000 / L.dw)) < 1e-9 && L.lod > 0.9);
});

test('the sky picture: without one, or turned off, the shader does nothing more; its uniforms otherwise', () => {
  const { LE } = load(['engine/skypic.js']);
  const P = LE.SkyPic;
  const pic = { w: 1920, h: 1080, mean: 0.2 };
  assert.deepEqual([...P.uniforms({}, null, 3840, 1080, 0.4).uPicMode], [0, 0, 0, 0]);
  assert.equal(P.uniforms({ on: false }, pic, 3840, 1080, 0.4).uPicMode[0], 0);
  assert.equal(P.uniforms({ opacity: 0 }, pic, 3840, 1080, 0.4).uPicMode[0], 0);
  const u = P.uniforms({ opacity: 0.8, light: 'own', blend: 'tint', show: 'day', flip: true, fit: 'fit', bright: 0.5, soft: 1 }, pic, 3840, 1080, 0.4);
  assert.deepEqual([...u.uPicMode], [0.8, 1, 2, 1]);
  assert.equal(u.uPicTile[1], 3, 'mirrored, and cut at its edges');
  assert.equal(u.uPicAdj[0], 2, 'half the way up is a stop brighter');
  assert.ok(u.uPicTile[2] >= 5, 'soft: five mip levels further');
  assert.equal(u.uPicMean, 0.2);
  // the average brightness the sky's light is matched to: linear, weighted by how much of it there is
  assert.ok(Math.abs(P.meanOf(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 0])) - 0.5) < 1e-9);
  assert.equal(P.meanOf(new Uint8ClampedArray(8)), 0.18, 'nothing in it');
});

test('the sky picture comes from the app as a script, only the newest, and goes when the app sends none', async () => {
  const { LE, ctx } = load(['config.js', 'engine/skypic.js', 'services/skypicture.js']);
  const scripts = [];
  const shown = [];
  ctx.document.createElement = (tag) => {
    const el = { tag, remove: () => (el.removed = true) };
    return el;
  };
  ctx.document.head = { appendChild: (el) => scripts.push(el) };
  ctx.Image = class {
    set src(v) {
      this.url = v;
      setTimeout(() => this.onload(), 0);
    }
  };
  const prepared = [];
  LE.SkyPic.prepare = (img) => {
    prepared.push(img.url);
    return { canvas: {}, w: 10, h: 5, mean: 0.3 };
  };
  LE.skyPicture.attach({ setSkyPicture: (p) => shown.push(p), skyPictureMax: () => 4096 });
  let redraws = 0;
  ctx.leRedrawSoon = () => redraws++;
  ctx.leSetSky({ id: 'a1', src: 'file:///x/sky-a1.js', opacity: 0.4 });
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, 'file:///x/sky-a1.js');
  assert.equal(LE.config.sky.opacity, 0.4);
  ctx.leSetSky({ id: 'a1', src: 'file:///x/sky-a1.js', opacity: 0.4 });
  assert.equal(scripts.length, 1, 'the same picture is not loaded again');
  ctx.leSetSky({ id: 'b2', src: 'file:///x/sky-b2.js', opacity: 0.4 });
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0].removed);
  ctx.leSkyPicture('a1', 'data:a'); // the older one, arriving late
  ctx.leSkyPicture('b2', 'data:b');
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(prepared, ['data:b']);
  assert.equal(shown.length, 1);
  assert.equal(LE.skyPicture.info().w, 10);
  const before = redraws;
  ctx.leSetSky({ id: 'b2', src: 'file:///x/sky-b2.js', opacity: 0.9 });
  assert.equal(redraws, before + 1, 'a new setting shows at once');
  ctx.leSetSky({ id: '' });
  assert.equal(shown[shown.length - 1], null);
  assert.equal(LE.skyPicture.info(), null);
  assert.ok(readFileSync(new URL('services/host.js', SRC), 'utf8').includes("window.leSetSky(options.sky || { id: '' })"), 'host.js hands it over');
});

test('the sky picture is drawn in open sky only, behind the sun, moon, stars and clouds, and out of the metering', () => {
  const comp = readFileSync(new URL('engine/shaders/composite.js', SRC), 'utf8');
  const sky = comp.slice(comp.indexOf('vec3 shadeSky(vec3 rd) {'), comp.indexOf('// ---------------- terrain'));
  const at = (s) => sky.indexOf(s);
  assert.ok(at('sky = skyPicture(sky, rd);') > 0, 'in the sky');
  for (const s of ['if (cs > 0.999)', 'moonDisk(rd)', 'starField(rd)', 'cirrusLayer(sky, rd)']) assert.ok(at(s) > at('sky = skyPicture(sky, rd);'), `before ${s}`);
  assert.ok(comp.includes('if (uPicMode.x <= 0.0 || uMeter == 1) return sky;'), 'nothing without one, nor in the metering');
  assert.ok(comp.includes('uniform sampler2D uPic;'));
  // ungrade lives in S.post now: the fade in rain uses it from there, and a picture shown as it is
  assert.equal((comp.match(/vec3 ungrade\(vec3 c\)/g) || []).length, 1);
  const sprites = readFileSync(new URL('engine/shaders/sprites.js', SRC), 'utf8');
  assert.ok(!/vec3 ungrade\(|float toneInverse\(/.test(sprites) && sprites.includes('precipApply(ungrade(c), m)'));
  const rs = readFileSync(new URL('engine/renderer.js', SRC), 'utf8');
  assert.ok(rs.includes('uPic: this._skyPictureUniforms(p),'), 'the composite has it');
  assert.ok(/setSkyPicture\(pic\) \{[\s\S]*?this\.forgetPictures\(\);/.test(rs), 'a new picture shows at once');
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(main.includes('LE.skyPicture.attach(renderer)') && main.includes('window.leRedrawSoon = function'));
  const html = readFileSync(new URL('../index.html', SRC), 'utf8');
  const pos = (f) => html.indexOf(`src="src/${f}"`);
  assert.ok(pos('engine/skypic.js') > 0 && pos('engine/skypic.js') < pos('engine/renderer.js') && pos('services/skypicture.js') < pos('main.js'));
});

// ---- the clock in the sky (3.0.0) -----------------------------------------------------------------------------------
test('the clock in the sky: its settings, the time as it shows, and the colour of the light', () => {
  const { LE } = load(['engine/skypic.js', 'ui/skyclock.js']);
  const C = LE.SkyClock;
  const d = C.sanitize(null);
  assert.equal(d.on, false, 'off until turned on');
  assert.equal(d.seconds, true);
  assert.equal(d.behind, true);
  const s = C.sanitize({ on: '1', size: 9999, opacity: 0, weight: 'heavy', color: 'custom', custom: '#FFAA00', x: 2, y: -1 });
  assert.deepEqual([s.on, s.size, s.opacity, s.weight, s.color, s.custom, s.x, s.y], [true, 260, 0.15, 'light', 'custom', '#ffaa00', 1, 0]);
  const t = new Date(2026, 11, 3, 21, 5, 7);
  let p = C.parts(t, C.sanitize({}), false);
  assert.deepEqual([p.main, p.sec, p.ampm], ['9:05', '07', 'PM']);
  assert.ok(p.date.length > 5, 'with the date');
  p = C.parts(t, C.sanitize({ h24: true, date: false }), false);
  assert.deepEqual([p.main, p.sec, p.ampm, p.date], ['21:05', '07', '', '']);
  assert.equal(C.parts(new Date(2026, 0, 1, 0, 0, 0), C.sanitize({}), false).main, '12:00', 'midnight is 12 on a 12 hour clock');
  assert.equal(C.parts(t, C.sanitize({}), true).sec, '', 'no frames at all: drawn once a minute, so no seconds');
  // the light: white by day, golden with a low sun, a cool glow at night, greyer under overcast
  const st = (sunY, night, overcast) => ({ sunDir: [0, sunY, 1], night, weather: { overcast } });
  const L = (state) => C.look(C.sanitize({}), state);
  const noon = L(st(0.9, 0, 0));
  assert.ok(noon.rgb.every((v) => v >= 248), `white by day: ${noon.rgb}`);
  assert.ok(noon.shadow.startsWith('rgba(18, 36, 64'), 'a faint dark shadow keeps it readable on a bright sky');
  const gold = L(st(0.12, 0, 0));
  assert.ok(gold.rgb[2] < 215 && gold.rgb[0] > 250, `golden with a low sun: ${gold.rgb}`);
  const night = L(st(-0.4, 1, 0));
  assert.ok(night.rgb[2] > night.rgb[0] && night.shadow.startsWith('rgba(150, 190, 255') && night.blur > 12, `a cool glow at night: ${night.rgb}`);
  assert.ok(night.alpha < noon.alpha, 'and quieter');
  const grey = L(st(0.9, 0, 1));
  assert.ok(grey.rgb.every((v, i) => v < noon.rgb[i]) && grey.alpha < noon.alpha, `greyer under overcast: ${grey.rgb}`);
  assert.deepEqual([...C.look(C.sanitize({ color: 'warm' }), st(0.9, 0, 0)).rgb], [255, 214, 165]);
});

test('the clock in the sky stands behind the land: open sky shows it, the ridges hide it, with haze near them', () => {
  const { LE } = load(['ui/skyclock.js']);
  // 3 columns, 10 rows in the box and 4 below: column 0 all sky; column 1 land from row 6; column 2 land only below the box
  const w = 3;
  const h = 10;
  const below = 4;
  const sky = new Uint8Array(w * (h + below)).fill(1);
  for (let y = 6; y < h + below; y++) sky[y * w + 1] = 0;
  for (let y = h + 1; y < h + below; y++) sky[y * w + 2] = 0;
  const a = LE.SkyClock.maskAlpha(sky, w, h, below, 4);
  const at = (x, y) => a[(y * w + x) * 4 + 3];
  for (let y = 0; y < h; y++) assert.equal(at(0, y), 255, 'open sky: all of it');
  for (let y = 6; y < h; y++) assert.equal(at(1, y), 0, 'behind the land: none');
  assert.equal(at(1, 0), 255, 'far above the ridge: all');
  assert.ok(at(1, 5) < 160 && at(1, 5) > 100, `just above the ridge: the haze over it, ${at(1, 5)}`);
  assert.ok(at(1, 3) > at(1, 5), 'less of it further up');
  assert.ok(at(2, h - 1) < 255, 'land just under the box still hazes its foot');
  // read from the bake, where the sky has no distance, once per bake
  const rs = readFileSync(new URL('engine/renderer.js', SRC), 'utf8');
  assert.ok(rs.includes('out[r * w + i] = g0[(from + i) * 4 + 2];') && rs.includes('out[i] = d[i] < 0 ? 1 : 0;'), 'the distance to each pixel, and the sky where there is none');
  assert.ok(/this\.bakeCount = \(this\.bakeCount \|\| 0\) \+ 1;[^\n]*\n\s*this\._setStatus\('running'\);/.test(rs), 'counted at the end of each bake');
  const ck = readFileSync(new URL('ui/skyclock.js', SRC), 'utf8');
  assert.ok(ck.includes('const key = `${r.bakeCount}|${L.left},${L.top},${L.w},${L.h}|${r.w}x${r.h}`;'), 'read again only after a bake or a move');
});

test('the clock in the sky is behind the clouds too: read from the volume without waiting on the GPU, and only after it moved', () => {
  // how much of it shows: all in a clear sky, half behind the thickest cloud, so it can still be read
  const { LE: C } = load(['ui/skyclock.js']);
  const a = C.SkyClock.veilAlpha(Float32Array.from([1, 0, 0.5, 2]), 4, 1);
  assert.deepEqual([a[3], a[7], a[11], a[15]], [255, 128, 191, 255]);
  assert.equal(a[0], 255, 'white: a mask');
  // the renderer reads the volume's transmittance (its alpha) into a pixel-pack buffer behind a fence
  const h = load(RENDER_FILES);
  const r = new h.LE.Renderer({}, h.LE.config);
  const reads = [];
  let signaled = false;
  let lost = false;
  const gl = {
    SYNC_STATUS: 1, SIGNALED: 2, UNSIGNALED: 3, PIXEL_PACK_BUFFER: 4, FRAMEBUFFER: 5, COLOR_ATTACHMENT0: 6, RGBA: 7, FLOAT: 8, STREAM_READ: 9, SYNC_GPU_COMMANDS_COMPLETE: 10,
    isContextLost: () => lost,
    getSyncParameter: () => (signaled ? 2 : 3),
    readPixels: (...args) => reads.push(args),
    getBufferSubData: (t, off, dst) => {
      for (let i = 0; i < dst.length / 4; i++) dst[i * 4 + 3] = i / 100; // the transmittance, by pixel, from GL's bottom row up
    },
    fenceSync: () => ({}),
    createBuffer: () => ({}),
    deleteSync() {}, deleteBuffer() {}, bindBuffer() {}, bufferData() {}, bindFramebuffer() {}, readBuffer() {}, flush() {},
  };
  Object.assign(r, { gl, w: 100, h: 50, vw: 50, vh: 25, status: 'running', floatTargets: true, volA: { fbo: {} } });
  // the clock's box (renderer pixels from the top left): the volume is at half size
  assert.equal(r.cloudVeil(10, 4, 20, 8), null, 'nothing yet: a read started');
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0], [5, 19, 10, 4, 7, 8, 0], 'its box in the volume, from GL\'s bottom row, into the buffer');
  assert.equal(r.cloudVeil(10, 4, 20, 8), null, 'still on the GPU: not waited for');
  assert.equal(reads.length, 1, 'one read at a time');
  signaled = true;
  const v = r.cloudVeil(10, 4, 20, 8);
  assert.ok(v && v.w === 10 && v.h === 4 && v.T.length === 40);
  near(v.T[0], 0.3, 1e-6, 'its top row first');
  near(v.T[30], 0, 1e-6, 'GL\'s bottom row last');
  assert.deepEqual([v.sx, v.sy, v.sw, v.sh], [0, 0, 10, 4], 'the box within it');
  for (let i = 0; i < 5; i++) r.cloudVeil(10, 4, 20, 8);
  assert.equal(reads.length, 1, 'the scene held still (no volume pass): no new read');
  r._volPasses = (r._volPasses || 0) + 1;
  assert.equal(r.cloudVeil(10, 4, 20, 8).seq, v.seq, 'the clouds drawn again: a new read starts, the last one is used meanwhile');
  assert.equal(reads.length, 2);
  r.cloudVeil(10, 4, 20, 8);
  assert.equal(r.cloudVeil(30, 4, 20, 8), null, 'moved: nothing for the new place until it is read');
  assert.equal(reads.length, 3);
  lost = true;
  assert.equal(r.cloudVeil(10, 4, 20, 8), null, 'the context lost: nothing');
  assert.ok(readSrc('engine/renderer.js').includes('this._volPasses = (this._volPasses || 0) + 1;'), 'counted at each volume pass');
  // the clock: masked by the clouds in front of it, after the land; not in a clear sky
  const { LE, ctx } = load(['ui/skyclock.js']);
  Object.assign(ctx, { innerWidth: 1000, innerHeight: 600, devicePixelRatio: 1, setTimeout: () => 1, clearTimeout: () => {} });
  ctx.ImageData = class {
    constructor(data, w, hh) {
      Object.assign(this, { data, width: w, height: hh });
    }
  };
  ctx.document.createElement = () => {
    const calls = [];
    const target = { calls, measureText: (t) => ({ width: 10 * String(t).length }) };
    const g = new Proxy(target, { get: (o, k) => (k in o ? o[k] : (...args) => calls.push([k, ...args])), set: (o, k, val) => ((o[k] = val), true) });
    return { style: {}, width: 0, height: 0, setAttribute() {}, getContext: () => g };
  };
  let T = new Float32Array(40).fill(1);
  let seq = 1;
  const renderer = {
    status: 'running',
    w: 1000,
    h: 600,
    bakeCount: 1,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }) },
    skyMask: (x, y, w, hh) => new Uint8Array(w * hh).fill(1),
    cloudVeil: () => ({ T, w: 10, h: 4, sx: 0.5, sy: 0.25, sw: 9, sh: 3.5, seq }),
  };
  const clock = new LE.SkyClock({ appendChild() {} }, { clock: {} });
  clock.attach(renderer);
  clock.set({ on: true, style: 'sky', behind: true, size: 40, x: 0.1, y: 0.1 });
  const veiled = () => clock.canvas.getContext().calls.filter((c) => c[0] === 'drawImage' && c[1] === clock.veil);
  assert.equal(veiled().length, 0, 'a clear sky in front: no mask');
  T = new Float32Array(40).fill(0.4);
  seq++;
  clock.draw();
  assert.equal(veiled().length, 1, 'a cloud in front: masked by it');
  assert.deepEqual(veiled()[0].slice(2), [0.5, 0.25, 9, 3.5, 0, 0, clock.box.w, clock.box.h], 'its own box of the volume, over the whole clock');
  const n = clock.canvas.getContext().calls.length;
  clock.draw();
  assert.equal(clock.canvas.getContext().calls.length, n, 'the same clouds (and second): not drawn again');
  clock.set({ on: true, style: 'sky', behind: false, size: 40, x: 0.1, y: 0.1 });
  const before = veiled().length;
  clock.draw();
  assert.equal(veiled().length, before, 'in front of the peaks: in front of the clouds too');
});

test('the clock in the sky ticks on each second while held still, once a minute with no frames, and not when hidden', () => {
  const { LE, ctx } = load(['ui/skyclock.js']);
  const timers = [];
  ctx.setTimeout = (fn, ms) => {
    timers.push(ms);
    return timers.length;
  };
  ctx.clearTimeout = () => {};
  const el = () => ({ style: {}, setAttribute() {}, getContext: () => null, width: 0, height: 0 });
  ctx.document.createElement = el;
  const clock = new LE.SkyClock({ appendChild() {} }, { clock: { on: true } });
  clock.draw = () => {};
  ctx.lePace = 'hold';
  clock.tick();
  assert.ok(timers[timers.length - 1] <= 1008 && timers[timers.length - 1] >= 8, `held still: on the next second, ${timers[timers.length - 1]} ms`);
  ctx.lePace = 'still';
  clock.tick();
  assert.ok(timers[timers.length - 1] > 1008 || new Date().getSeconds() === 59, 'no frames at all: on the next minute');
  ctx.lePace = 'live';
  ctx.document.hidden = true;
  const n = timers.length;
  clock.tick();
  assert.equal(timers.length, n, 'not while the page is hidden');
  ctx.document.hidden = false;
  clock.cfg.clock = { on: false };
  clock.tick();
  assert.equal(timers.length, n, 'nor when it is off');
  // the page wiring
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(main.includes('window.leSetClock = (o) => skyClock && skyClock.set(o);') && main.includes('if (skyClock) skyClock.attach(renderer);') && main.includes('skyClock.setState(state)'));
  const hs = readFileSync(new URL('services/host.js', SRC), 'utf8');
  assert.ok(hs.includes('window.leSetClock(options.clock || null)') && hs.includes('window.lePace = applied;'));
  assert.equal(load(['config.js'], { search: '?skyclock=1' }).LE.config.clock.on, true);
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', SRC), 'utf8'));
  assert.equal(lively.skyClock.value, false);
  assert.ok(main.includes("case 'skyClock':"));
});

// ---- air traffic (3.0.0) ---------------------------------------------------------------------------------------------
test('air traffic: light, normal or busy is about 30, 120 or 300 airliners in 24 hours, a third as often in the small hours', () => {
  // a whole day for each, in ten-second steps, with the real airliners (their time in sight and their trails)
  for (const [level, perDay] of [['light', 30], ['normal', 120], ['busy', 300]]) {
    let flown = 0;
    let small = 0;
    const days = 4;
    for (let day = 0; day < days; day++) {
      const { life, state, view } = testLife(0, {}, 100 + day);
      life._view = view;
      life.airTraffic = level;
      const made = life._newPlane.bind(life);
      life._newPlane = (s, shown) => {
        const p = made(s, shown);
        flown++;
        const h = s.now.getHours() + s.now.getMinutes() / 60;
        if (h < 5 || h >= 23.5) small++;
        return p;
      };
      const t0 = state.now.getTime();
      for (let t = 0; t < 86400; t += 10) {
        state.now = new Date(t0 + t * 1000);
        life._stepPlanes(10, state);
      }
    }
    const a = flown / days;
    assert.ok(Math.abs(a - perDay) / perDay < 0.15, `${level}: ${a.toFixed(0)} a day, said ${perDay}`);
    // 5.5 hours at a third of the day's rate: 1/12 of the day's planes
    // (a light day has too few to tell, and each test day starts with one due)
    if (level !== 'light') assert.ok(Math.abs(small / flown - 1 / 12) < 0.035, `${level}: ${((100 * small) / flown).toFixed(1)} % of them between 23:30 and 05:00`);
  }
  const { LE } = load(['engine/life.js']);
  assert.equal(LE.Life.AIR.normal.perDay, 120);
  assert.ok(Math.abs(LE.Life.airGap('normal', 12) - 610) < 1, 'normal is as it was: one every 5 to 15 minutes by day');
  assert.equal(LE.Life.airGap('busy', 2), LE.Life.airGap('busy', 12) * 3);
  // from the address, the app, Lively and the test panel
  assert.equal(load(['config.js'], { search: '?air=busy' }).LE.config.air, 'busy');
  assert.equal(load(['config.js']).LE.config.air, 'normal');
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', SRC), 'utf8'));
  assert.deepEqual(lively.airTraffic.items, ['Light: about 30 a day', 'Normal: about 120 a day', 'Busy: about 300 a day']);
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(main.includes("case 'airTraffic':") && main.includes("life.airTraffic = cfg.air || 'normal';"));
  const hs = readFileSync(new URL('services/host.js', SRC), 'utf8');
  assert.ok(hs.includes("window.livelyPropertyListener('airTraffic', air);"));
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', SRC), 'utf8');
  assert.ok(cs.includes('js.Append(", air: ").Append(Js(settings.AirTraffic));') && cs.includes('"Busy: about 300 a day"'));
});

// ---- the neon weather dashboard (3.0.0) -------------------------------------------------------------------------------
/** A forecast as Open-Meteo gives it: three days of hours from the PC's midnight, warmest at 14:00, rain on the second afternoon. */
function forecastFixture({ chance = true } = {}) {
  const m = new Date();
  m.setHours(0, 0, 0, 0);
  const t0 = Math.floor(m.getTime() / 1000);
  const hourly = { time: [], temperature_2m: [], weather_code: [], cloud_cover: [], precipitation: [], wind_speed_10m: [], wind_direction_10m: [] };
  if (chance) hourly.precipitation_probability = [];
  for (let i = 0; i < 72; i++) {
    const h = i % 24;
    const day = Math.floor(i / 24);
    const wet = day === 1 && h >= 13 && h <= 17;
    hourly.time.push(t0 + i * 3600);
    hourly.temperature_2m.push(18 + day + 8 * Math.cos(((h - 14) / 24) * 2 * Math.PI));
    hourly.weather_code.push(wet ? 63 : day === 2 ? 3 : 1);
    hourly.cloud_cover.push(wet ? 100 : day === 2 ? 90 : 10);
    hourly.precipitation.push(wet ? 1.5 : 0);
    hourly.wind_speed_10m.push(10);
    hourly.wind_direction_10m.push(90);
    if (chance) hourly.precipitation_probability.push(wet ? 80 : day === 1 ? 30 : 5);
  }
  const days = [0, 1, 2].map((d) => t0 + d * 86400);
  return { hourly, daily: { time: days, sunrise: days.map((t) => t + 6 * 3600), sunset: days.map((t) => t + 18 * 3600) } };
}

test('the dashboard\'s forecast: the next eight hours with the chance of rain, and three days with their high, low and weather', () => {
  const { weather } = newWeather(undefined);
  weather.lat = 27.8;
  weather.lon = 86.7;
  assert.ok(weather.url().includes('precipitation_probability'), 'the chance of rain is asked for');
  assert.deepEqual([...weather.hoursAhead()], [], 'nothing without a forecast');
  assert.deepEqual([...weather.days()], []);
  weather.data = Object.assign({ fetchedAt: Date.now() }, forecastFixture());
  const now = new Date();
  now.setHours(10, 20, 0, 0);
  const hours = weather.hoursAhead(now.getTime(), 8);
  assert.equal(hours.length, 8);
  assert.equal(new Date(hours[0].time).getHours(), 10, 'the hour under way first');
  assert.equal(new Date(hours[7].time).getHours(), 17);
  assert.equal(hours[0].rainChance, 5);
  assert.equal(hours[0].night, false);
  now.setHours(19, 30);
  assert.equal(weather.hoursAhead(now.getTime(), 1)[0].night, true, 'after sunset: night, for the moon in its icon');
  now.setHours(10, 20);
  const days = weather.days(now.getTime(), 3);
  assert.equal(days.length, 3);
  near(days[0].max, 26, 0.01, 'today\'s high');
  near(days[0].min, 10.1, 0.2, 'and low');
  assert.equal(days[0].code, 0, 'a clear day');
  assert.equal(days[1].code, 63, 'rain for five hours: a rainy day');
  assert.equal(days[1].rainChance, 80);
  near(days[1].precip, 7.5, 1e-9);
  assert.equal(days[2].code, 3, 'overcast all day');
  // a forecast saved before 3.0.0 has no chance of rain: none is shown, and nothing breaks
  weather.data = Object.assign({ fetchedAt: Date.now() }, forecastFixture({ chance: false }));
  assert.equal(weather.hoursAhead(now.getTime(), 8)[0].rainChance, null);
  assert.equal(weather.days(now.getTime(), 3)[1].rainChance, null);
  // without the place's days, the PC's
  weather.data.daily = { time: [], sunrise: [], sunset: [] };
  assert.equal(weather.days(now.getTime(), 3).length, 3);
});

test('the neon dashboard: what it shows of the weather now, the hours and the days, its glow, and the place written safely', () => {
  const { LE, ctx } = load(['config.js', 'services/storage.js', 'services/astronomy.js', 'services/weather.js', 'ui/overlay.js', 'ui/dashboard.js']);
  const D = LE.Dashboard;
  const ws = new LE.WeatherService(LE.config.weather);
  ws.data = Object.assign({ fetchedAt: Date.now() }, forecastFixture());
  const now = new ctx.Date();
  now.setHours(10, 20, 0, 0);
  const fc = { hours: ws.hoursAhead(now.getTime(), 8), days: ws.days(now.getTime(), 3) };
  const rec = { temp: 21.4, feelsLike: 23.2, code: 2, humidity: 64, windSpeed: 14, windDir: 45, gusts: 26, visibility: 8200, cloud: 40, precip: 0 };
  const state = { astro: { sunAltDeg: 35, times: { sunrise: new Date(2026, 4, 15, 5, 12), sunset: new Date(2026, 4, 15, 18, 40) }, moonPhaseName: 'Waxing gibbous', moonFraction: 0.78 } };
  const ui = { tempUnit: 'C', clock24h: true };
  const m = D.model(now, state, rec, { locationName: 'Namche <Bazaar>', status: 'Live', source: 'live' }, fc, ui);
  assert.equal(m.label, 'LIVE WEATHER');
  assert.ok(m.live);
  assert.equal(m.time, '10:20');
  assert.equal(m.temp, '21°');
  assert.equal(m.cond, 'Partly cloudy');
  assert.equal(m.feels, 'Feels like 23°');
  assert.equal(m.hi, '26°');
  assert.equal(m.lo, '10°');
  assert.equal(m.icon, 'partly');
  const wind = m.tiles.find((t) => t.k === 'Wind');
  assert.equal(wind.v, '14');
  assert.equal(wind.s, 'NE · gusts 26');
  assert.equal(wind.arrow, 225, 'the arrow points where the wind blows: from the north-east to the south-west');
  assert.equal(m.tiles.find((t) => t.k === 'Visibility').v, '8.2');
  assert.equal(m.tiles.find((t) => t.k === 'Rain').v, '5', 'no rain now: the chance of it this hour');
  near(+m.tiles.find((t) => t.k === 'Dew point').v.replace('°', ''), 14, 1, 'with no air quality, the dew point');
  assert.equal(m.hours.length, 8);
  assert.deepEqual([...m.hours.map((h) => h.h)], ['10', '11', '12', '13', '14', '15', '16', '17']);
  assert.ok(m.hours.every((h) => h.rain === ''), 'a 5 % chance is not worth a drop');
  assert.deepEqual([...m.days.map((d) => d.name)].slice(0, 2), ['TODAY', 'TOMORROW']);
  assert.equal(m.days[1].icon, 'rain');
  assert.equal(m.days[1].rain, '80%');
  assert.equal(m.moon, 'Waxing gibbous · 78%');
  // with WeatherAPI's air quality, in °F, 12-hour
  const m2 = D.model(now, state, Object.assign({}, rec, { aqi: 2, pm25: 31 }), { locationName: 'X', source: 'live' }, fc, { tempUnit: 'F', clock24h: false });
  assert.equal(m2.temp, '71°');
  assert.equal(m2.time, '10:20');
  assert.equal(m2.ampm, 'AM');
  const air = m2.tiles.find((t) => t.k === 'Air');
  assert.ok(air && air.v === 'Moderate' && air.s === 'PM2.5 31');
  assert.equal(m2.hours[0].h, '10a');
  // the HTML: the place written as text, the line through eight points, a pulse only on the live dot
  const h = D.html(m);
  assert.ok(h.includes('Namche &lt;Bazaar&gt;') && !h.includes('<Bazaar>'), 'a place name is never read as HTML');
  assert.equal((h.match(/class="d-pt/g) || []).length, 8);
  assert.ok(h.includes('rotate(225deg)'));
  assert.ok(h.includes('class="d-dot on"'));
  // a preview, or no forecast: no hours or days, and it says so
  const p = D.model(now, state, rec, { locationName: 'X', source: 'preview' }, null, ui);
  assert.ok(p.label === 'PREVIEW' && !p.live && p.hours.length === 0 && p.days.length === 0 && p.hi === '');
  assert.ok(!D.html(p).includes('d-line'));
  assert.equal(D.model(now, state, null, { source: 'none' }, null, ui).cond, 'No weather data yet');
  // its glow: by the time of day, or as chosen; and its settings kept in range
  assert.deepEqual([...D.accentFor('auto', 30)], [...D.ACCENTS.cyan]);
  assert.deepEqual([...D.accentFor('auto', 3)], [...D.ACCENTS.amber], 'the sun low');
  assert.deepEqual([...D.accentFor('auto', -8)], [...D.ACCENTS.magenta], 'dusk');
  assert.deepEqual([...D.accentFor('auto', -30)], [...D.ACCENTS.ice], 'night');
  assert.deepEqual([...D.accentFor('lime', -30)], [...D.ACCENTS.lime]);
  const s = D.sanitize({ style: 'neon', accent: 'pink', opacity: 0.1, dimNight: 'yes' });
  assert.ok(s.style === 'neon' && s.accent === 'auto' && s.opacity === 0.3 && s.dimNight === true);
  assert.equal(D.sanitize(null).style, 'classic', 'Classic unless chosen');
});

test('the neon dashboard says what comes next: rain on the way or the hour it stops, the sun setting or rising, a meteor shower\'s night', () => {
  const { LE, ctx } = load(['services/astronomy.js', 'ui/overlay.js', 'ui/dashboard.js']);
  const D = LE.Dashboard;
  const at = (mo, d, h, m = 0) => new ctx.Date(2026, mo, d, h, m);
  // eight hours of forecast from hour h0 of a day in May, dry and partly cloudy unless said otherwise
  const hours = (mo, d, h0, o = {}) =>
    Array.from({ length: 8 }, (_, i) => {
      const t = at(mo, d, h0 + i);
      return { time: t.getTime(), temp: 15, code: 2, rainChance: 10, precip: 0, cloud: 40, night: t.getHours() < 5 || t.getHours() >= 19, ...(o[h0 + i] || {}) };
    });
  const dry = { code: 2, precip: 0 };
  const noSun = { astro: { times: {} } };
  const say = (now, o = {}) => D.nextLines(now, o.state || noSun, o.rec || dry, o.fc || null, o.ui || { clock24h: false }, o.info || null);
  const text = (now, o) => [...say(now, o).map((l) => l.text)];
  const noon = at(4, 15, 12, 20);
  // rain on the way: the first hour with a good chance of it, at an hour's precision, as the forecast has it
  assert.deepEqual(text(noon, { fc: { hours: hours(4, 15, 12, { 15: { code: 61, rainChance: 70 } }) } }), ['Rain likely from about 3 PM']);
  assert.equal(say(noon, { fc: { hours: hours(4, 15, 12, { 15: { code: 61, rainChance: 70 } }) } })[0].icon, 'rain');
  assert.deepEqual(text(noon, { fc: { hours: hours(4, 15, 12, { 15: { code: 61, rainChance: 70 } }) }, ui: { clock24h: true } }), ['Rain likely from about 15:00']);
  assert.deepEqual(text(noon, { fc: { hours: hours(4, 15, 12, { 12: { code: 95, rainChance: 60 } }) } }), ['Thunderstorms likely within the hour'], 'the hour under way');
  assert.deepEqual(text(noon, { fc: { hours: hours(4, 15, 12, { 14: { code: 73, rainChance: null, precip: 0.6 } }) } }), ['Snow likely from about 2 PM'], 'no chance given: by the amount');
  assert.deepEqual(text(noon, { fc: { hours: hours(4, 15, 12, { 15: { code: 61, rainChance: 30 } }) } }), [], 'a small chance: not worth a line');
  // while it rains: the first dry hour
  const wet = { 12: { code: 63, rainChance: 90, precip: 1.4 }, 13: { code: 61, rainChance: 70 }, 14: { code: 3, rainChance: 20 } };
  const stops = say(noon, { rec: { code: 63, precip: 1.2 }, fc: { hours: hours(4, 15, 12, wet) } });
  assert.deepEqual([stops[0].text, stops[0].icon], ['Drier from about 2 PM', 'partly']);
  assert.deepEqual(text(noon, { rec: { code: 63, precip: 1.2 }, fc: { hours: hours(4, 15, 12, { 12: { code: 63, rainChance: 90 }, 19: { code: 61, rainChance: 90 } }).map((r) => ({ ...r, code: 63, rainChance: 90 })) } }), [], 'raining all along: nothing to add');
  // the sun: setting or rising within three hours, with the golden light still to come
  const sun = { astro: { times: { sunrise: at(4, 15, 5, 15), sunset: at(4, 15, 18, 40), goldenEveningStart: at(4, 15, 17, 52) } } };
  assert.deepEqual(text(at(4, 15, 17, 28), { state: sun }), ['Sunset in 1 h 12 min · golden light from 5:52 PM']);
  assert.equal(say(at(4, 15, 17, 28), { state: sun })[0].icon, 'sunset');
  assert.deepEqual(text(at(4, 15, 18, 0), { state: sun }), ['Sunset in 40 min'], 'the golden light already here');
  assert.deepEqual(text(at(4, 15, 4, 30), { state: sun }), ['Sunrise in 45 min']);
  assert.deepEqual(text(at(4, 15, 14, 0), { state: sun }), [], 'sunset still 4 h 40 min off');
  assert.deepEqual(text(at(4, 15, 15, 40), { state: sun }), ['Sunset in 3 h · golden light from 5:52 PM']);
  // a strong shower peaking in the coming night: the Geminids (peak 14 December, before dawn) seen on the evening of the
  // 13th, the evening before, and before dawn on the 14th; not after
  assert.deepEqual(text(at(11, 13, 20, 0)), ['Geminids peak tonight · best after midnight']);
  assert.equal(say(at(11, 13, 20, 0))[0].icon, 'meteor');
  assert.deepEqual(text(at(11, 12, 20, 0)), ['Geminids peak tomorrow night · best after midnight']);
  assert.deepEqual(text(at(11, 13, 9, 0)), ['Geminids peak tonight · best after midnight'], 'from the morning');
  assert.deepEqual(text(at(11, 14, 3, 0)), ['Geminids peak tonight · best after midnight'], 'the night under way');
  assert.deepEqual(text(at(11, 14, 20, 0)), [], 'the night after: over');
  assert.deepEqual(text(at(11, 13, 20, 0), { fc: { hours: hours(11, 13, 20).map((r) => ({ ...r, cloud: 90 })) } }), ['Geminids peak tonight, if the clouds clear']);
  assert.deepEqual(text(at(11, 13, 20, 0), { info: { lat: -45 } }), [], 'too far south: its radiant stays low');
  assert.deepEqual(text(at(11, 13, 20, 0), { info: { lat: 27.7 } }).length, 1, 'in Nepal: seen');
  assert.deepEqual(text(at(3, 21, 20, 0)), [], 'a weak shower (the Lyrids): no line');
  // the most useful first, and never more than two
  const all = say(at(11, 13, 15, 10), {
    state: { astro: { times: { sunset: at(11, 13, 17, 20), goldenEveningStart: at(11, 13, 16, 40) } } },
    fc: { hours: hours(11, 13, 15, { 18: { code: 61, rainChance: 80 } }) },
  });
  assert.deepEqual([...all.map((l) => l.icon)], ['rain', 'sunset']);
  // in the dashboard: a row between the tiles and the next hours, written as text; none with nothing to say
  const m = D.model(at(11, 13, 20, 0), noSun, dry, { locationName: 'X', source: 'live', lat: 27.7 }, { hours: hours(11, 13, 20), days: [] }, { clock24h: false });
  assert.deepEqual([...m.next.map((l) => l.text)], ['Geminids peak tonight · best after midnight']);
  const h = D.html(m);
  assert.ok(h.indexOf('d-tiles') < h.indexOf('d-next') && h.indexOf('d-next') < h.indexOf('Next hours'), 'under the tiles, above the hours');
  assert.ok(h.includes('class="d-ni"') && h.includes('<span>Geminids peak tonight · best after midnight</span>'));
  assert.ok(!D.html(D.model(at(4, 15, 12, 20), noSun, dry, { source: 'live' }, null, {})).includes('d-next'));
  assert.ok(readSrc('main.js').includes('source, lat: location.lat };'), 'main.js gives it the latitude');
  // the scene's meteors read the same table
  assert.ok(LE.astronomy.SHOWERS.some((s) => s.name === 'Geminids' && s.zhr >= 100));
  assert.ok(readSrc('engine/life.js').includes('LE.astronomy && LE.astronomy.SHOWERS') && !readSrc('engine/life.js').includes('const SHOWERS'));
});

test('the neon dashboard takes the classic panel\'s place, is drawn again only when it changes, and pulses only while the scene animates', () => {
  const { LE, ctx } = load(['config.js', 'services/astronomy.js', 'services/weather.js', 'ui/overlay.js', 'ui/dashboard.js']);
  let writes = 0;
  const made = [];
  ctx.document.createElement = () => {
    const el = {
      style: { setProperty() {} },
      classes: new Set(),
      setAttribute() {},
      getBoundingClientRect: () => ({ left: 1400, top: 500, width: 468, height: 430 }),
    };
    el.classList = { toggle: (c, on) => (on ? el.classes.add(c) : el.classes.delete(c)) };
    let inner = '';
    Object.defineProperty(el, 'innerHTML', { get: () => inner, set: (v) => ((inner = v), writes++) });
    made.push(el);
    return el;
  };
  const cfg = LE.config;
  const panel = { style: {}, querySelectorAll: () => [] };
  const overlay = new LE.Overlay(panel, cfg);
  const dash = new LE.Dashboard({ appendChild() {} }, cfg);
  overlay.onApply = () => dash.apply();
  assert.ok(overlay.shown() && !dash.shown() && dash.el.style.display === 'none', 'Classic to start with');
  dash.set({ style: 'neon' });
  overlay.apply();
  assert.ok(!overlay.shown() && panel.style.display === 'none' && dash.shown() && dash.el.style.display === '', 'the dashboard in its place');
  assert.ok(dash.el.className.includes('pos-right-bottom') && dash.el.className.includes('size-medium'), 'in the panel\'s corner, at its size');
  const now = new ctx.Date(2026, 4, 15, 10, 20, 5);
  const state = { astro: { sunAltDeg: 35, times: {} } };
  const rec = { temp: 20, code: 1 };
  dash.update(now, state, rec, { source: 'live' }, null, false);
  assert.equal(writes, 1);
  dash.update(new ctx.Date(2026, 4, 15, 10, 20, 45), state, rec, { source: 'live' }, null, false);
  assert.equal(writes, 1, 'the same minute and weather: the page is not touched');
  dash.update(new ctx.Date(2026, 4, 15, 10, 21, 0), state, rec, { source: 'live' }, null, false);
  assert.equal(writes, 2, 'a new minute');
  assert.ok(!dash.el.classes.has('anim'), 'held still or paused: the live dot does not pulse');
  dash.update(new ctx.Date(2026, 4, 15, 10, 21, 1), state, rec, { source: 'live' }, null, true);
  assert.ok(dash.el.classes.has('anim'), 'while the scene animates it does');
  assert.equal(writes, 2);
  dash.update(now, { astro: { sunAltDeg: -20, times: {} } }, rec, { source: 'live' }, null, false);
  assert.equal(dash.el.style.opacity, String(Math.round(0.94 * 0.72 * 1000) / 1000), 'dimmer at night');
  const r = dash.rect();
  assert.ok(r && r.width === 468, 'its box, for the moon to keep out from under');
  cfg.ui.showPanel = false;
  dash.apply();
  assert.ok(!dash.shown() && dash.el.style.display === 'none' && dash.rect() === null, 'the panel off: no dashboard either');
  // the page and the app hand it its settings; the forecast only with real weather
  const main = readFileSync(new URL('main.js', SRC), 'utf8');
  assert.ok(main.includes("if (source !== 'live' && source !== 'recent' && source !== 'forecast') return null;"));
  assert.ok(main.includes("case 'panelStyle':") && main.includes("case 'dashAccent':") && main.includes('if (dashboard) add(dashboard.rect());'));
  const hs = readFileSync(new URL('services/host.js', SRC), 'utf8');
  assert.ok(hs.includes('if (window.leSetDash && options.dash) window.leSetDash(options.dash);'));
  assert.equal(load(['config.js'], { search: '?panelstyle=neon' }).LE.config.dash.style, 'neon');
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', SRC), 'utf8'));
  assert.deepEqual(lively.panelStyle.items, [...LE.Dashboard.STYLE_NAMES]);
  assert.equal(lively.dashAccent.items.length, LE.Dashboard.ACCENT_NAMES.length);
  const cs = readFileSync(new URL('../host/LivingEarthHost.cs', SRC), 'utf8');
  assert.ok(cs.includes('js.Append(", dash: ").Append(settings.Dash.Js());'));
  const css = readFileSync(new URL('styles/main.css', SRC), 'utf8');
  const dashCss = css.slice(css.indexOf('.dash {'), css.indexOf('/* ---------- test panel'));
  assert.ok(!/backdrop-filter|mix-blend-mode/.test(dashCss), 'no blur or blending over the moving scene');
  assert.ok(/\.dash\.anim \.d-dot\.on \{\s*animation/.test(dashCss) && (dashCss.match(/animation:/g) || []).length === 1, 'the one animation, only with .anim');
});

test('four more weather panel styles (glass, minimal, bar, big clock) share the dashboard\'s model, every list of them agrees, and the bar runs along one screen', () => {
  const { LE, ctx } = load(['config.js', 'services/screens.js', 'services/astronomy.js', 'services/weather.js', 'ui/overlay.js', 'ui/dashboard.js']);
  const D = LE.Dashboard;
  assert.deepEqual([...D.STYLES], ['classic', 'neon', 'glass', 'minimal', 'bar', 'clock']);
  assert.equal(D.STYLE_NAMES.length, D.STYLES.length);
  for (const st of D.STYLES) assert.equal(D.sanitize({ style: st }).style, st);
  assert.equal(D.sanitize({ style: 'fancy' }).style, 'classic');
  // every list in the same order: Lively's (by number), the app's, the test panel's, main.js's and the address
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', SRC), 'utf8'));
  assert.deepEqual(lively.panelStyle.items, [...D.STYLE_NAMES]);
  const cs0 = readFileSync(new URL('../host/LivingEarthHost.cs', SRC), 'utf8');
  const cs = cs0.slice(cs0.indexOf('public sealed class DashLook'));
  const arr = (name) => [...cs.match(new RegExp(`string\\[\\] ${name} = \\{([^}]*)\\}`))[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  assert.deepEqual(arr('Styles'), [...D.STYLES]);
  assert.deepEqual(arr('StyleNames'), [...D.STYLE_NAMES]);
  assert.ok(cs.includes('c.Enabled = dash.Style != "classic"'), 'the look is chosen for every style but Classic');
  const dp = readSrc('ui/debugpanel.js');
  const stops = dp.slice(dp.indexOf("label: 'Style',"), dp.indexOf("label: 'Colour',"));
  assert.deepEqual([...stops.matchAll(/\['[^']*', '([a-z]+)'\]/g)].map((x) => x[1]), [...D.STYLES]);
  assert.ok(readSrc('main.js').includes('LE.Dashboard.STYLES[val]'));
  for (const st of ['glass', 'minimal', 'bar', 'clock']) assert.equal(load(['config.js'], { search: `?panelstyle=${st}` }).LE.config.dash.style, st);
  // one model, five looks: each with classes of its own, the place written as text
  const now = new ctx.Date(2026, 11, 8, 14, 40);
  const t0 = new ctx.Date(2026, 11, 8, 14, 0).getTime();
  const hours = Array.from({ length: 8 }, (_, i) => ({ time: t0 + i * 3600e3, temp: 21 - i, code: 2, rainChance: 10, night: i >= 4 }));
  const day = new ctx.Date(2026, 11, 8).getTime();
  const fc = { hours, days: [0, 1, 2].map((d) => ({ time: day + d * 86400e3, code: 2, max: 24, min: 13, rainChance: 0 })) };
  const rec = { temp: 21.6, humidity: 58, code: 2, cloud: 40, visibility: 16000, windSpeed: 13, windDir: 215 };
  const state = { astro: { sunAltDeg: 30, times: {} } };
  const m = D.model(now, state, rec, { locationName: 'Namche <Bazaar>', source: 'live' }, fc, { clock24h: false });
  assert.deepEqual([...m.brief.map((b) => b.v)], ['13 km/h SW', '58%', '16 km']);
  assert.equal(m.date, 'Tuesday 8 December');
  assert.deepEqual([...m.days.map((d) => d.short)], ['Today', 'Wed', 'Thu']);
  const looks = { neon: 'd-head', glass: 'g-now', minimal: 'm-temp', bar: 'b-now', clock: 'c-time' };
  for (const [st, cls] of Object.entries(looks)) {
    const h = D.html(m, st);
    assert.ok(h.includes(`class="${cls}"`), `${st}: its own markup`);
    assert.ok(h.includes('Namche &lt;Bazaar&gt;') && !h.includes('<Bazaar>'), `${st}: a place name is never read as HTML`);
    for (const [other, oc] of Object.entries(looks)) if (other !== st) assert.ok(!h.includes(`class="${oc}"`), `${st} is not ${other}`);
  }
  assert.equal(D.html(m), D.html(m, 'neon'), 'the neon dashboard by default');
  const g = D.html(m, 'glass');
  assert.equal((g.match(/<em>/g) || []).length, 6, 'glass: six hours in columns');
  assert.ok(g.includes('<em>Now</em>') && g.includes('Wind <b>13 km/h SW</b>') && g.includes('Visibility <b>16 km</b>'));
  const mi = D.html(m, 'minimal');
  assert.deepEqual([...mi.matchAll(/<span><em>([^<]+)<\/em> ([^<]+)<\/span>/g)].map((x) => x[1] + ' ' + x[2]), ['3p 20°', '5p 18°', '7p 16°', '9p 14°'], 'minimal: every other hour');
  const b = D.html(m, 'bar');
  assert.equal((b.match(/class="b-hi"/g) || []).length, 8 + 3, 'bar: eight hours and three days');
  assert.ok(b.includes('b-sun') && b.includes('b-time'));
  const c = D.html(m, 'clock');
  assert.ok(c.indexOf('c-time') < c.indexOf('c-wx') && c.includes('class="c-line"') && (c.match(/<circle/g) || []).length === 1, 'clock: the time first, the hours as a thin line');
  assert.ok(!D.html(D.model(now, state, null, { source: 'none' }, null, {}), 'clock').includes('c-line'), 'no forecast: no line');
  // shown in the classic panel's place, whatever the style but Classic
  const made = [];
  ctx.innerWidth = 1920;
  ctx.innerHeight = 1080;
  ctx.devicePixelRatio = 1;
  ctx.document.createElement = () => {
    const el = { style: { setProperty() {} }, setAttribute() {}, classList: { toggle() {} } };
    el.getBoundingClientRect = () => ({ left: parseFloat(el.style.left) || 0, top: parseFloat(el.style.top) || 0, width: parseFloat(el.style.width) || 380, height: 90 });
    made.push(el);
    return el;
  };
  const cfg = LE.config;
  cfg.ui.showPanel = true;
  cfg.render.taskbarPx = 48;
  const panel = { style: {}, querySelectorAll: () => [] };
  const overlay = new LE.Overlay(panel, cfg);
  const dash = new D({ appendChild() {} }, cfg);
  overlay.onApply = () => dash.apply();
  for (const st of ['glass', 'minimal', 'bar', 'clock']) {
    dash.set({ style: st });
    overlay.apply();
    assert.ok(dash.shown() && !overlay.shown() && panel.style.display === 'none', `${st}: in the panel's place`);
    assert.ok(dash.el.className.startsWith(`dash ${st} `), `${st}: its class`);
  }
  // the bar: along the bottom of the screen of its corner, above the taskbar, as wide as the screen less a margin
  dash.set({ style: 'bar' });
  cfg.ui.panelPosition = 'right-bottom';
  dash.apply();
  assert.deepEqual([dash.el.style.left, dash.el.style.width, dash.el.style.top], ['24px', '1872px', `${1080 - 68 - 90}px`]);
  cfg.ui.panelPosition = 'left-top';
  dash.apply();
  assert.equal(dash.el.style.top, '20px', 'at the top');
  cfg.ui.panelSize = 'large';
  dash.apply();
  assert.equal(dash.el.style.width, `${Math.round(1872 / 1.3)}px`, 'grown from its left: as wide as the screen once grown');
  cfg.ui.panelSize = 'medium';
  // two screens side by side: the right corner's bar on the right screen only
  ctx.innerWidth = 3840;
  dash.apply();
  cfg.ui.panelPosition = 'right-bottom';
  dash.apply();
  assert.deepEqual([dash.el.style.left, dash.el.style.width], ['1944px', '1872px'], 'the right-hand screen');
  // moved by hand: on the screen it was put on, at that height, kept on it
  dash.set({ x: 0.1, y: 0.5 });
  assert.deepEqual([dash.el.style.left, dash.el.style.top], ['24px', '540px']);
  dash.set({ x: 0.1, y: 0.99 });
  assert.equal(dash.el.style.top, `${1080 - 90}px`, 'kept on the screen');
  assert.ok(!dash.el.className.includes('narrow'), 'wide enough for the days');
  ctx.innerWidth = 1000;
  dash.set({ x: null, y: null });
  assert.ok(dash.el.className.includes('narrow') && !dash.el.className.includes('tiny'), 'a narrow screen: no days');
  // another style after the bar: its own width again
  dash.set({ style: 'glass' });
  assert.equal(dash.el.style.width, '');
  // the CSS: no blur or blending for them either, and the bar's narrow forms
  const css = readSrc('styles/main.css');
  for (const st of ['glass', 'minimal', 'bar', 'clock']) assert.ok(css.includes(`.dash.${st} {`), `${st}: its CSS`);
  assert.ok(css.includes('.dash.bar.narrow .b-days') && css.includes('.dash.bar.tiny .b-sun'));
});

test('the moon keeps out from under each of several places: the panel and the clock in the sky', () => {
  const { LE } = newEnv();
  const E = LE.Environment;
  const panel = { x0: 0.8, y0: 0.5, x1: 0.97, y1: 0.92 };
  const clock = { x0: 0.05, y0: 0.08, x1: 0.3, y1: 0.3 };
  const one = [...E.moonShown(-50 * DEG, 18 * DEG, MOON_VIEW, 0, clock)];
  const both = [...E.moonShown(-50 * DEG, 18 * DEG, MOON_VIEW, 0, [panel, clock])];
  assert.ok(Math.abs(one[0] - both[0]) < 1e-9, 'a place on the other side changes nothing');
  const free = [...E.moonShown(-50 * DEG, 18 * DEG, MOON_VIEW, 0, null)];
  assert.ok(one[0] > free[0] + 0.01, `moved out from under the clock: ${(free[0] / DEG).toFixed(1)} to ${(one[0] / DEG).toFixed(1)} degrees`);
  const env = new LE.Environment(LE.config);
  env.setMoonView(MOON_VIEW, [panel, clock]);
  const at = env._astroAt;
  env._astroAt = 5;
  env.setMoonView(MOON_VIEW, [panel, clock]);
  assert.equal(env._astroAt, 5, 'the same places: nothing to work out again');
  env.setMoonView(MOON_VIEW, [panel]);
  assert.ok(env._astroAt < 0 && at < 0, 'one gone: worked out again');
});

// ---- screens not alike: a landscape screen beside a portrait one (3.0.0) --------------------------------------------
// The user (2026-12-03): "some have two monitor one horizontal one vertical, make sure you optimize the wallpaper also
// for that setup". 1920x1080 beside 1080x1920, top edges level (as Windows puts a screen turned upright): a 3000x1920
// box with a 1920x840 corner under the landscape screen that no one sees. Taskbars 48 px at each screen's bottom.
const LP = '3000x1920_0.0.1920.1080.0.0.1920.1032.1_1920.0.1080.1920.1920.0.1080.1872.0';
// the portrait one on the left, bottom edges level, the landscape one Windows' main
const PL = { w: 3000, h: 1920, list: [[0, 0, 1080, 1920, 0, 0, 1080, 1872, 0], [1080, 840, 1920, 1080, 1080, 840, 1920, 1032, 1]] };
const close = (a, b, e = 1e-6) => Math.abs(a - b) <= e;
const plain = (o) => JSON.parse(JSON.stringify(o)); // out of the page's sandbox, to compare

test('screens: the app says where they are, in the address or state.js; the page reads them as its own pixels', () => {
  const { LE } = load(['services/screens.js']);
  const S = LE.Screens;
  const a = S.sanitize(LP);
  assert.equal(a.w, 3000);
  assert.deepEqual([...a.list[1]], [1920, 0, 1080, 1920, 1920, 0, 1080, 1872, 0]);
  assert.deepEqual(JSON.parse(JSON.stringify(S.sanitize(PL))), JSON.parse(JSON.stringify(PL)), 'the object form');
  for (const bad of ['', 'x', '3000x1920', '3000x1920_1.2', { w: 0, h: 1, list: [[0, 0, 1, 1]] }, { w: 10, h: 10, list: [[0, 0, -1, 5]] }, null, 5]) {
    assert.equal(S.sanitize(bad), null, `not usable: ${JSON.stringify(bad)}`);
  }
  // a page at 200 %: half the pixels each way
  const L = S.list(1500, 960, a);
  assert.deepEqual([L[1].left, L[1].top, L[1].width, L[1].height, L[1].work.bottom], [960, 0, 540, 960, 936]);
  assert.equal(L[0].primary, true);
  assert.ok(S.set(LP) && !S.set(LP) && S.known(), 'a change is told once');
  assert.ok(S.set(null) && !S.known());
  // without the app: as before, alike screens side by side when wider than 2.5:1
  assert.equal(S.list(3840, 1080, null).length, 2);
  assert.equal(S.list(1920, 1080, null).length, 1);
  assert.equal(S.list(3840, 1080, null, 48)[1].work.bottom, 1032);
  // how much of the page they show: the dead corner is not drawn, and the pixel budget counts only the screens
  assert.ok(close(S.seenShare(S.list(3000, 1920, a), 3000, 1920), (1920 * 1080 * 2) / (3000 * 1920)));
  assert.equal(S.seenShare(S.list(3840, 1080, null), 3840, 1080), 1);
});

test('screens alike in a row are framed as always; a landscape one beside a portrait one frames on the landscape one', () => {
  const { LE } = load(['services/screens.js']);
  const S = LE.Screens;
  // two alike, side by side (the user's own): no change at all
  const two = S.list(3840, 1080, S.sanitize('3840x1080_0.0.1920.1080.0.0.1920.1032.1_1920.0.1920.1080.1920.0.1920.1032.0'));
  assert.ok(S.alike(two));
  const f2 = S.frame(two, 3840, 1080, 0.4);
  assert.deepEqual([f2.alike, f2.mainH, f2.horizonY, f2.rects, f2.treeU, f2.key], [true, 1, 0.4, null, null, 'alike']);
  // two alike, one lower than the other: not a row
  assert.ok(!S.alike(S.list(3840, 1280, S.sanitize('3840x1280_0.0.1920.1080_1920.200.1920.1080'))));

  // landscape left, portrait right, top edges level
  const L = S.list(3000, 1920, S.sanitize(LP));
  assert.ok(!S.alike(L));
  assert.equal(S.main(L), L[0], 'the landscape one');
  const f = S.frame(L, 3000, 1920, 0.4);
  assert.ok(close(f.mainH, 1080 / 1920), 'the angle a pixel spans: as for a screen 1080 tall');
  // the horizon 40% up the landscape screen, as on that screen alone: 648 px down it (it was 1152: below it, all sky)
  assert.ok(close((1 - f.horizonY) * 1920, 648));
  assert.ok(close(f.centre * 3000, 960), 'the great peak in its middle');
  assert.ok(close(((f.treeU + 1) / 2) * 3000, 0.164 * 1920), 'the tree where it stands on one screen');
  assert.ok(close((1 - f.roadBottom) * 1920, 1080), 'the road along its bottom');
  assert.equal(f.clearCss, 48, 'clear of its own taskbar');
  assert.deepEqual(plain(f.rects).map((r) => r.map((v) => +v.toFixed(4))), [[0, 0.4375, 0.64, 1], [0.64, 0, 1, 1]], 'the screens, the main one first');

  // the portrait one on the left, bottom edges level: the main one is still the landscape one, wherever it is
  const P = S.list(3000, 1920, S.sanitize(PL));
  const g = S.frame(P, 3000, 1920, 0.4);
  assert.equal(S.main(P), P[1]);
  assert.ok(close((1 - g.horizonY) * 1920, 840 + 648));
  assert.ok(close(g.centre * 3000, 1080 + 960) && close(g.roadBottom, 0));
  assert.equal(g.rects[0][0], 1080 / 3000, 'the main one first');

  // the largest landscape one is the main one; of two about as big, Windows' main one
  const big = S.list(4480, 1440, S.sanitize('4480x1440_0.0.1920.1080.0.0.1920.1080.1_1920.0.2560.1440.1920.0.2560.1440.0'));
  assert.equal(S.main(big).width, 2560);
  const twins = S.list(3840, 1280, S.sanitize('3840x1280_0.200.1920.1080.0.200.1920.1080.0_1920.0.1920.1080.1920.0.1920.1080.1'));
  assert.equal(S.main(twins).left, 1920);
  // two upright: the larger (no landscape one)
  assert.equal(S.main(S.list(2280, 1920, S.sanitize('2280x1920_0.0.1080.1920_1080.0.1200.1920'))).width, 1200);
});

test('screens not alike: the renderer frames the main screen as it would look alone, and the others go on from it', () => {
  const { LE, ctx } = load(['services/screens.js', ...RENDER_FILES]);
  const S = LE.Screens;
  const cfg = LE.config;
  const r = new LE.Renderer({}, cfg);
  r.w = 3000;
  r.h = 1920;
  const before = r.viewInfo();
  const key = r.sceneKey();
  const turn = r.rangeTurn();
  // alike: nothing changes
  r.setFrame(S.frame(S.list(3000, 1920, null), 3000, 1920, 0.4));
  assert.equal(r.screenFrame, null);
  assert.deepEqual(r.viewInfo(), before);
  assert.equal(r.sceneKey(), key);

  r.setFrame(S.frame(S.list(3000, 1920, S.sanitize(LP)), 3000, 1920, 0.4));
  const v = r.viewInfo();
  const alone = (70.2 * Math.PI) / 180 / 1920; // 1920x1080 alone: 39.5 degrees for each screen height across
  assert.ok(close(v.pxAng, alone, 1e-6), `a pixel spans what it does on that screen alone: ${v.pxAng} ${alone}`);
  assert.ok(v.hfov > before.hfov * 1.6, `the view as wide as the screens: ${(v.hfov * 180) / Math.PI} degrees, was ${(before.hfov * 180) / Math.PI}`);
  assert.ok(close(v.horizonY, 1 - 648 / 1920));
  assert.ok(close(r.horizonY(), v.horizonY));
  assert.notEqual(r.sceneKey(), key, 'a new bake');
  // the great peak to the main screen's middle, and the compass with it, so the sun rises behind it as on one screen
  assert.ok(close(r.rangeTurn(), (960 / 3000 - 0.5) * v.hfov) && r.rangeTurn() !== turn);
  assert.ok(close(r.headingShift(), (r.rangeTurn() * 180) / Math.PI));
  // the tree at the main screen's left, where it stands on one screen
  const t = r.treeSite();
  const a = Math.atan2(t[0], t[2]);
  assert.ok(close(3000 / 2 + a / v.pxAng, 0.164 * 1920, 0.5), `the tree ${3000 / 2 + a / v.pxAng} px across`);
  // nothing worked out off the screens: the shaders are told where they are
  const set = {};
  r._camera({ set: (k, val) => (set[k] = val) }, 3000, 1920);
  assert.equal(set.uScreenN, 2);
  assert.deepEqual([...set.uScreens].slice(0, 8).map((x) => +x.toFixed(4)), [0, 0.4375, 0.64, 1, 0.64, 0, 1, 1]);
  assert.ok(close(set.uHorizonY, v.horizonY) && close(set.uHFov, v.hfov));
  r.setFrame(null);
  const plain = {};
  r._camera({ set: (k, val) => (plain[k] = val) }, 3000, 1920);
  assert.equal(plain.uScreenN, 0, 'alike: all of it is seen');
  // the environment turns the compass by headingShift
  const envSrc = readSrc('engine/environment.js');
  assert.ok(envSrc.includes('const heading = cfg.render.heading - (this.headingShift || 0);'));
  const main = readSrc('main.js');
  assert.ok(main.includes('renderer.setFrame(f);') && main.includes('env.headingShift = renderer.headingShift();'));
  // the road along the main screen's bottom, clear of its taskbar
  const rs = readSrc('engine/renderer.js');
  assert.ok(rs.includes('const bottom = (this.screenFrame ? this.screenFrame.roadBottom : 0) * v.h - v.horizonY * v.h;'));
  assert.ok(rs.includes('f && f.clearCss != null ? f.clearCss'));
  void ctx;
});

test('screens not alike: the shaders work out nothing off the screens, and the exposure meter counts only what is seen', () => {
  const chunks = readSrc('engine/shaders/chunks.js');
  assert.ok(chunks.includes('uniform vec4 uScreens[4];') && chunks.includes('bool unseen(vec2 fc, float m)'));
  const bake = readSrc('engine/shaders/bake.js');
  assert.ok(/void main\(\) \{\n  vec2 fc = gl_FragCoord\.xy;\n[^\n]*\n  if \(unseen\(fc, 3\.0\)\) \{\n    o0 = vec4\(0\.0, 0\.0, -1\.0, 1\.0\);/.test(bake), 'the bake: open sky there, so nothing is looked for there');
  const comp = readSrc('engine/shaders/composite.js');
  assert.ok(comp.includes('if (unseen(fc, 1.0)) {') && comp.includes('fc = clamp(fc, r.xy + 0.5, r.zw - 0.5);'), 'black, and the meter looks at the main screen');
  assert.ok(comp.indexOf('if (unseen(fc, 1.0))') < comp.indexOf('vec3 col = landOrSky(ic, rd, g0);'), 'before any of the work');
  const vol = readSrc('engine/shaders/volume.js');
  assert.ok(vol.includes('if (unseen(fcf, 3.0 * uRes.x / uVolRes.x)) {'), 'the clouds: none there, with a margin for the scene sampling between texels');
  // the page: the screens first, from the app; the canvas sized for what is seen
  const hs = readSrc('services/host.js');
  assert.ok(hs.indexOf('window.leSetScreens(options.screens || null)') < hs.indexOf('window.leSetLocation(p)'));
  const html = readFileSync(new URL('../index.html', SRC), 'utf8');
  assert.ok(html.indexOf('src/services/screens.js') > html.indexOf('src/config.js') && html.indexOf('src/services/screens.js') < html.indexOf('src/engine/renderer.js'));
  assert.equal(load(['config.js'], { search: `?screens=${LP}` }).LE.config.screens, LP);
  const main = readSrc('main.js');
  assert.ok(main.includes('cfg.render.maxPixels / Math.max(1, w * h * Math.max(seen, 0.25))'));
});

test('screens not alike: the weather panel goes in a screen\'s corner, and what is moved stays on a screen', () => {
  const { LE, ctx } = load(['services/screens.js', 'ui/dashboard.js']);
  const S = LE.Screens;
  ctx.innerWidth = 3000;
  ctx.innerHeight = 1920;
  const L = S.list(3000, 1920, S.sanitize(LP));
  // the page's bottom left corner is on no screen: the landscape screen's, above its taskbar
  assert.deepEqual(plain(S.corner('left-bottom', 340, 300, L)), { left: 44, top: 1080 - 86 - 300 });
  assert.deepEqual(plain(S.corner('right-bottom', 340, 300, L)), { left: 3000 - 44 - 340, top: 1920 - 86 - 300 });
  assert.deepEqual(plain(S.corner('right-top', 340, 300, L)), { left: 3000 - 44 - 340, top: 40 });
  assert.deepEqual(plain(S.corner('left-top', 340, 300, L)), { left: 44, top: 40 });
  // in the dead corner: onto the landscape screen, the nearest; across the gap: onto the one most of it is on
  assert.deepEqual(plain(S.keepOn({ left: 100, top: 1500, width: 300, height: 200 }, L)), { left: 100, top: 880 });
  assert.deepEqual(plain(S.keepOn({ left: 1800, top: 300, width: 300, height: 200 }, L)), { left: 1920, top: 300 });
  assert.deepEqual(plain(S.keepOn({ left: 1500, top: 300, width: 300, height: 200 }, L)), { left: 1500, top: 300 }, 'already on one');

  // the panel itself
  S.set(LP);
  const el = { className: '', style: {}, getBoundingClientRect: () => ({ width: 340, height: 300 }) };
  LE.Dashboard.placePanel(el, 'panel', { panelPosition: 'left-bottom', panelSize: 'medium' }, null);
  assert.equal(el.className, 'panel pos-free size-medium');
  assert.deepEqual([el.style.left, el.style.top], ['44px', `${1080 - 86 - 300}px`]);
  LE.Dashboard.placePanel(el, 'panel', { panelPosition: 'left-bottom', panelSize: 'medium' }, { x: 0.05, y: 0.8 });
  assert.deepEqual([el.style.left, el.style.top], ['150px', `${1080 - 300}px`], 'moved there by hand: kept on the screen');
  S.set(null);
  ctx.innerWidth = 3840;
  ctx.innerHeight = 1080;
  LE.Dashboard.placePanel(el, 'panel', { panelPosition: 'left-bottom', panelSize: 'medium' }, null);
  assert.deepEqual([el.className, el.style.left, el.style.top], ['panel pos-left-bottom size-medium', '', ''], 'alike: its corner as always');
  // the clock and the billboard are kept on a screen the same way
  const ck = readSrc('ui/skyclock.js');
  assert.equal((ck.match(/onScreen\((L|B), \1\.w, \1\.h\);/g) || []).length, 2);
  // the start card on each screen, in its middle
  const main = readSrc('main.js');
  assert.ok(main.includes("veil.classList.toggle('screens', n > 1 && !alike);") && main.includes('left: `${Math.round(s.left + s.width / 2)}px`'));
});

test('arranging snaps to each screen\'s own edges and middle, and never across the gap or into the dead corner', () => {
  const { LE } = load(['services/screens.js', 'ui/widgets.js']);
  const { place } = LE.Widgets;
  const S = LE.Screens;
  const L = S.list(3000, 1920, S.sanitize(LP));
  // dropped across the gap, mostly on the portrait one: all on it
  assert.equal(place(1800, 500, 300, 200, 3000, 1920, L).left, 1920);
  // near the portrait screen's foot: snaps 24 px above it
  assert.equal(place(2300, 1690, 300, 200, 3000, 1920, L).top, 1920 - 24 - 200);
  // in the dead corner under the landscape one: onto it
  assert.equal(place(200, 1500, 300, 200, 3000, 1920, L).top, 1080 - 200);
  // near the landscape one's middle line
  assert.equal(place(800, 438, 300, 200, 3000, 1920, L).top, (1080 - 200) / 2);
  // as before with a number of screens side by side
  assert.equal(place(1800, 300, 300, 200, 3840, 1080, 2).left, 1920, 'mostly on the right one');
  assert.equal(place(1700, 300, 300, 200, 3840, 1080, 2).left, 1920 - 300, 'mostly on the left one');
  assert.equal(place(30, 30, 300, 200, 3840, 1080).left, 24);
  const ws = readSrc('ui/widgets.js');
  assert.ok(ws.includes('const n = LE.Screens ? LE.Screens.now() : LE.SkyPic ? LE.SkyPic.screens(W, H) : 1;'));
});

test('the sky picture "on each screen" fills each screen\'s own sky when they are not alike', () => {
  const { LE } = load(['services/screens.js', 'engine/skypic.js']);
  const S = LE.Screens;
  const f = S.frame(S.list(3000, 1920, S.sanitize(LP)), 3000, 1920, 0.4);
  const s = LE.SkyPic.sanitize({ spread: 'each', fit: 'fill' });
  const L = LE.SkyPic.layout(s, 1600, 900, 3000, 1920, f.horizonY, f.rects);
  assert.equal(L.tileW, 0);
  assert.equal(L.maps.length, 2);
  const by = f.horizonY * 1920; // the horizon, from the bottom
  // each map fills its screen's sky: from the horizon to the screen's top, across its width
  for (const [i, r] of f.rects.entries()) {
    const [ix, iy, x0, y0] = L.maps[i];
    const dw = 1 / ix;
    const dh = 1 / iy;
    const bx = r[0] * 3000;
    const bw = (r[2] - r[0]) * 3000;
    const bh = r[3] * 1920 - by;
    assert.ok(x0 <= bx + 1e-6 && x0 + dw >= bx + bw - 1e-6 && y0 <= by + 1e-6 && y0 + dh >= by + bh - 1e-6, `screen ${i} is filled`);
    assert.ok(close(x0 + dw / 2, bx + bw / 2, 1e-6), `and centred on it (${i})`);
  }
  const u = LE.SkyPic.uniforms(s, { w: 1600, h: 900 }, 3000, 1920, f.horizonY, f.rects);
  assert.equal(u.uPicTile[0], 0);
  assert.equal(u.uPicMaps.length, 16);
  // across all of them, and alike screens: as before
  const span = LE.SkyPic.layout(LE.SkyPic.sanitize({ spread: 'span' }), 1600, 900, 3000, 1920, f.horizonY, f.rects);
  assert.equal(span.tileW, 3000);
  assert.equal(span.maps, undefined);
  const each2 = LE.SkyPic.layout(s, 1600, 900, 3840, 1080, 0.4, null);
  assert.equal(each2.tileW, 1920);
  const comp = readSrc('engine/shaders/composite.js');
  assert.ok(comp.includes('if (uPicTile.x > 0.5) p.x = mod(p.x, uPicTile.x);') && comp.includes('map = uPicMaps[i];'));
});

test('dragging the sky moves the sky picture with the pointer, and the wheel zooms it', () => {
  const { LE } = load(['engine/skypic.js', 'ui/widgets.js']);
  const { dragPicture, pictureBox, zoomPicture } = LE.Widgets;
  const c = { left: 0, top: 0, width: 1920, height: 1080 };
  // drawn at 1600x900 into a page of 1920x1080
  for (const sky of [{ fit: 'fill', zoom: 1.6 }, { fit: 'fit', zoom: 0.7, x: 0.3, y: -0.2 }, { spread: 'each', zoom: 1.3 }]) {
    const s = LE.SkyPic.sanitize(sky);
    const box = (o) => pictureBox(LE.SkyPic.layout(o, 1200, 800, 1600, 900, 0.4), 1600, 900, c, 0.4);
    const a = box(s);
    assert.ok(close(a.skyBottom, 0.6 * 1080, 1e-6));
    const moved = dragPicture({ x: s.x, y: s.y, zoom: s.zoom }, 40, 25, a.over);
    const b = box(Object.assign({}, s, moved));
    assert.ok(close(b.left - a.left, 40, 1e-6) && close(b.top - a.top, 25, 1e-6), `${JSON.stringify(sky)}: moved ${b.left - a.left}, ${b.top - a.top}`);
  }
  // not past its ends
  assert.deepEqual(plain(dragPicture({ x: 0.9, y: 0, zoom: 2 }, -5000, 0, { w: 400, h: 100 })), { x: 1, y: 0, zoom: 2 });
  // the wheel: a tenth each notch, from half to four times
  assert.equal(zoomPicture(1, 1), 1.1);
  assert.equal(zoomPicture(1, -2), 0.826);
  assert.equal(zoomPicture(3.9, 5), 4);
  assert.equal(zoomPicture(0.55, -3), 0.5);
});

test('arranging: the sky picture is dragged where the clock and the panel are not, and the app hears where it is', () => {
  const { LE, ctx } = load(['ui/widgets.js']);
  ctx.innerWidth = 1920;
  ctx.innerHeight = 1080;
  ctx.document.title = '';
  const moved = { clock: [], panel: [], picture: [] };
  let pic = { x: 0, y: 0, zoom: 1 };
  const w = new LE.Widgets({
    hosted: true,
    clockRect: () => ({ left: 200, top: 150, width: 300, height: 120 }),
    panelRect: () => null,
    clockPos: () => ({ x: 0.1, y: 0.14 }),
    panelPos: () => null,
    moveClock: (p) => moved.clock.push(p),
    movePanel: (p) => moved.panel.push(p),
    pictureRect: () => ({ left: -200, top: -100, width: 2320, height: 820, skyBottom: 648, over: { w: 400, h: 172 } }),
    picturePos: () => pic,
    movePicture: (p) => {
      moved.picture.push(p);
      pic = p;
    },
  });
  w.refresh = () => {};
  w.hostPointer({ on: true, reset: 0, wheel: 0 });
  // on the clock: the clock moves
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 250, py: 200, down: true });
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 300, py: 200, down: true });
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 300, py: 200, down: false });
  assert.ok(moved.clock.length >= 1);
  assert.equal(moved.picture.length, 0);
  // the open sky: the picture, left 100 px
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 900, py: 300, down: true });
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 800, py: 300, down: true });
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 800, py: 300, down: false });
  assert.deepEqual(plain(moved.picture.at(-1)), { x: 0.5, y: 0, zoom: 1 });
  // below the horizon: nothing
  const n = moved.picture.length;
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 900, py: 800, down: true });
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 950, py: 800, down: true });
  w.hostPointer({ on: true, reset: 0, wheel: 0, px: 950, py: 800, down: false });
  assert.equal(moved.picture.length, n);
  // the wheel, two notches away from you
  w.hostPointer({ on: true, reset: 0, wheel: 2 });
  assert.equal(pic.zoom, 1.21);
  assert.ok(ctx.document.title.endsWith('; picture 0.5000 0.0000 1.2100'), ctx.document.title);
  // Put them back: the picture too
  w.hostPointer({ on: true, reset: 1, wheel: 2 });
  assert.deepEqual(plain(pic), { x: 0, y: 0, zoom: 1 });
  assert.equal(LE.Widgets.title(100, 50, null, null, null), 'LE layout 100x50; clock -; panel -; picture -');
});

// ---- the neon billboard (3.0.0) ---------------------------------------------------------------------------------------
test('the neon billboard: seen in perspective, its nearer end the bigger, its settings checked', () => {
  const { LE } = load(['ui/skyclock.js']);
  const C = LE.SkyClock;
  const height = (B, u) => B.P(u, -B.fh / 2)[1] - B.P(u, B.fh / 2)[1];
  const B = C.billboardShape(400, 200, 22);
  assert.equal(B.near, -1, 'turned right: its left end nearer');
  assert.ok(height(B, -200) > height(B, 200) * 1.1, `the nearer end taller: ${height(B, -200)} ${height(B, 200)}`);
  const F = C.billboardShape(400, 200, 0);
  assert.ok(close(height(F, -200), height(F, 200)), 'square on: alike');
  assert.equal(C.billboardShape(400, 200, -30).near, 1);
  for (const S of [B, F, C.billboardShape(400, 200, 45)]) {
    for (const u of [-S.fw / 2 - S.frame, S.fw / 2 + S.frame]) {
      for (const v of [S.fh / 2 + S.frame, -S.fh / 2 - S.post]) {
        const [x, y] = S.P(u, v);
        assert.ok(x >= 0 && x <= S.w && y >= 0 && y <= S.h, 'all of it on its canvas');
      }
    }
    assert.ok(S.foot[1] < S.h && S.h - S.foot[1] > S.fh * 0.25, 'room under its feet for its light on the ground');
  }
  const s = C.sanitize({ style: 'billboard', neon: 'cyan', turn: 80 });
  assert.deepEqual([s.style, s.neon, s.turn], ['billboard', 'cyan', 45]);
  const d = C.sanitize({ style: 'tower', neon: 'pink', turn: 'x' });
  assert.deepEqual([d.style, d.neon, d.turn], ['sky', 'magenta', 22]);
  assert.equal(C.sanitize({ neon: 'custom' }).neon, 'custom');
  // its light: by day faint, at night full
  const st = (sunY, night) => ({ sunDir: [0, sunY, 1], night, weather: { overcast: 0 } });
  const day = C.signLook(C.sanitize({}), st(0.8, 0));
  const nightL = C.signLook(C.sanitize({}), st(-0.4, 1));
  assert.ok(day.dark < 0.01 && day.day > 0.9 && nightL.dark === 1 && nightL.day === 0);
  assert.deepEqual([...C.signLook(C.sanitize({ neon: 'custom', custom: '#102030' }), st(0.8, 0)).neon], [16, 32, 48]);
  // the air it shines in (3.0.0): clean air catches little of its light; mist, fog and rain spread it into a halo, fog the
  // most; wet ground gives it back
  const air = (w) => C.signLook(C.sanitize({}), { sunDir: [0, -0.4, 1], night: 1, weather: { overcast: 0, haze: 1.3, ...w } });
  const clear = air({});
  assert.ok(clear.air < 0.05 && clear.wet === 0 && clear.fog === 0, `clean air: ${clear.air}`);
  assert.ok(air({ mist: 0.3 }).air > clear.air && air({ mist: 0.3 }).air < 0.3, 'a little mist, a little');
  assert.ok(air({ fog: 0.9 }).air > 0.85 && air({ fog: 0.9 }).fog === 0.9, 'thick fog: the most');
  assert.ok(air({ rain: 0.8 }).air >= 0.4, 'rain');
  assert.ok(air({ haze: 6 }).air > air({ haze: 3 }).air, 'thick haze more than a little');
  assert.equal(air({ fog: 2, rain: 2 }).air, 1, 'never more than all');
  assert.equal(air({ wet: 0.7 }).wet, 0.7);
  assert.deepEqual(Object.keys(C.signLook(C.sanitize({}), null)).sort(), ['air', 'dark', 'day', 'fog', 'neon', 'wet'], 'with no scene yet: all of it');
});

test('the neon billboard stands on the land: on a nearer ridge\'s crest just below it, lit ground about as far off', () => {
  const { LE } = load(['ui/skyclock.js']);
  const C = LE.SkyClock;
  // from its feet down: sky, the far mountain (9 km), then the crest of a forest ridge (2 km) coming nearer below
  const col = [-1, -1, 9, 9, 8.9, 2.1, 2.0, 1.9, 1.8];
  assert.deepEqual(plain(C.groundUnder(col, 6, 1)), { drop: 6, far: 2.0 }, 'on the crest, a row down behind it');
  assert.deepEqual(plain(C.groundUnder(col, 2, 1)), { drop: 2, far: 9 }, 'too far below: on the land under its feet');
  assert.deepEqual(plain(C.groundUnder([5, 4.9, 4.8, 4.7], 3, 1)), { drop: 0, far: 5 }, 'a slope facing you: where it is');
  // (3.0.1) put on land, it stands right there, though a nearer crest lies just below: it goes where it is put
  assert.deepEqual(plain(C.groundUnder([9, 9, 8.9, 2.1, 2.0], 6, 1)), { drop: 0, far: 9 }, 'on the far mountain, where it was put');
  assert.equal(C.groundUnder([-1, -1, -1]), null, 'all sky: nothing to stand on');
  // what of it shows: open sky and land further off than it; nearer land hides it
  const a = C.depthAlpha(Float32Array.from([-1, 1, 2, 3]), 4, 1, 2);
  assert.deepEqual([a[3], a[7], a[11], a[15]], [255, 0, 255, 255]);
  // its light falls on land about as far off as it is: not on the sky, nor on far mountains
  const g = C.depthBand(Float32Array.from([-1, 1, 2, 3, 9]), 5, 1, 1.4, 3);
  assert.deepEqual([g[3], g[7], g[11], g[15], g[19]], [0, 0, 255, 255, 0]);
});

test('the neon billboard settles onto the crest under it, and nearer land hides its feet', () => {
  const { LE, ctx } = load(['ui/skyclock.js']);
  ctx.innerWidth = 1000;
  ctx.innerHeight = 600;
  ctx.devicePixelRatio = 1;
  ctx.setTimeout = () => 1;
  ctx.clearTimeout = () => {};
  ctx.ImageData = class {
    constructor(data, w, h) {
      Object.assign(this, { data, width: w, height: h });
    }
  };
  const g2d = () => {
    const calls = [];
    const target = { calls, measureText: (t) => ({ width: 10 * String(t).length }), createLinearGradient: () => ({ addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }) };
    return new Proxy(target, {
      get: (o, k) => (k in o ? o[k] : (...args) => calls.push([k, ...args])),
      set: (o, k, v) => ((o[k] = v), true),
    });
  };
  ctx.document.createElement = () => {
    const c = { style: {}, width: 0, height: 0, setAttribute() {} };
    const g = g2d();
    c.getContext = () => g;
    return c;
  };
  // the land: open sky above row 300, a far mountain (9 km) from 300, and a forest ridge 2 km off whose face comes
  // nearer from its crest at row 420 down, except columns 0-99, where a nearer hill (0.9 km) rises from row 330
  // (the far mountain only from column 250 on: put at the left in the sky, it comes down onto the ridge's crest)
  const depthAt = (x, y) => (x < 100 && y >= 330 ? 0.9 : y >= 420 ? 2 - (y - 420) * 0.01 : y >= 300 && x >= 250 ? 9 : -1);
  const renderer = {
    status: 'running',
    w: 1000,
    h: 600,
    bakeCount: 1,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 600 }) },
    depthMap(x, y, w, h) {
      const out = new Float32Array(w * h);
      for (let r = 0; r < h; r++) for (let i = 0; i < w; i++) out[r * w + i] = depthAt(x + i, y + r);
      return out;
    },
  };
  const clock = new LE.SkyClock({ appendChild() {} }, { clock: {} });
  clock.attach(renderer);
  clock.set({ on: true, style: 'billboard', size: 40, x: 0.05, y: 0.42 });
  const B = clock.box;
  const footY = B.top + B.foot[1];
  assert.ok(footY > 419 && footY < 430, `its feet on the ridge's crest, at ${footY}`);
  assert.ok(close(B.far, 2, 0.1), `as far off as the crest: ${B.far}`);
  assert.ok(B.top > B.top0, 'it came down to it');
  // the masks: the nearer hill at the left and the ridge's face hide it; the far mountain behind does not
  const put = (m) => m.getContext().calls.find((c) => c[0] === 'putImageData');
  const strict = put(clock.strict);
  const img = strict[1];
  const at = (px, py) => img.data[((py - B.top - strict[3]) * img.width + (px - B.left - strict[2])) * 4 + 3];
  assert.equal(at(B.left + 5, 350), 0, 'the nearer hill in front');
  assert.equal(at(150, 350), 255, 'the far mountain behind');
  assert.equal(at(150, 440), 0, 'the ridge in front of its feet');
  const ground = put(clock.ground)[1];
  const gAt = (px, py) => ground.data[((py - B.top - strict[3]) * ground.width + (px - B.left - strict[2])) * 4 + 3];
  assert.equal(gAt(150, 440), 255, 'its light on the ridge it stands on');
  assert.equal(gAt(150, 350), 0, 'not on the far mountain');
  assert.equal(clock.canvas.style.transform, `translate(${B.left}px, ${B.top}px)`);
  assert.deepEqual(plain(clock.rect()), { left: B.left, top: B.top, width: B.w, height: B.h });
  // (3.0.1) put with its feet on the far mountain, it stands there, 9 km off, not on the ridge below: up or down, and
  // dragging it, put it on the near ridge or the far hills
  clock.set({ on: true, style: 'billboard', size: 40, x: 0.35, y: 0.42 });
  const F = clock.box;
  assert.ok(F.left + F.foot[0] >= 250 && F.top0 + F.foot[1] > 300 && F.top0 + F.foot[1] < 420, 'its feet on the far mountain');
  assert.equal(F.top, F.top0, 'it stays where it was put');
  assert.ok(close(F.far, 9, 0.1), `as far off as the mountain: ${F.far}`);
  // a foggy, wet night (3.0.0): a halo round it, and its face given back by the wet ground below its feet, smeared,
  // upside down; drawn once, and again only as the weather changes
  const calls = (cv) => cv.getContext().calls;
  const night = (w) => clock.setState({ sunDir: [0, -0.4, 1], night: 1, weather: { overcast: 0, haze: 1.3, ...w } });
  night({});
  clock.draw();
  const plainN = calls(clock.work).length;
  const flips = () => calls(clock.work).filter((c) => c[0] === 'scale' && c[2] === -1).length;
  assert.equal(flips(), 0, 'dry: no reflection');
  night({ fog: 0.8, wet: 0.8, rain: 0.4 });
  clock.draw();
  assert.equal(flips(), 1, 'wet: its face shines in the ground');
  assert.ok(calls(clock.canvas).some((c) => c[0] === 'scale' && c[2] < 1 && c[2] > 0), 'the halo, an ellipse');
  const n = calls(clock.work).length;
  clock.draw();
  assert.equal(calls(clock.work).length, n, 'not drawn again while nothing changes');
  night({ fog: 0.81, wet: 0.8, rain: 0.4 });
  clock.draw();
  assert.equal(calls(clock.work).length, n, 'nor for a change too small to see');
  assert.ok(plainN > 0);
  // back to the sky clock: laid out as one again
  clock.set({ on: true, style: 'sky', size: 40, x: 0.05, y: 0.3 });
  assert.equal(clock.box.P, undefined);
});

// ------------------------------------------------------------ paragliders (3.0.0)
/**
 * A valley seen from the viewpoint, the same across the view: the land falls away steeply under the eye (2.8 km) to a
 * floor at 1.4 km, then rises at 29 degrees to a bench at 1.95 km (a field, 3.0 to 3.4 km out) and on up at 24 degrees,
 * open, with forest more than 2 km to either side. The picture of it (cast ray by ray, as the bake would draw it) is
 * 960 x 270 of a 140 degree view.
 */
function flyingValley() {
  const g = (z) => (z < 1.125 ? 2.75 - 1.2 * z : z < 2 ? 1.4 : z < 3 ? 1.4 + 0.55 * (z - 2) : z < 3.4 ? 1.95 : 1.95 + 0.45 * (z - 3.4));
  const slope = (z) => (z < 1.125 ? -1.2 : z < 2 ? 0 : z < 3 ? 0.55 : z < 3.4 ? 0 : 0.45);
  const hfov = (140 * Math.PI) / 180;
  const v = { w: 960, h: 270, hfov, pxAng: hfov / 960, horizonY: 0.4, camY: 2.8 };
  const seen = new Map();
  const ray = (x, y) => {
    const a = (x - 0.5 * v.w) * v.pxAng;
    const ty = (y - v.horizonY * v.h) * v.pxAng;
    const len = Math.hypot(Math.sin(a), ty, Math.cos(a));
    return [Math.sin(a) / len, ty / len, Math.cos(a) / len];
  };
  const hit = (x, y) => {
    const k = y * 10000 + x;
    if (seen.has(k)) return seen.get(k);
    const d = ray(x, y);
    let out = null;
    for (let t = 0.05; t < 12; t += 0.004) {
      const p = [d[0] * t, v.camY + d[1] * t, d[2] * t];
      if (p[1] < g(p[2])) {
        out = { t, p };
        break;
      }
    }
    seen.set(k, out);
    return out;
  };
  const dist = (x, y) => (hit(x, y) ? hit(x, y).t : -1);
  const normal = (x, y) => {
    const h = hit(x, y);
    const s = h ? slope(h.p[2]) : 0;
    const l = Math.hypot(1, s);
    return [0, 1 / l, -s / l];
  };
  const open = (x, y) => !!hit(x, y) && Math.abs(hit(x, y).p[0]) < 2;
  const grass = (x, y) => open(x, y) && ((hit(x, y).p[2] >= 3.02 && hit(x, y).p[2] <= 3.38) || hit(x, y).p[2] < 2);
  // the land's height on a grid, as Renderer._planFlyingSite reads it and hands it on (3.0.1): the whole view to 4.8 km
  const nx = 193;
  const nz = 97;
  const h = [];
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) h.push(g(j * 0.05));
  return { g, v, dist, normal, open, grass, grid: { x0: -4.8, z0: 0, step: 0.05, nx, nz, h } };
}

/** Life with a flying site on that valley: takeoff on the slope 4.2 km out, the field on the bench. */
function flyingLife(hour = 12, over = {}, seed = 3) {
  const t = testLife(hour, over, seed);
  const V = flyingValley();
  const T = { x: 0.3, y: V.g(4.2), z: 4.2, n: [0, 0.91, -0.41], dir: [0, -1] };
  const L = { x: 0.2, y: 1.95, z: 3.2 };
  t.view.camY = 2.8;
  t.life._view = t.view;
  t.life.state = t.state;
  t.life._trafficSeeded = true;
  t.life._nextVehicle = t.life._nextConvoy = t.life._nextAmbulance = 1e9;
  t.life.birds = false;
  t.life.planes = false;
  t.state.sunDir = [0.3, 0.8, 0.52];
  t.state.weather.cloudBase = 5;
  t.life.setFlyingSite({ takeoff: T, landing: L, ground: V.grid });
  return { ...t, V, T, L, gliders: () => sprites(t.life).filter((x) => x.type === 13) };
}

/** Where a paraglider's wing top is (km, from the eye), as life.js draws it. */
function wingTop(g) {
  const k = g.tandem ? 1.2 : 1;
  const sb = Math.sin(g.bank);
  const cb = Math.cos(g.bank);
  const R = [Math.cos(g.head), 0, -Math.sin(g.head)];
  const U = [R[0] * sb, cb, R[2] * sb];
  return [g.pos[0] + U[0] * 0.0074 * k, g.pos[1] + U[1] * 0.0074 * k - 2.8, g.pos[2] + U[2] * 0.0074 * k];
}

test('paragliders take off from a slope facing the viewer with air below it, and land on a level field lower down, both in sight and cleared of forest', () => {
  const { LE } = load(RENDER_FILES);
  const R = LE.Renderer;
  const V = flyingValley();
  const heightAt = (x, z) => V.g(z);
  const site = R.planFlyingSite(heightAt, V.v, 4.2 - 0.3, null, null);
  assert.ok(site, 'a site');
  const T = site.takeoff;
  assert.ok(T.n[1] >= Math.cos((35 * Math.PI) / 180) && T.n[1] <= Math.cos((12 * Math.PI) / 180), 'on a slope of 12 to 35 degrees: ' + T.n[1]);
  near(T.dir[0], 0, 1e-6, 'it runs straight down the slope');
  near(T.dir[1], -1, 1e-6, 'towards the viewer');
  assert.ok(T.t > 0.7 && T.t < 4.6 && T.z > 3.4, `on the upper slope, ${T.t.toFixed(2)} km off`);
  near(T.y, V.g(T.z), 1e-9, 'on the land');
  assert.ok(T.drop >= 0.3, 'with air below it: ' + T.drop.toFixed(2) + ' km');
  const L = site.landing;
  assert.ok(L, 'a field in view');
  near(L.y, 1.95, 1e-9, 'the field on the bench');
  assert.ok(L.z >= 3.0 && L.z <= 3.4, 'the level field');
  const d = Math.hypot(L.x - T.x, L.z - T.z);
  assert.ok(T.y - L.y >= 0.25 && d >= 0.5 && d <= 6 * (T.y - L.y), `${((T.y - L.y) * 1000).toFixed(0)} m lower and ${d.toFixed(2)} km off: in reach without lift`);
  // the takeoff a tenth of the screen or more above its bottom (clear of the taskbar); the field seen, here
  const row = (p) => V.v.horizonY * V.v.h + ((p.y - V.v.camY) / Math.hypot(p.x, p.z)) / V.v.pxAng;
  assert.ok(row(T) >= 0.1 * V.v.h && row(T) < 0.85 * V.v.h, 'the takeoff in the picture: ' + row(T).toFixed(0) + ' px up');
  assert.ok(row(L) > 0, 'the field too');
  // a ridge between the eye and the slope hides it: none; level land: none; behind the tree: none; in the snow: none;
  // off every screen: none
  const ridge = (x, z) => (z > 1.5 && z < 1.7 ? 2.9 : V.g(z));
  assert.equal(R.planFlyingSite(ridge, V.v, 3.9, null, null), null, 'not out of sight');
  assert.equal(R.planFlyingSite(() => 1.5, V.v, 3.9, null, null), null, 'not from level ground');
  assert.equal(R.planFlyingSite(heightAt, V.v, 3.9, [-2, 2], null), null, 'not where the tree stands in front');
  assert.equal(R.planFlyingSite(heightAt, V.v, 1.6, null, null), null, 'not in the snow');
  assert.equal(R.planFlyingSite(heightAt, V.v, 3.9, null, [[0, 0.9, 1, 1]]), null, 'not off the screens, nor at their bottom');
  const two = R.planFlyingSite(heightAt, V.v, 3.9, null, [[0, 0, 0.5, 1], [0.5, 0.5, 1, 1]]);
  assert.ok(two && two.takeoff.x < 0, 'on the screen where it shows');
  assert.equal(L.top, false, 'a field, not the takeoff');
  // (3.0.1, the user: "when paraglider takeoff from mountain it should land on ground") a field counts only where the eye
  // sees them land: the valley floor under a near slope lies below the picture, and there they would land out of sight.
  // With only that, they land back on the takeoff's meadow, which is seen
  const noField = (x, z) => (z >= 3 && z < 3.4 ? 1.95 + 0.45 * (z - 3) : V.g(z));
  const s2 = R.planFlyingSite(noField, V.v, 3.9, null, null);
  assert.ok(s2 && s2.landing.top, 'back on the takeoff');
  assert.ok(Math.hypot(s2.landing.x - s2.takeoff.x, s2.landing.z - s2.takeoff.z) < 0.05 && row(s2.landing) > 0.1 * V.v.h - 1, 'on its meadow, in the picture (as the takeoff, a tenth up)');
  // a field seen on one side and only the floor below the picture on the other: the takeoff on the side whose field is seen
  const half = R.planFlyingSite((x, z) => (x < 0 ? noField(x, z) : V.g(z)), V.v, 3.9, null, null);
  assert.ok(half.takeoff.x >= 0 && !half.landing.top && half.landing.y === 1.95, `the field on the bench: ${JSON.stringify(half.landing)}`);
  // a field must be level all round, not a ledge 75 m wide in a slope
  const ledge = (x, z) => (z >= 3.15 && z < 3.2 ? 1.95 : noField(x, z));
  assert.ok(R.planFlyingSite(ledge, V.v, 3.9, null, null).landing.top, 'a narrow ledge is no field');
  // from a high viewpoint the valley floors are hidden and the flat ground in view is a plateau about the takeoff's
  // height (the user's land): a level field up there, near the takeoff, which they land in after climbing
  const plateau = (x, z) => (z >= 4.3 ? noField(x, 4.3) : noField(x, z));
  const s4 = R.planFlyingSite(plateau, V.v, 3.9, null, null);
  assert.ok(s4 && !s4.landing.top, 'a field: ' + JSON.stringify(s4.landing));
  near(s4.landing.y, noField(0, 4.3), 1e-6, 'on the plateau');
  assert.ok(s4.landing.y - s4.takeoff.y <= 0.05 && Math.hypot(s4.landing.x - s4.takeoff.x, s4.landing.z - s4.takeoff.z) <= 1.5, 'near the takeoff, no more than 50 m above it');
  // and with no level ground anywhere, back on the takeoff
  const s3 = R.planFlyingSite((x, z) => 1.2 + 0.3 * z, V.v, 3.9, null, null);
  assert.ok(s3 && s3.landing.top, 'no field anywhere: the meadow');
  // planned before each bake, which clears a meadow round the takeoff and the field in the forest, as the road is cut
  const src = readSrc('engine/renderer.js');
  assert.ok(src.includes('this._layRoad();\n      this._findPeaks();\n      this._planFlyingSite();'));
  assert.ok(src.includes('this.flyingSite.ground = { x0, z0, step, nx, nz, h };') && src.includes('this.flyingSite.rects = rects;') && src.includes('this._flyUniforms(p);'), 'the land they roam over is all of it planned on');
  assert.ok(src.includes('if (this.life) this.life.setFlyingSite(this.flyingSite);') && readSrc('main.js').includes('life.setFlyingSite(renderer.flyingSite);'));
  assert.ok(src.includes('const g0 = new Float32Array(w * rows * 4);'), 'the waterfall and the meadows are read as before');
  const chunks = readSrc('engine/shaders/chunks.js');
  assert.ok(chunks.includes('* (1.0 - flyClearing(q - uSeedOff));') && chunks.includes('if (uFlyOn < 0.5) return 0.0;'));
  // the uniforms: the takeoff and the field, or off
  const r = new R({}, load(['config.js']).LE.config);
  const got = {};
  const p = { set: (k, val) => (got[k] = val) };
  r._flyUniforms(p);
  assert.equal(got.uFlyOn, 0);
  r.flyingSite = site;
  r._flyUniforms(p);
  assert.equal(got.uFlyOn, 1);
  assert.deepEqual(Array.from(got.uFlySite), [T.x, T.z, L.x, L.z]);
});

test('a paraglider lays out its wing, pulls it up, runs down the slope and flies; only in flying hours and fair weather', () => {
  const h = flyingLife(12);
  const { life, state, T } = h;
  assert.equal(life.flyingSite.takeoff, T);
  near(life.constructor.groundAt(h.V.grid, 0, 3.2), 1.95, 1e-9, 'the land under the field');
  // the launch, step by step
  const g = life._newGlider();
  g.wait = 5;
  life.gliders = [g];
  life._nextGlider = 1e9;
  life._glidersSeeded = true;
  const seen = [];
  for (let k = 0; k < 300; k++) {
    life._stepGliders(0.05, state);
    if (!seen.includes(g.stage)) seen.push(g.stage);
    if (g.stage === 'ready') assert.equal(g.inflate, 0, 'laid out');
    if (g.stage === 'run') near(g.pos[1] - life._ground(g.pos[0], g.pos[2]), T.y - life._ground(T.x, T.z), 1e-6, 'on its feet');
  }
  assert.deepEqual(seen, ['ready', 'inflate', 'run', 'fly'], 'in order');
  assert.ok(g.inflate === 1 && g.pos[2] < T.z - 0.012, 'the wing overhead, and it has gone off down the slope: ' + (T.z - g.pos[2]).toFixed(3));
  assert.ok(g.pos[1] > life._ground(g.pos[0], g.pos[2]) + 0.002, 'and off the ground');
  // the wing comes up in 3.5 s, and the run takes 4
  const h2 = flyingLife(12);
  const g2 = Object.assign(h2.life._newGlider(), { wait: 0.01 });
  h2.life.gliders = [g2];
  h2.life._glidersSeeded = true;
  let up = 0;
  let ran = 0;
  for (let k = 0; k < 400 && g2.stage !== 'fly'; k++) {
    h2.life._stepGliders(0.05, h2.state);
    if (g2.stage === 'inflate') up += 0.05;
    if (g2.stage === 'run') ran += 0.05;
  }
  near(up, 3.5, 0.11, 'pulling it up');
  near(ran, 4, 0.11, 'running');

  // launches only in flying hours, on a fair day without too much wind, and not with the wind from behind
  const launches = (hour, over, wind) => {
    const m = flyingLife(hour, over, 5);
    if (wind) m.state.windVel = wind;
    m.life._glidersSeeded = true;
    let n = 0;
    for (let k = 0; k < 3600; k++) {
      const before = m.life.gliders.length;
      m.life._stepGliders(1, m.state);
      if (m.life.gliders.length > before) n++;
    }
    return n;
  };
  const fair = launches(12, {});
  assert.ok(fair >= 6 && fair <= 30, fair + ' launches in an hour at midday');
  assert.equal(launches(8, {}), 0, 'not before 9:30');
  assert.equal(launches(18, {}), 0, 'nor after 17:00');
  assert.equal(launches(12, { rain: 0.3 }), 0, 'nor in rain');
  assert.equal(launches(12, { windSpeed: 30, gusts: 40 }), 0, 'nor in a strong wind');
  assert.equal(launches(12, { overcast: 0.95 }), 0, 'nor under a low grey deck');
  assert.equal(launches(12, { fog: 0.8 }), 0, 'nor in fog');
  // (the slope faces the viewer: a wind towards +z blows from the valley onto it, one towards -z comes over it from behind)
  assert.equal(launches(12, {}, [0, 0, -0.004]), 0, 'nor with 14 km/h from behind the slope');
  assert.ok(launches(12, {}, [0, 0, 0.004]) > 0, 'but with it blowing up the slope');
  const L = flyingLife(12).life.constructor;
  const st = (hour, w) => ({ now: new Date(2026, 4, 15, hour, 0), astro: { sunAltDeg: 50 }, weather: { rain: 0, snow: 0, fog: 0, storm: 0, overcast: 0, windSpeed: 5, gusts: 8, ...w } });
  near(L.flyable(st(12, {})), 1, 1e-9, 'a good day at noon');
  assert.ok(L.flyable(st(10, {})) > 0 && L.flyable(st(10, {})) < 1, 'the first ones about 10:00');
  assert.equal(L.flyable(st(12, { gusts: 35 })), 0, 'gusty');
});

test('paragliders roam the picture near and far, climb in thermals two at most, keep clear of the land, and every one lands in the same field in sight', () => {
  // (3.0.1, the user: "glider circling around same position looks like hanging from rope; it should be dynamic, jumping
  // from mountain, roam around random area like bird, come close and distance, then land in to same position", "when
  // paraglider takeoff from mountain it should land on ground", "on ground parachute should vanish slowly")
  const h = flyingLife(12, {}, 7);
  const { life, state, T, L } = h;
  life._glidersSeeded = true;
  life._nextGlider = 1e9;
  // the test panel's thermal: two circling in it, and a third leaving it to roam (no more than two in one)
  life.summon('thermal');
  assert.equal(life.gliders.length, 3);
  const th = life.thermals[life.thermals.length - 1];
  const inIt = life.gliders.filter((g) => g.mode === 'circle' && g.thermal === th);
  assert.equal(inIt.length, 2, 'two in it');
  assert.ok(inIt.every((g) => Math.sign(g.bank) === th.turn), 'turning the same way');
  assert.ok(life.gliders.some((g) => g.mode === 'cruise' && g.aim), 'one off somewhere else');
  th.climb = 0.0025;
  th.top = T.y + 1;
  const g = inIt[0];
  const y0 = g.pos[1];
  const head0 = g.head;
  for (let k = 0; k < 140; k++) life._stepGliders(0.1, state);
  const rate = (g.head - head0) / 14;
  near(Math.abs(rate), (9.81 * Math.tan((25 * Math.PI) / 180)) / 10.5, 0.08, 'a full turn in about 14 s');
  assert.ok(g.pos[1] > y0 + 0.008, 'climbing: ' + ((g.pos[1] - y0) * 1000).toFixed(0) + ' m in 14 s');
  assert.ok(Math.hypot(g.pos[0] - th.x, g.pos[2] - th.z) < th.r, 'in the core');
  assert.ok(g.climbTo > y0 + 0.4 && g.climbTo <= th.top, 'climbing a good way up it, then off');
  // with no lift it comes down at the glider's own sink, about 9.5 to 1
  const glide = flyingLife(12, {}, 7);
  const q = glide.life._gliderInThermal(glide.life._newThermal(glide.state, true), 0.6);
  Object.assign(q, { mode: 'cruise', thermal: null, bank: 0, aim: [q.pos[0], q.pos[2] - 5], head: Math.PI, want: 0 });
  glide.life.gliders = [q];
  glide.life.thermals = [];
  glide.life._nextThermal = 1e9;
  glide.state.astro.sunAltDeg = 15; // (the sun too low to work the slopes: no thermal at all, not even the house one)
  glide.life._nextGlider = 1e9;
  glide.life._glidersSeeded = true;
  const a = [...q.pos];
  for (let k = 0; k < 100; k++) glide.life._stepGliders(0.1, glide.state);
  const run = Math.hypot(q.pos[0] - a[0], q.pos[2] - a[2]);
  near(run / (a[1] - q.pos[1]), 9.5, 0.3, 'its glide');

  // whole afternoons: launches; flights that roam the picture across and near and far; landings, every one in the field
  // and on the ground; none gone in the air; and after landing the wing fades slowly away
  const view = h.view;
  let roamed = 0;
  let nearest = Infinity;
  let widest = 0;
  let circling = 0;
  let flying = 0;
  const landings = [];
  for (const seed of [11, 5]) {
    const day = flyingLife(11, {}, seed);
    day.state.astro.sunAltDeg = 60;
    day.state.windVel = [0, 0, 0.002];
    day.life._glidersSeeded = true;
    const flights = new Map();
    let most = 0;
    let lowest = Infinity;
    let crowd = 0;
    for (let k = 0; k < 5 * 3600; k++) {
      day.state.now = new Date(2026, 4, 15, 11, 0, k);
      const before = [...day.life.gliders];
      day.life._stepGliders(1, day.state);
      for (const x of before) if (!day.life.gliders.includes(x)) assert.ok(flights.get(x) && flights.get(x).landed, 'gone only after landing, never in the air');
      most = Math.max(most, day.life.gliders.filter((x) => x.stage === 'fly').length);
      const per = new Map();
      for (const x of day.life.gliders) {
        if (!flights.has(x)) flights.set(x, { landed: null, flew: 0, circ: 0, minR: Infinity, minA: Infinity, maxA: -Infinity, after: [] });
        const f = flights.get(x);
        if (x.stage === 'fly') {
          f.flew++;
          if (x.mode === 'circle') {
            f.circ++;
            per.set(x.thermal, (per.get(x.thermal) || 0) + 1);
          }
          lowest = Math.min(lowest, x.pos[1] - day.life._ground(x.pos[0], x.pos[2]));
          f.minR = Math.min(f.minR, Math.hypot(x.pos[0], x.pos[1] - 2.8, x.pos[2]));
          const az = Math.atan2(x.pos[0], x.pos[2]);
          f.minA = Math.min(f.minA, az);
          f.maxA = Math.max(f.maxA, az);
        }
        if (x.stage === 'landed' && !f.landed) f.landed = [...x.pos];
        if (f.landed) f.after.push(x.alpha);
      }
      for (const c of per.values()) crowd = Math.max(crowd, c);
    }
    assert.ok(most >= 2 && most <= 6, most + ' in the air at once at most');
    assert.ok(crowd <= 2, `never more than two circling in one thermal: ${crowd}`);
    assert.ok(lowest > -0.002, 'never into the land: ' + (lowest * 1000).toFixed(0) + ' m');
    for (const f of flights.values()) {
      if (!f.landed) continue;
      landings.push(f);
      if (f.flew > 600) {
        roamed++;
        circling += f.circ;
        flying += f.flew;
        nearest = Math.min(nearest, f.minR);
        widest = Math.max(widest, (f.maxA - f.minA) / view.hfov);
      }
    }
    // when the day ends they are all down, and the last are packed away
    for (let k = 0; k < 3 * 3600; k++) {
      day.state.now = new Date(2026, 4, 15, 16, 0, k);
      day.life._stepGliders(1, day.state);
    }
    assert.equal(day.life.gliders.length, 0, 'none left at 19:00');
  }
  assert.ok(landings.length >= 20, landings.length + ' landed');
  const miss = landings.map((f) => Math.hypot(f.landed[0] - L.x, f.landed[2] - L.z));
  assert.ok(miss.every((m) => m < 0.1), 'every one landed in the field, within 100 m of its spot: the worst ' + (Math.max(...miss) * 1000).toFixed(0) + ' m');
  assert.ok(landings.every((f) => Math.abs(f.landed[1] - L.y) < 0.01), 'on the ground there: ' + landings.map((f) => ((f.landed[1] - L.y) * 1000).toFixed(0) + '@' + f.landed.map((v) => v.toFixed(3)).join('/')).filter((t) => Math.abs(parseFloat(t)) >= 10).join(' '));
  assert.ok(roamed >= 10, roamed + ' flights of 10 minutes or more');
  assert.ok(circling / flying < 0.55, `circling ${Math.round((100 * circling) / flying)}% of the time, roaming the rest`);
  assert.ok(widest >= 0.3, `across ${Math.round(widest * 100)}% of the picture`);
  assert.ok(nearest < 2.2, `as near as ${nearest.toFixed(2)} km (the takeoff 4.2 km off)`);
  // on the ground: whole for a while, then fading slowly away (over 10 s or more), and gone within a minute
  for (const f of landings.slice(0, 6)) {
    const fade = f.after.filter((al) => al > 0.02 && al < 0.98).length;
    assert.ok(f.after.length <= 60 && fade >= 10 && f.after[0] > 0.98, `on the ground ${f.after.length} s, fading over ${fade} s`);
  }

  // the wind up the slope holds them up on its face, with no thermals
  const ridge = flyingLife(12, { windSpeed: 15 }, 7);
  ridge.state.windVel = [0, 0, 0.004];
  ridge.life.thermals = [];
  near(ridge.life._lift(T.x, T.y + 0.05, T.z - 0.1, ridge.state), 0.004 * 0.35, 1e-4, 'about 1.4 m/s on the face');
  assert.equal(ridge.life._lift(T.x, T.y + 0.05, T.z - 1, ridge.state), 0, 'none out over the valley');
  ridge.state.windVel = [0, 0, -0.004];
  assert.equal(ridge.life._lift(T.x, T.y + 0.05, T.z - 0.1, ridge.state), 0, 'nor with the wind from behind');

  // no field in view (landing.top, or none given): it comes back and lands on the takeoff's meadow, on the ground
  const back = flyingLife(12, {}, 4);
  back.life.flyingSite.landing = null;
  const z = back.life._gliderInThermal(back.life._newThermal(back.state, true), 0.3);
  Object.assign(z, { mode: 'home', thermal: null, bank: 0, alpha: 1 });
  back.life.gliders = [z];
  back.life._glidersSeeded = true;
  back.life._nextGlider = 1e9;
  let down = null;
  for (let k = 0; k < 1800 && back.life.gliders.length; k++) {
    back.life._stepGliders(1, back.state);
    if (z.stage === 'landed' && !down) down = [...z.pos];
  }
  assert.ok(down, 'it landed');
  const spot = back.life._landing();
  assert.ok(spot.top && Math.hypot(down[0] - spot.x, down[2] - spot.z) < 0.1, 'on the meadow: ' + (Math.hypot(down[0] - spot.x, down[2] - spot.z) * 1000).toFixed(0) + ' m from its spot');
  assert.ok(Math.abs(down[1] - back.life._ground(down[0], down[2])) < 0.01, 'on the ground');
});

test('where the only flat ground in view is the plateau by the takeoff, they launch into a thermal, climb first, and land up there, on the ground', () => {
  // (3.0.1: the user's land, seen from high up: every valley floor hidden under the nearer slopes, the flat ground in
  // view the plateau round the takeoff, about its height)
  const V = flyingValley();
  const noField = (z) => (z >= 3 && z < 3.4 ? 1.95 + 0.45 * (z - 3) : V.g(z));
  const ground = (z) => noField(Math.min(z, 4.3));
  const R = load(RENDER_FILES).LE.Renderer;
  const site = R.planFlyingSite((x, z) => ground(z), V.v, 3.9, null, null);
  assert.ok(site && !site.landing.top && site.landing.y - site.takeoff.y <= 0.05, 'a field on the plateau: ' + JSON.stringify(site.landing));
  const h = [];
  for (let j = 0; j < 97; j++) for (let i = 0; i < 193; i++) h.push(ground(j * 0.05));
  let flights = 0;
  const landings = [];
  for (const seed of [11, 23]) {
    const day = flyingLife(11, {}, seed);
    day.state.astro.sunAltDeg = 60;
    day.state.windVel = [0, 0, 0.002];
    day.life.setFlyingSite({ takeoff: site.takeoff, landing: site.landing, ground: { x0: -4.8, z0: 0, step: 0.05, nx: 193, nz: 97, h } });
    day.life._glidersSeeded = true;
    const seen = new Map();
    for (let k = 0; k < 5 * 3600; k++) {
      day.state.now = new Date(2026, 4, 15, 11, 0, k);
      const before = [...day.life.gliders];
      day.life._stepGliders(1, day.state);
      for (const x of before) if (!day.life.gliders.includes(x)) assert.ok(seen.get(x), 'gone only after landing, never in the air');
      for (const x of day.life.gliders) {
        if (x.stage === 'run' && !seen.has(x)) {
          seen.set(x, null);
          flights++;
          // it launched into a cycle: a thermal by the takeoff with room in it
          assert.ok(x.cycle && Math.hypot(x.cycle.x - site.takeoff.x, x.cycle.z - site.takeoff.z) < 0.6, 'launched into a thermal');
        }
        if (x.stage === 'landed' && !seen.get(x)) {
          seen.set(x, [...x.pos]);
          landings.push({ at: [...x.pos], ground: day.life._ground(x.pos[0], x.pos[2]) });
        }
      }
    }
  }
  const L = site.landing;
  const inField = landings.filter((f) => Math.hypot(f.at[0] - L.x, f.at[2] - L.z) < 0.1);
  assert.ok(flights >= 20 && landings.length >= flights - 12, `${landings.length} landed of ${flights}`);
  assert.ok(inField.length >= 0.8 * landings.length, `${inField.length} of ${landings.length} in the field up there`);
  assert.ok(landings.every((f) => Math.abs(f.at[1] - f.ground) < 0.01), 'every one on the ground');
});

test('a paraglider is drawn as a lit 3D wing over its pilot, kept up while the picture holds, and can be switched off', () => {
  const h = flyingLife(12, {}, 9);
  const { life, state, view, T } = h;
  assert.equal(life.gliderScale, 2, 'drawn larger than life unless asked for real size');
  life.gliderScale = 1; // the measures below are a wing of its real size
  life._glidersSeeded = true;
  life._nextGlider = 1e9;
  // laid out on the slope
  const g = Object.assign(life._newGlider(), { alpha: 1 });
  life.gliders = [g];
  life._write(state);
  let s = h.gliders();
  assert.equal(s.length, 1);
  assert.ok(s[0].f[14] >= 16, 'on the ground: drawn over the land it lies on');
  assert.equal(life.movers, 0, 'lying there it needs no frames');
  // flying level across the view, 1.2 km off (where a metre is 1.3 px on a 4K screen: the wing some 14 px across)
  Object.assign(g, { stage: 'fly', inflate: 1, pos: [T.x, 2.6, 1.2], head: Math.PI / 2, bank: 0 });
  life._write(state);
  s = h.gliders()[0];
  const [rx, ry, ux, uy, fx, fy, flags] = s.f.slice(8, 15);
  assert.ok(flags < 16, 'in the air');
  const top = wingTop(g);
  const pxm = 0.001 / (Math.hypot(...top) * view.pxAng);
  // across the view the span points nearly at the eye, and the chord runs across
  assert.ok(Math.hypot(rx, ry) < pxm * 0.6, 'the span foreshortened: ' + Math.hypot(rx, ry).toFixed(2));
  near(Math.hypot(fx, fy), pxm, pxm * 0.15, 'the chord across, full length');
  assert.ok(uy > pxm * 0.9 && Math.abs(ux) < pxm * 0.2, 'up is up');
  assert.ok(pxm > 1.2 && pxm < 1.4, pxm + ' px a metre');
  assert.ok(s.f[2] > 4 && s.f[3] > 12 && s.f[2] < 40 && s.f[3] < 40, `its box ${s.f[2].toFixed(0)} x ${s.f[3].toFixed(0)}`);
  near(s.f[7], Math.hypot(...top), 1e-5, 'its distance, for the depth test');
  // banked in a turn the wing tilts on the screen
  Object.assign(g, { head: 0, bank: (25 * Math.PI) / 180 });
  life._write(state);
  const b = h.gliders()[0].f;
  assert.ok(b[9] < -0.3 * Math.hypot(b[8], b[9]), 'its right tip lower');
  // the wing coming up and the run ask for frames; the flight itself does not, like aircraft
  g.stage = 'run';
  life._write(state);
  assert.equal(life.movers, 1);
  g.stage = 'fly';
  life._write(state);
  assert.equal(life.movers, 0);

  // held still while you work they fly on in real time
  const held = flyingLife(12, {}, 9);
  held.life._glidersSeeded = true;
  held.life._nextGlider = 1e9;
  held.life.summon('thermal');
  const flown = held.life.gliders.map((x) => x.flown);
  held.life.catchUpAir(60, held.state, held.view);
  held.life.gliders.forEach((x, i) => near(x.flown, flown[i] + 60, 1e-6, 'a minute on'));
  assert.ok(held.gliders().length >= 1, 'and drawn in the picture');
  held.life.catchUpAir(1800, held.state, held.view);
  assert.ok(held.life.gliders.every((x) => x.stage !== 'fly' || x.flown < x.aloft + 1), 'half an hour in one go');

  // the first look on a flying day finds some in the air already
  let some = 0;
  for (const seed of [1, 2, 3, 4]) {
    const first = flyingLife(12, {}, seed);
    first.life._stepGliders(0.05, first.state);
    assert.ok(first.life.gliders.every((x) => x.stage === 'fly'), 'in the air');
    some += first.life.gliders.length;
  }
  assert.ok(some >= 4, some + ' in the air at four first looks');

  // switched off, or no site, or life off: none, not even from the test panel
  for (const off of [(l) => (l.paragliders = false), (l) => l.setFlyingSite(null), (l) => (l.enabled = false)]) {
    const m = flyingLife(12, {}, 9);
    m.life._glidersSeeded = true;
    m.life.summon('thermal');
    off(m.life);
    m.life.summon('thermal');
    m.life.summon('paraglider');
    m.life._stepGliders(1, m.state);
    m.life._write(m.state);
    assert.equal(m.gliders().length, 0);
  }
  assert.equal(load(['config.js']).LE.config.paragliders, true);
  assert.equal(load(['config.js'], { search: '?paragliders=0' }).LE.config.paragliders, false);
  assert.ok(readSrc('main.js').includes('life.paragliders = cfg.paragliders !== false;'));
  const panel = readSrc('ui/debugpanel.js');
  assert.ok(panel.includes("life.summon('paraglider')") && panel.includes("life.summon('thermal')") && panel.includes("['Paragliders', 'paragliders',"));

  // the shader: the wing in strips seen in 3D, the pilot and lines, lit and hazed as the birds, behind what hides it
  const src = readSrc('engine/shaders/sprites.js');
  assert.ok(src.includes('if (type == 13) {') && src.includes('vec3 gliderColour(int scheme, float u)'));
  assert.ok(src.includes('if (t > 0.0 && t < dist - (onGround ? 0.03 : 0.0)) discard;'), 'hidden by the land in front');
  assert.ok(src.includes('alb * alb * sunL * max(ns, 0.0)'), 'the sun through the cloth');
});

test('paragliders are drawn about twice life size unless real size is chosen, grown round the pilot, who stays where he is', () => {
  const h = flyingLife(12, {}, 9);
  const { life, state, T } = h;
  life._glidersSeeded = true;
  life._nextGlider = 1e9;
  // 3 km off: "Larger" is twice life size there (near, it fades towards real size: below)
  const g = Object.assign(life._newGlider(), { alpha: 1, stage: 'fly', inflate: 1, pos: [T.x, 2.6, 3], head: 0.7, bank: 0.3 });
  life.gliders = [g];
  const drawn = (scale) => {
    life.gliderScale = scale;
    life._write(state);
    return h.gliders()[0].f;
  };
  const real = drawn(1);
  const large = drawn(2);
  // (3.0.1) coming near, as they now do, a real wing shows well enough: drawn nearer its real size, not twice it
  const sizeAt = (z) => {
    g.pos = [T.x, 2.6, z];
    const r1 = drawn(1)[8];
    const r2 = drawn(2)[8];
    g.pos = [T.x, 2.6, 3];
    return r2 / r1;
  };
  near(sizeAt(0.8), 1, 0.05, 'under a kilometre off: about its real size');
  assert.ok(sizeAt(1.5) > 1.2 && sizeAt(1.5) < 1.8, 'part way, part larger: ' + sizeAt(1.5).toFixed(2));
  near(sizeAt(2.6), 2, 0.1, 'far off: twice');
  assert.ok(readSrc('engine/life.js').includes('1 + (Math.max(1, this.gliderScale || 1) - 1) * smooth(0.9, 2.2, near)'));
  // the wing's axes on the screen (px a metre) and its box, twice as large (its top is a little higher, so seen from a
  // little lower: within a few per cent)
  for (let i = 8; i < 14; i += 2) {
    const len = Math.hypot(real[i], real[i + 1]);
    near(large[i], real[i] * 2, len * 0.1 + 1e-6, 'axis ' + i);
    near(large[i + 1], real[i + 1] * 2, len * 0.1 + 1e-6, 'axis ' + (i + 1));
  }
  assert.ok(large[2] - 3 > (real[2] - 3) * 1.7 && large[3] - 3 > (real[3] - 3) * 1.7, `its box (less its 3 px of room) ${real[2].toFixed(1)} x ${real[3].toFixed(1)} → ${large[2].toFixed(1)} x ${large[3].toFixed(1)}`);
  // the pilot, a line's length under the wing's top (the shader: -7.4 m along up), is where he really is
  const p = life._project(g.pos[0], g.pos[1], g.pos[2]);
  // (the axes are measured over 10 m from the top, the projection is by angle: a tenth of the line is room enough; grown
  // round the top instead, he would be a whole real line's length off)
  const L = 7.4 * (g.tandem ? 1.2 : 1); // the line, as the shader has it (a tandem's wing is larger)
  for (const [name, f] of [['real', real], ['larger', large]]) {
    const line = L * Math.hypot(f[10], f[11]);
    near(f[0] - L * f[10], p.sx, line * 0.1, `${name}: the pilot across`);
    near(f[1] - L * f[11], p.sy, line * 0.1, `${name}: the pilot up`);
  }
  // only the drawing changes: where they fly does not
  const Life = life.constructor;
  assert.deepEqual(Life.gliderFrame(g, 2).R, Life.gliderFrame(g).R);
  assert.equal(Life.gliderFrame(g).show, 1);
  // the setting, from the address, Lively, the app and the test panel
  assert.equal(load(['config.js']).LE.config.gliderSize, 'large');
  assert.equal(load(['config.js'], { search: '?gliders=real' }).LE.config.gliderSize, 'real');
  assert.ok(readSrc('main.js').includes("life.gliderScale = cfg.gliderSize === 'real' ? 1 : 2;"));
  assert.ok(/case 'paragliderSize':[\s\S]{0,120}cfg\.gliderSize = val === 1 \? 'real' : 'large';/.test(readSrc('main.js')));
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', import.meta.url), 'utf8'));
  assert.deepEqual(lively.paragliderSize.items, ['Larger, easier to see', 'Real size']);
  assert.equal(lively.paragliderSize.value, 0);
  assert.ok(readSrc('services/host.js').includes("const GLIDERS = ['large', 'real'];"));
  assert.ok(readSrc('ui/debugpanel.js').includes("label: 'Paraglider size'"));
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(host.includes('GliderSizes = { "large", "real" }') && host.includes('q.Append("&gliders=real")') && host.includes('js.Append(", gliders: ")'));
});

test('Lively offers the clock in the sky or as a neon billboard in each of its colours', () => {
  const lively = JSON.parse(readFileSync(new URL('../LivelyProperties.json', import.meta.url), 'utf8'));
  const cs = lively.clockStyle;
  assert.equal(cs.type, 'dropdown');
  assert.equal(cs.value, 0, 'in the sky to start with');
  assert.equal(cs.items.length, 7);
  const main = readSrc('main.js');
  assert.ok(main.includes("const CLOCK_STYLE = [{ style: 'sky' }, ...['magenta', 'cyan', 'lime', 'amber', 'red', 'ice'].map((neon) => ({ style: 'billboard', neon }))];"));
  assert.ok(main.includes("case 'clockStyle':") && main.includes('skyClock.set(Object.assign({}, cfg.clock, CLOCK_STYLE[val] || CLOCK_STYLE[0]))'));
  const { LE } = load(['ui/skyclock.js']);
  const names = cs.items.slice(1).map((t) => t.replace('Neon billboard, ', ''));
  assert.deepEqual(names, Object.keys(LE.SkyClock.NEONS), 'the same colours, in order');
  assert.equal(lively.paragliders.type, 'checkbox');
});

test('everything the Windows app can set can be set in the test panel (?debug=1) too, but what only the app can do', () => {
  // (the user, 2026-12-07: "everything exe have it should ahve in debug=1")
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  const keys = [...new Set([...host.matchAll(/b\.Append\("([a-z0-9.]+)="\)/g)].map((m) => m[1]))];
  assert.ok(keys.length > 60, `the app's settings: ${keys.length}`);
  const dp = readSrc('ui/debugpanel.js');
  const body = (from) => dp.slice(dp.indexOf(from), dp.indexOf('\n    }\n', dp.indexOf(from)));
  const sky = body('    _skyRows() {');
  const clock = body('    _clockRows() {');
  // what a browser page can't do: the app does it outside the page
  const APP_ONLY = {
    device: 'which chip draws: Edge is started with it',
    windowsbackground: 'the Windows background picture',
    autoupdate: 'the app updates itself',
    airport: 'the app reads the nearest airport\'s reports',
    source: 'the app fetches WeatherAPI.com with the key',
    weatherapikey: 'kept by the app, encrypted, never in the page',
  };
  const inPanel = (k) => {
    const [group, name] = k.includes('.') ? k.split('.') : [null, k];
    if (group === 'sky') return name === 'id' || name === 'name' ? dp.includes("'Choose a picture…'") : sky.includes(`row('${name}',`);
    if (group === 'clock') {
      if (name === 'colour') return clock.includes("row('color',") && clock.includes("['Your colour', 'custom']]");
      if (name === 'custom') return dp.includes("this._chooseColour(false)") && dp.includes("this._chooseColour(true)");
      return clock.includes(`row('${name}',`);
    }
    if (group === 'dash') {
      const DASH = { style: 'leSetDash({ style: v })', accent: 'leSetDash({ accent: v })', opacity: 'leSetDash({ opacity: v })', dimnight: 'leSetDash({ dimNight', x: "label: 'Move them'", y: "label: 'Move them'" };
      return !!DASH[name] && dp.includes(DASH[name]);
    }
    const PANEL = {
      mode: "label: 'Wallpaper state'", // (what each mode does: animate, hold still, or no frames)
      quality: "label: 'Quality'",
      location: "label: 'Latitude'",
      road: "label: 'Road and traffic'",
      birds: "label: 'Birds',",
      leaves: "label: 'Flying leaves'",
      tree: "label: 'Tree on the rock'",
      rock: "label: 'Rock (left hill)'",
      mist: "['Forest mist', 'mist'",
      banners: "['Peak clouds', 'banners'",
      smoke: "['Village smoke', 'smoke'",
      fires: "['Burning fields', 'fires'",
      lights: "['Village lights', 'lights'",
      stars: "['Shooting stars', 'shootingStars'",
      planes: "['Aircraft', 'planes'",
      rainbow: "['Rainbow', 'rainbow'",
      flags: "['Prayer flags', 'flags'",
      animals: "['Grazing animals', 'animals'",
      paragliders: "['Paragliders', 'paragliders'",
      paraglidersize: "label: 'Paraglider size'",
      panel: 'get: () => (ui.showPanel ? 1 : 0)',
      corner: "label: 'Where'",
      panelsize: 'get: () => ui.panelSize',
      traffic: "label: 'Traffic'",
      airtraffic: "label: 'Air traffic'",
    };
    return !!PANEL[k] && dp.includes(PANEL[k]);
  };
  const missing = keys.filter((k) => !APP_ONLY[k] && !inPanel(k));
  assert.deepEqual(missing, [], 'each of the app\'s settings has its row in the test panel');
  for (const k of Object.keys(APP_ONLY)) assert.ok(keys.includes(k), `${k} is still the app's`);
});

test('the clock in the sky and the billboard go on a screen and a spot of your choice, in the app and the test panel alike', () => {
  // (3.0.1, the user: "neon bill board and sky clock dont have option to where do i wannt to set and postion customization")
  const { LE } = load(['ui/debugpanel.js']);
  const W = LE.DebugPanel.Where;
  assert.deepEqual([...W.names(2)].slice(0, 3), ['Left screen, top left', 'Left screen, top middle', 'Left screen, top right']);
  assert.equal(W.names(2)[11], 'Right screen, middle right');
  assert.deepEqual([...W.names(1)], ['Top left', 'Top middle', 'Top right', 'Middle left', 'Middle', 'Middle right'], 'one screen: only the spots');
  // the right screen's top right: flush with its right edge, near its top; its middle: centred on it
  const right = { left: 1920, top: 0, width: 1920, height: 1080 };
  const box = [400, 200];
  const tr = W.place(right, box, 2, 3840, 1080);
  assert.ok(tr.x * 3840 + box[0] <= 3840 + 1 && tr.x * 3840 > 3840 - box[0] - 0.05 * 1920 && tr.y * 1080 < 0.1 * 1080, `top right: ${JSON.stringify(tr)}`);
  const mid = W.place(right, box, 4, 3840, 1080);
  near(mid.x * 3840 + box[0] / 2, 1920 + 960, 1, 'the middle, across');
  // a portrait screen beside it: its spots on it
  const tall = W.place({ left: 1920, top: 0, width: 1080, height: 1920 }, box, 3, 3000, 1920);
  assert.ok(tall.x * 3000 >= 1920 && tall.y * 1920 > 0.3 * 1920, `on the portrait screen: ${JSON.stringify(tall)}`);
  // the same spots and names as the app's list (LivingEarthHost.cs ClockPlaces), and its sliders across the screen it is on
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(host.includes('SpotX = { 0.03, 0.5, 0.97, 0.03, 0.5, 0.97 }') && host.includes('SpotY = { 0.06, 0.06, 0.06, 0.42, 0.42, 0.42 }'));
  assert.ok(W.SPOTS.map((q) => q[1]).join() === '0.03,0.5,0.97,0.03,0.5,0.97' && W.SPOTS.map((q) => q[2]).join() === '0.06,0.06,0.06,0.42,0.42,0.42');
  assert.ok(host.includes('public static readonly string[] Spots = { "Top left", "Top middle", "Top right", "Middle left", "Middle", "Middle right" };'));
  assert.ok(host.includes('return i == 0 ? "Left screen" : "Right screen";'));
  assert.ok(host.includes('var whereLabel = RowLabel(page, "Where", y,') && host.includes('ClockPlaces.Across(screenOf(), box(), clock.X)') && host.includes('ClockPlaces.Down(screenOf(), box(), clock.Y)'));
  // and "Move them on the desktop..." in the main window
  assert.ok(host.includes('arrangeButton = MakeButton(into, "Move them on the desktop...",') && host.includes('setup.ArrangeClicked += delegate { Arrange(); };'));
  assert.ok(readSrc('ui/debugpanel.js').includes('const where = Where.rows(now);'), 'the test panel has the Where row');
});

test('the neon billboard\'s colour can be changed: each of its six or any colour, from the app, the test panel and the address, and it is drawn in it at once', () => {
  const { LE } = load(['ui/skyclock.js']);
  const C = LE.SkyClock;
  const st = { sunDir: [0, -0.4, 1], night: 1, weather: {} };
  const rgb = (o) => [...C.signLook(C.sanitize(o), st).neon];
  for (const [name, col] of Object.entries(C.NEONS)) assert.deepEqual(rgb({ neon: name }), [...col], name);
  assert.deepEqual(rgb({ neon: 'custom', custom: '#FF8800' }), [255, 136, 0], 'any colour');
  assert.deepEqual(rgb({ neon: 'pink' }), [...C.NEONS.magenta], 'a colour it does not know: magenta');
  // the address: by name, or as six hex digits
  const at = (search) => C.sanitize(load(['config.js'], { search }).LE.config.clock);
  const cyan = at('?skyclock=1&neon=cyan');
  assert.deepEqual([cyan.on, cyan.style, cyan.neon], [true, 'billboard', 'cyan']);
  const hex = at('?neon=FF8800');
  assert.deepEqual([hex.style, hex.neon, hex.custom], ['billboard', 'custom', '#ff8800']);
  assert.equal(at('?neon=nonsense').neon, 'magenta');
  // drawn anew in the new colour: its colour is in what decides a redraw, and every part of its light takes it
  const ck = readSrc('ui/skyclock.js');
  assert.ok(ck.includes('lk.neon.join(), B.top'), 'in the redraw key');
  for (const f of ['_signFace(s, B, p, lk, dpr) {', '_signGlow(g, B, lk) {', '_signPool(g, B, lk) {', '_signBody(g, B, face, lk, dpr) {']) {
    const body = ck.slice(ck.indexOf(f), ck.indexOf('\n    }\n', ck.indexOf(f)));
    assert.ok(/const \[r, gg, b\] = lk\.neon;/.test(body), `${f.split('(')[0]} uses its colour`);
  }
  // the app: the list of seven, and a Choose... of its own that makes it the billboard in that colour
  const host = readFileSync(new URL('../host/LivingEarthHost.cs', import.meta.url), 'utf8');
  assert.ok(host.includes('public static readonly string[] Neons = { "magenta", "cyan", "lime", "amber", "red", "ice", "custom" };'));
  assert.ok(host.includes('Choice(page, "Billboard glow", y, new[] { "Magenta", "Cyan", "Lime", "Amber", "Red", "Ice", "Your colour" }, ClockLook.Neons'));
  assert.ok(host.includes('pickNeon.Click += delegate { pickColour(true); };') && host.includes('if (neon) { clock.Neon = "custom"; clock.Style = "billboard"; }'));
  assert.ok(host.includes('b.Append("clock.neon=").Append(Neon)') && host.includes('b.Append("clock.custom=").Append(Custom)'), 'kept');
  assert.ok(host.includes("\"', neon: '\" + Neon"), 'and handed to the page');
  // the test panel: the seven, and the browser's colour picker
  const dp = readSrc('ui/debugpanel.js');
  assert.ok(dp.includes("['Ice', 'ice'], ['Your colour', 'custom']]") && dp.includes("neon: 'custom', custom: input.value"));
});

test('the screens\' framing is apart from the renderer\'s frame count: frames drawn leave the horizon and the view as they were', () => {
  // (3.0.0: the framing was first kept in renderer.frame, which counts frames for the volume's jitter; once a frame had
  // been drawn the count stood in for a framing, the horizon came out undefined, and the land was baked as all sky)
  const cfg = load(['config.js']).LE.config;
  const r = new (load(RENDER_FILES).LE.Renderer)({}, cfg);
  assert.equal(r.frame, 0, 'the count starts at 0');
  assert.equal(r.screenFrame, null, 'framed on the whole page');
  for (const n of [1, 57, 1000]) {
    r.frame = n;
    assert.equal(r.horizonY(), cfg.render.horizonY, 'the horizon, after ' + n + ' frames');
    assert.ok(Number.isFinite(r._hfov(3840, 1080)) && r.headingShift() === 0 && Number.isFinite(r.rangeTurn(3840, 1080)), 'and the view');
  }
  const src = readSrc('engine/renderer.js');
  assert.ok(!/this\.frame(\s*\?|\.|\s*&&|;|\))/.test(src), 'the count is only counted and read as a number');
});

test('the tree follows the screens\' frame: set after the first resize, it still moves the tree onto the rock and boxes its crown', () => {
  // (3.0.0: main.js sizes the renderer, then frames the screens; the tree kept the place and box of the unframed view,
  // so on a landscape screen beside a portrait one it stood off the rock with its crown cut flat)
  const { LE } = load(['services/screens.js', ...RENDER_FILES]);
  const r = new LE.Renderer({}, LE.config);
  const laid = [];
  r.fg = { resize: (w, h) => laid.push({ w, h, site: r.treeSite().slice(0, 3) }) };
  r.w = 3000;
  r.h = 1920;
  r._layTree(true); // as resize() does
  const plain = laid[0].site;
  r._layTree(); // a bake for the same view
  assert.equal(laid.length, 1, 'the same view: laid out once');
  r.setFrame(LE.Screens.frame(LE.Screens.list(3000, 1920, LE.Screens.sanitize(LP)), 3000, 1920, 0.4));
  r._layTree(); // the bake the new frame starts (it is in sceneKey)
  assert.equal(laid.length, 2, 'a new frame lays the tree out again');
  assert.deepEqual(laid[1].site, r.treeSite().slice(0, 3), 'where the framed rock is');
  assert.ok(Math.hypot(laid[1].site[0] - plain[0], laid[1].site[2] - plain[2]) > 0.5, 'which is not where it stood unframed');
  r._layTree();
  assert.equal(laid.length, 2, 'and only once');
  r.setFrame(null);
  r._layTree();
  assert.equal(laid.length, 3, 'back to the whole page: again');
  const src = readSrc('engine/renderer.js');
  const bake = src.slice(src.indexOf('    _startBake() {'), src.indexOf('    _startBake() {') + 600);
  assert.ok(bake.includes('this._layTree();'), 'each bake checks the view');
  assert.ok(src.includes('this._layTree(true);\n      if (this._compiled) this._startBake();'), 'a resize lays it out always');
});

// ---------------------------------------------------------------------------------------------- the Linux app (linux/)
// It is the Windows app's counterpart: the same settings, the same lists, the same address and state.js for the page.
const readRepo = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const between = (text, from, to) => {
  const i = text.indexOf(from);
  assert.ok(i >= 0, 'finds ' + from);
  return text.slice(i, text.indexOf(to, i + from.length));
};
const csArray = (cs, name) => {
  const m = cs.match(new RegExp(name + ' = \\{([^}]*)\\}'));
  assert.ok(m, 'the exe has ' + name);
  return [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
};
const pyList = (py, name) => {
  const m = py.match(new RegExp('^\\s*' + name + " = \\[([^\\]]*)\\]", 'm'));
  assert.ok(m, 'the Linux app has ' + name);
  return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
};

test('the Linux app keeps the same settings, in the same file format, as the Windows app', () => {
  const cs = readRepo('host/LivingEarthHost.cs');
  const py = readRepo('linux/livingearth/settings.py');
  const win = new Set([...cs.matchAll(/b\.Append\("([a-z0-9.]+)="\)/g)].map((m) => m[1]));
  const lin = new Set([...py.matchAll(/b\.append\('([a-z0-9.]+)=/g)].map((m) => m[1]));
  const loop = between(between(py, '    def serialize(self):', '        b.append(\'paraglidersize='), 'for k in [', ']:');
  for (const m of loop.matchAll(/'([a-z]+)'/g)) lin.add(m[1]);
  // the WeatherAPI.com key: in the file on Windows (encrypted for the Windows user), in the keyring on Linux
  win.delete('weatherapikey');
  assert.deepEqual([...lin].sort(), [...win].sort());
  // the same order, so a settings file reads the same in both
  const winOrder = [...cs.matchAll(/b\.Append\("([a-z0-9.]+)="\)/g)].map((m) => m[1]).filter((k) => k !== 'weatherapikey');
  // written as Settings.serialize does: its own keys, then the sky picture's, the clock's and the panel's
  const keysOf = (text) => (text.match(/b\.append\('[a-z0-9.]+=|for k in \[[^\]]*\]/g) || []).flatMap((s) =>
    s.startsWith('for') ? [...s.matchAll(/'([a-z]+)'/g)].map((m) => m[1]) : [s.slice(10, -1)]);
  const linOrder = [between(py, '    def serialize(self):', '    @staticmethod'), between(py, 'class SkyLook', '    def js('),
    between(py, 'class ClockLook', '    def js('), between(py, 'class DashLook', '    def js(')].flatMap(keysOf);
  assert.deepEqual(linOrder, winOrder);
});

test('the Linux app offers the same choices as the Windows app', () => {
  const cs = readRepo('host/LivingEarthHost.cs');
  const py = readRepo('linux/livingearth/settings.py');
  const pairs = [['Qualities', 'QUALITIES'], ['Corners', 'CORNERS'], ['PanelSizes', 'PANEL_SIZES'], ['Traffics', 'TRAFFICS'],
    ['GliderSizes', 'GLIDER_SIZES'], ['Devices', 'DEVICES'], ['Sources', 'SOURCES'], ['Fits', 'FITS'], ['Spreads', 'SPREADS'],
    ['Lights', 'LIGHTS'], ['Blends', 'BLENDS'], ['Shows', 'SHOWS'], ['Weights', 'WEIGHTS'], ['Colours', 'COLOURS'],
    ['Neons', 'NEONS'], ['Accents', 'ACCENTS'], ['StyleNames', 'STYLE_NAMES']];
  for (const [c, p] of pairs) assert.deepEqual(pyList(py, p), csArray(cs, c), c);
  // two classes call their list Styles: the clock's and the panel's
  const clockCs = between(cs, 'public sealed class ClockLook', 'public ClockLook Copy');
  const dashCs = between(cs, 'public sealed class DashLook', 'public DashLook Copy');
  assert.deepEqual(pyList(between(py, 'class ClockLook', 'def __init__'), 'STYLES'), csArray(clockCs, 'Styles'));
  assert.deepEqual(pyList(between(py, 'class DashLook', 'def __init__'), 'STYLES'), csArray(dashCs, 'Styles'));
  const places = readRepo('linux/livingearth/clockplaces.py');
  assert.deepEqual(pyList(places, 'SPOTS'), csArray(cs, 'Spots'));
});

test('the Linux app opens the page with the same address and tells it the same things in state.js', () => {
  const cs = readRepo('host/LivingEarthHost.cs');
  const py = readRepo('linux/livingearth/page.py');
  const words = (text, re) => new Set([...text.matchAll(re)].map((m) => m[1]));
  const loops = (text) => new Set([...text.matchAll(/for k in \(([^)]*)\)/g)].flatMap((m) => [...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1])));
  const qCs = words(between(cs, 'private string PageQuery()', '\n        }\n'), /&([a-z]+)=/g);
  const qPy = words(between(py, 'def page_query(', '\ndef '), /&([a-z]+)=/g);
  for (const k of loops(between(py, 'def page_query(', '\ndef '))) qPy.add(k);
  qPy.delete('s'); // '&%s=0' % k
  assert.deepEqual([...qPy].sort(), [...qCs].sort(), 'the address');
  const sCs = words(between(cs, 'private void WriteState(string pace)', 'string text = js.ToString()'), /[{,] ([a-zA-Z]+): /g);
  const body = between(py, 'def state_js(', '\nclass ');
  const sPy = words(body, /[{,] ([a-zA-Z]+): /g);
  for (const k of loops(body)) sPy.add(k);
  sPy.delete('s');
  sPy.delete('id'); // in the empty sky picture it sends when none is kept, "{ id: '' }"
  assert.deepEqual([...sPy].sort(), [...sCs].sort(), 'state.js');
});

test('the Linux app carries a version that goes with the exe, and the site and README link its files', () => {
  const { version } = JSON.parse(readRepo('package.json'));
  const linux = readRepo('linux/livingearth/version.py').match(/VERSION = '([^']+)'/)[1];
  const [base, pre] = linux.split('-');
  const n = (v) => v.split('.').map(Number);
  const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (n(a)[i] !== n(b)[i]) return n(a)[i] - n(b)[i]; return 0; };
  // the same version, or a beta of the next one (a beta ships only for Linux, as a pre-release)
  assert.ok(pre ? cmp(base, version) > 0 : base === version, `linux ${linux}, exe ${version}`);
  assert.ok(readRepo('linux/gnome-extension/livingearth@khanrafaat.github.io/metadata.json').includes(`"version-name": "${base}"`), 'the GNOME extension');
  for (const page of ['README.md', 'docs/index.html']) {
    const text = readRepo(page);
    const deb = linux.replace('-', '~');
    assert.ok(text.includes(`releases/download/v${linux}/living-earth-himalaya_${deb}_all.deb`), page + ' links the .deb');
    for (const [, named] of text.matchAll(/living-earth-himalaya_([0-9.~a-z]+)_all\.deb/g)) assert.equal(named, deb, page);
    assert.ok(text.includes('install.sh'), page + ' gives the one-line installer');
  }
});

// ------------------------------------------------------------------------------- the stall watch (3.1.0)
// 2026-12-09: after an autostart Edge's GPU process hung in a driver call and no frame came again: frozen until restarted.
test('the page says "LE stalled" when frames are due and none came for 30 s, and only then', () => {
  const src = readSrc('main.js');
  assert.equal((src.match(/requestAnimationFrame\(/g) || []).length, 1, 'every frame goes through raf(), which stamps the time');
  assert.ok(src.includes('if (cfg.hosted) setInterval(stallWatch, 2000);'), 'only in the app, on a timer');
  const body = between(src, '  const STALL_MS = 30000;', "renderer.status;\n  }\n") + 'renderer.status;\n  }\n';
  const make = () => {
    const sb = { t: 0, title: '', paused: false, holdRaf: 0, ready: true, hidden: false, status: 'running', frames: [] };
    const fn = new Function('sb', `
      const performance = { now: () => sb.t };
      const window = { get __leReady() { return sb.ready; } };
      const document = { get hidden() { return sb.hidden; }, set title(v) { sb.title = v; } };
      const requestAnimationFrame = (cb) => { sb.frames.push(cb); return 1; };
      let paused, holdRaf, renderer;
      const sync = () => { paused = sb.paused; holdRaf = sb.holdRaf; renderer = { status: sb.status }; };
      ${body}
      return { watch() { sync(); stallWatch(); }, frame() { raf(() => {})(0); }, raf };
    `);
    const api = fn(sb);
    api.frame = () => { api.raf(() => {}); sb.frames.shift()(sb.t); };
    return [sb, api];
  };
  let [sb, w] = make();
  for (sb.t = 0; sb.t <= 28000; sb.t += 2000) w.watch();
  assert.equal(sb.title, '', 'not before 30 s');
  sb.t = 32000; w.watch();
  assert.match(sb.title, /^LE stalled 32 s; running$/);
  sb.title = ''; sb.t = 34000; w.watch();
  assert.equal(sb.title, '', 'once, until frames come again');
  w.frame(); sb.t = 70000; w.watch();
  assert.match(sb.title, /^LE stalled 36 s/, 'and again after frames came and stopped again');
  // paused (still, or held between pictures), hidden, not ready or shaping the mountains: no frames are due
  for (const set of [{ paused: true }, { hidden: true }, { ready: false }, { status: 'baking' }]) {
    [sb, w] = make();
    Object.assign(sb, set);
    for (sb.t = 0; sb.t <= 120000; sb.t += 2000) w.watch();
    assert.equal(sb.title, '', JSON.stringify(set));
    // frames due again: the 30 s count from then
    Object.assign(sb, { paused: false, hidden: false, ready: true, status: 'running' });
    sb.t += 20000; w.watch();
    assert.equal(sb.title, '', JSON.stringify(set) + ' then due: counted from then');
  }
  // held, drawing a picture a band at a time: frames are due
  [sb, w] = make();
  Object.assign(sb, { paused: true, holdRaf: 7 });
  for (sb.t = 0; sb.t <= 32000; sb.t += 2000) w.watch();
  assert.match(sb.title, /^LE stalled/, 'a held picture that never finishes');
});

test('on "LE stalled" the Windows app starts Edge again, cleanly and at most three times an hour', () => {
  const cs = readRepo('host/LivingEarthHost.cs');
  const news = between(cs, 'internal static string PageNews(string title)', '\n        }\n');
  assert.ok(news.includes('s.StartsWith("stalled ", StringComparison.Ordinal)'), 'PageNews takes it');
  assert.ok(between(cs, 'private void WatchPageTitle()', '\n        }\n').includes('RestartStalled(DateTime.UtcNow)'));
  const restart = between(cs, 'private void RestartStalled(DateTime now)', '\n        }\n');
  assert.ok(restart.includes('StopEdge(true, CleanCloseMs)'), 'a clean close: the shader cache stays');
  assert.ok(!restart.includes('EdgeFailed') && !restart.includes('quickDeaths'), 'not a failed start');
  assert.ok(cs.includes('internal const int StallRestartsPerHour = 3;'));
  assert.ok(between(cs, 'internal static bool MayRestartStalled', '\n        }\n').includes('(now - t).TotalHours >= 1'));
});

test('on "LE stalled" the Linux app starts the web view again, but not for frames a covered desktop never gets', () => {
  const py = readRepo('linux/livingearth/app.py');
  assert.ok(py.includes("if t.startswith('LE stalled'):\n            self.stalled()"));
  const body = between(py, '    def stalled(self):', '    # ----');
  assert.ok(body.includes("not in ('live', 'rest')") && body.includes('self.backend.desktop_hidden()'), 'held or covered: nothing to do');
  assert.ok(body.includes('terminate_web_process()') && body.includes('r.start()'), 'a new web process, or on GNOME a new window process');
  assert.ok(py.includes('STALL_RESTARTS = 3'));
  assert.ok(readRepo('linux/livingearth/renderer.py').includes('TERMINATED_BY_API'), 'ending it on purpose is not a crash');
});
