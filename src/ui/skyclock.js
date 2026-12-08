/*
 * The clock in the sky (3.0.0): the time to the second, standing in the sky behind the mountains. The peaks and the rock
 * stand in front of it: the bake's G-buffer says which pixels are open sky (renderer.skyMask), read once per bake and per
 * move, and the clock is cut to them, with a little of the haze over the land where it nears the ridges. Its colour follows
 * the light: white by day, golden when the sun is low, a soft cool glow at night, greyer under overcast.
 *
 * It is a small canvas of its own over the scene, drawn on each second's edge, so it keeps time while the scene holds still
 * (an app in front: the Windows app's hold) and costs the GPU no frames of the scene. With no frames at all (locked, asleep,
 * paused from the tray) it is drawn once a minute, without the seconds, so what it shows stays true.
 *
 * Settings (cfg.clock, from the Windows app, Lively or the test panel; sanitize has each with its default). x and y: its
 * top left corner, as a share of the page's width and height.
 *
 * Its second style, the neon billboard (3.0.0, the user's reference: a lit magenta board on three steel posts, seen at an
 * angle, its light spilling on the ground): the time on a glowing board standing on the land where it is put. It is drawn
 * in perspective, turned `turn` degrees; the land under it is found from the bake's distances (renderer.depthMap) and it
 * settles onto it; land nearer than it hides it and land farther does not; haze softens it with distance; by day its
 * tubes glow softly and the sun lights its frame, at night it glows and lights the ground under it.
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const mix = (a, b, k) => a + (b - a) * k;

  const WEIGHTS = { thin: 200, light: 300, regular: 400, bold: 600 };
  const COLORS = ['light', 'white', 'warm', 'custom'];
  const STYLES = ['sky', 'billboard'];
  // the billboard's glow: the colours of neon and LED signs
  const NEONS = { magenta: [255, 36, 170], cyan: [30, 225, 255], lime: [150, 255, 60], amber: [255, 165, 30], red: [255, 40, 55], ice: [175, 215, 255] };
  const DEFAULTS = Object.freeze({
    on: false,
    h24: false,
    seconds: true,
    date: true,
    size: 120, // the height of its digits' font, CSS px
    weight: 'light',
    color: 'light', // follows the light; or white, warm, or custom
    custom: '#ffffff',
    opacity: 0.9,
    behind: true, // the mountains stand in front of it
    x: 0.14,
    y: 0.17,
    style: 'sky', // or 'billboard': a neon sign standing on the land
    neon: 'magenta', // the billboard's glow, one of NEONS, or 'custom' (the custom colour)
    turn: 22, // degrees the billboard is turned: its right end further off (negative: its left)
  });

  function sanitize(o) {
    const s = Object.assign({}, DEFAULTS);
    if (!o || typeof o !== 'object') return s;
    const bool = (v) => v === true || v === 1 || v === '1' || v === 'true';
    for (const k of ['on', 'h24', 'seconds', 'date', 'behind']) if (o[k] !== undefined && o[k] !== null) s[k] = bool(o[k]);
    const num = (k, a, b) => {
      const v = Number(o[k]);
      if (o[k] !== undefined && o[k] !== null && o[k] !== '' && Number.isFinite(v)) s[k] = clamp(v, a, b);
    };
    num('size', 40, 260);
    num('opacity', 0.15, 1);
    num('x', 0, 1);
    num('y', 0, 1);
    num('turn', -45, 45);
    if (STYLES.includes(o.style)) s.style = o.style;
    if (o.neon === 'custom' || o.neon in NEONS) s.neon = o.neon;
    if (o.weight in WEIGHTS) s.weight = o.weight;
    if (COLORS.includes(o.color)) s.color = o.color;
    if (typeof o.custom === 'string' && /^#[0-9a-fA-F]{6}$/.test(o.custom)) s.custom = o.custom.toLowerCase();
    return s;
  }

  /** The time's parts as shown: hours and minutes, the seconds, AM or PM (12 hour only), and the date line. */
  function parts(d, s, still) {
    const p2 = (n) => String(n).padStart(2, '0');
    let h = d.getHours();
    let ampm = '';
    if (!s.h24) {
      ampm = h < 12 ? 'AM' : 'PM';
      h = h % 12 || 12;
    }
    return {
      main: `${s.h24 ? p2(h) : h}:${p2(d.getMinutes())}`,
      sec: s.seconds && !still ? p2(d.getSeconds()) : '',
      ampm,
      date: s.date ? d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }) : '',
    };
  }

  /**
   * Its colour and glow for the light now (state: the scene's, may be null). Returns { rgb: [r, g, b], alpha, shadow,
   * blur }: by day a faint dark shadow keeps it readable on a bright sky, at night a glow.
   */
  function look(s, state) {
    const sunY = state ? state.sunDir[1] : 0.5;
    const night = state ? clamp(state.night || 0, 0, 1) : 0;
    const overcast = state && state.weather ? clamp(state.weather.overcast || 0, 0, 1) : 0;
    let rgb;
    if (s.color === 'white') rgb = [255, 255, 255];
    else if (s.color === 'warm') rgb = [255, 214, 165];
    else if (s.color === 'custom') rgb = [1, 3, 5].map((i) => parseInt(s.custom.slice(i, i + 2), 16));
    else {
      // follows the light: golden when the sun is low, cool at night, greyer under a lid of cloud
      const gold = smooth(0.34, 0.08, sunY) * smooth(-0.1, 0.02, sunY) * (1 - 0.7 * overcast);
      rgb = [mix(250, 255, gold), mix(252, 214, gold), mix(255, 168, gold)];
      rgb = rgb.map((v, i) => mix(v, [206, 222, 255][i], night));
      rgb = rgb.map((v, i) => mix(v, [232, 236, 240][i], overcast * (1 - night) * 0.6));
    }
    const glow = s.color === 'light' ? night : 0.4 * night;
    return {
      rgb: rgb.map((v) => Math.round(v)),
      alpha: s.opacity * mix(1, 0.82, night) * mix(1, 0.85, overcast),
      shadow: glow > 0.5 ? `rgba(150, 190, 255, ${(0.55 * glow).toFixed(3)})` : `rgba(18, 36, 64, ${(0.3 * (1 - glow)).toFixed(3)})`,
      blur: glow > 0.5 ? 16 : 10,
    };
  }

  /**
   * The mask from which pixels are sky (1) and land (0), rows from the top, w x h: alpha 255 where it is open sky, less
   * within haze px above the land below (some of the haze over the ridges is in front of it), 0 on the land. below: rows
   * of the same columns under the box, so land just under it still hazes its foot.
   */
  function maskAlpha(sky, w, h, below, haze) {
    const out = new Uint8ClampedArray(w * h * 4);
    const rows = h + below;
    for (let x = 0; x < w; x++) {
      let land = Infinity; // the row of the nearest land seen below, going up
      for (let y = rows - 1; y >= 0; y--) {
        const isSky = sky[y * w + x] === 1;
        if (!isSky) land = y;
        if (y >= h) continue;
        const d = land - y;
        const a = isSky ? (d === Infinity ? 1 : mix(0.45, 1, smooth(0, haze, d))) : 0;
        out[(y * w + x) * 4 + 3] = Math.round(a * 255);
      }
    }
    return out;
  }

  /**
   * The billboard's shape: its face `fw` x `fh` (CSS px, the size it would be seen square on), turned `turnDeg` about its
   * upright, seen from 2.6 face widths away. Returns P(u, v, w) → [x, y] on its canvas (u across the face from its middle,
   * v up, w back from the face), with the canvas's size and where its middle foot stands. The posts go down 0.55 of the
   * face's height; room is left round it for its glow and the light on the ground.
   */
  function billboardShape(fw, fh, turnDeg) {
    const th = (clamp(turnDeg, -45, 45) * Math.PI) / 180;
    const c = Math.cos(th);
    const sn = Math.sin(th);
    const z0 = 2.6 * fw;
    const post = 0.55 * fh;
    const frame = 0.035 * fh;
    const depth = 0.05 * fw;
    const raw = (u, v, w = 0) => {
      const X = u * c - w * sn;
      const Z = z0 + u * sn + w * c;
      return [(z0 * X) / Z, (-z0 * v) / Z];
    };
    const pts = [];
    for (const u of [-fw / 2 - frame, fw / 2 + frame]) {
      for (const v of [fh / 2 + frame, -fh / 2 - frame, -fh / 2 - post]) for (const w of [0, depth]) pts.push(raw(u, v, w));
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const glow = 0.42 * fh; // room for its glow, which spreads in mist, fog and rain (_signGlow)
    const pool = 0.3 * fh; // the light on the ground reaches below the feet
    const ox = glow - Math.min(...xs);
    const oy = glow - Math.min(...ys);
    const P = (u, v, w = 0) => {
      const q = raw(u, v, w);
      return [q[0] + ox, q[1] + oy];
    };
    const foot = P(0, -fh / 2 - post, depth / 2);
    return {
      P,
      fw,
      fh,
      post,
      frame,
      depth,
      // the end nearer the eye, whose side shows: the left when turned positive
      near: th >= 0 ? -1 : 1,
      w: Math.ceil(Math.max(...xs) - Math.min(...xs) + 2 * glow),
      h: Math.ceil(Math.max(...ys) - Math.min(...ys) + glow + pool),
      foot,
    };
  }

  /**
   * The clock's alpha behind the clouds (3.0.0), from the transmittance in front of it (renderer.cloudVeil: w x h, rows
   * from the top, 1 clear): all of it where the sky is clear, down to half of it (`floor`) behind the thickest cloud, so the time
   * can still be read through a full deck. White, a mask for destination-in.
   */
  function veilAlpha(T, w, h, floor = 0.5) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const t = clamp(T[i], 0, 1);
      out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 255;
      out[i * 4 + 3] = Math.round(255 * (floor + (1 - floor) * t));
    }
    return out;
  }

  /**
   * Which pixels of the billboard show: alpha 255 where the land is further off than `far` km (or open sky), 0 where it
   * is nearer and stands in front. depth: km per pixel, -1 for sky (renderer.depthMap), w x h, rows from the top.
   */
  function depthAlpha(depth, w, h, far) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const z = depth[i];
      out[i * 4 + 3] = z < 0 || z >= far ? 255 : 0;
    }
    return out;
  }

  /**
   * Where the billboard's feet come to stand, from a column of distances below them (km, -1 sky, from the feet's row
   * down): where they are, if that is land (3.0.1: wherever it is put, near or far). Put in the sky, it comes down onto
   * the first land; and when a nearer ridge's crest lies a little below that (within `reach` rows: the land there
   * suddenly much nearer), on that crest instead, `sink` rows down behind it, so the crest hides the feet as a hill hides
   * what stands on it. Returns { drop (rows down), far (km) }, or null with no land under it.
   */
  function groundUnder(column, reach = 0, sink = 0) {
    // put on land: it stands right there, on the near ridge or the far hills, as it was put (3.0.1, the user: the
    // billboard had no "where do I want to set" it; it always slid down onto the crest below)
    if (column.length && column[0] > 0) return { drop: 0, far: column[0] };
    let i = 0;
    while (i < column.length && !(column[i] > 0)) i++;
    if (i >= column.length) return null;
    for (let j = i + 1; j < Math.min(column.length, i + 1 + reach); j++) {
      if (column[j] > 0 && column[j] < 0.75 * column[j - 1]) {
        const k = Math.min(column.length - 1, j + sink);
        // the crest's own distance: the nearest of the rows just under it, as the feet stand on it
        let far = column[j];
        for (let m = j; m <= k; m++) if (column[m] > 0) far = Math.min(far, column[m]);
        return { drop: k, far };
      }
    }
    return { drop: i, far: column[i] };
  }

  /** The land at about `far` km (lo..hi times it), which the billboard's light falls on: alpha 255 there, else 0. */
  function depthBand(depth, w, h, lo, hi) {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const z = depth[i];
      out[i * 4 + 3] = z > 0 && z >= lo && z <= hi ? 255 : 0;
    }
    return out;
  }

  /**
   * The billboard's light now: dark (0 by day to 1 at night, dusk counting), day (the sun on it), its glow's colour; and
   * the weather it shines in (3.0.0): air (0 to 1, how much mist, fog, haze and rain there is to scatter its light into a
   * halo), fog (which also veils the board itself with distance) and wet (the ground, which gives its light back).
   */
  function signLook(s, state) {
    const sunY = state ? state.sunDir[1] : 0.5;
    const night = state ? clamp(state.night || 0, 0, 1) : 0;
    const w = (state && state.weather) || {};
    const overcast = clamp(w.overcast || 0, 0, 1);
    const dark = Math.max(night, smooth(0.1, -0.08, sunY));
    const day = smooth(-0.04, 0.3, sunY) * (1 - 0.55 * overcast);
    const neon = s.neon === 'custom' ? [1, 3, 5].map((i) => parseInt(s.custom.slice(i, i + 2), 16)) : NEONS[s.neon] || NEONS.magenta;
    const fog = clamp(w.fog || 0, 0, 1);
    // (mist is often there a little, with the humidity alone; haze is 1.3 in clean air and grows to about 7)
    const air = clamp(Math.max(fog, 0.6 * clamp(w.mist || 0, 0, 1), 0.5 * smooth(2, 5, w.haze || 0)) + 0.5 * clamp(w.rain || 0, 0, 1), 0, 1);
    const wet = clamp(w.wet || 0, 0, 1);
    return { dark, day, neon, air, fog, wet };
  }

  /** A box (its left and top) moved wholly onto a screen, when the screens are not alike (services/screens.js). */
  function onScreen(b, w, h) {
    const S = LE.Screens;
    const L = S ? S.now() : null;
    if (!L || L.length < 2 || S.alike(L)) return;
    const at = S.keepOn({ left: b.left, top: b.top, width: w, height: h }, L);
    b.left = Math.round(at.left);
    b.top = Math.round(at.top);
  }

  class SkyClock {
    constructor(parent, cfg) {
      this.cfg = cfg;
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'sky-clock';
      this.canvas.setAttribute('aria-hidden', 'true');
      Object.assign(this.canvas.style, { position: 'fixed', left: '0', top: '0', pointerEvents: 'none', display: 'none', zIndex: '2' });
      parent.appendChild(this.canvas);
      this.mask = document.createElement('canvas');
      this.mask.width = 1; // none yet: the clock whole
      this.renderer = null;
      this.state = null;
      this.timer = 0;
      this.box = null; // where it is on the page (CSS px) and how its parts lie
      this.maskKey = '';
      this.drawn = '';
      document.addEventListener('visibilitychange', () => this.schedule());
    }

    /** The settings changed (or, with force, the window's size): lay it out again and draw now. */
    set(o, force) {
      const s = sanitize(o);
      if (!force && this._set === JSON.stringify(s)) return;
      this._set = JSON.stringify(s);
      this.cfg.clock = s;
      this.box = null;
      this.drawn = '';
      this.tick();
    }

    setState(state) {
      this.state = state;
    }

    attach(renderer) {
      this.renderer = renderer;
      this.maskKey = '';
    }

    /** No frames at all (the app's still): the clock is drawn once a minute, without the seconds. */
    get still() {
      return window.lePace === 'still';
    }

    schedule() {
      clearTimeout(this.timer);
      this.timer = 0;
      const s = sanitize(this.cfg.clock);
      if (!s.on || document.hidden) return;
      const now = Date.now();
      const ms = this.still ? 60000 - (now % 60000) : 1000 - (now % 1000);
      this.timer = setTimeout(() => this.tick(), ms + 8);
    }

    tick() {
      try {
        this.draw();
      } catch (e) {
        console.warn('sky clock:', e.message);
      }
      this.schedule();
    }

    _font(s, px) {
      return `${WEIGHTS[s.weight]} ${px}px "Segoe UI Variable Display", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif`;
    }

    /** Where everything goes, measured once per change of settings or size. Digits each get the widest digit's room, so nothing shifts as they change. */
    _layout(s, g) {
      const size = s.size;
      const pad = Math.ceil(size * 0.22);
      g.font = this._font(s, size);
      const digit = Math.max(...'0123456789'.split('').map((c) => g.measureText(c).width));
      const colon = g.measureText(':').width;
      const small = Math.round(size * 0.46);
      g.font = this._font(s, small);
      const sDigit = Math.max(...'0123456789'.split('').map((c) => g.measureText(c).width));
      const ampmW = s.h24 ? 0 : Math.max(g.measureText('AM').width, g.measureText('PM').width);
      const dateSize = Math.round(size * 0.2);
      const mainW = digit * 4 + colon;
      const tailW = Math.max(s.seconds ? sDigit * 2 : 0, ampmW);
      const w = Math.ceil(pad * 2 + mainW + (tailW ? size * 0.12 + tailW : 0));
      const dateH = s.date ? Math.round(dateSize * 1.6) : 0;
      const h = Math.ceil(pad * 2 + dateH + size * 1.02);
      return { size, pad, digit, colon, small, sDigit, ampmW, dateSize, dateH, mainW, w, h };
    }

    draw() {
      const s = sanitize(this.cfg.clock);
      const c = this.canvas;
      // not before the scene is there (the start screen is in front until then)
      if (!s.on || !this.renderer || this.renderer.status !== 'running') {
        c.style.display = 'none';
        this.box = null;
        return;
      }
      if (s.style === 'billboard') return this._drawBillboard(s);
      c.style.opacity = '';
      const dpr = window.devicePixelRatio || 1;
      const g = c.getContext('2d');
      if (!this.box || this.box.P) {
        const L = this._layout(s, g);
        const W = window.innerWidth;
        const H = window.innerHeight;
        L.left = Math.round(clamp(s.x * W, 0, Math.max(0, W - L.w)));
        L.top = Math.round(clamp(s.y * H, 0, Math.max(0, H - L.h)));
        onScreen(L, L.w, L.h);
        this.box = L;
        c.width = Math.round(L.w * dpr);
        c.height = Math.round(L.h * dpr);
        Object.assign(c.style, { width: `${L.w}px`, height: `${L.h}px`, transform: `translate(${L.left}px, ${L.top}px)`, display: 'block' });
        this.maskKey = '';
        this.veilBox = null; // the clouds in front of it: read anew for where it is now
        this.veilSig = '';
        this._veilSeq = -1;
      }
      const L = this.box;
      const p = parts(LE.clock ? LE.clock.now() : new Date(), s, this.still);
      const lk = look(s, this.state);
      // behind the peaks, it is behind the clouds as well
      const veil = s.behind ? this._updateVeil(L) : '';
      const key = [p.main, p.sec, p.ampm, p.date, lk.rgb.join(), lk.alpha.toFixed(2), lk.shadow, veil].join('|');
      if (s.behind) this._updateMask(L);
      if (key === this.drawn && !this._maskNew) return; // nothing to show anew: no work for the compositor
      this.drawn = key;
      this._maskNew = false;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, L.w, L.h);
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = `rgba(${lk.rgb[0]}, ${lk.rgb[1]}, ${lk.rgb[2]}, ${lk.alpha.toFixed(3)})`;
      g.shadowColor = lk.shadow;
      g.shadowBlur = lk.blur;
      g.shadowOffsetY = lk.blur > 12 ? 0 : 1.5;
      g.textBaseline = 'alphabetic';
      g.textAlign = 'center';
      let y = L.pad;
      if (p.date) {
        g.font = this._font(s, L.dateSize);
        g.letterSpacing = `${(L.dateSize * 0.08).toFixed(1)}px`;
        g.fillText(p.date, L.pad + L.mainW / 2, y + L.dateSize);
        g.letterSpacing = '0px';
        y += L.dateH;
      }
      const base = y + L.size * 0.86;
      g.font = this._font(s, L.size);
      let x = L.pad;
      // hours that are one digit (12 hour) are centred over two digits' room less one, so the clock doesn't jump at 10:00
      if (p.main.length === 4) x += L.digit / 2;
      for (const ch of p.main) {
        const cw = ch === ':' ? L.colon : L.digit;
        g.fillText(ch, x + cw / 2, ch === ':' ? base - L.size * 0.06 : base);
        x = x + cw;
      }
      if (p.main.length === 4) x += L.digit / 2;
      const tx = x + L.size * 0.12;
      g.font = this._font(s, L.small);
      if (p.ampm) {
        g.textAlign = 'left';
        g.fillText(p.ampm, tx, base - L.size * 0.48);
      }
      if (p.sec) {
        g.textAlign = 'center';
        g.fillText(p.sec[0], tx + L.sDigit / 2, base);
        g.fillText(p.sec[1], tx + L.sDigit * 1.5, base);
      }
      // the land in front of it
      if (s.behind && this.mask.width > 1) {
        g.shadowColor = 'transparent';
        g.globalCompositeOperation = 'destination-in';
        g.imageSmoothingEnabled = true;
        g.drawImage(this.mask, 0, 0, L.w, L.h);
        g.globalCompositeOperation = 'source-over';
      }
      // the clouds in front of it, softly (the volume is coarse: smoothed as it is scaled up)
      if (veil && this.veilBox && this.veil) {
        g.shadowColor = 'transparent';
        g.globalCompositeOperation = 'destination-in';
        g.imageSmoothingEnabled = true;
        g.drawImage(this.veil, ...this.veilBox, 0, 0, L.w, L.h);
        g.globalCompositeOperation = 'source-over';
      }
    }

    /**
     * The clouds in front of it now (renderer.cloudVeil, read without waiting on the GPU, and only after the clouds have
     * been drawn again): a mask of how much of it shows through them, or none in a clear sky. Returns a short signature
     * of the mask for the redraw key, so the clock is drawn anew only when the clouds in front of it have changed.
     */
    _updateVeil(L) {
      const r = this.renderer;
      if (!r || typeof r.cloudVeil !== 'function' || !r.w || !r.canvas) return '';
      const rect = r.canvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return '';
      const kx = r.w / rect.width;
      const ky = r.h / rect.height;
      const v = r.cloudVeil((L.left - rect.left) * kx, (L.top - rect.top) * ky, L.w * kx, L.h * ky);
      if (!v || v.seq === this._veilSeq) return this.veilSig || '';
      this._veilSeq = v.seq;
      const a = veilAlpha(v.T, v.w, v.h);
      let min = 255;
      let sig = 7;
      for (let i = 3; i < a.length; i += 4) {
        if (a[i] < min) min = a[i];
        sig = (Math.imul(sig, 31) + (a[i] >> 4)) | 0; // in sixteenths: a change too small to see draws nothing
      }
      if (min >= 245) {
        this.veilBox = null; // a clear sky in front of it
        this.veilSig = 'clear';
        return this.veilSig;
      }
      const m = this.veil || (this.veil = document.createElement('canvas'));
      m.width = v.w;
      m.height = v.h;
      m.getContext('2d').putImageData(new ImageData(a, v.w, v.h), 0, 0);
      this.veilBox = [v.sx, v.sy, v.sw, v.sh];
      this.veilSig = String(sig >>> 0);
      return this.veilSig;
    }

    /** Reads which part of its box is open sky after each bake, and when it moves. */
    _updateMask(L) {
      const r = this.renderer;
      if (!r || r.status !== 'running' || !r.w) return;
      const key = `${r.bakeCount}|${L.left},${L.top},${L.w},${L.h}|${r.w}x${r.h}`;
      if (key === this.maskKey) return;
      this.maskKey = key;
      const rect = r.canvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;
      const kx = r.w / rect.width;
      const ky = r.h / rect.height;
      const x0 = Math.max(0, Math.floor((L.left - rect.left) * kx));
      const y0 = Math.max(0, Math.floor((L.top - rect.top) * ky));
      const x1 = Math.min(r.w, Math.ceil((L.left + L.w - rect.left) * kx));
      const y1 = Math.min(r.h, Math.ceil((L.top + L.h - rect.top) * ky));
      const below = Math.min(r.h - y1, Math.ceil(24 * ky));
      const w = x1 - x0;
      const h = y1 - y0;
      if (w < 2 || h < 2) return;
      const sky = r.skyMask(x0, y0, w, h + below);
      if (!sky) {
        this.mask.width = 1; // none: the clock in front, whole
        this._maskNew = true;
        return;
      }
      const m = this.mask;
      m.width = w;
      m.height = h;
      const mg = m.getContext('2d');
      mg.putImageData(new ImageData(maskAlpha(sky, w, h, below, 14 * ky), w, h), 0, 0);
      this._maskNew = true;
    }

    // ---------------------------------------------------------------- the neon billboard

    /** Lays the billboard out: its face holds the date and the time, and the shape is worked out once per change. */
    _billboardLayout(s, g) {
      const T = this._layout(s, g);
      const B = billboardShape(Math.ceil(T.w * 1.1), Math.ceil(T.h * 1.04), s.turn);
      B.text = T;
      const W = window.innerWidth;
      const H = window.innerHeight;
      B.left = Math.round(clamp(s.x * W, 0, Math.max(0, W - B.w)));
      B.top = Math.round(clamp(s.y * H, 0, Math.max(0, H - B.h)));
      onScreen(B, B.w, B.h);
      B.top0 = B.top;
      B.far = -1; // km to the land it stands on: not known until the land is shaped
      return B;
    }

    _drawBillboard(s) {
      const c = this.canvas;
      const dpr = window.devicePixelRatio || 1;
      const g = c.getContext('2d');
      if (!this.box || !this.box.P) {
        const B = this._billboardLayout(s, g);
        this.box = B;
        c.width = Math.round(B.w * dpr);
        c.height = Math.round(B.h * dpr);
        Object.assign(c.style, { width: `${B.w}px`, height: `${B.h}px`, display: 'block' });
        this.maskKey = '';
      }
      const B = this.box;
      this._updateGround(B);
      c.style.transform = `translate(${B.left}px, ${B.top}px)`;
      c.style.opacity = String(s.opacity);
      const p = parts(LE.clock ? LE.clock.now() : new Date(), s, this.still);
      const lk = signLook(s, this.state);
      const step = (x) => (Math.round(x * 20) / 20).toFixed(2); // the weather in twentieths: drawn anew only as it changes
      const key = [p.main, p.sec, p.ampm, p.date, lk.dark.toFixed(2), lk.day.toFixed(2), lk.neon.join(), B.top, B.far.toFixed(2), step(lk.air), step(lk.fog), step(lk.wet)].join('|');
      if (key === this.drawn && !this._maskNew) return;
      this.drawn = key;
      this._maskNew = false;
      const face = this._signFace(s, B, p, lk, dpr);
      // the glow round it and its light on the ground, which nearer land hides less strictly
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.globalCompositeOperation = 'source-over';
      g.clearRect(0, 0, B.w, B.h);
      this._signGlow(g, B, lk);
      if (this.loose && this.loose.width > 1) {
        g.globalCompositeOperation = 'destination-in';
        g.drawImage(this.loose, 0, 0, B.w, B.h);
        g.globalCompositeOperation = 'source-over';
      }
      // on a canvas of its own each: its light on the land round its feet, only on land about as far off as it is;
      // then the sign itself, cut where nearer land stands in front
      const w = this.work || (this.work = document.createElement('canvas'));
      w.width = c.width;
      w.height = c.height;
      const k = w.getContext('2d');
      const layer = (paint, mask) => {
        k.setTransform(1, 0, 0, 1, 0, 0);
        k.globalCompositeOperation = 'source-over';
        k.clearRect(0, 0, w.width, w.height);
        k.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (!paint(k)) return;
        if (mask && mask.width > 1) {
          k.setTransform(1, 0, 0, 1, 0, 0);
          k.globalCompositeOperation = 'destination-in';
          k.drawImage(mask, 0, 0, w.width, w.height);
          k.globalCompositeOperation = 'source-over';
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.drawImage(w, 0, 0);
      };
      if (B.far > 0 && lk.dark > 0.05) layer((k2) => this._signPool(k2, B, lk), this.ground);
      // on wet ground at night, its face given back, smeared, below its feet
      if (B.far > 0 && lk.dark > 0.05 && lk.wet > 0.15) layer((k2) => this._signShine(k2, B, face, lk), this.ground);
      layer((k2) => (this._signBody(k2, B, face, lk, dpr), true), this.strict);
    }

    /** The face as seen square on: the lit panel, its tube, and the time in white-hot neon. */
    _signFace(s, B, p, lk, dpr) {
      const f = this.faceCanvas || (this.faceCanvas = document.createElement('canvas'));
      f.width = Math.round(B.fw * dpr);
      f.height = Math.round(B.fh * dpr);
      const g = f.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      const [r, gg, b] = lk.neon;
      // lit from behind: bright at night, paler and flatter in daylight, which outshines it
      const lift = mix(0.62, 1, lk.dark);
      const wash = 0.28 * lk.day * (1 - lk.dark);
      const col = (k, a = 1) => `rgba(${Math.round(mix(r * k, 215, wash))}, ${Math.round(mix(gg * k, 215, wash))}, ${Math.round(mix(b * k, 220, wash))}, ${a})`;
      const grad = g.createLinearGradient(0, 0, 0, B.fh);
      grad.addColorStop(0, col(1.0 * lift));
      grad.addColorStop(0.55, col(0.88 * lift));
      grad.addColorStop(1, col(0.7 * lift));
      g.fillStyle = grad;
      g.fillRect(0, 0, B.fw, B.fh);
      // its LEDs: a fine grid, as on the reference's face
      g.fillStyle = 'rgba(0, 0, 0, 0.12)';
      for (let y = 0; y < B.fh; y += 3) g.fillRect(0, y, B.fw, 1);
      for (let x = 0; x < B.fw; x += 3) g.fillRect(x, 0, 1, B.fh);
      // a hot middle, where the lamps behind it are
      const hot = g.createRadialGradient(B.fw / 2, B.fh * 0.45, 0, B.fw / 2, B.fh * 0.45, B.fw * 0.55);
      hot.addColorStop(0, `rgba(255, 255, 255, ${(0.18 * lift).toFixed(3)})`);
      hot.addColorStop(1, 'rgba(255, 255, 255, 0)');
      g.fillStyle = hot;
      g.fillRect(0, 0, B.fw, B.fh);
      // the tube round its edge
      const tube = Math.max(2, B.fh * 0.028);
      g.strokeStyle = `rgb(${[r, gg, b].map((v) => Math.round(mix(v, 255, 0.65))).join(', ')})`;
      g.lineWidth = tube;
      g.shadowColor = `rgb(${r}, ${gg}, ${b})`;
      g.shadowBlur = tube * 3;
      g.strokeRect(tube * 1.4, tube * 1.4, B.fw - tube * 2.8, B.fh - tube * 2.8);
      // the time: white-hot, outlined in the deep colour so it reads on the bright face
      const T = B.text;
      g.translate((B.fw - T.w) / 2, (B.fh - T.h) / 2);
      const deep = `rgba(${Math.round(r * 0.25)}, ${Math.round(gg * 0.18)}, ${Math.round(b * 0.25)}, 0.85)`;
      this._text(g, s, T, p, (text, x, y) => {
        g.shadowColor = 'transparent';
        g.strokeStyle = deep;
        g.lineWidth = Math.max(2, g.fontSize * 0.07);
        g.lineJoin = 'round';
        g.strokeText(text, x, y);
        g.shadowColor = `rgba(255, 255, 255, ${(0.5 + 0.4 * lk.dark).toFixed(2)})`;
        g.shadowBlur = g.fontSize * 0.12;
        g.fillStyle = 'rgb(255, 250, 253)';
        g.fillText(text, x, y);
      });
      return f;
    }

    /**
     * The glow in the air round the face: strong at night, faint by day; and in mist, fog or rain, where the air is full of
     * drops to catch its light, wider, with a soft halo round the whole board.
     */
    _signGlow(g, B, lk) {
      const [r, gg, b] = lk.neon;
      const P = B.P;
      const strength = 0.15 + 0.85 * lk.dark;
      // the halo first, under the rest: an ellipse round the face that fades out before the canvas's edge
      if (lk.air > 0.02) {
        const [cx, cy] = P(0, 0);
        const half = (P(B.fw / 2, 0)[0] - P(-B.fw / 2, 0)[0]) / 2;
        const rx = half + 0.4 * B.fh;
        const ry = 0.9 * B.fh;
        const a = 0.5 * lk.air * (0.2 + 0.8 * lk.dark);
        g.save();
        g.translate(cx, cy);
        g.scale(1, ry / rx);
        const halo = g.createRadialGradient(0, 0, 0, 0, 0, rx);
        halo.addColorStop(0, `rgba(${r}, ${gg}, ${b}, ${a.toFixed(3)})`);
        halo.addColorStop(0.55, `rgba(${r}, ${gg}, ${b}, ${(a * 0.45).toFixed(3)})`);
        halo.addColorStop(1, `rgba(${r}, ${gg}, ${b}, 0)`);
        g.fillStyle = halo;
        g.fillRect(-rx, -rx, 2 * rx, 2 * rx);
        g.restore();
      }
      // the face's outline, glowing
      g.save();
      g.beginPath();
      for (const [u, v] of [[-B.fw / 2, B.fh / 2], [B.fw / 2, B.fh / 2], [B.fw / 2, -B.fh / 2], [-B.fw / 2, -B.fh / 2]]) g.lineTo(...P(u, v));
      g.closePath();
      g.shadowColor = `rgba(${r}, ${gg}, ${b}, ${(0.9 * strength).toFixed(3)})`;
      g.shadowBlur = B.fh * (0.3 + 0.1 * lk.air) * strength + 4;
      g.fillStyle = `rgba(${r}, ${gg}, ${b}, ${(0.6 * strength).toFixed(3)})`;
      g.fill();
      g.restore();
    }

    /** Its light on the ground, a flattened pool round its feet: true when there is any. */
    _signPool(g, B, lk) {
      const [r, gg, b] = lk.neon;
      const P = B.P;
      const [fx, fy] = B.foot;
      const left = P(-B.fw / 2, 0)[0];
      const right = P(B.fw / 2, 0)[0];
      // (wet ground gives more of it back, and further)
      const wet = lk.wet || 0;
      // (fading out before the canvas's edge, which would cut it off straight)
      const rx = Math.max(1, Math.min((right - left) * 0.7 * (1 + 0.2 * wet), fx - 1, B.w - fx - 1));
      const ry = B.fh * 0.22;
      const a = lk.dark * (1 + 0.5 * wet);
      g.save();
      g.translate(fx, fy + ry * 0.2);
      g.scale(1, ry / rx);
      const pool = g.createRadialGradient(0, 0, 0, 0, 0, rx);
      pool.addColorStop(0, `rgba(${r}, ${gg}, ${b}, ${Math.min(0.85, 0.55 * a).toFixed(3)})`);
      pool.addColorStop(0.45, `rgba(${r}, ${gg}, ${b}, ${Math.min(0.4, 0.22 * a).toFixed(3)})`);
      pool.addColorStop(1, `rgba(${r}, ${gg}, ${b}, 0)`);
      g.fillStyle = pool;
      g.fillRect(-rx, -rx, 2 * rx, 2 * rx);
      g.restore();
      return true;
    }

    /**
     * On wet ground at night: its lit face given back below its feet, upside down, smeared and fading down the ground, as
     * a sign shines in a wet road. True when there is any.
     */
    _signShine(g, B, face, lk) {
      const [fx, fy] = B.foot;
      const w = (B.P(B.fw / 2, 0)[0] - B.P(-B.fw / 2, 0)[0]) * 0.86;
      const h = Math.min(B.h - fy - 1, B.fh * 0.3);
      if (!(w > 2 && h > 2)) return false;
      const a = Math.min(1, 0.42 * lk.dark * lk.wet);
      g.save();
      g.filter = `blur(${Math.max(1, B.fh * 0.015).toFixed(1)}px)`;
      g.translate(fx, fy);
      g.scale(1, -1); // its bottom edge nearest the feet
      // smeared down the wet ground, as light is in a wet road: the face, squashed, drawn a few times, each a little
      // further down and fainter
      const n = 6;
      const band = h * 0.42;
      for (let i = 0; i < n; i++) {
        g.globalAlpha = a * (1 - i / n) * 0.5;
        g.drawImage(face, -w / 2, -band - ((h - band) * i) / (n - 1), w, band);
      }
      g.restore();
      // fading out down the ground and towards its ends: an ellipse whose top is at its feet
      g.save();
      g.globalCompositeOperation = 'destination-in';
      const rx = w * 0.56;
      g.translate(fx, fy);
      g.scale(1, h / rx);
      const fade = g.createRadialGradient(0, 0, 0, 0, 0, rx);
      fade.addColorStop(0, 'rgba(0, 0, 0, 1)');
      fade.addColorStop(0.55, 'rgba(0, 0, 0, 0.6)');
      fade.addColorStop(1, 'rgba(0, 0, 0, 0)');
      g.fillStyle = fade;
      g.fillRect(-4 * rx, -4 * rx, 8 * rx, 8 * rx);
      g.restore();
      return true;
    }

    /** The posts, the board's frame and edge, and the face in perspective (in strips), hazed with distance. */
    _signBody(g, B, face, lk, dpr) {
      const P = B.P;
      const [r, gg, b] = lk.neon;
      const quad = (pts, fill) => {
        g.beginPath();
        for (const q of pts) g.lineTo(q[0], q[1]);
        g.closePath();
        g.fillStyle = fill;
        g.fill();
      };
      // steel, lit by the sun by day and by the face at night
      const steel = (k) => {
        const base = [58, 61, 68].map((v) => v * (0.35 + 0.75 * lk.day) * k);
        return `rgb(${base.map((v, i) => Math.round(Math.min(255, v + [r, gg, b][i] * 0.16 * lk.dark))).join(', ')})`;
      };
      const t = B.fw * 0.022;
      const bottom = -B.fh / 2 - B.frame;
      for (const u of [-0.36 * B.fw, 0, 0.36 * B.fw]) {
        const w = B.depth / 2;
        quad([P(u - t, bottom, w), P(u + t, bottom, w), P(u + t, bottom - B.post + B.frame, w), P(u - t, bottom - B.post + B.frame, w)], steel(0.8));
        // the light from the face down the side of the post facing the eye
        const lit = g.createLinearGradient(...P(u, bottom, w), ...P(u, bottom - B.post, w));
        lit.addColorStop(0, `rgba(${r}, ${gg}, ${b}, ${(0.35 * lk.dark).toFixed(3)})`);
        lit.addColorStop(1, `rgba(${r}, ${gg}, ${b}, 0)`);
        quad([P(u - t, bottom, w), P(u - t * 0.2, bottom, w), P(u - t * 0.2, bottom - B.post + B.frame, w), P(u - t, bottom - B.post + B.frame, w)], lit);
      }
      // the board's edge at its nearer end, then its frame
      const e = B.near * (B.fw / 2 + B.frame);
      const top = B.fh / 2 + B.frame;
      quad([P(e, top, 0), P(e, top, B.depth), P(e, bottom, B.depth), P(e, bottom, 0)], steel(0.55));
      quad([P(-B.fw / 2 - B.frame, top), P(B.fw / 2 + B.frame, top), P(B.fw / 2 + B.frame, bottom), P(-B.fw / 2 - B.frame, bottom)], steel(0.4));
      // the face, in strips each laid on its own slant, so it is seen in perspective
      const N = 48;
      const sw = face.width / N;
      for (let i = 0; i < N; i++) {
        const u0 = -B.fw / 2 + (B.fw * i) / N;
        const u1 = -B.fw / 2 + (B.fw * (i + 1)) / N;
        const a = P(u0, B.fh / 2);
        const bR = P(u1, B.fh / 2);
        const d = P(u0, -B.fh / 2);
        // source (sx, 0)..(sx + sw, face.height) to a, b, d
        g.setTransform(((bR[0] - a[0]) / sw) * dpr, ((bR[1] - a[1]) / sw) * dpr, 0, ((d[1] - a[1]) / face.height) * dpr, a[0] * dpr, a[1] * dpr);
        g.drawImage(face, i * sw, 0, Math.min(sw + 1, face.width - i * sw), face.height, 0, 0, Math.min(sw + 1, face.width - i * sw), face.height);
      }
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      // haze between it and the eye, as on the land as far off; fog veils it more, and at night the fog in front of it is
      // lit by it, so the veil takes on its colour
      if (B.far > 0) {
        const fog = lk.fog || 0;
        const hz = 1 - (1 - (1 - Math.exp(-B.far / 30)) * 0.6) * (1 - 0.4 * fog);
        const night = [26, 30, 44].map((v, i) => mix(v, [r, gg, b][i] * 0.55, 0.45 * fog));
        const tone = [200, 212, 228].map((v, i) => Math.round(mix(v, night[i], lk.dark)));
        g.globalCompositeOperation = 'source-atop';
        g.fillStyle = `rgba(${tone.join(', ')}, ${hz.toFixed(3)})`;
        g.fillRect(0, 0, B.w, B.h);
        g.globalCompositeOperation = 'source-over';
      }
    }

    /**
     * After each bake and move: the land under the billboard (it settles onto it) and how far off that is, and from the
     * distances in its box, what nearer land hides of it.
     */
    _updateGround(B) {
      const r = this.renderer;
      if (!r || r.status !== 'running' || !r.w || !r.depthMap) return;
      const key = `${r.bakeCount}|${B.left},${B.top0},${B.w},${B.h}|${r.w}x${r.h}`;
      if (key === this.maskKey) return;
      this.maskKey = key;
      const rect = r.canvas.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;
      const kx = r.w / rect.width;
      const ky = r.h / rect.height;
      // down from its feet to the land
      const fx = Math.round((B.left + B.foot[0] - rect.left) * kx);
      const fy = Math.round((B.top0 + B.foot[1] - rect.top) * ky);
      const col = fx >= 0 && fx < r.w && fy < r.h ? r.depthMap(fx, Math.max(0, fy), 1, r.h - Math.max(0, fy)) : null;
      const ground = col ? groundUnder(col, Math.round(B.fh * 0.9 * ky), Math.max(1, Math.round(B.fh * 0.06 * ky))) : null;
      const H = window.innerHeight;
      B.top = ground ? Math.round(Math.min(B.top0 + ground.drop / ky, H - B.foot[1])) : B.top0;
      B.far = ground ? ground.far : -1;
      this.strict = this.strict || document.createElement('canvas');
      this.loose = this.loose || document.createElement('canvas');
      this.ground = this.ground || document.createElement('canvas');
      this.strict.width = this.loose.width = this.ground.width = 1;
      this._maskNew = true;
      if (!ground) return;
      // its whole box in the picture's pixels; what lies off the picture (the light below its feet, at the bottom) shows
      const bx = Math.round((B.left - rect.left) * kx);
      const by = Math.round((B.top - rect.top) * ky);
      const bw = Math.max(2, Math.round(B.w * kx));
      const bh = Math.max(2, Math.round(B.h * ky));
      const x0 = Math.max(0, bx);
      const y0 = Math.max(0, by);
      const w = Math.min(r.w, bx + bw) - x0;
      const h = Math.min(r.h, by + bh) - y0;
      if (w < 2 || h < 2) return;
      const depth = r.depthMap(x0, y0, w, h);
      if (!depth) return;
      const f = ground.far;
      for (const [m, a, off] of [
        [this.strict, depthAlpha(depth, w, h, f * 0.97), 255],
        [this.loose, depthAlpha(depth, w, h, f * 0.8), 255],
        [this.ground, depthBand(depth, w, h, f * 0.7, f * 1.5), 0],
      ]) {
        m.width = bw;
        m.height = bh;
        const mg = m.getContext('2d');
        if (off) {
          mg.fillStyle = '#fff';
          mg.fillRect(0, 0, bw, bh);
        }
        mg.putImageData(new ImageData(a, w, h), x0 - bx, y0 - by);
      }
    }

    /** The date and the time laid out as the sky clock's, each piece handed to `paint(text, x, y)` with its font set. */
    _text(g, s, L, p, paint) {
      g.textBaseline = 'alphabetic';
      g.textAlign = 'center';
      const font = (px) => {
        g.font = this._font(s, px);
        g.fontSize = px;
      };
      let y = L.pad;
      if (p.date) {
        font(L.dateSize);
        g.letterSpacing = `${(L.dateSize * 0.08).toFixed(1)}px`;
        paint(p.date, L.pad + L.mainW / 2, y + L.dateSize);
        g.letterSpacing = '0px';
        y += L.dateH;
      }
      const base = y + L.size * 0.86;
      font(L.size);
      let x = L.pad;
      if (p.main.length === 4) x += L.digit / 2;
      for (const ch of p.main) {
        const cw = ch === ':' ? L.colon : L.digit;
        paint(ch, x + cw / 2, ch === ':' ? base - L.size * 0.06 : base);
        x += cw;
      }
      if (p.main.length === 4) x += L.digit / 2;
      const tx = x + L.size * 0.12;
      font(L.small);
      if (p.ampm) {
        g.textAlign = 'left';
        paint(p.ampm, tx, base - L.size * 0.48);
      }
      if (p.sec) {
        g.textAlign = 'center';
        paint(p.sec[0], tx + L.sDigit / 2, base);
        paint(p.sec[1], tx + L.sDigit * 1.5, base);
      }
    }

    /** Its box on the page (CSS px), for the moon to keep out from under and for arranging. */
    rect() {
      return this.box && this.canvas.style.display !== 'none' ? { left: this.box.left, top: this.box.top, width: this.box.w, height: this.box.h } : null;
    }
  }

  LE.SkyClock = SkyClock;
  LE.SkyClock.DEFAULTS = DEFAULTS;
  LE.SkyClock.sanitize = sanitize;
  LE.SkyClock.parts = parts;
  LE.SkyClock.look = look;
  LE.SkyClock.maskAlpha = maskAlpha;
  LE.SkyClock.veilAlpha = veilAlpha;
  LE.SkyClock.NEONS = NEONS;
  LE.SkyClock.billboardShape = billboardShape;
  LE.SkyClock.depthAlpha = depthAlpha;
  LE.SkyClock.groundUnder = groundUnder;
  LE.SkyClock.depthBand = depthBand;
  LE.SkyClock.signLook = signLook;
})();
