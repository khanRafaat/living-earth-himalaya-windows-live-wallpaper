/*
 * Running without Lively: host/LivingEarthHost.exe writes host/state.js when the wallpaper should change
 * pace, or when a setting changes in its window. A script tag is the one thing a file:// page can re-read
 * from disk without a server or an open port.
 *
 *   live   full animation (the empty desktop is in front)
 *   rest   the scene every 2 s, fading smoothly between its pictures with the birds flying (the desktop is in front
 *          while the PC is busy, or has just been signed in to). With area: [x0, x1], only that part of the width (0 to
 *          1) is drawn again and the rest keeps its picture. From 2.3.0 to 2.6.0 the app asked for that on a free second
 *          screen while you worked on the other; it no longer does, but the page still understands it
 *   hold   an app is in front: no frames, on any screen, except one new picture of the scene a minute, drawn a band
 *          at a time and shown at once, with the birds, the tree and the traffic where they were, so the light keeps up
 *   still  no frames at all (locked, asleep, or paused from the tray)
 *
 * The second argument carries settings: { quality, road, traffic, air, birds, leaves, tree, rock, mist, banners, demo, smoke, fires, lights, stars, planes,
 * rainbow, flags, animals, panel, corner, panelSize, place: { lat, lon, name }, obs, wapi }. obs is the nearest
 * airport's last report (METAR), which the app reads every 10 minutes when its "Airport weather" setting is on: { id,
 * name, km, t, temp, dewp, vis, wx }. wapi is WeatherAPI.com's weather now, which the app reads every 15 minutes with the
 * user's own key when that is the weather source chosen: { t, code, text, cloud, vis, temp, dewp, hum, wind, dir, gust,
 * precip }. They apply at once. Turning the road or the rock on or off shapes the mountains again, which takes a few minutes.
 *
 * Does nothing unless the page was opened with ?host=1, so Lively and browser testing are unaffected.
 */
