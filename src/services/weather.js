/*
 * Weather service — Open-Meteo (free, no API key).
 *
 *  • Fetches current conditions + a 48 h hourly forecast every 15 minutes.
 *  • Caches the last good response in localStorage, so a restart never needs the network.
 *  • Offline: keeps using the cached "current" for a while, then the cached hourly
 *    forecast for the present hour (clearly labelled), and finally reports "no data".
 *  • Failed requests back off (2 → 4 → 8 … 30 min). Coming back online triggers a refresh.
 *
 * It never invents weather: when nothing real is available, current() returns null.
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});
  const KEY = 'le3840.weather.v2';
  const API = 'https://api.open-meteo.com/v1/forecast';

  // Winds at cloud height: 850 hPa ≈ 1.5 km (low cloud), 700 hPa ≈ 3 km (mid), 300 hPa ≈ 9 km (cirrus)
  const UPPER_WIND_VARS = [
    'wind_speed_850hPa',
    'wind_direction_850hPa',
    'wind_speed_700hPa',
    'wind_direction_700hPa',
    'wind_speed_300hPa',
    'wind_direction_300hPa',
  ];
  const CURRENT_VARS = [
    'temperature_2m',
    'relative_humidity_2m',
    'apparent_temperature',
    'is_day',
    'precipitation',
    'rain',
    'showers',
    'snowfall',
    'weather_code',
    'cloud_cover',
    'cloud_cover_low',
    'cloud_cover_mid',
    'cloud_cover_high',
    'visibility',
    'wind_speed_10m',
    'wind_direction_10m',
    'wind_gusts_10m',
    ...UPPER_WIND_VARS,
  ];
  const HOURLY_VARS = [
    'temperature_2m',
    'relative_humidity_2m',
    'precipitation_probability', // the neon dashboard's chance of rain (3.0.0); a forecast saved before then has none
    'precipitation',
    'snowfall',
    'weather_code',
    'cloud_cover',
    'cloud_cover_low',
    'cloud_cover_mid',
    'cloud_cover_high',
    'visibility',
    'wind_speed_10m',
    'wind_direction_10m',
    'wind_gusts_10m',
    ...UPPER_WIND_VARS,
  ];

  const finite = (v, f = null) => (typeof v === 'number' && isFinite(v) ? v : f);

  function hourlyRecord(h, i) {
    if (!h || !h.time || i < 0 || i >= h.time.length) return null;
    const g = (k) => (h[k] ? finite(h[k][i]) : null);
    return {
      time: h.time[i] * 1000,
      temp: g('temperature_2m'),
      humidity: g('relative_humidity_2m'),
      rainChance: g('precipitation_probability'),
      precip: g('precipitation') || 0,
      snowfall: g('snowfall') || 0,
      code: g('weather_code'),
      cloud: g('cloud_cover'),
      cloudLow: g('cloud_cover_low'),
      cloudMid: g('cloud_cover_mid'),
      cloudHigh: g('cloud_cover_high'),
      visibility: g('visibility'),
      windSpeed: g('wind_speed_10m'),
      windDir: g('wind_direction_10m'),
      gusts: g('wind_gusts_10m'),
      wind850: g('wind_speed_850hPa'),
      dir850: g('wind_direction_850hPa'),
      wind700: g('wind_speed_700hPa'),
      dir700: g('wind_direction_700hPa'),
      wind300: g('wind_speed_300hPa'),
      dir300: g('wind_direction_300hPa'),
    };
  }

  function nearestHourIndex(h, ms) {
    if (!h || !h.time || !h.time.length) return -1;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < h.time.length; i++) {
      const d = Math.abs(h.time[i] * 1000 - ms);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return bestD <= 90 * 60e3 ? best : -1;
  }

  function parse(json) {
    if (!json || typeof json !== 'object' || !json.current || !json.hourly) throw new Error('Unexpected response');
    const c = json.current;
    const code = finite(c.weather_code);
    if (code === null) throw new Error('Missing weather code');
    const currentMs = finite(c.time, Date.now() / 1000) * 1000;
    const hIdx = nearestHourIndex(json.hourly, currentMs);
    const hr = hourlyRecord(json.hourly, hIdx) || {};
    const current = {
      time: currentMs,
      temp: finite(c.temperature_2m),
      feelsLike: finite(c.apparent_temperature),
      humidity: finite(c.relative_humidity_2m, hr.humidity),
      isDay: finite(c.is_day),
      precip: finite(c.precipitation, 0),
      rain: (finite(c.rain, 0) || 0) + (finite(c.showers, 0) || 0),
      snowfall: finite(c.snowfall, 0),
      code,
      rainChance: hr.rainChance ?? null, // the hour's chance of rain, for the odds (LE.weatherOdds)
      cloud: finite(c.cloud_cover, hr.cloud),
      cloudLow: finite(c.cloud_cover_low, hr.cloudLow),
      cloudMid: finite(c.cloud_cover_mid, hr.cloudMid),
      cloudHigh: finite(c.cloud_cover_high, hr.cloudHigh),
      visibility: finite(c.visibility, hr.visibility),
      windSpeed: finite(c.wind_speed_10m, hr.windSpeed),
      windDir: finite(c.wind_direction_10m, hr.windDir),
      gusts: finite(c.wind_gusts_10m, hr.gusts),
      wind850: finite(c.wind_speed_850hPa, hr.wind850),
      dir850: finite(c.wind_direction_850hPa, hr.dir850),
      wind700: finite(c.wind_speed_700hPa, hr.wind700),
      dir700: finite(c.wind_direction_700hPa, hr.dir700),
      wind300: finite(c.wind_speed_300hPa, hr.wind300),
      dir300: finite(c.wind_direction_300hPa, hr.dir300),
    };
    const daily = json.daily || {};
    return {
      current,
      hourly: json.hourly,
      daily: {
        time: daily.time || [],
        sunrise: daily.sunrise || [],
        sunset: daily.sunset || [],
      },
      timezone: json.timezone || '',
    };
  }

  class WeatherService {
    constructor(cfg) {
      this.cfg = cfg;
      this.data = null;
      this.status = 'idle'; // idle | loading | live | error | offline
      this.lastError = null;
      this.failures = 0;
      this.timer = null;
      this._request = null; // the request in flight, if any
      this._nextAt = 0; // wall-clock time of the next planned fetch
      this.listeners = new Set();
      this._onOnline = () => {
        if (this.ageMs() > 5 * 60e3) this._schedule(1500);
      };
      this._onVisible = () => {
        if (!document.hidden && this.ageMs() > this.cfg.refreshMinutes * 60e3) this._schedule(1500);
      };
    }

    onUpdate(fn) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }

    /** fresh: drop the saved forecast, so the only weather used is what the API says now. */
    start(lat, lon, fresh = false) {
      this.stop();
      this.lat = lat;
      this.lon = lon;
      // the previous location's weather must not stay on screen while this one loads
      this.data = null;
      this.status = 'idle';
      this.failures = 0;
      this.lastError = null;
      this._oddsWas = undefined; // what the weighed weather last decided was for the old place
      if (fresh) LE.storage.remove(KEY);
      const cache = LE.storage.get(KEY);
      if (cache && Math.abs(cache.lat - lat) < 0.1 && Math.abs(cache.lon - lon) < 0.1 && cache.current) {
        this.data = cache;
        this.status = 'cached';
      }
      const refreshMs = this.cfg.refreshMinutes * 60e3;
      const age = this.ageMs();
      this._schedule(age >= refreshMs ? 0 : refreshMs - age);
      window.addEventListener('online', this._onOnline);
      document.addEventListener('visibilitychange', this._onVisible);
      this._tick = setInterval(() => {
        // Timers can stop while the PC sleeps, so check the wall clock for an overdue fetch
        if (!this._request && Date.now() >= this._nextAt) this._schedule(0);
        // also re-evaluates the live → forecast fallback
        this._emit();
      }, 60e3);
      this._emit();
    }

    stop() {
      clearTimeout(this.timer);
      clearInterval(this._tick);
      if (this._request) {
        this._request.abort();
        this._request = null;
      }
      window.removeEventListener('online', this._onOnline);
      document.removeEventListener('visibilitychange', this._onVisible);
    }

    refreshNow() {
      this.failures = 0;
      this._schedule(0);
    }

    ageMs() {
      return this.data ? Math.max(0, Date.now() - this.data.fetchedAt) : Infinity;
    }

    url() {
      const p = new URLSearchParams({
        latitude: this.lat.toFixed(4),
        longitude: this.lon.toFixed(4),
        current: CURRENT_VARS.join(','),
        hourly: HOURLY_VARS.join(','),
        daily: 'sunrise,sunset',
        timezone: 'auto',
        timeformat: 'unixtime',
        forecast_days: '3',
        wind_speed_unit: 'kmh',
      });
      return `${API}?${p.toString()}`;
    }

    _schedule(ms) {
      clearTimeout(this.timer);
      this._nextAt = Date.now() + Math.max(0, ms);
      this.timer = setTimeout(() => this._fetch(), Math.max(0, ms));
    }

    _retryDelay() {
      const m = Math.min(this.cfg.retryMinMinutes * Math.pow(2, Math.max(0, this.failures - 1)), this.cfg.retryMaxMinutes);
      return m * 60e3;
    }

    async _fetch() {
      if (this._request) return; // one at a time; when this one finishes it plans the next
      if (navigator.onLine === false) {
        this.status = 'offline';
        this._emit();
        this._schedule(this._retryDelay());
        return;
      }
      this.status = this.data ? this.status : 'loading';
      const ctrl = new AbortController();
      this._request = ctrl;
      const to = setTimeout(() => ctrl.abort(), this.cfg.requestTimeoutMs);
      try {
        const res = await fetch(this.url(), { signal: ctrl.signal, cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = parse(await res.json());
        if (this._request !== ctrl) return; // the location changed while this was loading
        this.data = Object.assign({ lat: this.lat, lon: this.lon, fetchedAt: Date.now() }, parsed);
        LE.storage.set(KEY, this.data);
        this.failures = 0;
        this.status = 'live';
        this.lastError = null;
        this._schedule(this.cfg.refreshMinutes * 60e3);
      } catch (err) {
        if (this._request !== ctrl) return;
        this.failures++;
        this.lastError = err && err.name === 'AbortError' ? 'timeout' : (err && err.message) || 'error';
        this.status = navigator.onLine === false ? 'offline' : 'error';
        this._schedule(this._retryDelay());
      } finally {
        clearTimeout(to);
        if (this._request === ctrl) {
          this._request = null;
          this._emit();
        }
      }
    }

    /**
     * The nearest airport's report, handed over by the Windows app (host.js), or null. Returns whether it changed.
     * { id, name, km, t (ms), temp, dewp (°C), vis (m), wx (METAR weather, e.g. "BR" or "-RA BR"), sky (its sky groups,
     *   e.g. "FEW015 SCT100"), trend (its TEMPO and BECMG groups, e.g. "TEMPO RA"; '' or missing when it gives none) }
     */
    setObservation(obs) {
      const ok = obs && typeof obs === 'object' && typeof obs.t === 'number' && typeof obs.km === 'number' && isFinite(obs.t + obs.km);
      const key = ok ? JSON.stringify(obs) : '';
      if (key === (this._obsKey || '')) return false;
      this._obsKey = key;
      this.obs = ok ? obs : null;
      return true;
    }

    /**
     * WeatherAPI.com's weather now, when it is the source chosen in the Windows app, which fetches it with the user's
     * own key (host.js), or null. Returns whether it changed.
     * { t (ms), code (WeatherAPI's), text, cloud (%), vis (m), temp, dewp (°C), hum (%), wind (km/h), dir, gust, precip (mm),
     *   pm25, pm10 (µg/m³), aqi (US EPA index, 1 good to 6 hazardous) }
     */
    setWeatherApi(w) {
      const ok = w && typeof w === 'object' && typeof w.t === 'number' && isFinite(w.t);
      const key = ok ? JSON.stringify(w) : '';
      if (key === (this._wapiKey || '')) return false;
      this._wapiKey = key;
      this.wapi = ok ? w : null;
      return true;
    }

    /**
     * Best real weather for "now" (real clock), or null.
     * Adds: source ('live' | 'recent' | 'forecast'), ageMs. Over it: the ground weather from WeatherAPI.com when given
     * (LE.withWeatherApi), then what a recent airport report near by saw (LE.withObservation), then all of them weighed
     * by how near and fresh each is (LE.withOdds): odds, the chance of rain, fog and mist, for the panel.
     */
    current(nowMs = Date.now()) {
      const base = this._current(nowMs);
      const merged = LE.withObservation(LE.withWeatherApi(base, this.wapi, nowMs), this.obs, nowMs);
      // then weighed together (3.1.5): what they most likely say, changing by degrees, as the last decision leaves it
      const out = LE.withOdds(merged, base, this.wapi, this.obs, nowMs, this._oddsWas);
      if (out && out.oddsWas) this._oddsWas = out.oddsWas;
      return out;
    }

    _current(nowMs) {
      if (!this.data || !this.data.current) return null;
      const age = Math.max(0, nowMs - this.data.fetchedAt);
      const refreshMs = this.cfg.refreshMinutes * 60e3;
      if (age < this.cfg.staleAfterMinutes * 60e3) {
        return Object.assign({}, this.data.current, {
          source: age < refreshMs * 1.6 ? 'live' : 'recent',
          ageMs: age,
        });
      }
      if (age < this.cfg.forecastHorizonHours * 3600e3) {
        const i = nearestHourIndex(this.data.hourly, nowMs);
        const rec = hourlyRecord(this.data.hourly, i);
        if (rec && rec.code !== null) {
          return Object.assign(rec, { rain: rec.precip, source: 'forecast', ageMs: age });
        }
      }
      return null;
    }

    /**
     * The forecast for the next `n` hours, the one under way first: hourly records (as hourlyRecord gives them) with
     * night: true for an hour between sunset and sunrise. Empty without a forecast. For the neon dashboard.
     */
    hoursAhead(nowMs = Date.now(), n = 8) {
      const h = this.data && this.data.hourly;
      if (!h || !h.time) return [];
      const out = [];
      for (let i = 0; i < h.time.length && out.length < n; i++) {
        if (h.time[i] * 1000 <= nowMs - 3600e3) continue;
        const r = hourlyRecord(h, i);
        if (r.temp === null) continue;
        r.night = this._isNight(r.time + 1800e3);
        out.push(r);
      }
      return out;
    }

    /**
     * The forecast for `n` days, today first: { time (ms, the place's midnight), min, max (°C), code (the day's weather,
     * as a WMO code: a storm, snow or rain that lasts, else by its cloud), rainChance (%, the most for any hour, or null
     * in a forecast saved before 3.0.0), precip (mm in all) }. A day the forecast covers for less than 18 hours is left out.
     */
    days(nowMs = Date.now(), n = 3) {
      const d = this.data;
      const h = d && d.hourly;
      if (!h || !h.time || !h.time.length) return [];
      // the place's days, as Open-Meteo gives them (timezone: auto); without them, the PC's
      let starts = ((d.daily && d.daily.time) || []).map((t) => t * 1000);
      if (!starts.length) {
        const m = new Date(h.time[0] * 1000);
        m.setHours(0, 0, 0, 0);
        for (let t = m.getTime(); t <= h.time[h.time.length - 1] * 1000; t += 86400e3) starts.push(t);
      }
      const out = [];
      for (const t0 of starts) {
        if (out.length >= n || t0 + 86400e3 <= nowMs) continue;
        const recs = [];
        for (let i = 0; i < h.time.length; i++) {
          const t = h.time[i] * 1000;
          if (t >= t0 && t < t0 + 86400e3) recs.push(hourlyRecord(h, i));
        }
        const temps = recs.map((r) => r.temp).filter((v) => v !== null);
        if (temps.length < 18) continue;
        // its weather: by day (07:00 to 19:00), a storm at all, snow or rain for two hours or more, else the cloud
        const day = recs.filter((r, i) => i >= 7 && i <= 19);
        const count = (f) => day.filter((r) => r.code !== null && f(r.code)).length;
        const cloud = day.map((r) => r.cloud).filter((v) => v !== null);
        const meanCloud = cloud.length ? cloud.reduce((a, b) => a + b, 0) / cloud.length : 0;
        let code = meanCloud < 25 ? 0 : meanCloud < 65 ? 2 : 3;
        if (count((c) => c >= 95)) code = 95;
        else if (count((c) => (c >= 71 && c <= 77) || c === 85 || c === 86) >= 2) code = 73;
        else if (count((c) => c >= 51 && c <= 82) >= 2) code = 63;
        else if (count((c) => c === 45 || c === 48) >= 3) code = 45;
        const chances = recs.map((r) => r.rainChance).filter((v) => v !== null);
        out.push({
          time: t0,
          min: Math.min(...temps),
          max: Math.max(...temps),
          code,
          rainChance: chances.length ? Math.max(...chances) : null,
          precip: recs.reduce((a, r) => a + (r.precip || 0), 0),
        });
      }
      return out;
    }

    /** Whether the sun is down at this time, by the forecast's sunrise and sunset; null without them. */
    _isNight(ms) {
      const d = this.data && this.data.daily;
      if (!d || !d.sunrise || !d.sunrise.length) return null;
      for (let i = 0; i < d.sunrise.length; i++) {
        const day = d.time && d.time[i] !== undefined ? d.time[i] * 1000 : d.sunrise[i] * 1000 - 6 * 3600e3;
        if (ms >= day && ms < day + 86400e3) return ms < d.sunrise[i] * 1000 || ms >= d.sunset[i] * 1000;
      }
      return null;
    }

    _emit() {
      for (const fn of this.listeners) {
        try {
          fn(this);
        } catch (e) {
          console.error(e);
        }
      }
    }
  }

  LE.WeatherService = WeatherService;

  /** Relative humidity (%) from the temperature and the dew point (°C), by the Magnus formula. */
  const humidityFrom = (t, td) => Math.min(100, (100 * Math.exp((17.625 * td) / (243.04 + td))) / Math.exp((17.625 * t) / (243.04 + t)));

  /**
   * What an airport near by actually saw, laid over the forecast: its visibility, temperature, humidity and any mist,
   * fog, haze, smoke or dust. Forecast models miss these: on 2026-11-18 at 09:00 Dhaka airport reported mist and
   * 1 km, the forecast 7.1 km and "overcast" (all of it thin high cloud). Only a report under 100 minutes old and from
   * within 60 km counts. Rain and snow stay with the forecast, except where a close airport saw none fall in the last
   * hour: then it is dry. On 2026-11-22 at 14:30 WeatherAPI said "Patchy rain nearby" for Uttara and the scene rained;
   * Dhaka airport, 2.3 km away, saw haze and nothing falling. The cloud is what a close airport's sky groups say
   * (LE.skyFromMetar), the forecast's elsewhere: that evening WeatherAPI gave 74 % cloud, Open-Meteo 6 %, Google
   * "Clear", and the airport FEW015 SCT100.
   */
  const CLOSE_KM = 15; // a shower that misses an airport this close most likely misses here too, and its sky is ours
  const FRESH_MINUTES = 60; // older than that, rain may have begun since
  // Its "nothing falls" counts for one report's time only: an airport reports every half hour, so rain that began since
  // is not in it. On 2026-12-13 Dhaka airport said FG at 13:30 and RA at 14:00; it poured in Uttara from about 13:40, and
  // Open-Meteo had 1.03 mm for 13:45, but the 13:30 report kept the scene dry until 14:09.
  const DRY_MINUTES = 35;
  const REAL_RAIN_MM = 0.5; // in a quarter of an hour: real rain, five times the trace that drew rain on 2026-11-22
  // how hard rain falls, by its weather code: drizzle and light rain, moderate, heavy (snow and storms are not ranked)
  const RAIN_RANK = { 51: 0, 53: 0, 55: 0, 56: 0, 57: 0, 61: 0, 66: 0, 80: 0, 63: 1, 81: 1, 65: 2, 67: 2, 82: 2 };
  const FALLING = ['DZ', 'RA', 'SN', 'SG', 'IC', 'PL', 'GR', 'GS', 'UP']; // METAR's drizzle, rain, snow, ice, hail, unknown
  /** Whether a report's trend (its TEMPO and BECMG groups, e.g. "TEMPO RA") says rain, snow or a storm is on the way. */
  const trendFalls = (trend) =>
    String(trend || '')
      .toUpperCase()
      .split(/\s+/)
      .some((g) => {
        g = g.replace(/^[-+]/, '');
        if (!g || g.startsWith('VC') || /^(TEMPO|BECMG|FM\d*|TL\d*|AT\d*|NSW)$/.test(g)) return false;
        const d = /^(MI|BC|PR|DR|BL|SH|TS|FZ)/.exec(g);
        if (d && d[1] === 'TS') return true;
        if (d && (d[1] === 'BL' || d[1] === 'DR')) return false;
        if (d) g = g.slice(2);
        for (let i = 0; i + 1 < g.length; i += 2) if (FALLING.includes(g.slice(i, i + 2))) return true;
        return false;
      });
  LE.withObservation = function (rec, obs, nowMs = Date.now()) {
    if (!rec || !obs) return rec;
    const age = nowMs - obs.t;
    if (!(age > -15 * 60e3 && age < 100 * 60e3) || !(obs.km <= 60)) return rec;
    const out = Object.assign({}, rec);
    const num = (v) => typeof v === 'number' && isFinite(v); // a report may lack any of them (null)
    // a report says 9999 m (or "10+" miles) for anything clearer, so a larger forecast value stands
    if (num(obs.vis) && obs.vis > 0) out.visibility = obs.vis >= 9999 ? Math.max(rec.visibility ?? 10000, 10000) : obs.vis;
    if (num(obs.temp)) out.temp = obs.temp;
    if (num(obs.temp) && num(obs.dewp)) out.humidity = Math.round(humidityFrom(obs.temp, obs.dewp));
    // METAR weather groups: intensity (- +), VC (near by, not here), a descriptor (MI shallow, BC patches, PR partial,
    // FZ freezing ...), then two-letter phenomena
    const seen = new Set();
    let thin = false;
    let thunder = false;
    for (let g of String(obs.wx || '').toUpperCase().split(/\s+/)) {
      g = g.replace(/^[-+]/, '');
      if (!g || g.startsWith('VC')) continue;
      const d = /^(MI|BC|PR|DR|BL|SH|TS|FZ)/.exec(g);
      if (d && d[1] === 'TS') thunder = true; // a storm over the airport, rain or not
      if (d) g = g.slice(2);
      for (let i = 0; i + 1 < g.length; i += 2) {
        const p = g.slice(i, i + 2);
        seen.add(p);
        if (p === 'FG' && d && /MI|BC|PR/.test(d[1])) thin = true;
      }
    }
    // nothing falling at a close airport just now: no rain or snow here, whatever the forecast or WeatherAPI said.
    // Unless the report is from the half hour before, says rain is on the way (TEMPO RA), or real rain was measured or
    // modelled after it was taken: then the rain may well have begun since.
    const wasFalling = (rec.code ?? 0) >= 50 || rec.precip > 0 || rec.rain > 0 || rec.snowfall > 0;
    const close = obs.km <= CLOSE_KM && age < FRESH_MINUTES * 60e3;
    const recAt = rec.wapi && num(rec.wapi.t) ? rec.wapi.t : rec.time; // when the rain under it was said
    const rainSince = num(recAt) && recAt > obs.t && Math.max(rec.precip || 0, rec.rain || 0, rec.snowfall || 0) >= REAL_RAIN_MM;
    const dryNow = age < DRY_MINUTES * 60e3 && !trendFalls(obs.trend) && !rainSince;
    if (wasFalling && close && dryNow && !thunder && !FALLING.some((p) => seen.has(p))) {
      for (const k of ['precip', 'rain', 'snowfall']) if (out[k]) out[k] = 0;
      if ((rec.code ?? 0) >= 50) {
        out.code = codeFromCloud(rec.cloud);
        delete out.wapiText; // its words said rain
      }
    }
    // Rain, snow or a storm at a close airport just now is what falls here, as heavy as it says, whatever the forecast
    // or WeatherAPI guessed. (Before 3.1.2 its report could only stop rain a forecast had, never start one it missed.)
    let fell = close ? LE.codeFromMetar(obs.wx) : null;
    // Rain eases and stops between reports too. On 2026-12-13 the 14:30 report still said RA while it drizzled in Uttara,
    // as Open-Meteo had it for 14:15 on (0.15 mm): rain said after the report that is lighter than its rain is what falls
    // now, and nothing said falling for 20 minutes after it ends its rain. A storm, and snow, stay as it says.
    if (fell && fell.code < 95 && num(recAt) && recAt > obs.t) {
      const rc = rec.code ?? 0;
      if (rc < 50 && Math.max(rec.precip || 0, rec.rain || 0, rec.snowfall || 0) < WAPI_TRACE_MM) {
        if (age >= 20 * 60e3) fell = null;
      } else if (RAIN_RANK[rc] !== undefined && RAIN_RANK[fell.code] !== undefined && RAIN_RANK[rc] < RAIN_RANK[fell.code]) {
        fell = null; // the lighter rain under it stands
      }
    }
    if (fell) {
      out.code = fell.code;
      const cap = [1, 4, Infinity][fell.strength];
      for (const k of ['precip', 'rain', 'snowfall']) if (num(out[k]) && out[k] > cap) out[k] = cap;
      delete out.wapiText;
    }
    // a squall: the wind rises by at least 30 km/h for a minute or more
    if (close && seen.has('SQ')) out.gusts = Math.max(out.gusts ?? 0, (out.windSpeed ?? 0) + 30, 55);
    // the cloud the close airport sees, in place of the forecast's or WeatherAPI's guess
    const sky = close ? LE.skyFromMetar(obs.sky, out) : null;
    if (sky) {
      out.cloudLow = sky.low;
      out.cloudMid = sky.mid;
      out.cloudHigh = sky.high;
      out.cloud = sky.cloud;
      if ((out.code ?? 0) <= 3) out.code = codeFromCloud(out.cloud);
      delete out.wapiText; // its words were about its own cloud
    }
    // its words for the sky give way to what the airport saw, whenever it saw something in the air or WeatherAPI did
    if (seen.size || rec.obscured || rec.code === 45 || rec.code === 48) delete out.wapiText;
    if (seen.has('FG') && !thin) {
      out.obscured = 'fog';
      if ((out.code ?? 0) <= 3) out.code = 45;
    } else {
      // What it saw stands over what a forecast or WeatherAPI guessed: no fog there, no fog here
      if (rec.code === 45 || rec.code === 48) out.code = codeFromCloud(out.cloud);
      if (seen.has('FG') || seen.has('BR')) out.obscured = 'mist';
      else if (seen.has('FU') || seen.has('VA')) out.obscured = 'smoke'; // volcanic ash hangs as smoke does
      else if (seen.has('HZ')) out.obscured = 'haze';
      else if (['DU', 'SA', 'DS', 'SS', 'PO'].some((p) => seen.has(p))) out.obscured = 'dust'; // and dust or sand storms, dust whirls
      else delete out.obscured;
    }
    out.obs = { id: String(obs.id || '').slice(0, 8), t: obs.t };
    if (sky) out.obs.sky = String(obs.sky).slice(0, 60);
    return out;
  };

  /**
   * What falls in a METAR's weather groups as a weather code (WMO, as Open-Meteo's), with its strength (0 light, 1
   * moderate, 2 heavy), or null when nothing falls there. "-SHRA" 80, "+RA" 65, "FZDZ" 56, "TSRA" 95, "TSGR" 96, "SN"
   * 73, "RASN" (sleet) as snow, as WeatherAPI's sleet. Near by (VC), recent (RE), blowing or drifting snow (BL, DR) do
   * not fall here. With several groups, the most severe.
   */
  LE.codeFromMetar = function (wx) {
    let best = null;
    for (const raw of String(wx || '').toUpperCase().split(/\s+/)) {
      let g = raw;
      if (!g || g.startsWith('VC') || g.startsWith('RE')) continue;
      const k = g[0] === '-' ? 0 : g[0] === '+' ? 2 : 1;
      g = g.replace(/^[-+]/, '');
      const d = /^(MI|BC|PR|DR|BL|SH|TS|FZ)/.exec(g);
      if (d && (d[1] === 'BL' || d[1] === 'DR')) continue;
      if (d) g = g.slice(2);
      const p = [];
      for (let i = 0; i + 1 < g.length; i += 2) p.push(g.slice(i, i + 2));
      const hail = p.includes('GR') || p.includes('GS');
      const main = p.find((x) => FALLING.includes(x)) || null;
      let code = null;
      if (d && d[1] === 'TS') code = hail ? (k === 2 ? 99 : 96) : 95;
      else if (!main) continue;
      else if (d && d[1] === 'FZ' && main === 'DZ') code = k === 0 ? 56 : 57;
      else if (d && d[1] === 'FZ' && main === 'RA') code = k === 0 ? 66 : 67;
      else if (main === 'SN' || main === 'PL' || main === 'IC' || (main === 'RA' && p.includes('SN'))) {
        code = d && d[1] === 'SH' ? (k === 2 ? 86 : 85) : [71, 73, 75][k];
      } else if (main === 'SG') code = 77;
      else if (main === 'DZ') code = [51, 53, 55][k];
      else if (main === 'GR' || main === 'GS' || (d && d[1] === 'SH')) code = [80, 81, 82][k];
      else code = [61, 63, 65][k]; // RA, and UP (unknown precipitation) as rain
      if (!best || code > best.code) best = { code, strength: k };
    }
    return best;
  };

  /**
   * The low, middle and high cloud (%) and the total from a METAR's sky groups ("FEW015 SCT100", "BKN008CB", "SKC" ...),
   * laid over `rec`'s: null when they say nothing about the cloud (none given, or the sky hidden by fog, VV, which the
   * fog stays with). Each layer counts as a share of the sky: FEW 1-2 eighths, SCT 3-4, BKN 5-7, OVC all of it. It is low
   * under 6,500 ft, high above 20,000 ft and middle between. A METAR's amounts count everything at and below a layer, so a
   * height's own cloud is what it adds to the sky over what is below it. Low and middle cloud come from the report, none
   * where it lists none; high cloud only when it lists a layer that high (cirrus is missed at night, and an automatic
   * station sees only up to about 12,000 ft), the forecast's otherwise. SKC: no cloud at all. CLR and NCD: none up to the
   * middle. NSC and CAVOK: no low cloud; the middle and high cloud as the forecast says.
   */
  const SKY_SHARE = { FEW: 0.19, SCT: 0.44, BKN: 0.75, OVC: 1 };
  LE.skyFromMetar = function (sky, rec = {}) {
    const groups = String(sky || '').toUpperCase().split(/\s+/).filter(Boolean);
    if (!groups.length || groups.some((g) => /^VV/.test(g))) return null;
    const num = (v) => typeof v === 'number' && isFinite(v);
    const pct = (v) => (num(v) ? Math.min(Math.max(v, 0), 100) / 100 : null);
    let low = 0;
    let mid = 0;
    let high = pct(rec.cloudHigh);
    if (groups.includes('SKC')) high = 0;
    else if (groups.some((g) => g === 'NSC' || g === 'CAVOK')) {
      mid = pct(rec.cloudMid) ?? 0;
    } else if (!groups.some((g) => g === 'CLR' || g === 'NCD')) {
      const layers = [];
      for (const g of groups) {
        const m = /^(FEW|SCT|BKN|OVC)(\d{3})/.exec(g);
        if (m) layers.push({ share: SKY_SHARE[m[1]], ft: Number(m[2]) * 100 });
      }
      if (!layers.length) return null;
      layers.sort((a, b) => a.ft - b.ft);
      // the sky covered at and below the top of each height (low, middle, high), from the ground up
      const upTo = [0, 0, 0];
      const any = [false, false, false];
      for (const l of layers) {
        const k = l.ft < 6500 ? 0 : l.ft <= 20000 ? 1 : 2;
        any[k] = true;
        for (let j = k; j < 3; j++) upTo[j] = Math.max(upTo[j], l.share);
      }
      const own = (k) => {
        const below = k ? upTo[k - 1] : 0;
        return below >= 0.999 ? 0 : Math.max(0, 1 - (1 - upTo[k]) / (1 - below));
      };
      low = own(0);
      mid = own(1);
      if (any[2]) high = own(2);
    }
    const cloud = 100 * (1 - (1 - low) * (1 - mid) * (1 - (high ?? 0)));
    const r = (v) => Math.round(v * 10) / 10;
    return { low: r(low * 100), mid: r(mid * 100), high: high == null ? null : r(high * 100), cloud: r(cloud) };
  };

  /** The weather code for a sky with this much cloud (%) and nothing falling. */
  const codeFromCloud = (c) => (c == null ? 2 : c >= 88 ? 3 : c >= 50 ? 2 : c >= 15 ? 1 : 0);

  /**
   * WeatherAPI.com's condition codes as the weather codes (WMO, as Open-Meteo's) the scene uses, or what they hide
   * the view with. Its "possible" and "nearby" codes (1063-1087) mean nothing is falling here: the sky as its cloud
   * says. Sleet falls as wet snow.
   */
  const WAPI_CODES = {
    1000: 0, 1003: 2, 1006: 3, 1009: 3, 1030: 'mist', 1036: 'haze', 1135: 45, 1147: 48,
    1063: null, 1066: null, 1069: null, 1072: null, 1087: null,
    1114: 73, 1117: 75, 1150: 51, 1153: 51, 1168: 56, 1171: 57,
    1180: 61, 1183: 61, 1186: 63, 1189: 63, 1192: 65, 1195: 65, 1198: 66, 1201: 67,
    1204: 71, 1207: 73, 1210: 71, 1213: 71, 1216: 73, 1219: 73, 1222: 75, 1225: 75,
    1237: 77, 1240: 80, 1243: 81, 1246: 82, 1249: 85, 1252: 86, 1255: 85, 1258: 86, 1261: 77, 1264: 77,
    1273: 95, 1276: 95, 1279: 95, 1282: 95,
  };
  LE.WAPI_CODES = WAPI_CODES;
  const WAPI_TRACE_MM = 0.1;

  /**
   * WeatherAPI.com's weather at the ground, laid over the forecast: temperature, humidity, wind, rain, visibility,
   * what the sky is doing and how much cloud. Only while under an hour old. Its total cloud rescales the forecast's
   * low, middle and high cloud in their own proportions, so the clouds keep their heights and move with the real
   * winds up there, which WeatherAPI does not give. With no forecast at all it stands alone.
   */
  LE.withWeatherApi = function (rec, w, nowMs = Date.now()) {
    if (!w) return rec;
    const age = nowMs - w.t;
    if (!(age > -15 * 60e3 && age < 60 * 60e3)) return rec;
    const num = (v) => typeof v === 'number' && isFinite(v);
    const out = Object.assign(rec ? {} : { source: 'live', ageMs: Math.max(0, age) }, rec);
    if (num(w.temp)) out.temp = w.temp;
    if (num(w.hum)) out.humidity = w.hum;
    else if (num(w.temp) && num(w.dewp)) out.humidity = Math.round(humidityFrom(w.temp, w.dewp));
    if (num(w.wind)) out.windSpeed = w.wind;
    if (num(w.dir)) out.windDir = w.dir;
    if (num(w.gust)) out.gusts = Math.max(w.gust, out.windSpeed ?? 0);
    const m = WAPI_CODES[w.code];
    // under 0.1 mm is a trace, less than a rain gauge measures: rain only when its own words say rain falls here
    // (2026-11-22, Uttara: "Patchy rain nearby" with 0.08 mm, a dry hazy afternoon, drew rain)
    const trace = num(w.precip) && w.precip < WAPI_TRACE_MM && !(typeof m === 'number' && m >= 50);
    if (num(w.precip)) out.precip = out.rain = trace ? 0 : w.precip;
    // it gives 10 km for anything clearer, so a larger forecast value stands
    if (num(w.vis) && w.vis > 0) out.visibility = w.vis >= 10000 ? Math.max(rec?.visibility ?? 10000, 10000) : w.vis;
    if (num(w.cloud)) {
      const c = Math.min(Math.max(w.cloud, 0), 100);
      const total = rec?.cloud;
      if (rec && num(total) && total >= 5 && num(rec.cloudLow) && num(rec.cloudMid)) {
        const k = c / total;
        out.cloudLow = Math.min(100, rec.cloudLow * k);
        out.cloudMid = Math.min(100, rec.cloudMid * k);
        if (num(rec.cloudHigh)) out.cloudHigh = Math.min(100, rec.cloudHigh * k);
      } else {
        // no layers to share it out by: the total alone
        out.cloudLow = out.cloudMid = null;
      }
      out.cloud = c;
    }
    // the air: fine particles make the smog that lies in the valleys (environment.js)
    if (num(w.pm25) && w.pm25 >= 0) out.pm25 = w.pm25;
    if (num(w.pm10) && w.pm10 >= 0) out.pm10 = w.pm10;
    if (num(w.aqi) && w.aqi >= 1 && w.aqi <= 6) out.aqi = Math.round(w.aqi);
    // and its own words for the sky, which say more than a weather code ("Smoky haze", "Patchy rain nearby")
    if (typeof w.text === 'string' && w.text.trim()) out.wapiText = w.text.trim().slice(0, 40);
    delete out.obscured;
    if (typeof m === 'number') out.code = m;
    else {
      // mist, haze, or "rain possible": the sky as its cloud says, light rain if more than a trace falls all the same
      out.code = num(w.precip) && !trace && w.precip > 0 ? 61 : codeFromCloud(out.cloud);
      if (typeof m === 'string') out.obscured = m;
      if (m === undefined && rec && rec.code != null) out.code = rec.code; // a code it added since: the forecast's
    }
    out.wapi = { t: w.t };
    return out;
  };

  /**
   * The chance (0 to 1) that it rains, and that fog or mist hides the view, at the place itself right now: each source's
   * own word for it, weighed by how far it can be trusted there and then. The airport saw it, so it counts most, but
   * less the farther it is from the place and the older its report: rain changes in minutes and from street to street
   * (its weight halves in about 17 minutes and 7 km), fog over hours and towns (2 hours, 17 km). Open-Meteo is a model
   * for the place's own coordinates, as sure as its rain is heavy, with its hour's chance of rain beside it; WeatherAPI
   * is the same, its own "possible" and "nearby" a coin toss at most. A model's word said before the airport's report
   * counts for less. Rain where the chance is half or more; fog, then mist, the same.
   * Returns { rain, fog, mist, n } with mist the chance of fog or mist, n the sources heard, or null with none.
   */
  const ODDS = {
    obsRain: { km: 10, min: 25 },
    obsFog: { km: 25, min: 120 },
    model: 0.5, // Open-Meteo's weight when fresh; WeatherAPI's 0.6
    modelMin: 60,
    wapi: 0.6,
    wapiMin: 45,
    older: 0.3, // a model's word from before the airport's report
  };
  const FOG_CODES = [45, 48];
  LE.weatherOdds = function (base, w, obs, nowMs = Date.now()) {
    const num = (v) => typeof v === 'number' && isFinite(v);
    const src = []; // { w, rain, fog, mist }: mist is fog or mist
    const obsOk = obs && num(obs.t) && num(obs.km) && obs.km <= 60 && nowMs - obs.t > -15 * 60e3 && nowMs - obs.t < 100 * 60e3;
    const obsAge = obsOk ? Math.max(0, nowMs - obs.t) : 0;
    if (obsOk) {
      const wx = String(obs.wx || '').toUpperCase();
      const groups = wx.split(/\s+/).filter(Boolean);
      const fell = LE.codeFromMetar(wx);
      const near = groups.some((g) => /^VC(SH|TS)/.test(g));
      const rain = fell ? 0.95 : near ? 0.4 : trendFalls(obs.trend) ? 0.35 : 0.04;
      const fogHere = groups.some((g) => /^(FZ)?FG$/.test(g.replace(/^[-+]/, '')));
      const thinFog = groups.some((g) => /^(MI|BC|PR)FG$/.test(g));
      const mistHere = thinFog || groups.some((g) => g.replace(/^[-+]/, '') === 'BR');
      const fog = fogHere ? 0.95 : thinFog ? 0.15 : num(obs.vis) && obs.vis < 1000 ? 0.5 : 0.03;
      const mist = fogHere || mistHere ? 0.95 : num(obs.vis) && obs.vis < 5000 && !groups.length ? 0.4 : 0.05;
      const k = (s) => Math.exp(-obs.km / s.km) * Math.exp(-obsAge / (s.min * 60e3));
      src.push({ wRain: k(ODDS.obsRain), wFog: k(ODDS.obsFog), rain, fog, mist });
    }
    if (base) {
      const t = num(base.time) ? base.time : null;
      const fresh = t === null ? 1 : Math.exp(-Math.max(0, nowMs - t) / (ODDS.modelMin * 60e3));
      const before = obsOk && !(t !== null && t >= obs.t) ? ODDS.older : 1; // a slot of the report's own time is as new
      const wt = ODDS.model * fresh * before * (base.source === 'forecast' ? 0.6 : 1);
      const mm = Math.max(base.precip || 0, base.rain || 0, base.snowfall || 0);
      const c = base.code ?? 0;
      let rain = c >= 50 ? 0.6 + 0.35 * Math.min(1, mm) : mm >= 0.1 ? 0.45 : 0.06;
      if (num(base.rainChance)) rain = 0.75 * rain + 0.25 * Math.min(Math.max(base.rainChance, 0), 100) / 100;
      const vis = num(base.visibility) ? base.visibility : 20000;
      const fog = FOG_CODES.includes(c) ? 0.6 : vis < 1000 ? 0.55 : 0.05;
      const mist = Math.max(fog, vis < 3000 && (base.humidity ?? 0) >= 95 ? 0.5 : 0.1);
      src.push({ wRain: wt, wFog: wt * 0.8, rain, fog, mist });
    }
    if (w && num(w.t) && nowMs - w.t > -15 * 60e3 && nowMs - w.t < 60 * 60e3) {
      const before = obsOk && !(w.t >= obs.t) ? 0.5 : 1;
      const wt = ODDS.wapi * Math.exp(-Math.max(0, nowMs - w.t) / (ODDS.wapiMin * 60e3)) * before;
      const m = LE.WAPI_CODES[w.code];
      const mm = num(w.precip) ? w.precip : 0;
      let rain = typeof m === 'number' && m >= 50 && !FOG_CODES.includes(m) ? 0.85 + 0.1 * Math.min(1, mm) : m === null ? (mm >= 0.1 ? 0.5 : 0.25) : mm >= 0.1 ? 0.5 : 0.05;
      const vis = num(w.vis) ? w.vis : 10000;
      const fog = FOG_CODES.includes(m) ? 0.75 : vis < 1000 ? 0.6 : 0.05;
      const mist = Math.max(fog, m === 'mist' ? 0.75 : vis < 3000 ? 0.4 : 0.1);
      src.push({ wRain: wt, wFog: wt, rain, fog, mist });
    }
    if (!src.length) return null;
    const pool = (wk, k) => {
      let s = 0;
      let n = 0;
      for (const x of src) {
        s += x[wk] * x[k];
        n += x[wk];
      }
      return n > 0 ? s / n : 0;
    };
    const r2 = (v) => Math.round(v * 100) / 100;
    return { rain: r2(pool('wRain', 'rain')), fog: r2(pool('wFog', 'fog')), mist: r2(pool('wFog', 'mist')), n: src.length };
  };

  /**
   * The weather as the sources together most likely have it (LE.weatherOdds), where the airport and WeatherAPI laid
   * over the forecast (rec) leave it otherwise: rain begins or stops, fog or mist comes or goes. As real weather does,
   * it changes by degrees: rain begins at a 55 % chance and only ends below 45 % (was: what it was last time, so a
   * chance near a half does not switch it on and off), falls lighter the less sure the sources are of it, and the chance
   * itself moves minute by minute as reports age. With one source alone there is nothing to weigh, and rec stays.
   * Always: rec.odds, for the panel. was: { rain, fog, mist } as last decided, or undefined.
   */
  const ODDS_ON = 0.55;
  const ODDS_OFF = 0.45;
  const LIGHTER = { 53: 51, 55: 53, 57: 56, 63: 61, 65: 63, 67: 66, 73: 71, 75: 73, 81: 80, 82: 81, 86: 85 };
  const isRain = (c) => (c ?? 0) >= 50 && !FOG_CODES.includes(c);
  /** What is on screen, as the next weighing starts from it. */
  const shownWas = (r) => ({ rain: isRain(r.code), fog: r.obscured === 'fog' || FOG_CODES.includes(r.code), mist: r.obscured === 'mist' });
  LE.withOdds = function (rec, base, w, obs, nowMs = Date.now(), was) {
    if (!rec) return rec;
    const o = LE.weatherOdds(base, w, obs, nowMs);
    // With one source or none there is nothing to weigh, and rec stays; "was" still follows it, or a decision from
    // hours before chose the start or stop line the next time two sources were heard
    if (!o) return Object.assign({}, rec, { oddsWas: shownWas(rec) });
    const out = Object.assign({}, rec, { odds: { rain: o.rain, fog: o.fog, mist: o.mist } });
    if (o.n < 2) {
      out.oddsWas = shownWas(out);
      return out;
    }
    const on = (p, before) => p >= (before ? ODDS_OFF : ODDS_ON);
    const raining = isRain(out.code);
    const rainNow = on(o.rain, was ? was.rain : raining);
    if (rainNow && !raining) {
      // rain the merge left out: as the most trusted source that has it says
      const fell = obs ? LE.codeFromMetar(obs.wx) : null;
      const wm = w ? LE.WAPI_CODES[w.code] : undefined;
      out.code = base && isRain(base.code) ? base.code : typeof wm === 'number' && isRain(wm) ? wm : fell ? fell.code : 61;
      const mm = Math.max((base && (base.precip || base.rain)) || 0, (w && w.precip) || 0);
      out.precip = out.rain = mm > 0 ? mm : 0.3;
      delete out.wapiText;
    } else if (!rainNow && raining && out.code < 95) {
      for (const k of ['precip', 'rain', 'snowfall']) if (out[k]) out[k] = 0;
      out.code = codeFromCloud(out.cloud);
      delete out.wapiText;
    }
    if (rainNow && isRain(out.code) && out.code < 95) {
      // as sure as the sources are, as hard it falls: just over the line a third of it, all of it from 70 %
      const k = Math.min(1, Math.max(0.3, (o.rain - ODDS_OFF) / 0.25));
      if (k < 0.5 && LIGHTER[out.code]) out.code = LIGHTER[out.code];
      for (const key of ['precip', 'rain', 'snowfall']) if (out[key] > 0) out[key] = Math.round(out[key] * k * 100) / 100;
    }
    const foggy = out.obscured === 'fog' || FOG_CODES.includes(out.code);
    const fogNow = on(o.fog, was ? was.fog : foggy);
    const mistNow = !fogNow && on(o.mist, was ? was.mist : out.obscured === 'mist');
    if (fogNow && !foggy) {
      out.obscured = 'fog';
      if ((out.code ?? 0) <= 3) out.code = 45;
      delete out.wapiText;
    } else if (!fogNow && foggy) {
      if (FOG_CODES.includes(out.code)) out.code = codeFromCloud(out.cloud);
      if (mistNow) out.obscured = 'mist';
      else delete out.obscured;
      delete out.wapiText;
    } else if (!foggy && mistNow && !out.obscured) {
      out.obscured = 'mist';
      delete out.wapiText;
    } else if (!foggy && !mistNow && out.obscured === 'mist') {
      delete out.obscured;
    }
    out.oddsWas = shownWas(out);
    return out;
  };

  /** The chance shown on the panel: the rain's when it rains or might, else the fog's or mist's when they are about. */
  LE.oddsText = function (rec) {
    const o = rec && rec.odds;
    if (!o) return '';
    const pc = (v) => Math.round(v * 100) + ' %';
    const raining = (rec.code ?? 0) >= 50 && !FOG_CODES.includes(rec.code);
    if (raining || o.rain >= 0.2) return 'rain ' + pc(o.rain);
    if (rec.obscured === 'fog' || FOG_CODES.includes(rec.code)) return 'fog ' + pc(o.fog);
    if (rec.obscured === 'mist' || o.mist >= 0.2) return 'mist ' + pc(o.mist);
    return '';
  };

  /** The words for the weather now: the airport's mist or haze when it saw some, and thin high cloud as such. */
  LE.weatherLabel = function (rec) {
    if (!rec) return 'Unknown';
    if (rec.wapiText) return rec.wapiText;
    const c = rec.code;
    const ob = { mist: 'Mist', haze: 'Haze', smoke: 'Smoke', dust: 'Dust' }[rec.obscured];
    if (ob && (c == null || c <= 3)) return ob;
    if (c === 3 && rec.cloudLow != null && rec.cloudMid != null) {
      const deck = 1 - (1 - Math.min(Math.max(rec.cloudLow, 0), 100) / 100) * (1 - Math.min(Math.max(rec.cloudMid, 0), 100) / 100);
      if (deck < 0.2) return 'High cloud';
    }
    return LE.weatherText(c);
  };

  /** How the air is, from the US EPA index WeatherAPI.com gives with its weather, or ''. */
  LE.airText = function (rec) {
    const i = rec && rec.aqi;
    return i >= 1 && i <= 6 ? 'air ' + ['good', 'moderate', 'poor', 'unhealthy', 'very unhealthy', 'hazardous'][i - 1] : '';
  };

  LE.weatherText = function (code) {
    const map = {
      0: 'Clear sky',
      1: 'Mainly clear',
      2: 'Partly cloudy',
      3: 'Overcast',
      45: 'Fog',
      48: 'Freezing fog',
      51: 'Light drizzle',
      53: 'Drizzle',
      55: 'Dense drizzle',
      56: 'Freezing drizzle',
      57: 'Freezing drizzle',
      61: 'Light rain',
      63: 'Rain',
      65: 'Heavy rain',
      66: 'Freezing rain',
      67: 'Freezing rain',
      71: 'Light snow',
      73: 'Snow',
      75: 'Heavy snow',
      77: 'Snow grains',
      80: 'Rain showers',
      81: 'Rain showers',
      82: 'Violent showers',
      85: 'Snow showers',
      86: 'Heavy snow showers',
      95: 'Thunderstorm',
      96: 'Thunderstorm, hail',
      99: 'Thunderstorm, hail',
    };
    return map[code] || 'Unknown';
  };
})();
