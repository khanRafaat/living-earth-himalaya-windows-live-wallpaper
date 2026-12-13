/*
 * The test panel (?debug=1): a slider for everything the wallpaper can do, so any scenario can be seen at once
 * instead of waiting for the hour or the weather. It tells the page what the clock, the weather service, Lively and
 * the Windows app would tell it, so what it shows is what those would show. Nothing is saved: a reload starts over.
 * Nothing here runs without ?debug=1.
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});

  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dayOfYear = (d) => Math.floor((d - new Date(d.getFullYear(), 0, 0)) / 864e5);
  const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const compass = (deg) => COMPASS[Math.round(((deg % 360) + 360) / 45) % 8];
  const ON_OFF = [['Off', 0], ['On', 1]];

  /**
   * Where the clock in the sky or the billboard goes, by screen and spot (3.0.1), as the app's "Where" list
   * (LivingEarthHost.cs ClockPlaces): each screen's top and middle, left, middle and right; flush with the screen's
   * edges at the sides. From the page's screens (LE.Screens) and the clock's box as it is drawn.
   */
  const Where = {
    SPOTS: [['Top left', 0.03, 0.06], ['Top middle', 0.5, 0.06], ['Top right', 0.97, 0.06], ['Middle left', 0.03, 0.42], ['Middle', 0.5, 0.42], ['Middle right', 0.97, 0.42]],
    /** Its place for spot k on screen s ({ left, top, width, height }, CSS px), its box [w, h]: { x, y } of the page W x H. */
    place(s, box, k, W, H) {
      const [, fx, fy] = Where.SPOTS[k];
      return { x: +((s.left + fx * Math.max(0, s.width - box[0])) / W).toFixed(4), y: +((s.top + fy * Math.max(0, s.height - box[1])) / H).toFixed(4) };
    },
    /** The names, as the app's: "Left screen, top left", or only the spot with one screen. */
    names(n) {
      const name = (i) => (n <= 1 ? '' : n === 2 ? (i ? 'Right screen, ' : 'Left screen, ') : `Screen ${i + 1}, `);
      const out = [];
      for (let i = 0; i < n; i++) for (const [spot] of Where.SPOTS) out.push(name(i) + (n > 1 ? spot.toLowerCase() : spot));
      return out;
    },
    /** The clock's row: its stops, each screen's spots after "Where you put it". */
    rows(now) {
      const screens = () => (LE.Screens ? LE.Screens.now() : [{ left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }]).slice().sort((a, b) => a.left - b.left || a.top - b.top);
      const box = () => {
        const w = window.__leWidgets;
        const r = w && w.p && w.p.clockRect ? w.p.clockRect() : null;
        return r ? [r.width, r.height] : [now().size * 3.6, now().size * 1.75];
      };
      const at = (i) => {
        const s = screens()[Math.floor(i / 6)];
        return s ? Where.place(s, box(), i % 6, window.innerWidth, window.innerHeight) : null;
      };
      const n = screens().length;
      return {
        label: 'Where',
        stops: [['Where you put it', -1], ...Where.names(n).map((t, i) => [t, i])],
        get: () => {
          const c = now();
          for (let i = 0; i < n * 6; i++) {
            const p = at(i);
            if (p && Math.abs(p.x - c.x) < 0.004 && Math.abs(p.y - c.y) < 0.004) return i;
          }
          return -1;
        },
        set: (i) => {
          const p = i >= 0 ? at(i) : null;
          if (p && window.leSetClock) window.leSetClock(Object.assign(now(), p));
        },
        tip: 'A screen and a spot on it, as in the app. The neon billboard stands on the land under it',
      };
    },
  };
  const SLOW_FRAME_MS = 2000; // what the Windows app asks for while you work (src/services/host.js)

  // [from this many mm/h, weather code]. A code's own minimum is what its amount gives anyway, so the rain never jumps
  const RAIN = [[6.65, 65], [4.2, 63], [2.45, 61], [2.1, 55], [1.4, 53], [0, 51]];
  const SNOW = [[6.65, 75], [4.2, 73], [0, 71]];
  const DECIDE_THE_WEATHER = ['cloud', 'precip', 'temp', 'visibility', 'thunder'];
  const UPPER_WINDS = ['wind850', 'dir850', 'wind700', 'dir700', 'wind300', 'dir300'];

  /** The weather the sliders describe: base (a preset or the real weather) with the values in f on top. */
  LE.testWeather = function (base, f) {
    const r = { ...base, ...f };
    if (f.cloud != null) {
      delete r.cloudLow; // layers would decide the cover instead of this number
      delete r.cloudMid;
    }
    if (f.windSpeed != null || f.windDir != null) for (const k of UPPER_WINDS) delete r[k]; // the clouds follow this wind too
    if (!DECIDE_THE_WEATHER.some((k) => f[k] != null)) return r;
    r.exactCloud = true;
    if (f.visibility != null) r.exactFog = true; // the fog that visibility gives, whatever the hour (environment.js mistLift)
    const precip = r.precip ?? 0;
    const cloud = r.cloud ?? 30;
    if (f.thunder != null ? f.thunder : base.code >= 95) r.code = 95;
    else if (precip > 0.05) r.code = ((r.temp ?? 20) < 0.5 ? SNOW : RAIN).find(([from]) => precip >= from)[1];
    else if ((r.visibility ?? 20000) <= 400) r.code = 45;
    else r.code = cloud < 12 ? 0 : cloud < 35 ? 1 : cloud < 62 ? 2 : 3;
    return r;
  };

  /** Sets the clock from these overrides. Whatever isn't changing carries on from the time now showing. */
  LE.testClock = function (cfg, clock, change) {
    const o = cfg.overrides;
    const shown = clock.now();
    const real = new Date();
    Object.assign(o, change);
    if (!o.time && !o.date && !(o.timelapse > 0)) return clock.configure({});
    clock.configure({
      time: 'time' in change ? change.time || hhmm(real) : hhmm(shown),
      date: 'date' in change ? change.date || ymd(real) : ymd(shown),
      timelapse: o.timelapse,
    });
  };

  LE.DebugPanel = class {
    /** api: { cfg, env, life, overlay, renderer(), governor(), realWeather(), setWeather(rec, atOnce), poke(), resize() } */
    constructor(api) {
      this.api = api;
      const named = api.cfg.overrides.weather;
      this.preset = named && LE.weatherPresets[named] ? named : 'real';
      this.fields = {};
      this.weatherChange = 0;
      this.naturalChange = api.cfg.atmosphere.transitionSeconds;
      this.pace = 'live';
      this.realPlace = null;
      this.rows = [];
      this.notes = [];
      this._build();
      this._refresh();
      setInterval(() => this._refresh(), 1000);
      window.addEventListener('pointerup', () => this.rows.forEach((r) => (r.held = false)));
      window.addEventListener('pointercancel', () => this.rows.forEach((r) => (r.held = false)));
    }

    // ---------------------------------------------------------------- weather
    _base() {
      return LE.weatherPresets[this.preset] || this.api.realWeather() || LE.weatherPresets.partly;
    }
    _record() {
      return LE.testWeather(this._base(), this.fields);
    }
    _pushWeather() {
      const custom = Object.keys(this.fields).length > 0;
      const named = !!LE.weatherPresets[this.preset];
      this.api.cfg.overrides.weather = named && !custom ? this.preset : null;
      const rec = this.preset === 'none' ? null : named || custom ? this._record() : undefined;
      this.api.setWeather(rec, this.weatherChange === 0);
    }
    _field(key, value) {
      if (this.preset === 'none') this.preset = 'real';
      if (value == null) delete this.fields[key];
      else this.fields[key] = value;
      this._pushWeather();
    }
    _weatherRow(key, label, opts) {
      return {
        label,
        get: () => this._record()[key] ?? opts.none,
        set: (v) => this._field(key, v),
        changed: () => key in this.fields,
        reset: () => this._field(key, null),
        ...opts,
      };
    }

    // ---------------------------------------------------------------- things
    _clock(change) {
      LE.testClock(this.api.cfg, LE.clock, change);
    }
    _place(key, value) {
      const env = this.api.env;
      if (!this.realPlace) this.realPlace = { ...env.loc };
      env.setLocation({ ...env.loc, [key]: value });
    }
    _pace(pace) {
      this.pace = pace;
      window.leSetSlowFrames(pace === 'rest' ? SLOW_FRAME_MS : 0);
      window.livelyWallpaperPlaybackChanged({ IsPaused: pace === 'still' });
    }
    _setting(obj, key, label, opts) {
      return { label, get: () => obj[key], set: (v) => (obj[key] = v), ...opts };
    }
    /** A picture file from this computer for the sky (src/services/skypicture.js). */
    _chooseSkyPicture() {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/png,image/jpeg,image/webp,image/bmp,image/gif';
      input.addEventListener('change', () => {
        const f = input.files && input.files[0];
        if (f && LE.skyPicture) LE.skyPicture.fromFile(f).then(() => this._changed(), (e) => console.warn('sky picture:', e.message));
      });
      input.click();
    }

    /**
     * Your colour, from the browser's colour picker, through what the app's goes through: for the neon billboard's glow
     * (which then shows the billboard), or for the clock in the sky. One colour, kept for both, as in the app.
     */
    _chooseColour(neon) {
      const C = LE.SkyClock;
      const now = () => C.sanitize(this.api.cfg.clock);
      const input = document.createElement('input');
      input.type = 'color';
      input.value = now().custom;
      input.addEventListener('input', () => {
        const o = neon ? { style: 'billboard', neon: 'custom', custom: input.value } : { color: 'custom', custom: input.value };
        if (window.leSetClock) window.leSetClock(Object.assign(now(), o));
        this._changed();
      });
      input.click();
    }

    /** The sky picture's settings as rows: each change goes through what the app's would (leSetSky). */
    _skyRows() {
      const P = LE.SkyPic;
      const cfg = this.api.cfg;
      const now = () => P.sanitize(cfg.sky);
      const row = (key, label, opts) => ({
        label,
        get: () => now()[key],
        set: (v) => LE.skyPicture && LE.skyPicture.set(Object.assign(now(), { [key]: v })),
        ...opts,
      });
      const pct = (v) => `${Math.round(v * 100)} %`;
      const signed = (v) => (v > 0 ? '+' : '') + Math.round(v * 100);
      return [
        row('on', 'Show it', { stops: [['Off', false], ['On', true]], tip: 'Show the picture in the sky, or keep it for later' }),
        row('opacity', 'Opacity', { min: 0, max: 1, step: 0.05, format: pct, tip: 'How much of the picture, and how much of the sky' }),
        row('light', 'Light', { stops: [["The sky's", 'sky'], ['As it is', 'own']], tip: "In the sky's light (dim at night, golden at sunset), or in its own colours at any hour" }),
        row('blend', 'Blend', { stops: [['Normal', 'normal'], ['Glow', 'glow'], ['Tint', 'tint']], tip: 'In place of the sky, added to its light (space, aurora), or only its colours' }),
        row('show', 'Show', { stops: [['Always', 'always'], ['By day', 'day'], ['By night', 'night']] }),
        row('fit', 'Fit', { stops: [['Fill the sky', 'fill'], ['All of it', 'fit'], ['Stretch', 'stretch']] }),
        row('spread', 'Across', { stops: [['All screens', 'span'], ['Each screen', 'each']], tip: 'One picture across the screens, or the same on each' }),
        row('zoom', 'Zoom', { min: 0.5, max: 4, step: 0.05, format: (v) => `${v.toFixed(2)}×` }),
        row('x', 'Left, right', { min: -1, max: 1, step: 0.02, format: signed }),
        row('y', 'Down, up', { min: -1, max: 1, step: 0.02, format: signed }),
        row('flip', 'Mirror', { stops: [['Off', false], ['On', true]] }),
        row('bright', 'Brightness', { min: -1, max: 1, step: 0.05, format: signed }),
        row('contrast', 'Contrast', { min: 0.5, max: 2, step: 0.05, format: pct }),
        row('sat', 'Colour', { min: 0, max: 2, step: 0.05, format: pct, tip: 'Saturation: 0 is black and white' }),
        row('warm', 'Warmth', { min: -1, max: 1, step: 0.05, format: signed }),
        row('soft', 'Softness', { min: 0, max: 1, step: 0.05, format: pct, tip: 'Blurs it, as a far sky would be' }),
        row('fade', 'Fade near the mountains', { min: 0, max: 1, step: 0.05, format: pct, tip: 'How far up from the mountains it fades in, so the haze there stays' }),
      ];
    }

    /** The clock in the sky's settings as rows (skyclock.js), through what the app's go through (leSetClock). */
    _clockRows() {
      const C = LE.SkyClock;
      const cfg = this.api.cfg;
      const now = () => C.sanitize(cfg.clock);
      const row = (key, label, opts) => ({
        label,
        get: () => now()[key],
        set: (v) => window.leSetClock && window.leSetClock(Object.assign(now(), { [key]: v })),
        ...opts,
      });
      const yes = [['Off', false], ['On', true]];
      const pct = (v) => `${Math.round(v * 100)} %`;
      // where it goes (3.0.1, as the app's list, ClockPlaces): a screen and a spot on it, from its box as drawn
      const where = Where.rows(now);
      return [
        row('on', 'Show it', { stops: yes }),
        row('style', 'Style', { stops: [['In the sky', 'sky'], ['Neon billboard', 'billboard']], tip: 'The neon billboard stands on the land where you put it' }),
        row('neon', 'Billboard glow', { stops: [['Magenta', 'magenta'], ['Cyan', 'cyan'], ['Lime', 'lime'], ['Amber', 'amber'], ['Red', 'red'], ['Ice', 'ice'], ['Your colour', 'custom']], tip: 'Your colour: choose it with the button below' }),
        row('turn', 'Billboard turned', { min: -45, max: 45, step: 1, format: (v) => `${v}°` }),
        row('h24', 'Hours', { stops: [['12 hour', false], ['24 hour', true]] }),
        row('seconds', 'Seconds', { stops: yes }),
        row('date', 'Date', { stops: yes }),
        row('size', 'Size', { min: 40, max: 260, step: 2, format: (v) => `${v} px` }),
        row('weight', 'Weight', { stops: [['Thin', 'thin'], ['Light', 'light'], ['Regular', 'regular'], ['Bold', 'bold']] }),
        row('color', 'Colour', { stops: [['Follows the light', 'light'], ['White', 'white'], ['Warm', 'warm'], ['Your colour', 'custom']], tip: 'Follows the light: golden at sunset, a cool glow at night. Your colour: the button below' }),
        row('opacity', 'Opacity', { min: 0.15, max: 1, step: 0.05, format: pct }),
        row('behind', 'Behind the mountains', { stops: yes, tip: 'The peaks stand in front of it' }),
        where,
        row('x', 'Left, right', { min: 0, max: 1, step: 0.005, format: pct }),
        row('y', 'Up, down', { min: 0, max: 1, step: 0.005, format: pct }),
      ];
    }

    _graphicsReset() {
      const gl = this.api.renderer().gl;
      const ext = gl.getExtension('WEBGL_lose_context');
      if (!ext) return;
      ext.loseContext();
      setTimeout(() => ext.restoreContext(), 1000);
    }

    _sections() {
      const { cfg, env, life, overlay, renderer, governor, resize } = this.api;
      const r = cfg.render;
      const a = cfg.atmosphere;
      const ui = cfg.ui;
      const o = cfg.overrides;
      const refreshPanel = (fn) => (v) => {
        fn(v);
        overlay.apply();
      };
      return [
        {
          title: 'Time and sky',
          open: true,
          note: () => {
            const s = env.state.astro;
            return s && s.sunAltDeg !== undefined
              ? `Sun ${s.sunAltDeg.toFixed(0)}° ${compass(s.sunAzDeg)}, moon ${s.moonAltDeg.toFixed(0)}° ${Math.round(s.moonFraction * 100)}% lit (${s.moonPhaseName}), ${s.phase ? s.phase.label : ''}`
              : '';
          },
          rows: [
            {
              label: 'Time of day',
              min: 0,
              max: 1435,
              step: 5,
              get: () => {
                const d = LE.clock.now();
                return d.getHours() * 60 + d.getMinutes();
              },
              set: (v) => this._clock({ time: `${pad(Math.floor(v / 60))}:${pad(v % 60)}` }),
              format: (v) => `${pad(Math.floor(v / 60))}:${pad(v % 60)}`,
              changed: () => !!o.time,
              reset: () => this._clock({ time: null }),
              tip: 'Sunrise, day, sunset, twilight, stars, moon, village lights',
            },
            {
              label: 'Day of the year',
              min: 1,
              max: 365,
              step: 1,
              get: () => dayOfYear(LE.clock.now()),
              set: (v) => this._clock({ date: ymd(new Date(LE.clock.now().getFullYear(), 0, v)) }),
              format: (v) => new Date(2026, 0, v).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
              changed: () => !!o.date,
              reset: () => this._clock({ date: null }),
              tip: 'Season, tree and ground colour, snow line, moon phase, geese, meteor showers',
            },
            {
              label: 'Time-lapse',
              stops: [['Off', 0], ['×60', 60], ['×240', 240], ['×720', 720], ['×1800', 1800], ['×3600', 3600]],
              get: () => o.timelapse,
              set: (v) => this._clock({ timelapse: v }),
              changed: () => o.timelapse > 0,
              reset: () => this._clock({ timelapse: 0 }),
              tip: '×720 is a whole day in 2 minutes',
            },
            {
              label: 'Latitude',
              min: -70,
              max: 70,
              step: 1,
              get: () => env.loc.lat,
              set: (v) => this._place('lat', v),
              format: (v) => `${Math.abs(v).toFixed(1)}° ${v >= 0 ? 'N' : 'S'}`,
              changed: () => !!this.realPlace,
              reset: () => {
                env.setLocation(this.realPlace);
                this.realPlace = null;
              },
              tip: 'Where the sun and moon rise and how high they go',
            },
            {
              label: 'Longitude',
              min: -180,
              max: 180,
              step: 1,
              get: () => env.loc.lon,
              set: (v) => this._place('lon', v),
              format: (v) => `${Math.abs(v).toFixed(1)}° ${v >= 0 ? 'E' : 'W'}`,
              changed: () => !!this.realPlace,
              reset: () => {
                env.setLocation(this.realPlace);
                this.realPlace = null;
              },
              tip: 'The clock stays on this PC, so moving east makes the sun earlier',
            },
          ],
        },
        {
          title: 'Weather',
          open: true,
          note: () => {
            const w = env.state.weather;
            return w && w.coverage !== undefined
              ? `On screen now: cloud ${Math.round(w.coverage * 100)}%, rain ${Math.round(w.rain * 100)}%, snow ${Math.round(w.snow * 100)}%, fog ${Math.round(w.fog * 100)}%, mist ${Math.round(w.mist * 100)}%`
              : '';
          },
          rows: [
            {
              label: 'Weather',
              stops: [['Real', 'real'], ['Clear', 'clear'], ['Partly cloudy', 'partly'], ['Overcast', 'overcast'], ['Rain', 'rain'], ['Heavy rain', 'heavyrain'], ['Storm', 'storm'], ['Fog', 'fog'], ['Thick fog', 'thickfog'], ['Snow', 'snow'], ['Drizzle', 'drizzle'], ['Mist', 'mist'], ['Haze', 'haze'], ['Dust', 'dust'], ['No data', 'none']],
              get: () => this.preset,
              set: (v) => {
                this.preset = v;
                this.fields = {};
                this._pushWeather();
              },
              format: (v) => {
                const stop = this.rows.find((x) => x.label === 'Weather').stops.find((s) => s[1] === v);
                return Object.keys(this.fields).length ? `${stop[0]} +` : stop[0];
              },
              changed: () => this.preset !== 'real' || Object.keys(this.fields).length > 0,
              reset: () => {
                this.preset = 'real';
                this.fields = {};
                this._pushWeather();
              },
              tip: 'Moves the sliders below. Then move any of them to change just that',
            },
            this._weatherRow('cloud', 'Cloud cover', { min: 0, max: 100, step: 1, none: 30, format: (v) => `${Math.round(v)}%` }),
            this._weatherRow('cloudHigh', 'High cloud', { min: 0, max: 100, step: 1, none: 15, format: (v) => `${Math.round(v)}%`, tip: 'Thin cirrus far above the clouds' }),
            this._weatherRow('precip', 'Rain or snow', { min: 0, max: 10, step: 0.1, none: 0, format: (v) => `${v.toFixed(1)} mm/h` }),
            this._weatherRow('temp', 'Temperature', { min: -20, max: 45, step: 1, none: 20, format: (v) => `${Math.round(v)}°C`, tip: 'Below 0.5°C rain falls as snow' }),
            this._weatherRow('humidity', 'Humidity', { min: 0, max: 100, step: 1, none: 65, format: (v) => `${Math.round(v)}%`, tip: 'Valley mist and haze' }),
            this._weatherRow('visibility', 'Visibility', {
              min: 0,
              max: 100,
              step: 1,
              none: 20000,
              toSlider: (v) => (100 * Math.log(v / 100)) / Math.log(500),
              fromSlider: (s) => 100 * Math.pow(500, s / 100),
              format: (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)} km` : `${Math.round(v / 10) * 10} m`),
              tip: 'Haze, then fog below 2.5 km, thick fog below 400 m',
            }),
            {
              label: 'Thunder',
              stops: ON_OFF,
              get: () => this.fields.thunder ?? (this._base().code >= 95 ? 1 : 0),
              set: (v) => this._field('thunder', v),
              changed: () => 'thunder' in this.fields,
              reset: () => this._field('thunder', null),
              tip: 'Storm clouds and lightning',
            },
            {
              label: 'Weather change',
              stops: [['At once', 0], ['15 s', 15], ['30 s', 30], ['90 s, as real', 90], ['5 min', 300]],
              get: () => this.weatherChange,
              set: (v) => {
                this.weatherChange = v;
                a.transitionSeconds = v || this.naturalChange;
              },
              tip: 'Natural order: clouds build first, then rain falls, then the sky clears',
            },
          ],
        },
        {
          title: 'Wind',
          open: true,
          note: () => {
            const s = env.state;
            const R = renderer();
            const lean = R && R.fg && R.fg.treeWind ? R.fg.treeWind.lean[0] : 0;
            return `The air goes this way on screen. Now ${Math.round(s.treeKmh)} km/h, top of the tree moved ${lean.toFixed(2)} m`;
          },
          arrow: true,
          rows: [
            this._weatherRow('windSpeed', 'Wind speed', { min: 0, max: 130, step: 1, none: 8, format: (v) => `${Math.round(v)} km/h`, tip: 'Tree, grass, forest, clouds, rain' }),
            {
              ...this._weatherRow('gusts', 'Gusts', { min: 0, max: 160, step: 1, format: (v) => `${Math.round(v)} km/h` }),
              get: () => {
                const w = this._record();
                return w.gusts ?? (w.windSpeed ?? 8) * 1.5;
              },
            },
            this._weatherRow('windDir', 'Wind from', { min: 0, max: 359, step: 1, none: 270, format: (v) => `${Math.round(v)}° ${compass(v)}` }),
            this._setting(a, 'treeWind', 'Wind in the trees', { min: 0, max: 3, step: 0.1, format: (v) => (v === 0 ? 'Off' : `×${v.toFixed(1)}`) }),
            this._setting(a, 'cloudSpeed', 'Cloud speed', { min: 0.5, max: 10, step: 0.5, format: (v) => `×${v.toFixed(1)}`, tip: '1 is the real speed' }),
          ],
        },
        {
          title: 'On screen',
          rows: [
            {
              label: 'Tree on the rock',
              stops: ON_OFF,
              get: () => (r.tree !== false ? 1 : 0),
              set: (v) => (r.tree = !!v), // the tree reads it every frame
            },
            {
              label: 'Rock (left hill)',
              stops: ON_OFF,
              get: () => (r.rock !== false ? 1 : 0),
              set: (v) => (r.rock = !!v),
              tip: 'The rock at the left. Off also takes the tree, the flags and the goats, and draws the land again (a few minutes)',
            },
            {
              label: 'Birds, smoke, lights',
              stops: ON_OFF,
              get: () => (cfg.life !== false ? 1 : 0),
              set: (v) => (cfg.life = !!v),
              tip: 'Also meteors and satellites',
            },
            {
              label: 'Traffic',
              stops: [['Light', 'light'], ['Normal', 'normal'], ['Busy', 'busy']],
              get: () => cfg.traffic || 'normal',
              set: (v) => (cfg.traffic = v),
              tip: 'How many vehicles use the road',
            },
            {
              label: 'Air traffic',
              stops: [['Light, 30 a day', 'light'], ['Normal, 120 a day', 'normal'], ['Busy, 300 a day', 'busy']],
              get: () => cfg.air || 'normal',
              set: (v) => (cfg.air = v),
              tip: 'How many airliners cross the sky in 24 hours',
            },
            {
              label: 'Paraglider size',
              stops: [['Larger', 'large'], ['Real size', 'real']],
              get: () => cfg.gliderSize || 'large',
              set: (v) => (cfg.gliderSize = v),
              tip: 'Larger: drawn about twice life size, easier to see. Real size: an 11 m wing, a few pixels at 2 km',
            },
            {
              label: 'Birds',
              stops: ON_OFF,
              get: () => (cfg.birds !== false ? 1 : 0),
              set: (v) => (cfg.birds = !!v),
              tip: 'Only the birds: smoke, meteors and lights stay',
            },
            ...[
              ['Shooting stars', 'shootingStars', 'Meteors and satellites. The stars stay'],
              ['Aircraft', 'planes', 'An airliner crossing high above now and then, with its contrail'],
              ['Rainbow', 'rainbow', 'A rainbow when the sun comes out on the rain, opposite the sun'],
              ['Grazing animals', 'animals', 'Goats grazing on the rock by the tree by day; they walk off at dusk'],
              ['Paragliders', 'paragliders', 'Paragliders flying from a slope in view, 10:00 to 16:30 on a fair day without strong wind'],
              ['Prayer flags', 'flags', 'A line of prayer flags from the tree to a stake on the rock, moved by the real wind. They go with the tree'],
              ['Village lights', 'lights', 'Lights in the houses at night'],
              ['Forest mist', 'mist', 'Mist rising off the forest when the air is humid or after rain'],
              ['Peak clouds', 'banners', 'Clouds streaming downwind from the high peaks, when the air is moist and the wind blows up there'],
              ['Village smoke', 'smoke', 'Smoke from the houses, and their cooking fires after dark'],
              ['Burning fields', 'fires', 'Now and then a field burning on a hill'],
            ].map(([label, key, tip]) => ({
              label,
              stops: ON_OFF,
              get: () => (cfg[key] !== false ? 1 : 0),
              set: (v) => (cfg[key] = !!v),
              tip,
            })),
            {
              label: 'Flying leaves',
              stops: ON_OFF,
              get: () => (cfg.leaves !== false ? 1 : 0),
              set: (v) => (cfg.leaves = !!v),
              tip: 'The leaves and blossom the wind carries past. The tree stays',
            },
            {
              label: 'Road and traffic',
              stops: ON_OFF,
              get: () => (cfg.road !== false ? 1 : 0),
              set: (v) => (cfg.road = !!v),
              tip: 'Changing this draws the land again, which takes a few minutes',
            },
          ],
          buttons: [
            ['Raptor', () => life.summon('raptor'), 'Birds leave in rain, snow, fog and at night'],
            ['Goats', () => life.summon('goats'), 'A few goats grazing on the rock by the tree. They walk off at dusk and in heavy rain or snow; Grazing animals off: none'],
            ['Paraglider launch', () => life.summon('paraglider'), 'A paraglider lays out its wing on the takeoff, pulls it up and runs off the slope. Where no open slope is in view: none'],
            ['Paragliders in a thermal', () => life.summon('thermal'), 'Two paragliders circling up in a thermal off the takeoff and a third leaving it; then they roam the picture, near and far, and land in the field'],
            ['Raptor on tree', () => life.summon('perch'), 'A small falcon comes in to sit on the top of the tree for a while, then flies off. Not in rain or strong wind'],
            ['Flock', () => life.summon('flock'), 'Birds leave in rain, snow, fog and at night'],
            ['Geese', () => life.summon('geese'), 'Birds leave in rain, snow, fog and at night'],
            ['Meteor', () => life.summon('meteor'), 'Shows in a dark sky'],
            ['Forest mist', () => life.summon('mist'), 'Mist rising off the forest as after rain, drifting with the wind. Stays for a few minutes'],
            ['Demo', () => (cfg.demo = !cfg.demo), 'A year in two minutes, over and over; press again to end it'],
            ['Peak clouds', () => { const R = renderer(); if (R) { R.bannerForce = 1; clearTimeout(R._bannerForceEnd); R._bannerForceEnd = setTimeout(() => (R.bannerForce = 0), 600000); } }, 'Clouds streaming from the high peaks along the wind at the clouds, whatever the weather, for ten minutes'],
            ['Village smoke', () => life.summon('smoke'), 'Smoke from houses on the hills, where houses are in view'],
            ['Burning field', () => life.summon('fire'), 'A field burning on a hill: a tall plume, glowing at its foot after dark'],
            ['Satellite', () => life.summon('satellite'), 'Shows in a dark sky'],
            ['Rainbow', () => { const R = renderer(); if (R) { R.bowForce = 1; clearTimeout(R._bowForceEnd); R._bowForceEnd = setTimeout(() => (R.bowForce = 0), 120000); } }, 'For two minutes, whatever the weather. It stands opposite the sun, so it shows only with the sun low and behind the view: late afternoon here'],
            // (by day it would show nothing: 2026-11-19, the user pressed it at 09:50, "festival night have no effect")
            ['Festival night', () => { const R = renderer(); if (R) { const s = env.state.astro; if (!s || s.sunAltDeg > -8) this._clock({ time: '20:30' }); R.festForce = life.festForce = 1; clearTimeout(R._festForceEnd); R._festForceEnd = setTimeout(() => (R.festForce = life.festForce = 0), 180000); life.summon('firework'); } }, 'For three minutes, as on the night of Tihar / Diwali: every house lit with rows of oil lamps, and fireworks over the villages. It shows after dark, so by day it first sets the clock to 20:30 (reset Time of day to go back)'],
            ['Black kite', () => life.summon('kite'), 'Circling low over a village within 1.2 km, or else over the slopes just below the viewpoint. It belongs to the birds'],
            ['Helicopter', () => life.summon('helicopter'), 'Part of the way along the valley, a few km off. It belongs to the aircraft'],
            ['Aircraft', () => life.summon('plane'), 'An airliner part of the way across the sky. Its trail is long or short at random, long more often where there is high cloud'],
            ['Bus', () => life.summon('bus'), 'Somewhere on the road in view, going either way'],
            ['Jeep', () => life.summon('jeep'), 'Somewhere on the road in view, going either way'],
            ['Motorcycle', () => life.summon('motorcycle'), 'Somewhere on the road in view, going either way'],
            ['Lorry', () => life.summon('lorry'), 'Somewhere on the road in view, going either way'],
            ['Army convoy', () => life.summon('convoy'), 'A jeep leading three to six lorries, hazard lights on. Others pass the whole column or wait behind it'],
            ['Ambulance', () => life.summon('ambulance'), 'Red and blue light on its roof. Those ahead of it pull in and slow down to let it by'],
            [
              'Lightning',
              () => {
                if (!this.rows.find((x) => x.label === 'Thunder').get()) this._field('thunder', 1);
                env._nextFlash = 0;
              },
              'Turns the thunder on if it is off',
            ],
          ],
        },
        {
          title: 'Picture and load',
          note: () => {
            const R = renderer();
            return R ? `Drawn at ${R.w}×${R.h}, ${R.gpuBusyMs.toFixed(0)} ms of GPU a frame, level ${governor().name()}` : '';
          },
          rows: [
            {
              label: 'Quality',
              stops: [['Auto', 'auto'], ['Eco', 'eco'], ['Balanced', 'balanced'], ['High', 'high'], ['Ultra', 'ultra']],
              get: () => r.quality,
              set: (v) => {
                r.quality = v;
                governor().setMode(v);
              },
            },
            this._setting(r, 'fpsCap', 'Frames a second', { min: 5, max: 60, step: 1, format: (v) => `${v} fps` }),
            this._setting(r, 'calmFps', 'When nothing is fast', { min: 5, max: 30, step: 1, format: (v) => `${v} fps`, tip: 'No birds, rain, snow or lightning on screen' }),
            {
              label: 'Smart frame rate',
              stops: ON_OFF,
              get: () => (r.smartFps ? 1 : 0),
              set: (v) => (r.smartFps = !!v),
              tip: 'Off also turns off the calm scene',
            },
            this._setting(r, 'calmSceneMs', 'Calm scene', {
              stops: [['Off', 0], ['Every 0.25 s', 250], ['Every 0.5 s', 500], ['Every 1 s', 1000], ['Every 2 s', 2000]],
              tip: 'With no rain or snow, how often the scene is drawn again. Between those it fades',
            }),
            this._setting(r, 'maxGpuShare', 'Most GPU it may use', { min: 0.1, max: 1, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
            {
              label: 'Wallpaper state',
              stops: [['Live', 'live'], ['Rest, you work', 'rest'], ['Paused', 'still']],
              get: () => this.pace,
              set: (v) => this._pace(v),
              tip: 'What the Windows app does when a window covers the desktop, or the PC is locked',
            },
            {
              label: 'Picture size',
              min: 0.4,
              max: 1,
              step: 0.05,
              release: true,
              get: () => r.renderScale,
              set: (v) => {
                r.renderScale = v;
                resize();
              },
              format: (v) => `${Math.round(v * 100)}%`,
              tip: 'Redraws the mountains, which takes a while',
            },
            this._setting(r, 'heading', 'View direction', { min: 0, max: 359, step: 1, format: (v) => `${Math.round(v)}° ${compass(v)}`, tip: 'Where the sun and moon cross the view' }),
            this._setting(r, 'seed', 'Landscape', { min: 1, max: 20, step: 1, release: true, format: (v) => `No. ${v}`, tip: 'Redraws the mountains, which takes a while' }),
            this._setting(cfg, 'debugView', 'Layer', {
              stops: [['Picture', 0], ['Colour', 1], ['Surface', 2], ['Shadow', 3], ['Occlusion', 4], ['Depth', 5], ['Clouds', 6], ['Forest', 7]],
              tip: 'One part of the picture alone',
            }),
          ],
          buttons: [['Graphics reset', () => this._graphicsReset(), 'What happens when a graphics driver restarts. The picture comes back after a while']],
        },
        {
          title: 'Clock and weather panel',
          rows: [
            { label: 'Show it', stops: ON_OFF, get: () => (ui.showPanel ? 1 : 0), set: refreshPanel((v) => (ui.showPanel = !!v)) },
            {
              label: 'Style',
              stops: [['Classic', 'classic'], ['Neon dashboard', 'neon'], ['Glass card', 'glass'], ['Minimal', 'minimal'], ['Bar', 'bar'], ['Big clock', 'clock']],
              get: () => (cfg.dash && cfg.dash.style) || 'classic',
              set: (v) => window.leSetDash && window.leSetDash({ style: v }),
              tip: 'Neon: as a TV weather screen. Glass: a frosted card. Minimal: no box. Bar: a strip along the top or bottom of a screen. Big clock: the time first',
            },
            {
              label: 'Colour',
              stops: [['By the time of day', 'auto'], ['Cyan', 'cyan'], ['Magenta', 'magenta'], ['Lime', 'lime'], ['Amber', 'amber'], ['Ice', 'ice']],
              get: () => (cfg.dash && cfg.dash.accent) || 'auto',
              set: (v) => window.leSetDash && window.leSetDash({ accent: v }),
              tip: 'The glow of the neon dashboard, the icons and lines of the other styles (not Classic)',
            },
            {
              label: 'Panel opacity',
              min: 0.3,
              max: 1,
              step: 0.02,
              format: (v) => `${Math.round(v * 100)} %`,
              get: () => LE.Dashboard.sanitize(cfg.dash).opacity,
              set: (v) => window.leSetDash && window.leSetDash({ opacity: v }),
            },
            {
              label: 'Dimmer at night',
              stops: ON_OFF,
              get: () => (LE.Dashboard.sanitize(cfg.dash).dimNight ? 1 : 0),
              set: (v) => window.leSetDash && window.leSetDash({ dimNight: !!v }),
              tip: 'Every style but Classic a little dimmer after dusk, so it does not glare in a dark room',
            },
            {
              label: 'Move them',
              stops: ON_OFF,
              get: () => (window.__leWidgets && window.__leWidgets.arranging ? 1 : 0),
              set: (v) => window.livelyPropertyListener('arrange', v),
              tip: 'Drag the clock in the sky and the weather panel where you want them',
            },
            {
              label: 'Where',
              stops: [['Right, bottom', 'right-bottom'], ['Right, top', 'right-top'], ['Left, bottom', 'left-bottom'], ['Left, top', 'left-top']],
              get: () => ui.panelPosition,
              set: refreshPanel((v) => (ui.panelPosition = v)),
            },
            {
              label: 'Size',
              stops: [['Small', 'small'], ['Medium', 'medium'], ['Large', 'large']],
              get: () => ui.panelSize || 'medium',
              set: refreshPanel((v) => (ui.panelSize = v)),
            },
            { label: 'Clock', stops: [['12 hour', 0], ['24 hour', 1]], get: () => (ui.clock24h ? 1 : 0), set: (v) => (ui.clock24h = !!v) },
            { label: 'Temperature in', stops: [['°C', 'C'], ['°F', 'F']], get: () => ui.tempUnit, set: (v) => (ui.tempUnit = v) },
          ],
        },
        {
          title: 'Clock in the sky',
          rows: this._clockRows(),
          buttons: [
            ['Clock: your colour…', () => this._chooseColour(false), 'Any colour for the clock in the sky'],
            ['Billboard: your colour…', () => this._chooseColour(true), 'Any colour for the glow of the neon billboard'],
          ],
        },
        {
          title: 'Sky picture',
          rows: this._skyRows(),
          buttons: [
            ['Choose a picture…', () => this._chooseSkyPicture(), 'A picture from this computer, in the sky behind the mountains and the clouds'],
            ['Remove', () => LE.skyPicture && LE.skyPicture.clear(), 'Only the sky'],
          ],
          note: () => {
            const i = LE.skyPicture && LE.skyPicture.info();
            return i ? `${i.name || 'From the app'}, ${i.w} × ${i.h}` : 'No picture yet. In the Windows app: Sky, clock and weather.';
          },
        },
      ];
    }

    // ---------------------------------------------------------------- slider ↔ value
    _sliderOf(row, v) {
      if (row.stops) {
        const exact = row.stops.findIndex((s) => s[1] === v);
        if (exact >= 0) return exact;
        let best = 0; // a value from the URL that isn't one of the stops
        row.stops.forEach((s, i) => {
          if (Math.abs(s[1] - v) < Math.abs(row.stops[best][1] - v)) best = i;
        });
        return best;
      }
      return row.toSlider ? row.toSlider(v) : v;
    }
    _valueOf(row, s) {
      if (row.stops) return row.stops[s][1];
      return row.fromSlider ? row.fromSlider(s) : s;
    }
    _text(row, v) {
      if (row.format) return row.format(v);
      return row.stops[this._sliderOf(row, v)][0];
    }

    // ---------------------------------------------------------------- the panel
    _build() {
      const el = (this.el = document.createElement('div'));
      el.id = 'test-panel';
      const make = (tag, cls, parent, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text) n.textContent = text;
        parent.appendChild(n);
        return n;
      };
      const head = make('div', 'tp-head', el);
      make('b', '', head, 'Test panel');
      const button = (parent, text, fn, tip) => {
        const b = make('button', '', parent, text);
        b.type = 'button';
        if (tip) b.title = tip;
        b.addEventListener('click', fn);
        return b;
      };
      this.resetAll = button(head, 'Reset all', () => this._resetAll(), 'Everything back to the real time, the real weather and your settings');
      button(head, 'Move', () => el.classList.toggle('left'), 'To the other side of the screen');
      this.hideBtn = button(head, 'Hide', () => {
        const hidden = el.classList.toggle('hidden');
        this.hideBtn.textContent = hidden ? 'Show' : 'Hide';
      });
      make('div', 'tp-note', el, 'Hold the pointer over a name to see what it changes. Nothing here is saved.');

      for (const section of this._sections()) {
        const box = make('details', '', el);
        box.open = !!section.open;
        make('summary', '', box, section.title);
        for (const row of section.rows) this._addRow(box, row, make);
        if (section.buttons) {
          const line = make('div', 'tp-buttons', box);
          for (const [text, fn, tip] of section.buttons) {
            button(line, text, () => {
              fn();
              this._changed();
            }, tip);
          }
        }
        if (section.note) {
          const note = make('div', 'tp-note', box);
          const arrow = section.arrow ? make('span', 'tp-arrow', note, '↑') : null;
          const text = make('span', '', note);
          this.notes.push({ fn: section.note, text, arrow });
        }
      }
      document.body.appendChild(el);
    }

    _addRow(box, row, make) {
      const line = make('div', 'tp-row', box);
      const name = make('label', '', line, row.label);
      if (row.tip) name.title = row.tip;
      const input = make('input', '', line);
      input.type = 'range';
      input.min = row.stops ? 0 : row.min;
      input.max = row.stops ? row.stops.length - 1 : row.max;
      input.step = row.stops ? 1 : row.step;
      input.setAttribute('aria-label', row.label);
      const value = make('span', 'tp-value', line);
      const reset = make('button', 'tp-reset', line, '↺');
      reset.type = 'button';
      reset.title = 'Back to the start';
      Object.assign(row, { input, value, resetBtn: reset, held: false });
      // Without its own, a row goes back to the value it had when the page opened
      if (!row.changed) {
        const start = row.get();
        row.changed = () => row.get() !== start;
        row.reset = () => row.set(start);
      }
      this.rows.push(row);
      input.addEventListener('pointerdown', () => (row.held = true));
      input.addEventListener('input', () => {
        const v = this._valueOf(row, +input.value);
        if (row.release) {
          value.textContent = this._text(row, v);
          return;
        }
        row.set(v);
        this._changed();
      });
      input.addEventListener('change', () => {
        if (row.release) row.set(this._valueOf(row, +input.value));
        this._settled();
      });
      reset.addEventListener('click', () => {
        row.reset();
        this._settled();
      });
    }

    /** Full rate for a moment, so a change is seen at once. */
    _changed() {
      this.api.poke();
      this._refresh();
    }
    /** The pointer has let go: clouds and exposure go straight to the new values. */
    _settled() {
      const R = this.api.renderer();
      if (R) {
        R._volWarm = 0;
        R._adaptReset = true;
      }
      this._changed();
    }
    _resetAll() {
      // First, so the weather below goes straight back
      this.weatherChange = 0;
      this.api.cfg.atmosphere.transitionSeconds = this.naturalChange;
      for (const row of this.rows) if (row.changed()) row.reset();
      this._settled();
    }

    _refresh() {
      if (this.el.classList.contains('hidden')) return;
      for (const row of this.rows) {
        const v = row.get();
        if (!row.held) {
          row.input.value = this._sliderOf(row, v);
          row.value.textContent = this._text(row, v);
        } else if (!row.release) {
          row.value.textContent = this._text(row, v);
        }
        row.resetBtn.style.visibility = row.changed() ? 'visible' : 'hidden';
      }
      for (const n of this.notes) {
        n.text.textContent = n.fn();
        if (n.arrow && this.api.env.state.treeDir) {
          const [x, z] = this.api.env.state.treeDir;
          n.arrow.style.transform = `rotate(${(Math.atan2(x, z) * 180) / Math.PI}deg)`;
        }
      }
    }
  };
  LE.DebugPanel.Where = Where; // (for the tests: the clock's places, as the app's)
})();
