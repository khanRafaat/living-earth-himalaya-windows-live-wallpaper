/*
 * The sky picture: a picture of your own in the sky, behind the mountains, the clouds, the sun, the moon and the stars
 * (composite.js shadeSky). Only pixels of open sky reach it, so the peaks stand in front of it as they do in front of the
 * sky, and the haze near the mountains can stay. This file is the part without GL: its settings, where on the screen it
 * lies, and the uniforms that say so; the renderer holds the texture (renderer.js setSkyPicture).
 *
 * How it is lit (light):
 *   sky   it takes the sky's own light: as bright as the sky where it is, warmer when the sun is low, dim at night
 *   own   it shows its own colours, as the picture is, whatever the hour (the exposure is taken back out)
 * How it goes with the sky (blend):
 *   normal  the picture in place of the sky, by the opacity
 *   glow    added to the sky's light, as a space or aurora picture would be
 *   tint    only its colours, on the sky's brightness
 *
 * Screen space is the composite's: pixels from the bottom left, the horizon at horizonY of the height, the angle across
 * linear in x and the tangent of the elevation linear in y (chunks.js cameraRay), so a picture laid flat on the screen
 * is what the shader shows.
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

  const FIT = ['fill', 'fit', 'stretch']; // cover the sky (cropping), all of it inside the sky, or stretched to it
  const SPREAD = ['span', 'each']; // one picture across all the screens, or the same picture on each
  const LIGHT = ['sky', 'own'];
  const BLEND = ['normal', 'glow', 'tint'];
  const SHOW = ['always', 'day', 'night'];
  const DEFAULTS = Object.freeze({
    on: true,
    opacity: 0.6, // 0 to 1
    fit: 'fill',
    spread: 'span',
    zoom: 1, // 0.5 to 4
    x: 0, // -1 (its left edge shows) to 1 (its right edge shows)
    y: 0, // -1 (its bottom shows) to 1 (its top shows)
    flip: false, // mirrored left to right
    light: 'sky',
    blend: 'normal',
    show: 'always',
    bright: 0, // -1 to 1: two stops down to two up
    contrast: 1, // 0.5 to 2
    sat: 1, // 0 (grey) to 2
    warm: 0, // -1 (cooler) to 1 (warmer)
    soft: 0, // 0 (sharp) to 1 (very soft)
    fade: 0.3, // 0 to 1: how far up from the mountains it fades in (to 12 degrees), so the haze there stays
  });
  const NUM = { opacity: [0, 1], zoom: [0.5, 4], x: [-1, 1], y: [-1, 1], bright: [-1, 1], contrast: [0.5, 2], sat: [0, 2], warm: [-1, 1], soft: [0, 1], fade: [0, 1] };
  const PICK = { fit: FIT, spread: SPREAD, light: LIGHT, blend: BLEND, show: SHOW };

  /** Every setting there, in range; what is missing or wrong is the default. */
  function sanitize(o) {
    const s = Object.assign({}, DEFAULTS);
    if (!o || typeof o !== 'object') return s;
    for (const k in NUM) {
      const v = Number(o[k]);
      if (o[k] !== undefined && o[k] !== null && o[k] !== '' && Number.isFinite(v)) s[k] = clamp(v, NUM[k][0], NUM[k][1]);
    }
    for (const k in PICK) if (PICK[k].includes(o[k])) s[k] = o[k];
    if (o.on !== undefined) s.on = o.on === true || o.on === 1 || o.on === '1' || o.on === 'true';
    if (o.flip !== undefined) s.flip = o.flip === true || o.flip === 1 || o.flip === '1' || o.flip === 'true';
    return s;
  }

  /** How many screens side by side a window this shape spans: as the renderer's range turn assumes, wider than 2.5:1. */
  function screens(W, H) {
    const a = W / Math.max(H, 1);
    return a > 2.5 ? clamp(Math.round(a / (16 / 9)), 2, 4) : 1;
  }

  /** The picture fitted into the box bx, by (its bottom left, pixels from the picture's bottom left), bw x bh. */
  function fitBox(s, pw, ph, bx, by, bw, bh) {
    let sx;
    let sy;
    if (s.fit === 'stretch') {
      sx = bw / pw;
      sy = bh / ph;
    } else {
      sx = sy = s.fit === 'fit' ? Math.min(bw / pw, bh / ph) : Math.max(bw / pw, bh / ph);
    }
    sx *= s.zoom;
    sy *= s.zoom;
    const dw = pw * sx;
    const dh = ph * sy;
    const x0 = bx - ((dw - bw) * (s.x + 1)) / 2;
    const y0 = by - ((dh - bh) * (s.y + 1)) / 2;
    const lod = Math.max(0, Math.log2(Math.max(1 / sx, 1 / sy)));
    return { map: [1 / dw, 1 / dh, x0, y0], lod, dw, dh, bw, bh };
  }

  /**
   * Where the picture lies: the box it fills is the sky above the horizon, across the whole width or one screen's; in it,
   * the picture at the size the fit and zoom give, moved by x and y within what overflows (or what is left over).
   * pw, ph: the picture's size in texels; W, H: the picture drawn, in pixels. Returns the map from a screen pixel inside
   * one tile to the picture's uv (uv = (p - [x0, y0]) * [1 / dw, 1 / dh]), the tile's width, the mip level that shows
   * it a texel to a pixel, the size it is shown at (dw x dh) and the box it fills (bw x bh).
   * On screens not alike (`rects`, screens.js frame(): shares of the picture, the main one first), "each screen" is a
   * box for each, from the horizon to its top: `maps` has one map for each, and tileW is 0; the rest is the main one's.
   */
  function layout(s, pw, ph, W, H, horizonY, rects = null) {
    const by = horizonY * H;
    if (rects && rects.length && s.spread === 'each') {
      const each = rects.map((r) => fitBox(s, pw, ph, r[0] * W, by, (r[2] - r[0]) * W, Math.max(r[3] * H - by, 1)));
      const m = each[0];
      return { map: m.map, maps: each.map((e) => e.map), tileW: 0, lod: m.lod, dw: m.dw, dh: m.dh, bw: m.bw, bh: m.bh, screens: rects.length };
    }
    const n = s.spread === 'each' ? screens(W, H) : 1;
    const b = fitBox(s, pw, ph, 0, by, W / n, Math.max(H - by, 1));
    return { map: b.map, tileW: b.bw, lod: b.lod, dw: b.dw, dh: b.dh, bw: b.bw, bh: b.bh, screens: n };
  }

  /**
   * The shader's uniforms for a picture (or null) and its settings, in a picture W x H. With no picture, or turned off,
   * its strength is 0 and the shader does nothing more.
   *   uPicMap   uv = (p - zw) * xy
   *   uPicMaps  on screens not alike, "each screen": a uPicMap for each screen (uScreens), and uPicTile.x is 0
   *   uPicTile  the tile's width (px), flags (1 mirrored, 2 cut at its edges: fit, or zoomed out), mip level, how far up it fades in (radians)
   *   uPicAdj   brightness (a factor on its light), contrast, saturation, warmth
   *   uPicMode  strength (the opacity), light (0 sky, 1 own), blend (0 normal, 1 glow, 2 tint), show (0 always, 1 day, 2 night)
   *   uPicMean  its average brightness (linear), which the sky's light is matched to
   */
  function uniforms(settings, pic, W, H, horizonY, rects = null) {
    const s = sanitize(settings);
    if (!pic || !s.on || s.opacity <= 0) return { uPicMode: [0, 0, 0, 0] };
    const L = layout(s, pic.w, pic.h, W, H, horizonY, rects);
    const maps = new Float32Array(16);
    if (L.maps) L.maps.slice(0, 4).forEach((m, i) => maps.set(m, i * 4));
    return {
      uPicMap: L.map,
      uPicMaps: maps,
      uPicTile: [L.tileW, (s.flip ? 1 : 0) + (s.fit === 'fit' || s.zoom < 1 ? 2 : 0), L.lod + s.soft * 5, s.fade * 0.21],
      uPicAdj: [Math.pow(2, s.bright * 2), s.contrast, s.sat, s.warm],
      uPicMode: [s.opacity, LIGHT.indexOf(s.light), BLEND.indexOf(s.blend), SHOW.indexOf(s.show)],
      uPicMean: Math.max(pic.mean || 0.18, 0.02),
    };
  }

  /** sRGB to linear light, as the shaders do (gamma 2.2, gradeColor). */
  const lin = (v) => Math.pow(v / 255, 2.2);

  /**
   * A picture ready for the GPU: drawn into a canvas no larger than maxSize on its longer side, and its average
   * brightness (linear, weighted by how opaque it is). source: an image, an ImageBitmap or a canvas, fully loaded.
   */
  function prepare(source, maxSize) {
    const w0 = source.naturalWidth || source.videoWidth || source.width;
    const h0 = source.naturalHeight || source.videoHeight || source.height;
    if (!(w0 > 0 && h0 > 0)) throw new Error('sky picture: it has no size');
    const k = Math.min(1, maxSize / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * k));
    const h = Math.max(1, Math.round(h0 * k));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(source, 0, 0, w, h);
    const small = document.createElement('canvas');
    small.width = small.height = 32;
    const gs = small.getContext('2d', { willReadFrequently: true });
    gs.drawImage(canvas, 0, 0, 32, 32);
    return { canvas, w, h, mean: meanOf(gs.getImageData(0, 0, 32, 32).data) };
  }

  /** The average brightness of RGBA bytes, linear, weighted by alpha; 0.18 for a picture with nothing in it. */
  function meanOf(px) {
    let sum = 0;
    let wsum = 0;
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3] / 255;
      if (a <= 0) continue;
      // canvas pixels are not premultiplied when read
      sum += a * (0.2126 * lin(px[i]) + 0.7152 * lin(px[i + 1]) + 0.0722 * lin(px[i + 2]));
      wsum += a;
    }
    return wsum > 0 ? sum / wsum : 0.18;
  }

  LE.SkyPic = { DEFAULTS, FIT, SPREAD, LIGHT, BLEND, SHOW, NUM, sanitize, screens, layout, uniforms, prepare, meanOf };
})();