(function () {
  'use strict';
  if (new URLSearchParams(window.location.search).get('host') !== '1') return;

  const POLL_MS = 250; // an app coming to the front stops the frames within a moment: the file is a few hundred bytes
  const ARRANGE_POLL_MS = 40;
  const SLOW_FRAME_MS = 2000;
  const HOLD_MS = 60000; // held still while you work: a new picture this often
  const SETTLE_MS = 6000; // run at full speed first, or the first picture would hold a half-formed sky
  const QUALITY = ['auto', 'eco', 'balanced', 'high', 'ultra']; // the order livelyPropertyListener expects
  const CORNER = ['right-bottom', 'right-top', 'left-bottom', 'left-top']; // the same
  const PANEL_SIZE = ['small', 'medium', 'large']; // the same
  const TRAFFIC = ['light', 'normal', 'busy']; // the same
  const GLIDERS = ['large', 'real']; // the same: the paragliders larger than life, or real size

  let wanted = 'live';
  let applied = 'live';
  let wantedArea = null; // rest only: [x0, x1]
  let appliedArea = '';
  let readyAt = 0;
  let options = null;
  let placeKey = '';

  window.leHostState = function (state, opts) {
    wanted = state;
    options = opts || null;
    const a = opts && opts.area;
    const ok = state === 'rest' && Array.isArray(a) && a.length === 2 && a.every((v) => typeof v === 'number' && v >= 0 && v <= 1) && a[1] > a[0];
    wantedArea = ok ? [a[0], a[1]] : null;
  };

  function applyOptions() {
    if (!options) return;
    // where the screens are, first: the rest is laid out by them (services/screens.js)
    if (window.leSetScreens) window.leSetScreens(options.screens || null);
    const p = options.place;
    if (p && window.leSetLocation) {
      const key = `${p.lat},${p.lon},${p.name}`;
      if (key !== placeKey) {
        placeKey = key;
        window.leSetLocation(p);
      }
    }
    if (window.leSetObservation) window.leSetObservation(options.obs || null);
    if (window.leSetWeatherApi) window.leSetWeatherApi(options.wapi || null);
    // the sky picture: which (id, and the script holding it) and how it shows; none when the app sends none
    if (window.leSetSky) window.leSetSky(options.sky || { id: '' });
    if (window.leSetClock) window.leSetClock(options.clock || null);
    if (window.leSetDash && options.dash) window.leSetDash(options.dash);
    // moving the clock and the panel: the app's pointer (widgets.js)
    if (window.leArrange) window.leArrange(options.arrange || null);
    if (!window.LE || !window.livelyPropertyListener) return;
    const c = LE.config;
    const q = options.quality;
    const i = QUALITY.indexOf(q);
    if (i >= 0 && c.render.quality !== q) window.livelyPropertyListener('quality', i);
    // Only on a change: the road starts the mountains over. Each switch: what it is now, and Lively's name for it.
    const switches = {
      road: [c.road, 'road'],
      birds: [c.birds, 'birds'],
      leaves: [c.leaves, 'leaves'],
      tree: [c.render.tree, 'tree'],
      rock: [c.render.rock, 'rock'],
      mist: [c.mist, 'mist'],
      banners: [c.banners, 'banners'],
      demo: [c.demo, 'demo'],
      smoke: [c.smoke, 'smoke'],
      fires: [c.fires, 'fires'],
      lights: [c.lights, 'lights'],
      stars: [c.shootingStars, 'stars'],
      planes: [c.planes, 'planes'],
      flags: [c.flags, 'flags'],
      animals: [c.animals, 'animals'],
      paragliders: [c.paragliders, 'paragliders'],
      rainbow: [c.rainbow, 'rainbow'],
      panel: [c.ui.showPanel, 'showPanel'],
    };
    for (const name in switches) {
      const on = options[name];
      const [now, lively] = switches[name];
      if (typeof on === 'boolean' && (now !== false) !== on) window.livelyPropertyListener(lively, on);
    }
    const corner = CORNER.indexOf(options.corner);
    if (corner >= 0 && c.ui.panelPosition !== options.corner) window.livelyPropertyListener('panelPosition', corner);
    const traffic = TRAFFIC.indexOf(options.traffic);
    if (traffic >= 0 && (c.traffic || 'normal') !== options.traffic) window.livelyPropertyListener('traffic', traffic);
    const air = TRAFFIC.indexOf(options.air);
    if (air >= 0 && (c.air || 'normal') !== options.air) window.livelyPropertyListener('airTraffic', air);
    const gliders = GLIDERS.indexOf(options.gliders);
    if (gliders >= 0 && (c.gliderSize || 'large') !== options.gliders) window.livelyPropertyListener('paragliderSize', gliders);
    const size = PANEL_SIZE.indexOf(options.panelSize);
    if (size >= 0 && c.ui.panelSize !== options.panelSize) window.livelyPropertyListener('panelSize', size);
  }

  function apply() {
    applyOptions();
    if (!window.__leReady) return;
    const now = performance.now();
    if (!readyAt) readyAt = now;
    const areaKey = wantedArea ? wantedArea.join(',') : '';
    if (now - readyAt < SETTLE_MS || (wanted === applied && areaKey === appliedArea)) return;
    applied = wanted;
    appliedArea = areaKey;
    if (window.leSetArea) window.leSetArea(wantedArea);
    window.leSetSlowFrames(applied === 'rest' ? SLOW_FRAME_MS : 0);
    if (window.leSetHold) window.leSetHold(applied === 'hold' ? HOLD_MS : 0);
    window.lePace = applied; // the clock in the sky goes to once a minute with no frames at all
    window.livelyWallpaperPlaybackChanged({ IsPaused: applied === 'still' || applied === 'hold' });
  }

  let polling = false;
  function poll() {
    if (polling) return; // one read of the file at a time
    polling = true;
    const s = document.createElement('script');
    s.src = `host/state.js?${Date.now()}`;
    s.onload = s.onerror = () => {
      polling = false;
      s.remove();
      apply();
    };
    document.head.appendChild(s);
  }

  setInterval(poll, POLL_MS);
  // while the app hands over its pointer (arranging), often enough that what is dragged keeps up with it
  setInterval(() => {
    if (options && options.arrange && options.arrange.on) poll();
  }, ARRANGE_POLL_MS);
})();
