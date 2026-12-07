/*
 * Moving the clock in the sky and the weather panel (3.0.0): drag them where you want them. And the sky picture: drag
 * the sky to move it, turn the mouse wheel to zoom it (its Left/right, Down/up and Zoom settings, as the app's sliders).
 *
 * In arrange mode a dashed outline with its name lies round each, and dragging one moves it. Where it is kept is a share
 * of the page ({ x, y } of its top left corner), so it stays in place at any size; the panel's is null in its corner.
 * Let go, it snaps to the screen's edges and centre lines within a few pixels, never straddles the gap between two
 * screens, and never leaves its screen: the real screens when the app says where they are (services/screens.js: a
 * landscape one beside a portrait one, say), else the page split evenly.
 *
 * Where the pointer comes from:
 *  • Lively and a browser give the page the mouse: the outlines take it (pointer events).
 *  • The Windows app's wallpaper gets no mouse at all (the desktop's icons take it). The app lays a window you cannot
 *    see over the screens, which takes the mouse, and hands the page where the pointer is and whether the button is down
 *    through state.js, polled quickly while arranging ({ arrange: { on, px, py, down, reset, wheel } }, CSS pixels;
 *    wheel counts the wheel's notches so far, towards you negative).
 * Either way the page decides what moves and where, here. It tells the app where they are in its window's title
 * ("LE layout …"), which the app keeps (settings.ini); without the app they are kept in the browser (localStorage).
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});

  const MARGIN = 24; // px from a screen's edges that it snaps to
  const SNAP = 14; // px: this near a place it snaps there
  const KEY = 'le3840.layout.v1';

  /** n screens side by side, the page split evenly. */
  function evenly(W, H, n) {
    n = Math.max(1, Math.round(n) || 1);
    const out = [];
    for (let i = 0; i < n; i++) out.push({ left: (W * i) / n, right: (W * (i + 1)) / n, top: 0, bottom: H });
    return out;
  }

  /**
   * Where a box `w` x `h` dropped at `left`, `top` goes on a page `W` x `H`: snapped to an edge or a centre line of its
   * screen when near one, and all on that screen when it fits, then on the page. `screens`: the screens' boxes ({ left,
   * top, right, bottom }, services/screens.js), or how many side by side. { left, top }.
   */
  function place(left, top, w, h, W, H, screens = 1) {
    const L = Array.isArray(screens) && screens.length ? screens : evenly(W, H, screens);
    // its screen: the one its middle is on, or the nearest
    const cx = left + w / 2;
    const cy = top + h / 2;
    let s = L[0];
    let best = Infinity;
    for (const t of L) {
      const d = Math.hypot(Math.max(0, t.left - cx, cx - t.right), Math.max(0, t.top - cy, cy - t.bottom));
      if (d < best) {
        best = d;
        s = t;
      }
    }
    const s0 = s.left;
    const s1 = s.right;
    const sw = s1 - s0;
    const t0 = s.top;
    const t1 = s.bottom;
    const near = (v, targets) => {
      let best = v;
      let d = SNAP + 1;
      for (const t of targets) {
        if (Math.abs(v - t) < d) {
          d = Math.abs(v - t);
          best = t;
        }
      }
      return best;
    };
    let x = near(left, [s0 + MARGIN, s1 - MARGIN - w, s0 + (sw - w) / 2]);
    let y = near(top, [t0 + MARGIN, t1 - MARGIN - h, t0 + (t1 - t0 - h) / 2]);
    // all of it on its own screen (when it fits), then all of it on the page
    if (w <= sw) x = Math.min(Math.max(x, s0), s1 - w);
    if (h <= t1 - t0) y = Math.min(Math.max(y, t0), t1 - h);
    x = Math.min(Math.max(x, 0), Math.max(0, W - w));
    y = Math.min(Math.max(y, 0), Math.max(0, H - h));
    return { left: Math.round(x), top: Math.round(y) };
  }

  /**
   * The title that tells the app where they are: "LE layout 3840x1080; clock l t w h x y; panel l t w h x y; picture x y
   * zoom" ("-" for none).
   */
  function title(W, H, clock, panel, picture) {
    const f = (v) => (typeof v === 'number' ? v.toFixed(4) : '-');
    const part = (name, b) => (b ? `${name} ${Math.round(b.left)} ${Math.round(b.top)} ${Math.round(b.width)} ${Math.round(b.height)} ${f(b.x)} ${f(b.y)}` : `${name} -`);
    const pic = picture ? `picture ${f(picture.x)} ${f(picture.y)} ${f(picture.zoom)}` : 'picture -';
    return `LE layout ${Math.round(W)}x${Math.round(H)}; ${part('clock', clock)}; ${part('panel', panel)}; ${pic}`;
  }

  /**
   * The sky picture's settings after a drag of dx, dy (CSS px) from `start` ({x, y, zoom}): `over` is how much wider and
   * taller it is shown than the sky it lies in (CSS px; negative when smaller), which its x and y move it within.
   */
  function dragPicture(start, dx, dy, over) {
    const clamp1 = (v) => Math.min(1, Math.max(-1, v));
    return {
      x: Math.abs(over.w) >= 1 ? clamp1(start.x - (2 * dx) / over.w) : start.x,
      y: Math.abs(over.h) >= 1 ? clamp1(start.y + (2 * dy) / over.h) : start.y,
      zoom: start.zoom,
    };
  }

  /**
   * The sky picture's box on the page, to drag it by: `L` its layout (skypic.js layout(), in the pixels of the picture
   * drawn, from its bottom left), that picture rw x rh shown in the canvas box `c` (CSS px on the page), the horizon
   * hy up it. { left, top, width, height } as shown (on the main screen, when each screen has its own), skyBottom (the
   * horizon on the page: the sky above it is what is dragged), over { w, h } (how much bigger than its box it is
   * shown, which its x and y move it within; dragPicture).
   */
  function pictureBox(L, rw, rh, c, hy) {
    const kx = rw / c.width;
    const ky = rh / c.height;
    return {
      left: c.left + L.map[2] / kx,
      top: c.top + (rh - (L.map[3] + L.dh)) / ky,
      width: L.dw / kx,
      height: L.dh / ky,
      skyBottom: c.top + (1 - hy) * c.height,
      over: { w: (L.dw - L.bw) / kx, h: (L.dh - L.bh) / ky },
    };
  }

  /** Its zoom after `notches` of the wheel (away from you positive): a tenth more or less each, from half to four times. */
  function zoomPicture(zoom, notches) {
    return Math.min(4, Math.max(0.5, Math.round(zoom * Math.pow(1.1, notches) * 1000) / 1000));
  }

  class Widgets {
    /**
     * parts: { clockRect(), panelRect() (CSS px boxes, or null when not shown), clockPos(), panelPos() ({x, y} or the
     * panel's null), moveClock({x, y}), movePanel({x, y} or null), hosted; and for the sky picture pictureRect() (null
     * without one: else its box, the sky's bottom `skyBottom`, and `over`, as dragPicture takes), picturePos() ({x, y,
     * zoom}), movePicture({x, y, zoom}) }
     */
    constructor(parts) {
      this.p = parts;
      this.arranging = false;
      this.drag = null;
      this._lines = {};
      this._timer = 0;
      this._reset = null;
      this._wheel = null;
      this._title = '';
    }

    /** Arrange mode on or off. */
    arrange(on) {
      on = !!on;
      if (on === this.arranging) return;
      this.arranging = on;
      this.drag = null;
      if (on) {
        this._timer = setInterval(() => this.refresh(), 150);
        this.refresh();
      } else {
        clearInterval(this._timer);
        for (const k of Object.keys(this._lines)) this._lines[k].remove();
        this._lines = {};
        if (this._hint) this._hint.style.display = 'none';
        this.report();
        this.save();
      }
    }

    /** The app's pointer, while it arranges: CSS px on the page, and whether the button is down; `reset` puts them back. */
    hostPointer(a) {
      if (!a || !a.on) {
        this.arrange(false);
        return;
      }
      this.arrange(true);
      if (a.reset !== undefined && a.reset !== this._reset) {
        const first = this._reset === null;
        this._reset = a.reset;
        if (!first) this.putBack();
      }
      if (typeof a.wheel === 'number') {
        if (this._wheel !== null && a.wheel !== this._wheel) this.wheel(a.wheel - this._wheel);
        this._wheel = a.wheel;
      }
      if (typeof a.px === 'number' && typeof a.py === 'number') this.pointer(a.px, a.py, !!a.down);
    }

    /** The clock and the panel back where they start, and the picture as it starts (in the middle, not zoomed). */
    putBack() {
      const d = LE.SkyClock ? LE.SkyClock.DEFAULTS : { x: 0.14, y: 0.17 };
      this.p.moveClock({ x: d.x, y: d.y });
      this.p.movePanel(null);
      if (this.p.pictureRect && this.p.pictureRect()) this.p.movePicture({ x: 0, y: 0, zoom: 1 });
      this.refresh();
    }

    /** The mouse wheel while arranging: zooms the sky picture. */
    wheel(notches) {
      if (!this.arranging || !notches || !this.p.pictureRect || !this.p.pictureRect()) return;
      const s = this.p.picturePos();
      this.p.movePicture({ x: s.x, y: s.y, zoom: zoomPicture(s.zoom, notches) });
      this.refresh();
      this.report();
    }

    boxes() {
      const c = this.p.clockRect();
      const p = this.p.panelRect();
      const cp = this.p.clockPos();
      const pp = this.p.panelPos();
      const pic = this.p.pictureRect ? this.p.pictureRect() : null;
      return {
        clock: c ? Object.assign({}, c, { x: cp.x, y: cp.y }) : null,
        panel: p ? Object.assign({}, p, pp ? { x: pp.x, y: pp.y } : {}) : null,
        picture: pic ? Object.assign({}, pic, this.p.picturePos()) : null,
      };
    }

    /** A pointer at x, y (CSS px), its button down or not: picks one up, moves it, puts it down. */
    pointer(x, y, down) {
      if (!this.arranging) return;
      if (down && !this.drag) {
        const b = this.boxes();
        // the clock is drawn under the panel: the panel first
        for (const what of ['panel', 'clock']) {
          const r = b[what];
          if (r && x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) {
            this.drag = { what, dx: x - r.left, dy: y - r.top, w: r.width, h: r.height };
            break;
          }
        }
        // anywhere else in the sky: the picture
        const pic = b.picture;
        if (!this.drag && pic && y <= pic.skyBottom) {
          this.drag = { what: 'picture', x0: x, y0: y, start: { x: pic.x, y: pic.y, zoom: pic.zoom }, over: pic.over };
        }
        if (!this.drag) this.drag = { what: null };
      } else if (this.drag && this.drag.what === 'picture') {
        const d = this.drag;
        this.p.movePicture(dragPicture(d.start, x - d.x0, y - d.y0, d.over));
        this.refresh();
      } else if (this.drag && this.drag.what) {
        const W = window.innerWidth;
        const H = window.innerHeight;
        const n = LE.Screens ? LE.Screens.now() : LE.SkyPic ? LE.SkyPic.screens(W, H) : 1;
        const d = this.drag;
        const at = place(x - d.dx, y - d.dy, d.w, d.h, W, H, n);
        const pos = { x: at.left / W, y: at.top / H };
        if (d.what === 'clock') this.p.moveClock(pos);
        else this.p.movePanel(pos);
        this.refresh();
      }
      if (!down && this.drag) {
        this.drag = null;
        this.report();
        this.save();
      }
    }

    /** The outlines where they are now, and the app told. */
    refresh() {
      if (!this.arranging) return;
      const b = this.boxes();
      for (const [what, name] of [['picture', 'Sky picture: drag the sky to move it, turn the wheel to zoom'], ['clock', 'Clock'], ['panel', 'Weather panel']]) {
        const r = b[what];
        let el = this._lines[what];
        if (!r) {
          if (el) el.style.display = 'none';
          continue;
        }
        if (!el) el = this._lines[what] = this._outline(what, name);
        if (what === 'picture') {
          // the part of it in the sky, under the others
          const top = Math.max(r.top, 0);
          const bottom = Math.min(r.top + r.height, r.skyBottom);
          const left = Math.max(r.left, 0);
          const right = Math.min(r.left + r.width, window.innerWidth);
          Object.assign(el.style, { display: '', zIndex: '39', left: `${left + 3}px`, top: `${top + 30}px`, width: `${Math.max(0, right - left - 6)}px`, height: `${Math.max(0, bottom - top - 33)}px` });
        } else {
          Object.assign(el.style, { display: '', left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 12}px`, height: `${r.height + 12}px` });
        }
        el.classList.toggle('held', !!(this.drag && this.drag.what === what));
      }
      if (!this.p.hosted) this._showHint();
      this.report();
    }

    /** Where they are, in the title, for the app (only with the app: in a browser the title is the page's name). */
    report() {
      if (!this.p.hosted) return;
      const b = this.boxes();
      const t = title(window.innerWidth, window.innerHeight, b.clock, b.panel, b.picture);
      if (t !== this._title) {
        this._title = t;
        document.title = t;
      }
    }

    /** Without the app, kept in the browser (Lively, the test page). */
    save() {
      if (this.p.hosted || !LE.storage) return;
      LE.storage.set(KEY, { clock: this.p.clockPos(), panel: this.p.panelPos() });
    }

    /** What was kept in the browser: { clock, panel } or null. */
    static load() {
      const v = LE.storage && LE.storage.get(KEY);
      return v && typeof v === 'object' ? v : null;
    }

    _outline(what, name) {
      const el = document.createElement('div');
      el.className = 'le-arrange';
      el.innerHTML = `<span>${name} · drag to move</span>`;
      // Lively and a browser: the real mouse
      el.addEventListener('pointerdown', (e) => {
        el.setPointerCapture(e.pointerId);
        this.pointer(e.clientX, e.clientY, true);
        e.preventDefault();
      });
      el.addEventListener('pointermove', (e) => {
        if (this.drag) this.pointer(e.clientX, e.clientY, true);
      });
      const up = (e) => this.pointer(e.clientX, e.clientY, false);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      el.addEventListener(
        'wheel',
        (e) => {
          e.preventDefault();
          this.wheel(e.deltaY < 0 ? 1 : -1);
        },
        { passive: false }
      );
      document.body.appendChild(el);
      return el;
    }

    _showHint() {
      if (!this._hint) {
        this._hint = document.createElement('div');
        this._hint.className = 'le-arrange-hint';
        this._hint.textContent = 'Drag the clock and the weather panel where you want them, and the sky to move your picture. Turn "Move the clock and weather" off when done.';
        document.body.appendChild(this._hint);
      }
      this._hint.style.display = '';
    }
  }

  LE.Widgets = Widgets;
  LE.Widgets.place = place;
  LE.Widgets.title = title;
  LE.Widgets.dragPicture = dragPicture;
  LE.Widgets.pictureBox = pictureBox;
  LE.Widgets.zoomPicture = zoomPicture;
  LE.Widgets.MARGIN = MARGIN;
  LE.Widgets.KEY = KEY;
})();
