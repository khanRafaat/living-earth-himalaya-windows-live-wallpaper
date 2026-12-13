/*
 * The neon weather dashboard (3.0.0): the weather as a TV news weather screen shows it. A dark glass panel with a
 * glowing edge, the place and the time in a header with a live dot, the weather now with today's high and low, the
 * wind with an arrow and the rest in tiles, the next eight hours as a glowing temperature line with their weather and
 * chance of rain, three days ahead, and the sun and the moon.
 *
 * It is one of the panel's styles: Classic (overlay.js), Neon, and from 3.0.1 four more drawn from the same model: Glass
 * (a soft frosted card), Minimal (no box, the words over the scene), Bar (a slim strip along the top or bottom of a
 * screen) and Clock (a big clock card with the weather under it). Kept light, as it lies over the moving scene:
 *  • no backdrop blur or blend modes, which would make the browser blend it again on every frame of the scene;
 *  • its HTML is worked out each second but only put on the page when it changes, once a minute or when the weather does;
 *  • the live dot pulses only while the scene itself is animating ('live'), never while you work in an app.
 * Its look comes from the app (leSetDash, through state.js), Lively or the address: { style, accent, opacity, dimNight }.
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});

  // x, y: where the weather panel (either style) was moved to (widgets.js), its top left as a share of the page; null in
  // its corner
  const DEFAULTS = { style: 'classic', accent: 'auto', opacity: 0.94, dimNight: true, x: null, y: null };
  // in the order of every list of them: the app's, Lively's (by number) and the test panel's
  const STYLES = ['classic', 'neon', 'glass', 'minimal', 'bar', 'clock'];
  const STYLE_NAMES = ['Classic panel', 'Neon weather dashboard', 'Glass card', 'Minimal, no box', 'Bar along an edge', 'Big clock card'];
  // the colours of its glow: neon tubes' colours, bright and a little soft
  const ACCENTS = { cyan: [59, 232, 255], magenta: [255, 79, 216], lime: [166, 255, 59], amber: [255, 178, 59], ice: [191, 227, 255] };
  const ACCENT_NAMES = ['auto', ...Object.keys(ACCENTS)];

  function sanitize(o) {
    const s = Object.assign({}, DEFAULTS);
    if (!o || typeof o !== 'object') return s;
    if (STYLES.includes(o.style)) s.style = o.style;
    if (ACCENT_NAMES.includes(o.accent)) s.accent = o.accent;
    if (typeof o.opacity === 'number' && isFinite(o.opacity)) s.opacity = Math.min(1, Math.max(0.3, o.opacity));
    if (typeof o.dimNight === 'boolean') s.dimNight = o.dimNight;
    const share = (v) => typeof v === 'number' && isFinite(v) && v >= 0 && v <= 1;
    if (share(o.x) && share(o.y)) {
      s.x = o.x;
      s.y = o.y;
    }
    return s;
  }

  /**
   * The weather panel, of either style, where it goes: in its corner (the pos-* classes), or where it was moved to, kept
   * all on the page. `base` is its own class.
   */
  function placePanel(el, base, ui, d) {
    el.style.width = ''; // (the bar's own)
    const free = d && typeof d.x === 'number' && typeof d.y === 'number';
    const size = `size-${ui.panelSize || 'medium'}`;
    // the screens, when they are not alike (a landscape one beside a portrait one): the page's corner may be on none
    const S = LE.Screens;
    const L = S ? S.now() : null;
    const odd = !!(L && L.length > 1 && !S.alike(L));
    const measure = () => (el.getBoundingClientRect ? el.getBoundingClientRect() : null);
    if (!free) {
      if (odd) {
        el.className = `${base} pos-free ${size}`;
        el.style.left = el.style.top = '0px';
        const r = measure();
        if (r && r.width > 0 && r.height > 0) {
          const at = S.corner(ui.panelPosition, r.width, r.height, L);
          el.style.left = `${Math.round(at.left)}px`;
          el.style.top = `${Math.round(at.top)}px`;
          return;
        }
      }
      el.className = `${base} pos-${ui.panelPosition} ${size}`;
      el.style.left = el.style.top = '';
      return;
    }
    el.className = `${base} pos-free ${size}`;
    const W = window.innerWidth;
    const H = window.innerHeight;
    let left = Math.round(d.x * W);
    let top = Math.round(d.y * H);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    const r = measure();
    if (!(r && r.width > 0 && r.height > 0)) return;
    if (odd) {
      // all on a screen, the one most of it is on
      const at = S.keepOn({ left, top, width: r.width, height: r.height }, L);
      left = at.left;
      top = at.top;
    } else if (left + r.width > W || top + r.height > H) {
      // grown, or the page smaller than when it was put there
      left = Math.max(0, Math.min(left, W - r.width));
      top = Math.max(0, Math.min(top, H - r.height));
    }
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  const SCALE = { small: 0.78, medium: 1, large: 1.3 };

  /**
   * The bar (3.0.1) along the top or bottom of one screen, as wide as the screen less a margin: the corner chooses the
   * screen (its side) and the edge (top or bottom); moved by hand it stays on the screen it was put on, at that height.
   */
  function placeBar(el, base, ui, d) {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const S = LE.Screens;
    const whole = { left: 0, top: 0, width: W, height: H, right: W, bottom: H, work: { left: 0, top: 0, right: W, bottom: H } };
    const L = S ? S.now() : [whole];
    const pick = (b) => (S && L.length ? S.under(b, L) : null) || L[0] || whole;
    const free = d && typeof d.x === 'number' && typeof d.y === 'number';
    const pos = String(ui.panelPosition || 'right-bottom');
    let s;
    if (free) s = pick({ left: d.x * W, top: d.y * H, width: 1, height: 1 });
    else {
      const at = S && L.length ? S.corner(pos, 0, 0, L) : { left: pos.startsWith('right') ? W - 44 : 44, top: 40 };
      s = pick({ left: at.left, top: at.top, width: 1, height: 1 });
    }
    const k = s.work || s;
    const size = ui.panelSize || 'medium';
    const scale = SCALE[size] || 1;
    // as wide as it can be at its size; on a narrow screen it leaves out the days, then the sun and some hours
    const w = Math.max(200, Math.round((k.right - k.left - 48) / scale));
    el.className = `${base} pos-free size-${size}${w < 1240 ? ' narrow' : ''}${w < 860 ? ' tiny' : ''}`;
    el.style.width = `${w}px`;
    el.style.left = `${Math.round(k.left + 24)}px`;
    el.style.top = '0px';
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const h = r && r.height > 0 ? r.height : 0;
    let top;
    if (free) top = Math.max(s.top, Math.min(d.y * H, s.bottom - h));
    else if (pos.endsWith('bottom')) top = Math.min(k.bottom - 20, s.bottom - 68) - h;
    else top = k.top + 20;
    el.style.top = `${Math.round(top)}px`;
  }

  /** The glow's colour, [r, g, b]: as chosen, or by the time of day: cyan by day, amber when the sun is low, magenta at dusk, ice at night. */
  function accentFor(name, sunAltDeg) {
    if (ACCENTS[name]) return ACCENTS[name];
    const a = typeof sunAltDeg === 'number' ? sunAltDeg : 30;
    if (a > 8) return ACCENTS.cyan;
    if (a > -4) return ACCENTS.amber;
    if (a > -12) return ACCENTS.magenta;
    return ACCENTS.ice;
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const num = (v) => typeof v === 'number' && isFinite(v);

  /**
   * What it shows, worked out from the weather without the page: plain values and words. `fc` is the forecast
   * ({ hours, days } from the weather service) or null (none yet, or a preview of made-up weather).
   */
  function model(now, state, rec, info, fc, ui) {
    const a = (state && state.astro) || {};
    const F = ui && ui.tempUnit === 'F';
    const deg = (c) => (num(c) ? Math.round(F ? (c * 9) / 5 + 32 : c) : null);
    const tt = (c) => (num(c) ? `${deg(c)}°` : '—');
    const h24 = !!(ui && ui.clock24h);
    const hm = (d) => {
      if (!d) return '—';
      const h = d.getHours();
      const m = String(d.getMinutes()).padStart(2, '0');
      return h24 ? `${String(h).padStart(2, '0')}:${m}` : `${h % 12 || 12}:${m}`;
    };
    const ap = (d) => (h24 || !d ? '' : d.getHours() >= 12 ? 'PM' : 'AM');
    const compass = (d) => (LE.astronomy ? LE.astronomy.compassName(d) : '');
    const isNight = (a.sunAltDeg ?? 10) < -0.8;
    const source = info.source || 'none';
    const live = source === 'live' || source === 'recent';
    const m = {
      label: live ? 'LIVE WEATHER' : source === 'forecast' ? 'FORECAST' : source === 'preview' ? 'PREVIEW' : 'WEATHER',
      live,
      place: info.locationName || '',
      time: hm(now),
      ampm: ap(now),
      day: now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(/,/g, '').toUpperCase(),
      date: now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }).replace(/,/g, ''),
      brief: [], // wind, humidity and visibility in a line, for the styles with no tiles
      icon: 'sun',
      temp: '—',
      cond: 'No weather data yet',
      feels: '',
      hi: '',
      lo: '',
      tiles: [],
      hours: [],
      days: [],
      sunrise: hm((a.times || {}).sunrise),
      sunset: hm((a.times || {}).sunset),
      moon: a.moonPhaseName ? `${a.moonPhaseName} · ${Math.round((a.moonFraction || 0) * 100)}%` : '',
      status: info.status || '',
    };
    const iconOf = (code, night) => (LE.weatherIcon ? LE.weatherIcon(code, night) : 'sun');
    if (rec) {
      const misty = (rec.obscured === 'mist' || rec.obscured === 'fog') && (rec.code == null || rec.code <= 3);
      m.icon = iconOf(misty ? 45 : rec.code, isNight);
      m.temp = tt(rec.temp);
      m.cond = LE.weatherLabel ? LE.weatherLabel(rec) : '';
      const odds = LE.oddsText ? LE.oddsText(rec) : ''; // the sources weighed together: "rain 78 %"
      if (odds && m.cond) m.cond += ' · ' + odds;
      if (num(rec.feelsLike) && Math.abs(rec.feelsLike - rec.temp) >= 1) m.feels = `Feels like ${tt(rec.feelsLike)}`;
      const ws = rec.windSpeed;
      m.tiles.push({
        k: 'Wind',
        v: num(ws) ? `${Math.round(ws)}` : '—',
        u: num(ws) ? 'km/h' : '',
        s: num(ws) ? `${compass(rec.windDir ?? 0)}${num(rec.gusts) && rec.gusts > ws + 4 ? ` · gusts ${Math.round(rec.gusts)}` : ''}` : '',
        arrow: num(ws) && ws >= 1 && num(rec.windDir) ? (rec.windDir + 180) % 360 : null, // where it blows to
      });
      m.tiles.push({ k: 'Humidity', v: num(rec.humidity) ? `${Math.round(rec.humidity)}` : '—', u: num(rec.humidity) ? '%' : '', bar: num(rec.humidity) ? rec.humidity / 100 : null });
      const v = rec.visibility;
      m.tiles.push({ k: 'Visibility', v: num(v) ? (v >= 10000 ? `${Math.round(v / 1000)}` : (v / 1000).toFixed(1)) : '—', u: num(v) ? 'km' : '' });
      m.brief.push({ k: 'Wind', v: num(ws) ? `${Math.round(ws)} km/h ${ws >= 1 ? compass(rec.windDir ?? 0) : ''}`.trim() : '—' });
      m.brief.push({ k: 'Humidity', v: num(rec.humidity) ? `${Math.round(rec.humidity)}%` : '—' });
      m.brief.push({ k: 'Visibility', v: num(v) ? `${v >= 10000 ? Math.round(v / 1000) : (v / 1000).toFixed(1)} km` : '—' });
      m.tiles.push({ k: 'Cloud', v: num(rec.cloud) ? `${Math.round(rec.cloud)}` : '—', u: num(rec.cloud) ? '%' : '', bar: num(rec.cloud) ? rec.cloud / 100 : null });
      const next = fc && fc.hours && fc.hours[0];
      const chance = next && num(next.rainChance) ? next.rainChance : null;
      m.tiles.push({ k: 'Rain', v: num(rec.precip) && rec.precip > 0 ? rec.precip.toFixed(1) : chance !== null ? `${Math.round(chance)}` : '0', u: num(rec.precip) && rec.precip > 0 ? 'mm' : chance !== null ? '%' : 'mm', s: num(rec.precip) && rec.precip > 0 ? 'falling now' : chance !== null ? 'chance this hour' : '' });
      const air = rec.aqi >= 1 && rec.aqi <= 6 ? ['Good', 'Moderate', 'Poor', 'Unhealthy', 'Very unhealthy', 'Hazardous'][rec.aqi - 1] : '';
      if (air) m.tiles.push({ k: 'Air', v: air, u: '', s: num(rec.pm25) ? `PM2.5 ${Math.round(rec.pm25)}` : '', aqi: rec.aqi });
      else if (num(rec.temp) && num(rec.humidity) && rec.humidity > 0) {
        const g = Math.log(rec.humidity / 100) + (17.625 * rec.temp) / (243.04 + rec.temp);
        m.tiles.push({ k: 'Dew point', v: tt((243.04 * g) / (17.625 - g)), u: '' });
      }
    }
    if (fc && fc.days && fc.days.length) {
      const t = fc.days[0];
      m.hi = tt(t.max);
      m.lo = tt(t.min);
      const names = ['TODAY', 'TOMORROW'];
      m.days = fc.days.slice(0, 3).map((d, i) => ({
        name: i === 0 || i === 1 ? names[i] : new Date(d.time + 12 * 3600e3).toLocaleDateString('en-GB', { weekday: 'long' }).toUpperCase(),
        short: i === 0 ? 'Today' : new Date(d.time + 12 * 3600e3).toLocaleDateString('en-GB', { weekday: 'short' }),
        icon: iconOf(d.code, false),
        hi: tt(d.max),
        lo: tt(d.min),
        rain: num(d.rainChance) && d.rainChance >= 10 ? `${Math.round(d.rainChance)}%` : '',
      }));
    }
    if (fc && fc.hours && fc.hours.length >= 2) {
      m.hours = fc.hours.slice(0, 8).map((r) => {
        const d = new Date(r.time);
        return {
          h: h24 ? String(d.getHours()).padStart(2, '0') : `${d.getHours() % 12 || 12}${d.getHours() >= 12 ? 'p' : 'a'}`,
          t: F ? (r.temp * 9) / 5 + 32 : r.temp,
          text: tt(r.temp),
          icon: iconOf(r.code, r.night === true),
          rain: num(r.rainChance) && r.rainChance >= 10 ? `${Math.round(r.rainChance)}%` : '',
        };
      });
    }
    m.next = nextLines(now, state, rec, fc, ui, info);
    return m;
  }

  // ---- what comes next (3.0.0): a line or two under the tiles ---------------------------------------------------------
  /** What falls in a WMO weather code: 'storm', 'snow', 'rain', or null. */
  const fallOf = (c) => (!num(c) ? null : c >= 95 ? 'storm' : (c >= 71 && c <= 77) || c === 85 || c === 86 ? 'snow' : (c >= 51 && c <= 67) || (c >= 80 && c <= 82) ? 'rain' : null);
  const FALL_WORD = { storm: 'Thunderstorms', snow: 'Snow', rain: 'Rain' };

  /**
   * At most two short lines of what comes next, most useful first: { icon, text }. From what the dashboard has already,
   * nothing fetched: the next hours' forecast (rain, snow or a storm on the way, or the hour it stops), the sun (setting or
   * rising within 3 hours), and a strong meteor shower peaking tonight or tomorrow night. `info.lat` (degrees), when
   * known, leaves out a shower whose radiant never climbs well there.
   */
  function nextLines(now, state, rec, fc, ui, info) {
    const out = [];
    const t = now.getTime();
    const h24 = !!(ui && ui.clock24h);
    const pad = (v) => String(v).padStart(2, '0');
    const at = (d) => {
      const h = d.getHours();
      const m = d.getMinutes();
      return h24 ? `${pad(h)}:${pad(m)}` : `${h % 12 || 12}${m ? ':' + pad(m) : ''} ${h >= 12 ? 'PM' : 'AM'}`;
    };
    const span = (ms) => {
      const all = Math.max(1, Math.round(ms / 60000));
      const h = Math.floor(all / 60);
      const m = all % 60;
      return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
    };
    // 1. the weather: an hour likely to bring rain, snow or a storm; or, while it falls, the first dry hour
    const hours = (fc && fc.hours) || [];
    if (hours.length) {
      const likely = (r) => !!fallOf(r.code) && (num(r.rainChance) ? r.rainChance >= 50 : (r.precip || 0) >= 0.2);
      const falling = !!rec && ((num(rec.precip) && rec.precip > 0.05) || !!fallOf(rec.code));
      if (falling) {
        const i = hours.findIndex((r, j) => j > 0 && !fallOf(r.code) && !(num(r.rainChance) && r.rainChance >= 40));
        if (i > 0) out.push({ icon: hours[i].night ? 'moon' : 'partly', text: `Drier from about ${at(new Date(hours[i].time))}` });
      } else {
        const r = hours.find(likely);
        if (r) {
          const k = fallOf(r.code);
          out.push({ icon: k, text: r.time <= t ? `${FALL_WORD[k]} likely within the hour` : `${FALL_WORD[k]} likely from about ${at(new Date(r.time))}` });
        }
      }
    }
    // 2. the sun, setting or rising within three hours
    const times = (state && state.astro && state.astro.times) || {};
    const isTime = (d) => !!d && typeof d.getTime === 'function' && num(d.getTime());
    const soon = (d) => isTime(d) && d.getTime() > t && d.getTime() - t <= 3 * 3600e3;
    if (soon(times.sunset)) {
      const g = times.goldenEveningStart;
      out.push({ icon: 'sunset', text: `Sunset in ${span(times.sunset.getTime() - t)}${isTime(g) && g.getTime() > t ? ` · golden light from ${at(g)}` : ''}` });
    } else if (soon(times.sunrise)) out.push({ icon: 'sunrise', text: `Sunrise in ${span(times.sunrise.getTime() - t)}` });
    // 3. a strong meteor shower whose peak falls in the coming night (or the one after): the night whose middle is the
    // coming midnight, or, before dawn, the one under way
    const showers = (LE.astronomy && LE.astronomy.SHOWERS) || [];
    const lat = info && num(info.lat) ? info.lat : null;
    const mid = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (now.getHours() >= 6 ? 1 : 0)).getTime();
    for (const [k, when] of [[0, 'tonight'], [1, 'tomorrow night']]) {
      const m = mid + k * 86400e3;
      const y = new Date(m).getFullYear();
      const sh = showers.find((s) => {
        if (s.zhr < 50 || (lat !== null && 90 - Math.abs(lat - s.dec) < 25)) return false;
        const peak = new Date(y, s.m - 1, Math.floor(s.d), (s.d % 1) * 24).getTime();
        return Math.abs(peak - m) <= 12 * 3600e3;
      });
      if (!sh) continue;
      // under a cloudy night in the forecast, say so
      const night = hours.filter((r) => r.night === true && num(r.cloud));
      const cloudy = k === 0 && night.length > 0 && night.reduce((a, r) => a + r.cloud, 0) / night.length >= 70;
      out.push({ icon: 'meteor', text: `${sh.name} peak ${when}${cloudy ? ', if the clouds clear' : ' · best after midnight'}` });
      break;
    }
    return out.slice(0, 2);
  }

  // icons of its own for the lines of what comes next, drawn as the weather icons are (24 x 24, lines)
  const NEXT_ICONS = {
    sunset: '<path d="M3 17.5h18M6.5 17.5a5.5 5.5 0 0 1 11 0"/><path d="M12 3.5v6M9.4 7l2.6 2.6L14.6 7M5 21h14"/>',
    sunrise: '<path d="M3 17.5h18M6.5 17.5a5.5 5.5 0 0 1 11 0"/><path d="M12 9.5v-6M9.4 6.1L12 3.5l2.6 2.6M5 21h14"/>',
    meteor: '<path d="M4 4l9.5 9.5M8 3.5l6 6M3.5 8l6 6"/><circle cx="16.5" cy="16.5" r="3"/>',
  };

  const ARROW = '<path d="M12 2.8l6.2 9.4h-4.1v9h-4.2v-9H5.8z"/>';
  const DROP = '<svg class="d-drop" viewBox="0 0 24 24"><path d="M12 3.2c3.4 4.6 6 7.9 6 11a6 6 0 0 1-12 0c0-3.1 2.6-6.4 6-11z"/></svg>';
  const icon = (k, cls) => `<svg class="${cls}" viewBox="0 0 24 24">${NEXT_ICONS[k] || (LE.weatherIcons || {})[k] || ''}</svg>`;

  /** The next hours' temperatures as a glowing line, with each one written over its point. */
  function hoursLine(hours) {
    const W = 420;
    const H = 58;
    const n = hours.length;
    const ts = hours.map((h) => h.t);
    const lo = Math.min(...ts);
    const hi = Math.max(...ts);
    const span = Math.max(hi - lo, 4); // a flat day stays nearly flat
    const mid = (hi + lo) / 2;
    const pts = hours.map((h, i) => [((i + 0.5) * W) / n, 24 + (1 - (h.t - mid + span / 2) / span) * 26]);
    const line = pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    const area = `${pts[0][0].toFixed(1)},${H} ${line} ${pts[n - 1][0].toFixed(1)},${H}`;
    return (
      `<svg class="d-line" viewBox="0 0 ${W} ${H}">` +
      '<defs><linearGradient id="d-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="rgb(var(--acc))" stop-opacity="0.28"/>' +
      '<stop offset="1" stop-color="rgb(var(--acc))" stop-opacity="0"/></linearGradient>' +
      '<filter id="d-glow" x="-10%" y="-40%" width="120%" height="180%"><feGaussianBlur stdDeviation="2.4" result="b"/>' +
      '<feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>' +
      `<polygon points="${area}" fill="url(#d-fill)"/>` +
      `<polyline points="${line}" class="d-stroke" filter="url(#d-glow)"/>` +
      pts.map((p, i) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${i ? 2.4 : 3.4}" class="d-pt${i ? '' : ' now'}"/>`).join('') +
      pts.map((p, i) => `<text x="${p[0].toFixed(1)}" y="${(p[1] - 8).toFixed(1)}">${esc(hours[i].text)}</text>`).join('') +
      '</svg>'
    );
  }

  /** The neon dashboard's HTML for a model. */
  function neonHtml(m) {
    const tiles = m.tiles
      .map(
        (t) =>
          `<div class="d-tile"><label>${esc(t.k)}</label><div class="d-v">` +
          (t.arrow !== null && t.arrow !== undefined ? `<svg class="d-arrow" viewBox="0 0 24 24" style="transform:rotate(${Math.round(t.arrow)}deg)">${ARROW}</svg>` : '') +
          `<b${t.aqi ? ` class="aqi${t.aqi}"` : ''}>${esc(t.v)}</b>${t.u ? `<i>${esc(t.u)}</i>` : ''}</div>` +
          (t.bar !== null && t.bar !== undefined ? `<div class="d-bar"><span style="width:${Math.round(Math.min(Math.max(t.bar, 0), 1) * 100)}%"></span></div>` : '') +
          (t.s ? `<small>${esc(t.s)}</small>` : '') +
          '</div>'
      )
      .join('');
    const next = (m.next || []).length ? `<div class="d-next">${m.next.map((n) => `<div>${icon(n.icon, 'd-ni')}<span>${esc(n.text)}</span></div>`).join('')}</div>` : '';
    const hours = m.hours.length
      ? '<div class="d-sec"><div class="d-title">Next hours</div>' +
        hoursLine(m.hours) +
        `<div class="d-hrs">${m.hours.map((h) => `<div>${icon(h.icon, 'd-hi')}<span class="d-rain">${h.rain ? DROP + esc(h.rain) : ''}</span><em>${esc(h.h)}</em></div>`).join('')}</div></div>`
      : '';
    const days = m.days.length
      ? `<div class="d-days">${m.days
          .map((d) => `<div class="d-day"><label>${esc(d.name)}</label>${icon(d.icon, 'd-di')}<div class="d-hl"><b>${esc(d.hi)}</b><span>${esc(d.lo)}</span></div><span class="d-rain">${d.rain ? DROP + esc(d.rain) : ''}</span></div>`)
          .join('')}</div>`
      : '';
    return (
      `<div class="d-head"><span class="d-dot${m.live ? ' on' : ''}"></span><span class="d-label">${esc(m.label)}</span>` +
      `<span class="d-place">${esc(m.place)}</span><span class="d-time">${esc(m.time)}<i>${esc(m.ampm)}</i></span></div>` +
      `<div class="d-day-line">${esc(m.day)}</div>` +
      '<div class="d-glowline"></div>' +
      `<div class="d-now">${icon(m.icon, 'd-icon')}<div class="d-temp">${esc(m.temp)}</div><div class="d-cond"><div class="d-c1">${esc(m.cond)}</div>` +
      `<div class="d-c2">${esc(m.feels)}</div>${m.hi ? `<div class="d-c3"><span class="hi">H ${esc(m.hi)}</span><span class="lo">L ${esc(m.lo)}</span></div>` : ''}</div></div>` +
      `<div class="d-tiles">${tiles}</div>` +
      next +
      hours +
      days +
      `<div class="d-foot"><span>Sunrise <b>${esc(m.sunrise)}</b></span><span>Sunset <b>${esc(m.sunset)}</b></span>${m.moon ? `<span>${esc(m.moon)}</span>` : ''}</div>` +
      (m.status ? `<div class="d-status">${esc(m.status)}</div>` : '')
    );
  }

  // ---- the four more styles (3.0.1), from the same model ---------------------------------------------------------------
  const hiLo = (m, cls) => (m.hi ? `<span class="${cls}"><span class="hi">H ${esc(m.hi)}</span><span class="lo">L ${esc(m.lo)}</span></span>` : '');
  const statusLine = (m, cls) => (m.status ? `<div class="${cls}">${esc(m.status)}</div>` : '');
  const nextRows = (m, cls, ic) => ((m.next || []).length ? `<div class="${cls}">${m.next.map((n) => `<div>${icon(n.icon, ic)}<span>${esc(n.text)}</span></div>`).join('')}</div>` : '');
  /** Every other hour of the next eight, from the next one: "3p 26°  5p 24°  7p 22°  9p 21°". */
  const everyOther = (hours) => hours.filter((_, i) => i % 2 === 1);

  /** Glass: a soft frosted card, a big temperature, the next hours as small columns and a line of wind, humidity and visibility. */
  function glassHtml(m) {
    const hrs = m.hours.slice(0, 6);
    return (
      `<div class="g-head"><span class="g-place">${esc(m.place)}</span><span class="g-when">${esc(m.time)}${m.ampm ? ' ' + esc(m.ampm) : ''}</span></div>` +
      `<div class="g-date">${esc(m.date)}</div>` +
      `<div class="g-now">${icon(m.icon, 'g-icon')}<div class="g-temp">${esc(m.temp)}</div>` +
      `<div class="g-cond"><div class="g-c1">${esc(m.cond)}</div>${m.feels ? `<div class="g-c2">${esc(m.feels)}</div>` : ''}${hiLo(m, 'g-hl')}</div></div>` +
      (hrs.length ? `<div class="g-hrs">${hrs.map((h, i) => `<div${i ? '' : ' class="now"'}><em>${i ? esc(h.h) : 'Now'}</em>${icon(h.icon, 'g-hi')}<b>${esc(h.text)}</b></div>`).join('')}</div>` : '') +
      nextRows(m, 'g-next', 'g-ni') +
      (m.brief.length ? `<div class="g-brief">${m.brief.map((b) => `<span>${esc(b.k)} <b>${esc(b.v)}</b></span>`).join('')}</div>` : '') +
      statusLine(m, 'g-status')
    );
  }

  /** Minimal: no box; a large temperature, the sky's words and the place over the scene, what comes next and a line of hours. */
  function minimalHtml(m) {
    const hrs = everyOther(m.hours);
    return (
      `<div class="m-top"><div class="m-temp">${esc(m.temp)}</div><div class="m-side">` +
      `<div class="m-cond">${icon(m.icon, 'm-icon')}<span>${esc(m.cond)}</span></div>` +
      `<div class="m-place">${esc(m.place)}</div>${hiLo(m, 'm-hl')}</div></div>` +
      nextRows(m, 'm-next', 'm-ni') +
      (hrs.length ? `<div class="m-hrs">${hrs.map((h) => `<span><em>${esc(h.h)}</em> ${esc(h.text)}</span>`).join('')}</div>` : '') +
      statusLine(m, 'm-status')
    );
  }

  /** Bar: in one row along an edge, now, the next eight hours, three days, sunrise and sunset, and the time. */
  function barHtml(m) {
    const part = (cls, inner) => `<div class="b-part ${cls}">${inner}</div>`;
    return (
      `<div class="b-now">${icon(m.icon, 'b-icon')}<b class="b-temp">${esc(m.temp)}</b><div class="b-cond"><div>${esc(m.cond)}</div>` +
      `<small>${esc(m.place)}${m.hi ? ` · H ${esc(m.hi)} L ${esc(m.lo)}` : ''}</small></div></div>` +
      (m.hours.length ? part('b-hrs', m.hours.map((h, i) => `<div${i ? '' : ' class="now"'}><em>${i ? esc(h.h) : 'Now'}</em>${icon(h.icon, 'b-hi')}<b>${esc(h.text)}</b></div>`).join('')) : '') +
      (m.days.length ? part('b-days', m.days.map((d) => `<div><em>${esc(d.short)}</em>${icon(d.icon, 'b-hi')}<b>${esc(d.hi)}</b><span>${esc(d.lo)}</span></div>`).join('')) : '') +
      part('b-sun', `<div>${icon('sunrise', 'b-si')}<b>${esc(m.sunrise)}</b></div><div>${icon('sunset', 'b-si')}<b>${esc(m.sunset)}</b></div>`) +
      part('b-time', `<b>${esc(m.time)}<i>${esc(m.ampm)}</i></b><small>${esc(m.day)}</small>`)
    );
  }

  /** The next hours as a thin line, for the clock card. */
  function thinLine(hours) {
    const W = 332; // as wide as the card inside
    const H = 24;
    const n = hours.length;
    const ts = hours.map((h) => h.t);
    const lo = Math.min(...ts);
    const span = Math.max(Math.max(...ts) - lo, 4);
    const mid = (Math.max(...ts) + lo) / 2;
    const pts = hours.map((h, i) => [((i + 0.5) * W) / n, 4 + (1 - (h.t - mid + span / 2) / span) * 16]);
    return (
      `<svg class="c-line" viewBox="0 0 ${W} ${H}"><polyline points="${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}"/>` +
      `<circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="2.6"/></svg>`
    );
  }

  /** Clock: a large time and date first, the weather under it in a line, the next hours as a thin line. */
  function clockHtml(m) {
    return (
      `<div class="c-time">${esc(m.time)}<i>${esc(m.ampm)}</i></div>` +
      `<div class="c-date">${esc(m.date)}</div>` +
      '<div class="c-rule"></div>' +
      `<div class="c-wx">${icon(m.icon, 'c-icon')}<b>${esc(m.temp)}</b><span class="c-cond">${esc(m.cond)}</span>${hiLo(m, 'c-hl')}</div>` +
      `<div class="c-place">${esc(m.place)}${m.brief.length ? ` · ${esc(m.brief[0].v)}` : ''}</div>` +
      // every other hour written under its point on the line
      (m.hours.length ? `<div class="c-sec">${thinLine(m.hours)}<div class="c-hrs">${m.hours.map((h, i) => (i % 2 ? `<span><em>${esc(h.h)}</em> ${esc(h.text)}</span>` : '<span></span>')).join('')}</div></div>` : '') +
      statusLine(m, 'c-status')
    );
  }

  const HTML = { neon: neonHtml, glass: glassHtml, minimal: minimalHtml, bar: barHtml, clock: clockHtml };

  /** The HTML of a style (the neon dashboard's by default) for a model. */
  function html(m, style) {
    return (HTML[style] || neonHtml)(m);
  }

  class Dashboard {
    constructor(parent, cfg) {
      this.cfg = cfg;
      cfg.dash = sanitize(cfg.dash);
      this.el = document.createElement('aside');
      this.el.id = 'dash';
      this.el.setAttribute('aria-live', 'off');
      parent.appendChild(this.el);
      this._html = '';
      this._look = '';
      this.apply();
    }

    /** Whether it is the panel on screen: any style but the classic panel (overlay.js). */
    shown() {
      return !!this.cfg.ui.showPanel && this.cfg.dash.style !== 'classic';
    }

    /** New settings from the app, Lively or the test panel; null: as they start. */
    set(o) {
      this.cfg.dash = sanitize(Object.assign({}, this.cfg.dash, o || DEFAULTS));
      this._look = '';
      this.apply();
    }

    /** Where it is and whether it shows: the classic panel's corner and size. */
    apply() {
      this.el.style.display = this.shown() ? '' : 'none';
      const d = this.cfg.dash;
      const base = 'dash' + (d.style !== 'neon' && d.style !== 'classic' ? ' ' + d.style : '') + (this._anim ? ' anim' : '');
      if (d.style === 'bar') placeBar(this.el, base, this.cfg.ui, d);
      else placePanel(this.el, base, this.cfg.ui, d);
    }

    /** Once a second. `fc`: the forecast, or null; `animate`: the scene is animating, so the live dot may pulse. */
    update(now, state, rec, info, fc, animate) {
      if (!this.shown()) return;
      const d = this.cfg.dash;
      const sun = state && state.astro ? state.astro.sunAltDeg : undefined;
      const acc = accentFor(d.accent, sun);
      const night = d.dimNight && typeof sun === 'number' && sun < -6;
      const look = `${acc.join(',')}|${night ? 1 : 0}|${d.opacity}|${!!animate}`;
      if (look !== this._look) {
        this._look = look;
        this.el.style.setProperty('--acc', acc.join(','));
        this.el.style.opacity = String(Math.round(d.opacity * (night ? 0.72 : 1) * 1000) / 1000);
        this._anim = !!animate;
        this.el.classList.toggle('anim', this._anim);
      }
      const h = html(model(now, state, rec, info, fc, this.cfg.ui), d.style);
      if (h !== this._html) {
        this._html = h;
        this.el.innerHTML = h;
        // a new style, or the bar grown or shrunk by what it says: placed again now it has its size
        if (d.style === 'bar' || this._placed !== d.style) {
          this._placed = d.style;
          this.apply();
        }
      }
    }

    /** Its box on the page (CSS px), for the moon to keep out from under and for arranging; null when hidden. */
    rect() {
      if (!this.shown()) return null;
      const r = this.el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
    }
  }

  LE.Dashboard = Dashboard;
  LE.Dashboard.DEFAULTS = DEFAULTS;
  LE.Dashboard.ACCENTS = ACCENTS;
  LE.Dashboard.ACCENT_NAMES = ACCENT_NAMES;
  LE.Dashboard.STYLES = STYLES;
  LE.Dashboard.STYLE_NAMES = STYLE_NAMES;
  LE.Dashboard.placeBar = placeBar;
  LE.Dashboard.sanitize = sanitize;
  LE.Dashboard.accentFor = accentFor;
  LE.Dashboard.model = model;
  LE.Dashboard.html = html;
  LE.Dashboard.nextLines = nextLines;
  LE.Dashboard.placePanel = placePanel;
})();
