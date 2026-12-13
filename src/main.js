/*
 * Living Earth Himalaya — application entry.
 * Wires services (clock, location, weather, astronomy) → environment → renderer,
 * runs a frame-capped loop, and integrates with Lively Wallpaper.
 */
(function () {
  'use strict';
  const LE = window.LE;
  const cfg = LE.config;

  const canvas = document.getElementById('scene');
  const veil = document.getElementById('veil');
  const debugEl = document.getElementById('debug');

  LE.clock.configure(cfg.overrides);
  // where the screens are, when the Windows app says (services/screens.js); state.js keeps it up to date
  if (LE.Screens) LE.Screens.set(cfg.screens);

  const env = new LE.Environment(cfg);
  const weather = new LE.WeatherService(cfg.weather);
  const overlay = new LE.Overlay(document.getElementById('panel'), cfg);
  // the clock in the sky (skyclock.js): a canvas of its own over the scene, drawn each second
  const skyClock = LE.SkyClock ? new LE.SkyClock(document.body, cfg) : null;
  window.leSetClock = (o) => skyClock && skyClock.set(o);
  // the neon weather dashboard: in place of the panel when chosen, in its corner and at its size
  const dashboard = LE.Dashboard && typeof document.createElement === 'function' ? new LE.Dashboard(document.body, cfg) : null;
  if (dashboard) overlay.onApply = () => dashboard.apply();
  function setDash(o) {
    if (!dashboard) return;
    const was = JSON.stringify(cfg.dash);
    dashboard.set(o);
    if (JSON.stringify(cfg.dash) !== was) {
      overlay.apply();
      updatePanels();
    }
  }
  // Moving the clock and the panel (widgets.js). While they are being moved the page decides where they are: the
  // settings that come in keep the places they have, until the app has heard of the new ones.
  const widgets = LE.Widgets
    ? new LE.Widgets({
        hosted: !!cfg.hosted,
        clockRect: () => (skyClock ? skyClock.rect() : null),
        panelRect: () => {
          const el = dashboard && dashboard.shown() ? dashboard.el : overlay.shown() ? overlay.root : null;
          const r = el && el.getBoundingClientRect();
          return r && r.width > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
        },
        clockPos: () => {
          const c = LE.SkyClock.sanitize(cfg.clock);
          return { x: c.x, y: c.y };
        },
        panelPos: () => (cfg.dash && typeof cfg.dash.x === 'number' ? { x: cfg.dash.x, y: cfg.dash.y } : null),
        moveClock: (p) => skyClock && skyClock.set(Object.assign({}, cfg.clock, p)),
        movePanel: (p) => setDash(p || { x: null, y: null }),
        // the sky picture: the box of its first tile on the page, the sky's bottom, and how much it overflows the sky
        pictureRect: () => {
          const info = LE.skyPicture && LE.skyPicture.info();
          const s = LE.SkyPic.sanitize(cfg.sky);
          if (!info || !s.on || !renderer || !renderer.w) return null;
          const c = canvas.getBoundingClientRect();
          if (!(c.width > 0 && c.height > 0)) return null;
          const hy = renderer.horizonY();
          const L = LE.SkyPic.layout(s, info.w, info.h, renderer.w, renderer.h, hy, renderer.screenFrame ? renderer.screenFrame.rects : null);
          return LE.Widgets.pictureBox(L, renderer.w, renderer.h, c, hy);
        },
        picturePos: () => {
          const s = LE.SkyPic.sanitize(cfg.sky);
          return { x: s.x, y: s.y, zoom: s.zoom };
        },
        movePicture: (p) => LE.skyPicture && LE.skyPicture.set(Object.assign({}, cfg.sky, p)),
      })
    : null;
  const keepPlace = (o, now) => (o && widgets && widgets.arranging ? Object.assign({}, o, now) : o);
  window.leSetClock = (o) => skyClock && skyClock.set(keepPlace(o, widgets && widgets.p.clockPos()));
  // the picture's place and zoom too, while it is being moved
  if (window.leSetSky) {
    const setSky = window.leSetSky;
    window.leSetSky = (o) => setSky(widgets && widgets.arranging && widgets.p.pictureRect() ? keepPlace(o, widgets.p.picturePos()) : o);
  }
  window.leSetDash = (o) => setDash(keepPlace(o, widgets && (widgets.p.panelPos() || { x: null, y: null })));
  window.leArrange = (a) => widgets && widgets.hostPointer(a);
  // without the app, where they were moved to is kept in the browser
  const keptLayout = !cfg.hosted && LE.Widgets ? LE.Widgets.load() : null;
  if (keptLayout) {
    if (keptLayout.clock && typeof keptLayout.clock.x === 'number') cfg.clock = Object.assign({}, cfg.clock, keptLayout.clock);
    if (keptLayout.panel && typeof keptLayout.panel.x === 'number' && dashboard) {
      dashboard.set(keptLayout.panel); // (not setDash: nothing to show yet)
      overlay.apply();
    }
  }
  window.__leWidgets = widgets; // for the test panel
  /** The forecast for the dashboard: only with real weather, not a preview of made-up weather. */
  function forecast(source) {
    if (source !== 'live' && source !== 'recent' && source !== 'forecast') return null;
    const now = Date.now();
    return { hours: weather.hoursAhead(now, 8), days: weather.days(now, 3) };
  }
  /** The panel or the dashboard, as it shows now, with the weather as it is. */
  function updatePanels(state = lastState, now = LE.clock.now()) {
    if (!state) return;
    const { rec, source } = weatherRecord();
    const info = { locationName: location.name, status: statusText(), source, lat: location.lat };
    overlay.update(now, state, rec, info);
    if (dashboard) dashboard.update(now, state, rec, info, forecast(source), !paused && (!window.lePace || window.lePace === 'live'));
  }
  const life = new LE.Life();
  const demo = new LE.Demo(); // a year in two minutes (src/services/demo.js)
  let renderer = null;
  let governor = null;
  let location = { lat: cfg.location.lat, lon: cfg.location.lon, name: cfg.location.name, source: 'default' };
  let revealed = false; // the first picture has been shown
  let sceneReady = false;

  // ---------------------------------------------------------------- weather → environment
  let windOverride = null; // the wind test's values (?windtest=1)
  let testWeather; // what the test panel asks for (?debug=1). Undefined: nothing. Null: as if there were no data
  function weatherRecord() {
    if (demo.on && demo.weather()) return { rec: demo.weather(), source: 'preview' };
    if (testWeather !== undefined) return { rec: testWeather, source: testWeather ? 'preview' : 'none' };
    const ov = cfg.overrides.weather;
    if (ov && LE.weatherPresets[ov]) {
      const rec = LE.weatherPresets[ov];
      return { rec: windOverride ? { ...rec, ...windOverride } : rec, source: 'preview' };
    }
    const cur = weather.current(Date.now());
    if (windOverride) return { rec: { ...(cur || LE.weatherPresets.partly), ...windOverride }, source: 'preview' };
    return cur ? { rec: cur, source: cur.source } : { rec: null, source: 'none' };
  }
  const windTest = cfg.windTest
    ? new LE.WindTest(
        () => {
          const cur = weather.current(Date.now());
          return cur && cur.windSpeed != null ? cur : null;
        },
        (v) => {
          windOverride = v && { windSpeed: v.speed, gusts: v.gust, windDir: v.dir };
          const { rec, source } = weatherRecord();
          env.setWeather(rec, source);
          // Straight to these values, not the slow change real weather makes
          env.w = null;
          env.treeAir = null;
        }
      )
    : null;
  function pushWeather() {
    const { rec, source } = weatherRecord();
    env.setWeather(rec, source);
    // Nothing is on screen yet, so start from this weather instead of easing into it. From here on the
    // sky moves only when the data changes.
    if (rec && !revealed) env.w = null;
    if (rec) reveal();
  }
  weather.onUpdate(pushWeather);

  // The start-up screen stays up until the current weather has arrived, so the first sky is the real one.
  function reveal(force) {
    if (revealed || !sceneReady || !(force || weatherRecord().rec)) return;
    revealed = true;
    // Over the still, the scene's own fade from black (2.5 s, while its sky forms) happens under it, so the still
    // dissolves straight into the finished scene, never through dark
    if (cfg.startStill) setTimeout(() => showVeil(false), 3000);
    else showVeil(false);
    window.__leReady = true;
    // the Windows app logs what the page puts in its title (host.log): how long the shaders took, and that it is live
    if (cfg.hosted) document.title = 'LE ready ' + cfg.version + (compiledNote ? '; ' + compiledNote : '');
  }

  function statusText() {
    if (demo.on) return 'Demo · a year in two minutes';
    const { source } = weatherRecord();
    const parts = [];
    const mode = LE.clock.modeLabel();
    if (mode) parts.push(mode);
    if (source === 'preview') {
      parts.push(`Weather preview: ${cfg.overrides.weather || 'test values'}`);
    } else if (source === 'none') {
      parts.push(weather.status === 'offline' ? 'Offline · no cached weather' : 'Waiting for weather…');
    } else {
      const mins = Math.round(weather.ageMs() / 60e3);
      const age = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
      if (source === 'forecast') parts.push(`Offline · using forecast (${age})`);
      else if (weather.status === 'offline' || weather.status === 'error') parts.push(`Offline · last update ${age}`);
      else parts.push(`Live · updated ${age}`);
      // what WeatherAPI.com and the nearest airport said, when they are laid over the forecast
      const ob = weatherRecord().rec;
      const hm = (t) => {
        const d = new Date(t);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      };
      if (ob && ob.wapi) parts.push(`WeatherAPI ${hm(ob.wapi.t)}`);
      if (ob && ob.obs && ob.obs.id) parts.push(`airport ${ob.obs.id} ${hm(ob.obs.t)}`);
    }
    parts.push(`Sky mood synced to ${location.name}`);
    return parts.join(' · ');
  }

  // ---------------------------------------------------------------- sizing
  function targetSize() {
    const dpr = window.devicePixelRatio || 1;
    const s = Math.min(1, Math.max(0.4, cfg.render.renderScale));
    const w = window.innerWidth * dpr * s;
    const h = window.innerHeight * dpr * s;
    // only what is on a screen counts: a landscape screen beside a portrait one leaves part of the page on none, and
    // nothing is drawn there (services/screens.js)
    const seen = LE.Screens ? LE.Screens.seenShare(LE.Screens.now(), window.innerWidth, window.innerHeight) : 1;
    const fit = Math.min(1, Math.sqrt(cfg.render.maxPixels / Math.max(1, w * h * Math.max(seen, 0.25))));
    return [Math.max(64, Math.round(w * fit)), Math.max(32, Math.round(h * fit))];
  }

  // ---------------------------------------------------------------- the screens
  /**
   * The scene framed on the screens as they are now (services/screens.js): as always on alike screens in a row; on a
   * landscape screen beside a portrait one, the main screen as it would look alone and the others going on from it.
   */
  function frameScreens() {
    if (!LE.Screens || !renderer) return;
    const f = LE.Screens.frame(LE.Screens.now(), window.innerWidth, window.innerHeight, cfg.render.horizonY);
    renderer.setFrame(f);
    env.headingShift = renderer.headingShift();
  }
  // Used by src/services/host.js: where the app says the screens are, in each state.js (they change when one is turned
  // upright, added or taken away): everything laid out by screen is laid out again
  window.leSetScreens = function (o) {
    if (LE.Screens && LE.Screens.set(o)) onResize();
  };
  let resizeTimer = 0;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      layoutVeil();
      if (skyClock) skyClock.set(cfg.clock, true);
      overlay.apply(); // a panel moved by hand stays on the page
      if (!renderer) return;
      frameScreens();
      const [w, h] = targetSize();
      if (w !== renderer.w || h !== renderer.h) {
        showVeil(true);
        renderer.resize(w, h);
      }
    }, 350);
  }
  window.addEventListener('resize', onResize);

  // ---------------------------------------------------------------- veil
  function showVeil(on) {
    // Started by the Windows app the veil shows a still: the one for the sun now, not the one from the start (a resize at
    // dusk showed the day's still, which was up when the app started)
    if (on && cfg.startStill && location) {
      const still = LE.astronomy.stillFor(LE.clock.now(), location.lat, location.lon);
      const url = `url("host/stills/${still}.jpg")`;
      if (veil.style.backgroundImage !== url) veil.style.backgroundImage = url;
    }
    veil.classList.toggle('hidden', !on);
  }
  // Started by the Windows app: the still for this time of day at once, with a small note at the bottom while the
  // scene is made, and then the live scene dissolves in over it
  if (cfg.startStill) {
    veil.style.backgroundImage = `url("host/stills/${cfg.startStill}.jpg")`;
    veil.classList.add('still');
    veil.querySelectorAll('.veil-title').forEach((n) => (n.textContent = 'Making the wallpaper live'));
  }
  // Lively "Span" puts one window across both monitors, so a single centred card would be cut
  // in half by the bezel. When the window is that wide, show a copy of the card on each screen. On screens not alike
  // (a landscape one beside a portrait one: services/screens.js) each copy goes in the middle of its own screen.
  function layoutVeil() {
    const L = LE.Screens ? LE.Screens.now() : [];
    const alike = !LE.Screens || LE.Screens.alike(L);
    const n = Math.min(4, L.length || 1);
    const span = n > 1 && alike;
    veil.classList.toggle('span', span);
    veil.classList.toggle('screens', n > 1 && !alike);
    veil.style.gridTemplateColumns = span ? `repeat(${n}, 1fr)` : '';
    while (veil.querySelectorAll('.veil-inner').length < n) {
      const copy = veil.querySelector('.veil-inner').cloneNode(true);
      copy.querySelectorAll('[id]').forEach((c) => c.removeAttribute('id'));
      veil.appendChild(copy);
    }
    const still = veil.classList.contains('still');
    veil.querySelectorAll('.veil-inner').forEach((card, i) => {
      const s = !alike && n > 1 ? L[i] : null;
      card.style.display = i < n ? '' : 'none';
      if (!s) {
        Object.assign(card.style, { position: '', left: '', top: '', transform: '', maxWidth: '' });
        return;
      }
      Object.assign(card.style, {
        position: 'absolute',
        left: `${Math.round(s.left + s.width / 2)}px`,
        top: `${Math.round(still ? s.bottom - s.height * 0.08 : s.top + s.height / 2)}px`,
        transform: `translate(-50%, ${still ? '-100%' : '-50%'})`,
        maxWidth: `${Math.round(s.width * 0.8)}px`,
      });
    });
  }
  layoutVeil();
  function setVeilText(text) {
    veil.querySelectorAll('.veil-sub').forEach((n) => (n.textContent = text));
  }
  // A new version: the Windows app says so (it clears the shader cache then), Lively and a browser keep the version
  // that last went live
  const LIVE_KEY = 'le3840.liveVersion';
  const firstStart = cfg.firstStart || (!cfg.hosted && LE.storage.get(LIVE_KEY, cfg.version) !== cfg.version ? 'update' : null);
  let compileFrom = 0;
  let compileTimer = 0;
  let compiledNote = '';
  /**
   * The start-up screen while the shaders compile, with a count that keeps moving. The first start of a new version,
   * or on a new PC, compiles every one of them from nothing, which can take many minutes on a slow graphics chip;
   * later starts take them from the cache in seconds.
   */
  function compileText(done, all, firstKind, waitedMs, version) {
    const n = all ? ` ${done} of ${all}` : '';
    if (firstKind === 'update') return `New version ${version} found: this first start takes longer, up to 15 min. Later starts are much quicker.${n}`;
    if (firstKind === 'fresh') return `First start: preparing it for this PC, up to 15 min. Later starts are much quicker.${n}`;
    return `Preparing the renderer…${n}` + (waitedMs > 60000 ? ', this can take a few minutes' : '');
  }
  LE.compileText = compileText; // for tests
  function showCompiling() {
    const r = renderer;
    setVeilText(compileText(r ? r.compileDone : 0, r ? r.compileTotal : 0, firstStart, Date.now() - compileFrom, cfg.version));
  }
  function onCompiled(times, ms) {
    const slow = Object.keys(times).sort((a, b) => times[b] - times[a]).slice(0, 3).map((k) => `${k} ${(times[k] / 1000).toFixed(1)}`);
    compiledNote = `compiled ${Object.keys(times).length} in ${(ms / 1000).toFixed(1)} s${firstStart ? ' (' + firstStart + ')' : ''}; slowest: ${slow.join(', ')}`;
    if (cfg.hosted) document.title = 'LE ' + compiledNote;
  }
  function onRendererStatus(status, progress) {
    const pct = Math.round(progress * 100);
    if (skyClock) skyClock.set(cfg.clock, true); // it shows once the scene is there, and goes while the land is baked again
    veil.querySelectorAll('.veil-bar i').forEach((n) => (n.style.width = `${pct}%`));
    if (status !== 'compiling' && compileTimer) {
      clearInterval(compileTimer);
      compileTimer = 0;
    }
    // A number that keeps moving tells a slow first start from a stuck one
    if (status === 'compiling') {
      if (!compileFrom) compileFrom = Date.now();
      if (!compileTimer) compileTimer = setInterval(showCompiling, 5000); // for "this can take a few minutes"
      showCompiling();
      showVeil(true);
    } else if (status === 'baking') {
      setVeilText(`Shaping the mountains… ${pct}%`);
      if (progress === 0) showVeil(true); // e.g. a new landscape variation was chosen
    }
    else if (status === 'shadow') setVeilText(`Casting the first light… ${pct}%`);
    else if (status === 'running') {
      sceneReady = true;
      if (!cfg.hosted) LE.storage.set(LIVE_KEY, cfg.version);
      if (revealed) {
        showVeil(false); // back from a resize or a graphics reset
      } else {
        setVeilText('Loading the current weather…');
        reveal();
        // Offline: don't hold the wallpaper back for ever. The panel says weather is missing.
        setTimeout(() => reveal(true), cfg.weather.startWaitMs);
      }
    }
  }
  function fatal(err) {
    console.error(err);
    veil.classList.remove('hidden');
    veil.classList.add('error');
    setVeilText((err && err.message) || String(err));
  }

  // ---------------------------------------------------------------- loop
  let paused = false;
  let pausedByLively = false;
  let pausedByVisibility = false;
  let pausedPanelTimer = 0;
  let rafId = 0;
  let slowMs = 0; // slow mode: milliseconds between scenes (0 = off)
  let restMs = 0; // what the Windows app asked for, when the PC is busy with other work
  let restArea = null; // ...and while you work on another screen, the part of the width that shows the desktop
  let holdMs = 0; // held still while you work (the Windows app's hold): a new picture this often, 0 when not held
  let holdTimer = 0;
  let holdRaf = 0;
  let slowTimer = 0;
  let fadeRaf = 0;
  let fadeTimer = 0;
  let nextFade = 0; // when slow mode may send its next frame
  const FADE_FPS = 10; // enough for a slow dissolve. Birds on screen raise it to calmFps
  let lastFrame = 0;
  let lastReal = performance.now();

  // The stall watch (3.1.0). On 2026-12-09 an autostart left Edge's GPU process stuck in a driver call: no frame came
  // again, and the wallpaper stood frozen until it was started again by hand. Every frame stamps the time here; a timer
  // (timers keep running when frames stop) puts "LE stalled" in the title when frames are due and none has come for 30 s,
  // and the app, on Windows or Linux, starts the renderer again. Frames are due while the scene moves (live, rest) and
  // while a held picture is drawn a band at a time (hold); not while it is paused, hidden, or shaping the mountains.
  const STALL_MS = 30000;
  let lastRafAt = performance.now();
  let stallSaid = false;
  function raf(cb) {
    return requestAnimationFrame((ts) => {
      lastRafAt = performance.now();
      stallSaid = false;
      cb(ts);
    });
  }
  function stallWatch() {
    const now = performance.now();
    const due = !paused || holdRaf !== 0;
    if (!due || !window.__leReady || document.hidden || !renderer || renderer.status !== 'running') {
      lastRafAt = now; // the 30 s count from when frames become due
      return;
    }
    if (stallSaid || now - lastRafAt < STALL_MS) return;
    stallSaid = true;
    document.title = 'LE stalled ' + Math.round((now - lastRafAt) / 1000) + ' s; ' + renderer.status;
  }
  let lastPanel = 0;
  // The motion's own time (state.time): real time between frames, but a late frame or a pause never makes a leap
  const sceneClock = new LE.SceneClock(performance.now());
  let lifeAt = 0; // the scene time life was last moved on to
  let fpsCount = 0;
  let fpsAt = performance.now();
  let fps = 0;
  let lifeSeeded = false;
  let lastState = null;
  let lastBusy = -1e9;
  let lastFast = -1e9;
  let targetFps = cfg.render.fpsCap;

  /**
   * Smart frame rate. Full speed while something fast is on screen (birds, rain, snow, lightning,
   * meteors, satellites, the time-lapse demo). Otherwise clouds, mist and light only drift
   * slowly, so calmFps looks the same and costs about a third less GPU. Back to calm after 3 s.
   */
  function pickFps(now) {
    const cap = cfg.render.fpsCap;
    if (!cfg.render.smartFps || !lastState || renderer.status !== 'running') return cap;
    const w = lastState.weather;
    const lifeOn = cfg.life !== false;
    const busy =
      w.rain > 0.003 || w.snow > 0.003 || w.flash > 0.01 || cfg.overrides.timelapse > 0 || demo.on ||
      (lifeOn && (life.raptors.length > 0 || !!life.flock || !!life.geese || life.meteors.length > 0 || life.sats.length > 0));
    if (busy) lastBusy = now;
    return now - lastBusy < 3000 ? cap : Math.min(cap, cfg.render.calmFps);
  }

  /**
   * The land and sky change slowly, so a new scene every half a second, faded from one to the next, looks the same
   * and takes far less of the GPU. The tree, the birds and falling rain or snow keep moving on top at the full rate.
   * Only lightning needs every frame drawn: it lights the whole scene for a moment.
   */
  function calmScene(now) {
    if (!cfg.render.smartFps || !cfg.render.calmSceneMs || !lastState || renderer.status !== 'running') return 0;
    const w = lastState.weather;
    // At the full rate while the picture fades in and just after: the sky forms in those seconds
    if (renderer._fade < 1 || w.flash > 0.01 || cfg.overrides.timelapse > 0 || demo.on) lastFast = now;
    return now - lastFast < 3000 ? 0 : cfg.render.calmSceneMs;
  }

  // Where the moon's disk may be drawn (Environment.setMoonView): the picture, and the places on it that the disk keeps
  // out from under: the info panel or the dashboard, and the clock in the sky. Looked at once a second, so a resize or
  // one of them moving or growing is followed.
  const panelEl = document.getElementById('panel');
  function updateMoonView() {
    if (!renderer || !renderer.w) return;
    const c = canvas.getBoundingClientRect();
    const keep = [];
    const add = (r) => {
      if (r && r.width > 0 && r.height > 0 && c.width > 0 && c.height > 0) {
        keep.push({ x0: (r.left - c.left) / c.width, y0: (r.top - c.top) / c.height, x1: (r.left + r.width - c.left) / c.width, y1: (r.top + r.height - c.top) / c.height });
      }
    };
    if (overlay.shown()) add(panelEl.getBoundingClientRect());
    if (dashboard) add(dashboard.rect());
    if (skyClock) add(skyClock.rect());
    env.setMoonView(renderer.viewInfo(), keep.length ? keep : null);
  }

  function stepLife(state) {
    life.update(Math.min(Math.max(state.time - lifeAt, 0), 120), state, renderer.viewInfo());
    lifeAt = state.time;
  }

  // Slow mode between scenes: a fade between two finished pictures, the birds and the tree, which costs a small
  // part of drawing the scene. Clouds drift and the tree moves smoothly while the GPU stays free for other work.
  function fadeFrame(afterScene) {
    stopFade();
    if (!slowMs || paused || !lastState || renderer.status !== 'running') return;
    // While a frame is on the GPU, look again at the next refresh: gpuBusyMs comes from when it is seen to have finished
    let wait = 0;
    if (afterScene === true || renderer.frameDone()) {
      const now = performance.now();
      // Right after a scene it can't wait: that frame has neither birds nor the tree until this one adds them
      if (afterScene === true || now >= nextFade) {
        lastState.time = sceneClock.tick(now);
        stepLife(lastState);
        if (!renderer.drawFade(Math.min((now - renderer.pictureAt) / slowMs, 1), lastState)) return;
        const w = lastState.weather;
        const moving = life.movers > 0 || renderer.foregroundMoving() || w.rain > 0.003 || w.snow > 0.003;
        let rate = moving ? (restMs ? cfg.render.calmFps : cfg.render.fpsCap) : renderer.grassMoving() ? cfg.render.calmFps : FADE_FPS;
        // While you work on the other screen every fade still covers the whole width, so they come at the dissolve's own
        // rate: at 20 a second the free screen cost about as much as the old rest that made the desktop stutter
        if (restMs && restArea) rate = Math.min(rate, FADE_FPS);
        // A slow chip gets fewer frames, and never more than its share of the GPU
        nextFade = now + Math.max(1000 / rate, renderer.gpuBusyMs / cfg.render.maxGpuShare);
      } else {
        wait = nextFade - now - 4;
      }
    }
    fadeTimer = setTimeout(() => {
      fadeRaf = raf(fadeFrame);
    }, Math.max(wait, 0));
  }
  function stopFade() {
    cancelAnimationFrame(fadeRaf);
    clearTimeout(fadeTimer);
  }

  // Start-up and context-loss work still run at full speed.
  function scheduleFrame() {
    if (slowMs && renderer && renderer.status === 'running') {
      slowTimer = setTimeout(() => {
        rafId = raf(frame);
      }, slowMs);
    } else {
      rafId = raf(frame);
    }
  }

  function frame(ts) {
    // Slow mode has few scenes to draw, so it waits for the GPU rather than missing its turn
    if (slowMs && renderer && renderer.status === 'running' && !renderer.frameDone()) {
      rafId = raf(frame);
      return;
    }
    scheduleFrame();
    if (!renderer) return;
    // The last frame is still on the GPU: add nothing to the queue, however late this one runs (see frameDone)
    if (!renderer.frameDone()) return;
    targetFps = pickFps(ts);
    if (!restMs) {
      const calm = calmScene(ts);
      if (calm !== slowMs) {
        setSlowFrames(calm);
        return;
      }
    }
    // Its last picture isn't finished: the fades draw it, so keep them going (a pause stops them)
    if (slowMs && renderer.status === 'running' && renderer.pictureBusy()) {
      fadeFrame();
      return;
    }
    const interval = 1000 / Math.max(5, targetFps);
    const baking = renderer.status !== 'running';
    // A frame that takes longer than its slot slows the frame rate, instead of taking the whole GPU
    const spaced = Math.max(interval, renderer.gpuBusyMs / cfg.render.maxGpuShare);
    if (!baking && !slowMs && ts - lastFrame < spaced - 1.5) return;
    const measured = ts - lastFrame;
    lastFrame = ts;

    const nowReal = performance.now();
    // Environment.update makes the weather jump after a gap over 30 s, so slow mode stays under that
    const dt = Math.min((nowReal - lastReal) / 1000, slowMs ? 25 : 120);
    lastReal = nowReal;
    const timeSec = sceneClock.tick(nowReal);
    // the demo, on or off as asked, once the scene is up; while it plays it says what time and weather it is
    if (renderer.status === 'running' && !!cfg.demo !== demo.on) setDemo(!!cfg.demo);
    const d = demo.on ? stepDemo(nowReal) : null;
    const now = d ? d.now : LE.clock.now();
    if (nowReal - lastPanel > 1000 || !env._moonView) updateMoonView();
    const state = env.update(now, dt, timeSec);
    if (d && d.changed) {
      // a new month begins as wet, or with as much fresh snow, as it should (straight into its weather above)
      env.wet = d.wet;
      env.freshSnow = d.snow;
    }
    lastState = state;
    if (renderer.status === 'running') {
      const view = renderer.viewInfo();
      if (!lifeSeeded) {
        lifeSeeded = true;
        life.setSmokeSources(renderer.smokeSources);
        life.setForestSources(renderer.forestSources);
        life.setRoad(renderer.road);
        life.setPastures(renderer.pastures);
        life.setGompa(renderer.gompa);
        life.setLedge(renderer.ledge);
        life.setFlyingSite(renderer.flyingSite);
        if (cfg.testMode && cfg.lifeTest) life.seedForTest(state, view);
      }
      life.enabled = cfg.life !== false;
      life.birds = cfg.birds !== false;
      life.mist = cfg.mist !== false;
      life.villageSmoke = cfg.smoke !== false;
      life.fires = cfg.fires !== false;
      life.shootingStars = cfg.shootingStars !== false;
      life.planes = cfg.planes !== false;
      life.animals = cfg.animals !== false;
      life.paragliders = cfg.paragliders !== false;
      life.gliderScale = cfg.gliderSize === 'real' ? 1 : 2; // larger than life, easier to see, or real size
      life.lights = cfg.lights !== false; // festival fireworks go with the village lights
      // the places on the tree where a bird of prey can sit: where each is now, in the scene's km, and which way is
      // out of the crown there
      life.perchAt = (i = 0) => {
        const p = renderer.fg && renderer.fg.perchEye(i);
        return p ? [p[0] / 1000, view.camY + p[1] / 1000, p[2] / 1000] : null;
      };
      life.perchCount = () => (renderer.fg ? renderer.fg.perchCount() : 0);
      life.perchOut = (i = 0) => (renderer.fg ? renderer.fg.perchOut(i) : null);
      life.traffic = demo.on ? 'busy' : cfg.traffic || 'normal'; // the demo shows a busy road, without touching the setting
      life.airTraffic = cfg.air || 'normal';
      stepLife(state);
      if (d) for (const k of d.summons) life.summon(k);
    } else {
      lifeAt = timeSec;
    }
    if (restMs) state.weather.flash = 0; // a lightning flash would stay on screen until the next frame
    renderer.setSlowMode(!!slowMs, !!restMs);
    renderer.setArea(restMs ? restArea : null);
    renderer.onStill = showStill;
    const drew = renderer.render(state, dt);

    if (drew && slowMs) fadeFrame(true);
    if (drew) {
      if (!slowMs) governor.sample(measured, interval, renderer.gpuFrameMs);
      else if (!restMs) governor.sample(interval, interval, 0); // on time: quality lowered in a storm can come back
      fpsCount++;
    }
    if (nowReal - fpsAt > 1000) {
      fps = (fpsCount * 1000) / (nowReal - fpsAt);
      fpsCount = 0;
      fpsAt = nowReal;
    }
    if (nowReal - lastPanel > 1000) {
      lastPanel = nowReal;
      updatePanels(state, now);
      if (skyClock) skyClock.setState(state);
      if (windTest) windTest.update(state, renderer.fg ? renderer.fg.treeWind.lean[0] : 0);
      if (cfg.debug) {
        debugEl.style.display = 'block';
        const a = state.astro;
        const r = weatherRecord().rec || {};
        const wind = (speed, dir) => (speed == null ? '—' : `${Math.round(speed)} km/h ${Math.round(dir ?? 0)}°`);
        const fetched = weather.data ? `${Math.round(weather.ageMs() / 60e3)} min ago` : 'not yet';
        debugEl.textContent =
          `${fps.toFixed(1)} fps (target ${targetFps}${cfg.render.smartFps ? ', smart' : ''}) · gpu ${renderer.gpuBusyMs.toFixed(0)} ms a frame · ${governor.name()} · ${renderer.w}×${renderer.h} · vol ${renderer.vw}×${renderer.vh}\n` +
          `sun ${a.sunAltDeg.toFixed(2)}° az ${a.sunAzDeg.toFixed(1)}° · moon ${a.moonAltDeg.toFixed(1)}° ${Math.round(a.moonFraction * 100)}%\n` +
          `exposure ${state.exposure.toExponential(2)} · deck cover ${state.weather.coverage.toFixed(2)} rain ${state.weather.rain.toFixed(2)} mist ${state.weather.mist.toFixed(2)} fog ${state.weather.fog.toFixed(2)} haze ${state.weather.haze.toFixed(2)}\n` +
          `weather fetched ${fetched} · wind 10 m ${wind(r.windSpeed, r.windDir)} · 850 hPa ${wind(r.wind850, r.dir850)} · 700 hPa ${wind(r.wind700, r.dir700)} · 300 hPa ${wind(r.wind300, r.dir300)}\n` +
          `life: ${life.raptors.length} raptors · flock ${life.flock ? life.flock.birds.length : 0} · geese ${life.geese ? life.geese.birds.length : 0} · smoke ${life.smoke.length}/${life.smokeSources.length} · meteors ${life.meteors.length}${life.activeShower ? ' (' + life.activeShower + ')' : ''}\n` +
          `${renderer.gpuInfo()}`;
      }
    }
  }

  // ---------------------------------------------------------------- the demo
  // A year in two minutes, over and over. While it plays, the weather changes and the land wets and whitens quickly,
  // clouds race as in a time-lapse and the road is busy; turned off, everything is as it was and the real weather and
  // time come back at once.
  const demoDip = document.getElementById('demo-dip');
  const demoCaption = document.getElementById('demo-caption');
  const demoKept = {};
  function setDemo(on) {
    if (on === demo.on) return;
    if (on) {
      demoKept.trans = cfg.atmosphere.transitionSeconds;
      demoKept.clouds = cfg.atmosphere.cloudSpeed;
      cfg.atmosphere.transitionSeconds = 4; // each month's weather forms in its few seconds
      cfg.atmosphere.cloudSpeed = 8;
      env.pace = 120;
      life.pace = 30; // smoke and mist come and go within a month
      demo.start(performance.now());
    } else {
      demo.stop();
      cfg.atmosphere.transitionSeconds = demoKept.trans;
      cfg.atmosphere.cloudSpeed = demoKept.clouds;
      env.pace = 1;
      life.pace = 1;
      env.wet = 0;
      env.freshSnow = 0;
      env.w = null; // straight back to the real weather
      pushWeather();
      demoDip.style.opacity = '0';
      demoCaption.classList.remove('on');
    }
    if (renderer) {
      renderer._adaptReset = true;
      renderer._volWarm = 0;
    }
  }
  function stepDemo(nowReal) {
    const d = demo.step(nowReal);
    if (d.changed || d.weatherChanged) env.setWeather(d.weather, 'preview');
    if (d.changed) {
      env.w = null; // this month's weather at once: the dip hides the change
      renderer._adaptReset = true;
      renderer._volWarm = 0;
      demoCaption.querySelector('.demo-month').textContent = d.caption;
      demoCaption.querySelector('.demo-line').textContent = d.line;
      demoCaption.classList.toggle('low', cfg.ui.panelPosition === 'left-top');
    }
    // the month's name shows for the first part of it
    demoCaption.classList.toggle('on', d.dip < 0.5 && d.share < 0.7);
    const dark = (d.dip * 0.94).toFixed(2);
    if (demoDip.style.opacity !== dark) demoDip.style.opacity = dark;
    return d;
  }

  // Lively and page visibility pause independently, and a resume needs both to agree: otherwise a
  // visibility change could wake a wallpaper Lively has paused. While paused nothing is scheduled
  // for the GPU; a light timer keeps the panel's clock and weather current over the frozen frame.
  function updateIfPaused() {
    if (skyClock && lastState) skyClock.setState(lastState);
    if (!lastState || !cfg.ui.showPanel || document.hidden) return;
    updatePanels();
  }
  function applyPause() {
    const p = pausedByLively || pausedByVisibility;
    if (p === paused) return;
    paused = p;
    if (p) {
      cancelAnimationFrame(rafId);
      clearTimeout(slowTimer);
      stopFade();
      pausedPanelTimer = setInterval(updateIfPaused, 5000);
      planHold();
    } else {
      stopHold();
      clearInterval(pausedPanelTimer);
      lastReal = performance.now();
      // the birds and leaves go on from where the held picture shows them; the sun and moon from where they are now
      sceneClock.resume(lastReal);
      env.refreshSky();
      if (renderer) {
        renderer.refreshSky();
        renderer.forgetFrame();
        // pictures kept from before the pause are old: the next scene is drawn whole
        renderer.forgetPictures();
      }
      lastFrame = 0;
      rafId = raf(frame);
    }
  }
  document.addEventListener('visibilitychange', () => {
    pausedByVisibility = document.hidden;
    applyPause();
  });

  // Held still while you work: no frames, but every holdMs one new picture of the scene, so the light and the weather
  // keep up with the sky. It is drawn a band at a time off the screen, each a few milliseconds on the GPU so the app in
  // front never waits, and then shown in one frame. The birds, the tree and the traffic stay where they were: the
  // scene's own time stands still, as in any pause, and goes on from there when you come back.
  function planHold() {
    clearTimeout(holdTimer);
    holdTimer = paused && holdMs ? setTimeout(holdPicture, holdMs) : 0;
  }
  function stopHold() {
    clearTimeout(holdTimer);
    cancelAnimationFrame(holdRaf);
    holdTimer = holdRaf = 0;
  }
  function holdPicture() {
    holdTimer = 0;
    if (!paused || !holdMs) return;
    if (pausedByVisibility || !renderer || renderer.status !== 'running' || !lastState || demo.on) return planHold();
    const nowReal = performance.now();
    const gap = Math.max((nowReal - lastReal) / 1000, 0); // real seconds since the last picture: about a minute
    // Environment.update makes the weather jump after a gap over 30 s: the same cap as slow mode. The clouds' shapes
    // move on by that much, but the weather itself eases towards the data by the real time gone (up to ten minutes), so
    // each 15-minute fetch is on the screen at the pace it would be with the desktop in sight
    const dt = Math.min(gap, 25);
    lastReal = nowReal;
    sceneClock.resume(nowReal);
    env.refreshSky();
    updateMoonView();
    const state = env.update(LE.clock.now(), dt, sceneClock.t, Math.min(gap, 600));
    state.weather.flash = 0; // a lightning flash would stay on screen for the minute
    lastState = state;
    // Aircraft keep real time while everything else in the scene stands still (life.js catchUpAir)
    if (lifeSeeded) life.catchUpAir(Math.min(gap, 1800), state, renderer.viewInfo());
    renderer.refreshSky();
    renderer.forgetFrame();
    if (!renderer.holdBegin(state, dt)) return planHold();
    holdRaf = raf(holdBand);
  }
  function holdBand() {
    holdRaf = 0;
    if (!paused || !holdMs) return;
    if (renderer.frameDone() && renderer.holdStep(lastState)) return planHold();
    holdRaf = raf(holdBand);
  }
  // A change to how the scene looks (the sky picture) shows at once: the pictures kept for the fades are old, and while
  // held still one new picture is drawn now instead of within the minute
  window.leRedrawSoon = function () {
    if (!renderer) return;
    renderer.forgetPictures();
    if (paused && holdMs && !holdRaf) {
      clearTimeout(holdTimer);
      holdTimer = setTimeout(holdPicture, 150);
    }
  };

  // Used by src/services/host.js: hold still with a new picture every `ms` milliseconds while paused, or 0 for none
  window.leSetHold = function (ms) {
    if (ms === holdMs) return;
    holdMs = ms;
    stopHold();
    planHold();
  };

  // Area rest draws only the free screen. WebGL keeps nothing of a frame where it was not drawn (that part would
  // come out black), so the part behind your work is shown by a still copy of it, laid over the scene: one piece to
  // the left of the free part, one to its right. The renderer asks for it right after drawing a whole frame, which
  // is the only moment the scene's own pixels can be copied; with null it is taken away.
  const stills = [0, 1].map(() => {
    const c = document.createElement('canvas');
    c.className = 'still';
    canvas.after(c);
    return c;
  });
  function showStill(area) {
    const W = canvas.width;
    const H = canvas.height;
    const parts = area ? [[0, Math.max(0, Math.floor(area[0] * W))], [Math.min(W, Math.ceil(area[1] * W)), W]] : [];
    stills.forEach((c, i) => {
      const p = parts[i];
      if (!p || p[1] - p[0] < 1) {
        c.style.display = 'none';
        return;
      }
      c.width = p[1] - p[0];
      c.height = H;
      c.getContext('2d', { alpha: false }).drawImage(canvas, p[0], 0, c.width, H, 0, 0, c.width, H);
      c.style.left = (p[0] / W) * 100 + '%';
      c.style.width = (c.width / W) * 100 + '%';
      c.style.display = 'block';
    });
  }

  // Used by src/services/host.js: draw one frame every `ms` milliseconds, or at the normal rate with 0.
  window.leSetSlowFrames = function (ms) {
    restMs = ms;
    setSlowFrames(ms);
  };
  // Used by src/services/host.js: in rest, draw the scene again only in [x0, x1] of the width (null: all of it)
  window.leSetArea = function (a) {
    restArea = a ? [a[0], a[1]] : null;
  };
  function setSlowFrames(ms) {
    if (ms === slowMs) return;
    slowMs = ms;
    stopFade();
    if (paused) return;
    cancelAnimationFrame(rafId);
    clearTimeout(slowTimer);
    rafId = raf(frame);
  }

  // ---------------------------------------------------------------- Lively integration
  // Lively calls these globals. Dropdowns send an index, sliders a number, checkboxes a bool.
  const PANEL_POS = ['right-bottom', 'right-top', 'left-bottom', 'left-top'];
  const CLOCK_STYLE = [{ style: 'sky' }, ...['magenta', 'cyan', 'lime', 'amber', 'red', 'ice'].map((neon) => ({ style: 'billboard', neon }))];
  const PANEL_SIZE = ['small', 'medium', 'large'];
  const TRAFFIC = ['light', 'normal', 'busy'];
  const FPS = [24, 30, 45, 60];
  const QUALITY = ['auto', 'eco', 'balanced', 'high', 'ultra'];
  const SCALE = [1, 0.85, 0.75, 0.67];
  const HEADING = [50, 180, 90, 270, 0];
  const WEATHER = [null, 'clear', 'partly', 'overcast', 'rain', 'heavyrain', 'storm', 'fog', 'snow', 'drizzle', 'mist', 'haze', 'dust', 'thickfog'];

  window.livelyPropertyListener = function (name, val) {
    switch (name) {
      case 'showPanel':
        cfg.ui.showPanel = !!val;
        overlay.apply();
        break;
      case 'panelPosition':
        cfg.ui.panelPosition = PANEL_POS[val] || PANEL_POS[0];
        overlay.apply();
        break;
      case 'panelSize':
        cfg.ui.panelSize = PANEL_SIZE[val] || 'medium';
        overlay.apply();
        break;
      case 'clock24h':
        cfg.ui.clock24h = !!val;
        break;
      case 'tempUnit':
        cfg.ui.tempUnit = val === 1 ? 'F' : 'C';
        break;
      case 'panelStyle': // Classic, the neon weather dashboard, or one of the four more (in LE.Dashboard.STYLES' order)
        window.leSetDash({ style: (LE.Dashboard && LE.Dashboard.STYLES[val]) || 'classic' });
        break;
      case 'dashAccent':
        window.leSetDash({ accent: (LE.Dashboard && LE.Dashboard.ACCENT_NAMES[val]) || 'auto' });
        break;
      case 'arrange': // move the clock and the weather panel by dragging them
        if (widgets) widgets.arrange(!!val);
        break;
      case 'fpsCap':
        cfg.render.fpsCap = FPS[val] || 30;
        break;
      case 'smartFps':
        cfg.render.smartFps = !!val;
        break;
      case 'quality':
        cfg.render.quality = QUALITY[val] || 'auto';
        if (governor) governor.setMode(cfg.render.quality);
        break;
      case 'renderScale':
        cfg.render.renderScale = SCALE[val] || 1;
        onResize();
        break;
      case 'viewDirection':
        cfg.render.heading = HEADING[val] ?? 50;
        break;
      case 'landscapeSeed':
        cfg.render.seed = Math.max(1, Math.round(val));
        break;
      case 'cloudSpeed':
        cfg.atmosphere.cloudSpeed = Number(val) || 1;
        break;
      case 'treeWind':
        cfg.atmosphere.treeWind = Number(val) || 0;
        break;
      case 'weatherMode':
        cfg.overrides.weather = WEATHER[val] || null;
        pushWeather();
        break;
      case 'timelapse':
        cfg.overrides.timelapse = val ? 720 : 0;
        LE.clock.configure(cfg.overrides);
        break;
      case 'demo': // the frame loop starts or ends it
        cfg.demo = !!val;
        break;
      case 'useGeolocation':
        if (cfg.location.useGeolocation !== !!val) {
          cfg.location.useGeolocation = !!val;
          resolveLocation();
        }
        break;
      case 'life':
        cfg.life = !!val;
        break;
      case 'road': // the renderer sees the change and shapes the mountains again
        cfg.road = !!val;
        break;
      case 'birds':
        cfg.birds = !!val;
        break;
      case 'airTraffic': // how many airliners a day
        cfg.air = TRAFFIC[val] || 'normal';
        break;
      case 'traffic':
        cfg.traffic = TRAFFIC[val] || 'normal';
        break;
      case 'leaves':
        cfg.leaves = !!val;
        break;
      case 'tree':
        cfg.render.tree = !!val;
        break;
      case 'rock': // the renderer sees the change and bakes the land again; the tree, flags and goats go with the rock
        cfg.render.rock = !!val;
        break;
      case 'mist':
        cfg.mist = !!val;
        break;
      case 'banners': // the renderer reads it every frame
        cfg.banners = !!val;
        break;
      case 'smoke':
        cfg.smoke = !!val;
        break;
      case 'fires':
        cfg.fires = !!val;
        break;
      case 'lights':
        cfg.lights = !!val;
        break;
      case 'stars':
        cfg.shootingStars = !!val;
        break;
      case 'planes':
        cfg.planes = !!val;
        break;
      case 'paragliders':
        cfg.paragliders = !!val;
        break;
      case 'paragliderSize': // 0: larger, easier to see; 1: real size
        cfg.gliderSize = val === 1 ? 'real' : 'large';
        break;
      case 'animals':
        cfg.animals = !!val;
        break;
      case 'flags': // the foreground reads it every frame
        cfg.flags = !!val;
        break;
      case 'rainbow':
        cfg.rainbow = !!val;
        break;
      case 'skyClock': // the clock in the sky, with its other settings as they are
        if (skyClock) skyClock.set(Object.assign({}, cfg.clock, { on: !!val }));
        break;
      case 'clockStyle': // in the sky, or a neon billboard standing on the land (and its glow)
        if (skyClock) skyClock.set(Object.assign({}, cfg.clock, CLOCK_STYLE[val] || CLOCK_STYLE[0]));
        break;
      case 'refreshWeather':
        weather.refreshNow();
        break;
      default:
        break;
    }
  };

  // Lively pauses wallpapers when apps are maximised/fullscreen (if enabled in Lively).
  window.livelyWallpaperPlaybackChanged = function (data) {
    try {
      const obj = typeof data === 'string' ? JSON.parse(data) : data;
      pausedByLively = !!(obj && (obj.IsPaused ?? obj.isPaused));
      applyPause();
    } catch (e) {
      /* ignore malformed messages */
    }
  };

  // ---------------------------------------------------------------- start
  function startRenderer() {
    renderer = new LE.Renderer(canvas, cfg);
    renderer.onStatus = onRendererStatus;
    renderer.onCompiled = onCompiled;
    renderer.onError = fatal; // shader errors surface once background compilation finishes
    renderer.init();
    renderer.life = life;
    if (LE.skyPicture) LE.skyPicture.attach(renderer); // the sky picture again, after a graphics restart too
    if (skyClock) skyClock.attach(renderer);
    lifeSeeded = false;
    governor = new LE.QualityGovernor(renderer, cfg.render.quality);
    const [w, h] = targetSize();
    renderer.resize(w, h);
    frameScreens();
    window.__le = { renderer, env, weather, cfg, governor, sceneClock };
  }

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    if (renderer) renderer.status = 'lost';
    setVeilText('Graphics device reset — recovering…');
    showVeil(true);
  });
  canvas.addEventListener('webglcontextrestored', () => {
    try {
      startRenderer();
    } catch (err) {
      fatal(err);
    }
  });

  try {
    startRenderer();
  } catch (err) {
    fatal(err);
    return;
  }

  // Weather starts immediately from cache; location (≤ 8 s) may then move it.
  let locationRequest = 0;
  function resolveLocation() {
    const id = ++locationRequest;
    return LE.location.resolve(cfg.location).then((loc) => {
      if (id !== locationRequest) return; // a newer choice replaced this one while it was loading
      const moved = LE.location.distanceKm(loc.lat, loc.lon, location.lat, location.lon) > 10;
      location = loc;
      env.setLocation(loc);
      if (moved) weather.start(loc.lat, loc.lon);
    });
  }
  // Used by src/services/host.js when the place is changed in the Windows app, or found automatically.
  // Applies at once, without reloading the wallpaper.
  window.leSetLocation = function (loc) {
    if (!loc || !isFinite(loc.lat) || !isFinite(loc.lon) || Math.abs(loc.lat) > 90 || Math.abs(loc.lon) > 180) return;
    const name = String(loc.name || 'Your area').slice(0, 60);
    const km = LE.location.distanceKm(loc.lat, loc.lon, location.lat, location.lon);
    if (km < 1 && name === location.name) return;
    locationRequest++; // a geolocation answer still on its way must not undo this choice
    cfg.location.useGeolocation = false;
    location = { lat: loc.lat, lon: loc.lon, name, source: 'host' };
    env.setLocation(location);
    if (km > 10) weather.start(location.lat, location.lon);
  };

  // Used by src/services/host.js: the nearest airport's report, which the Windows app reads for the page (a page may
  // not). It shows the mist and fog the forecast misses.
  window.leSetObservation = function (obs) {
    if (weather.setObservation(obs)) pushWeather();
  };
  // Used by src/services/host.js: WeatherAPI.com's weather now, when it is the source chosen in the Windows app, which
  // fetches it with the user's own key (the key itself never reaches the page).
  window.leSetWeatherApi = function (w) {
    if (weather.setWeatherApi(w)) pushWeather();
  };

  pushWeather();
  weather.start(location.lat, location.lon, true);
  resolveLocation();

  if (cfg.debug) {
    new LE.DebugPanel({
      cfg,
      env,
      life,
      overlay,
      renderer: () => renderer,
      governor: () => governor,
      realWeather: () => weather.current(Date.now()),
      setWeather(rec, atOnce) {
        testWeather = rec;
        const now = weatherRecord();
        env.setWeather(now.rec, now.source);
        if (atOnce) {
          env.w = null; // straight to these values, not the slow change real weather makes
          env.treeAir = null;
          env.wet = 0; // and nothing left of the last weather: wet ground dries and fresh snow melts over hours
          env.freshSnow = 0;
        }
      },
      poke() {
        lastFast = lastBusy = performance.now();
      },
      resize: onResize,
    });
  }

  rafId = raf(frame);
  if (cfg.hosted) setInterval(stallWatch, 2000);
})();
