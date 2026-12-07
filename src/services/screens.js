/*
 * The screens the wallpaper covers (3.0.0).
 *
 * The Windows app's window is the box round all the screens, and they need not be a row of alike screens: a landscape
 * screen beside a portrait one (turned upright) leaves a corner of the box that is on no screen. A 1920x1080 screen
 * beside a 1080x1920 one, top edges level as Windows puts a screen turned upright, is a 3000x1920 box with a 1920x840
 * corner no one sees. Framed on the box, the horizon (40% up it) falls below the landscape screen, which shows only sky.
 *
 * The app says where each screen is and what its taskbar covers (state.js `screens`, and ?screens= at the start);
 * without it (Lively, a browser) the page guesses from its own shape, as before: alike screens side by side when it is
 * wider than 2.5:1, each 16:9.
 *
 * Alike screens in a row are laid out exactly as before. Otherwise:
 *  - the main screen (the largest landscape one; between two about as big, Windows' main one) looks as it would on
 *    its own: its height sets the angle each pixel spans, the horizon is 40% up it, the great peak stands in its
 *    middle, the rock and the tree at its left, the road along its bottom, clear of its own taskbar (frame());
 *  - the other screens go on with the same view: one turned upright shows more sky above and more valley below;
 *  - nothing is drawn where there is no screen (frame().rects, renderer.js and the shaders' unseen());
 *  - the weather panel's corners are a screen's corners (corner()), and the clock and whatever is dragged stay on a
 *    screen (keepOn()).
 *
 * The app's form: { w, h, list: [[x, y, w, h, wx, wy, ww, wh, primary], ...] }, in screen pixels from the box's top
 * left; wx..wh is the part the taskbar leaves (Windows' working area). In the address: "3000x1920_" then each screen's
 * nine numbers joined by "." and the screens by "_".
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

  /** How many alike screens side by side a page this shape spans, without the app: as before, wider than 2.5:1. */
  function guess(W, H) {
    const a = W / Math.max(H, 1);
    return a > 2.5 ? clamp(Math.round(a / (16 / 9)), 2, 4) : 1;
  }

  /** The app's screens checked, from state.js's object or the address's text: null when not usable. */
  function sanitize(o) {
    if (typeof o === 'string') {
      const m = /^(\d+)x(\d+)((?:_[\d.]+)+)$/.exec(o.trim());
      if (!m) return null;
      o = { w: +m[1], h: +m[2], list: m[3].slice(1).split('_').map((s) => s.split('.').map(Number)) };
    }
    if (!o || typeof o !== 'object' || !(o.w > 0) || !(o.h > 0) || !Array.isArray(o.list)) return null;
    const list = [];
    for (const s of o.list.slice(0, 8)) {
      if (!Array.isArray(s) || s.length < 4 || !s.slice(0, 4).every((v) => typeof v === 'number' && isFinite(v))) return null;
      const [x, y, w, h] = s;
      if (!(w > 0 && h > 0)) return null;
      const work = s.length >= 8 && s.slice(4, 8).every((v) => typeof v === 'number' && isFinite(v)) && s[6] > 0 && s[7] > 0 ? s.slice(4, 8) : [x, y, w, h];
      list.push([x, y, w, h, ...work, s[8] ? 1 : 0]);
    }
    return list.length ? { w: o.w, h: o.h, list } : null;
  }

  /**
   * The screens on a page W x H (CSS px), from the app's `spec`, or guessed: each { left, top, width, height, right,
   * bottom, work: { left, top, right, bottom }, primary }. `taskbarCss` is what Windows' taskbar covers at the bottom of
   * each guessed screen.
   */
  function list(W, H, spec, taskbarCss = 0) {
    const box = (l, t, w, h) => ({ left: l, top: t, width: w, height: h, right: l + w, bottom: t + h });
    if (spec) {
      const kx = W / spec.w;
      const ky = H / spec.h;
      return spec.list.map((s) => {
        const r = box(s[0] * kx, s[1] * ky, s[2] * kx, s[3] * ky);
        r.work = { left: s[4] * kx, top: s[5] * ky, right: (s[4] + s[6]) * kx, bottom: (s[5] + s[7]) * ky };
        r.primary = !!s[8];
        return r;
      });
    }
    const n = guess(W, H);
    const out = [];
    for (let i = 0; i < n; i++) {
      const r = box((W * i) / n, 0, W / n, H);
      r.work = { left: r.left, top: 0, right: r.right, bottom: H - taskbarCss };
      r.primary = i === 0;
      out.push(r);
    }
    return out;
  }

  /** Alike screens in a row, covering the page: laid out as before. */
  function alike(L) {
    if (!L.length) return true;
    const a = L[0];
    const near = (u, v) => Math.abs(u - v) <= 2;
    return L.every((s) => near(s.width, a.width) && near(s.height, a.height) && near(s.top, a.top));
  }

  /** The main screen: the largest landscape one (any, when none is); of two within 5% in size, Windows' main one. */
  function main(L) {
    const wide = L.filter((s) => s.width >= s.height);
    const pool = wide.length ? wide : L;
    let best = pool[0];
    for (const s of pool) {
      const a = s.width * s.height;
      const b = best.width * best.height;
      if (a > b * 1.05 || (a > b * 0.95 && s.primary && !best.primary)) best = s;
    }
    return best;
  }

  const TREE_AT = 0.164; // across its screen, the tree stands this far from the left (as renderer.js's TREE.u, -0.672)

  /**
   * How the scene is framed on these screens (all as shares of the page, so any size of picture is framed alike):
   *   mainH      the main screen's height: the angle each pixel spans is as for a screen this tall
   *   horizonY   the horizon's height from the page's bottom
   *   centre     where the great peak stands across the page (its range is turned there), and the compass's heading
   *   treeU      where the tree stands, -1 left to 1 right (null: where it always has)
   *   roadBottom the height from the page's bottom of the main screen's bottom, which the road runs along
   *   clearCss   what the taskbar covers at the bottom of the main screen (CSS px); null: the app's taskbar setting
   *   rects      the screens, [x0, y0, x1, y1] from the bottom left, the main one first; null: the whole page is seen
   * `alike`: screens all alike in a row, framed as before.
   */
  function frame(L, W, H, horizonY) {
    if (!L.length || alike(L)) {
      return { alike: true, mainH: 1, horizonY, centre: 0.5, treeU: null, roadBottom: 0, clearCss: null, rects: null, key: 'alike' };
    }
    const M = main(L);
    const others = L.filter((s) => s !== M);
    const f = {
      alike: false,
      mainH: M.height / H,
      horizonY: 1 - (M.top + (1 - horizonY) * M.height) / H,
      centre: (M.left + M.width / 2) / W,
      treeU: (2 * (M.left + TREE_AT * M.width)) / W - 1,
      roadBottom: 1 - M.bottom / H,
      clearCss: Math.max(0, M.bottom - M.work.bottom),
      rects: [M, ...others].map((s) => [s.left / W, 1 - s.bottom / H, s.right / W, 1 - s.top / H]),
    };
    f.key = [f.mainH, f.horizonY, f.centre, f.treeU, f.roadBottom, f.clearCss, ...f.rects.flat()].map((v) => v.toFixed(4)).join(',');
    return f;
  }

  /** How much of the page's area the screens show (the share, 0 to 1). */
  function seenShare(L, W, H) {
    let a = 0;
    for (const s of L) {
      const w = Math.max(0, Math.min(s.right, W) - Math.max(s.left, 0));
      const h = Math.max(0, Math.min(s.bottom, H) - Math.max(s.top, 0));
      a += w * h;
    }
    return clamp(a / Math.max(1, W * H), 0, 1);
  }

  /** The screen most of a box lies on, or the one nearest it. */
  function under(b, L) {
    let best = null;
    let most = -Infinity;
    for (const s of L) {
      const w = Math.min(s.right, b.left + b.width) - Math.max(s.left, b.left);
      const h = Math.min(s.bottom, b.top + b.height) - Math.max(s.top, b.top);
      const a = w > 0 && h > 0 ? w * h : -Math.hypot(Math.max(0, s.left - (b.left + b.width), b.left - s.right), Math.max(0, s.top - (b.top + b.height), b.top - s.bottom));
      if (a > most) {
        most = a;
        best = s;
      }
    }
    return best;
  }

  /** A box { left, top, width, height } moved, as little as it takes, wholly onto the screen most of it is on. */
  function keepOn(b, L) {
    const s = under(b, L);
    if (!s) return { left: b.left, top: b.top };
    return {
      left: clamp(b.left, s.left, Math.max(s.left, s.right - b.width)),
      top: clamp(b.top, s.top, Math.max(s.top, s.bottom - b.height)),
    };
  }

  /**
   * Where a box w x h goes in a corner ('right-bottom' and so on): the corner of the screen furthest that way, inside
   * what its taskbar leaves, as far from its edges as the panel always is from the page's (main.css .pos-*).
   */
  function corner(pos, w, h, L) {
    const [side, end] = String(pos || 'right-bottom').split('-');
    const right = side === 'right';
    const bottom = end === 'bottom';
    let s = L[0];
    for (const t of L) {
      const x = right ? t.right - s.right : s.left - t.left;
      const y = bottom ? t.bottom - s.bottom : s.top - t.top;
      if (x > 2 || (Math.abs(x) <= 2 && y > 0)) s = t;
    }
    const k = s.work;
    return {
      left: right ? k.right - 44 - w : k.left + 44,
      top: bottom ? Math.min(k.bottom - 38, s.bottom - 86) - h : k.top + 40,
    };
  }

  let spec = null;
  let specKey = '';

  LE.Screens = {
    guess,
    sanitize,
    list,
    alike,
    main,
    frame,
    seenShare,
    under,
    keepOn,
    corner,
    TREE_AT,
    /** The app's screens (either form), or null for none: true when that changes them. */
    set(o) {
      const s = sanitize(o);
      const key = s ? JSON.stringify(s) : '';
      if (key === specKey) return false;
      spec = s;
      specKey = key;
      return true;
    },
    /** Whether the app said where the screens are. */
    known: () => !!spec,
    /** The screens on this page now (CSS px). */
    now() {
      const dpr = window.devicePixelRatio || 1;
      const tb = LE.config && LE.config.render ? (LE.config.render.taskbarPx || 0) / dpr : 0;
      return list(window.innerWidth, window.innerHeight, spec, tb);
    },
  };
})();
