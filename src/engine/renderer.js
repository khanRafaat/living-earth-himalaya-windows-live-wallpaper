/*
 * Renderer — owns the WebGL2 context and schedules every pass.
 *
 *  bake      once, in strips (keeps each GPU submission short, avoids Windows TDR)
 *  shadow    progressive refresh when the sun/moon moves; double-buffered + cross-fade
 *  LUTs      transmittance + sky radiance, about once per second
 *  volume    reduced-resolution clouds/mist, temporally accumulated
 *  composite every frame, full resolution
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});
  const { Program, createTexture3D, createTexture2D, createTarget, deleteTarget } = LE.GL;
  const S = LE.shaders;
  const D2R = Math.PI / 180;

  const TRANS_W = 64;
  const TRANS_H = 32;
  const SKY_W = 256;
  const SKY_H = 128;
  const METER_W = 64;
  const METER_H = 18;
  const BAND = 16; // rows per tile band for chunked bake / shadow work
  const FENCE_NOTICED_MS = 8; // a finished frame is only noticed at the next screen refresh, half of one late on average
  const FENCE_GIVE_UP_MS = 5000; // a driver that never signals must not freeze the wallpaper for good
  const HEAD_CAP = 25; // the most a vehicle's headlights may count for, in the scene's light units (sprites.js)
  // the tree on the rock at the left: direction as a share of half the view, distance and ground height (m)
  const HILL_TIP_M = 2.6; // how far past the tree the rock reaches (ledge.js)
  const GRASS_WRAP_M = 50; // a whole number of noise tiles at the grass's wind scales (composite.js)
  const TREE = { u: -0.672, r: 28, y: -3.6, patch: 1.4 }; // near the tip of the rock, below the eye and well off, so the view stays open

  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

  /**
   * Paces heavy one-off GPU work (terrain bake, shadow passes). It keeps only one chunk in
   * flight, sized to take about one frame of GPU time. That way the GPU, which this
   * wallpaper shares with the Windows desktop, is never flooded and never trips the
   * driver watchdog. A fence tells us when a chunk is done. gl.finish() can't be used:
   * Chrome, Edge and Lively's WebView2 implement it as a flush that returns at once.
   *
   * Chunk cost is measured with a GPU timer query when the browser offers one (exact). The
   * fallback is the time from submit until the fence was seen, an upper bound that includes
   * waiting for the next frame.
   */
  class GpuPacer {
    constructor(gl, o, timerExt) {
      this.gl = gl;
      this.px = o.px;
      this.minPx = o.minPx;
      this.maxPx = o.maxPx;
      this.targetMs = o.targetMs || 16;
      this.grow = o.grow !== false; // only used without a GPU timer
      this.ext = timerExt || null;
      this.query = null;
      this.fence = null;
      this.lastPx = 0;
      this.t0 = 0;
      this.polls = 0;
      this.maxMsPerPx = 0; // worst reliable cost per pixel seen (sizes later background work)
    }

    /** Call right before the chunk's draw call. */
    begin() {
      if (!this.ext || this.query) return;
      this.query = this.gl.createQuery();
      this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.query);
    }

    /** Call right after the chunk's draw call. */
    submitted(px) {
      const gl = this.gl;
      if (this.query) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.lastPx = px;
      this.polls = 0;
      this.t0 = performance.now();
      this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    }

    /** Non-blocking. False while the previous chunk is still running on the GPU. */
    ready() {
      if (!this.fence) return true;
      const gl = this.gl;
      if (gl.getSyncParameter(this.fence, gl.SYNC_STATUS) !== gl.SIGNALED) {
        this.polls++;
        return false;
      }
      gl.deleteSync(this.fence);
      this.fence = null;
      const wallMs = performance.now() - this.t0;
      let gpuMs = -1;
      if (this.query) {
        const q = this.query;
        if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) && !gl.getParameter(this.ext.GPU_DISJOINT_EXT)) {
          gpuMs = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        }
        gl.deleteQuery(q);
        this.query = null;
      }
      const n = Math.max(1, this.lastPx);
      const up = Math.min(this.maxPx, Math.max(this.px, this.lastPx) * 1.5);
      if (gpuMs >= 0) {
        // exact: size the next chunk to the target
        this.maxMsPerPx = Math.max(this.maxMsPerPx, gpuMs / n);
        this.px = clamp((this.lastPx * this.targetMs) / Math.max(gpuMs, 0.05), this.minPx, up);
        return true;
      }
      // Fallback. Judge by elapsed time, not by the poll count: while our chunk keeps the GPU
      // busy the browser also delays the next frame callback, so a long chunk can look
      // "done at the first poll".
      if (wallMs > 25) this.maxMsPerPx = Math.max(this.maxMsPerPx, wallMs / n);
      if (!this.grow) {
        if (this.polls >= 2) this.px = Math.max(this.minPx, Math.min(this.px, this.lastPx * 0.5));
      } else if (wallMs <= 25) {
        this.px = up; // seen by an on-time next frame: there is headroom
      } else {
        this.px = clamp((this.lastPx * this.targetMs) / wallMs, this.minPx, up);
      }
      return true;
    }

    dispose() {
      const gl = this.gl;
      if (this.query) gl.deleteQuery(this.query);
      if (this.fence) gl.deleteSync(this.fence);
      this.query = null;
      this.fence = null;
    }
  }

  class Renderer {
    constructor(canvas, cfg) {
      this.canvas = canvas;
      this.cfg = cfg;
      this.gl = null;
      this.status = 'init'; // init | compiling | baking | shadow | running | lost | error
      this.progress = 0;
      this.frame = 0;
      this.quality = LE.QUALITY_LEVELS[1];
      this.onStatus = null;
      this.onError = null;
      this.onCompiled = null; // (times, ms): every program has compiled; times = ms from the start of compiling, by name
      this._compiled = false;
      this.compileTimes = {};
      this.compileDone = 0;
      this.compileTotal = 0;
      this.compileMs = 0;
      this._lutAt = -1e9;
      this._shadow = null; // progressive shadow job
      this._shadowMix = 0;
      this._fading = false;
      this._fade = 0;
      this._timer = null;
      this._frameQuery = null;
      this._frameQueryAt = -1e9;
      this.gpuFrameMs = 0; // latest measured GPU time of a frame (0 = not known)
      this._frameFence = null; // the frame last sent to the GPU, until it has finished there
      this._frameFenceAt = 0;
      this.gpuBusyMs = 0; // how long a frame takes on the GPU, smoothed (0 = not known yet)
      this.pictureBands = 8; // slow mode: how many parts a new picture is drawn in
      this.pictureAt = 0; // slow mode: when the picture now fading in was ready
      this._pictureJob = null; // slow mode: the picture being drawn
      this._area = null; // rest while you work on another screen: [x0, x1] of the width drawn again (setArea)
      // In that rest only the free part of the screen is drawn at all: [x, width] in pixels while a frame is being
      // drawn that way. WebGL keeps nothing of a frame where it is not drawn, so the part behind your work is shown
      // by a still copy laid over it (main.js, through onStill), taken from a frame drawn whole.
      this._clip = null;
      this._onScreen = false;
      // Screens not alike (a landscape one beside a portrait one): how the scene is framed on them (screens.js frame()),
      // or null: framed on the whole page as always (setFrame)
      this.screenFrame = null;
      this._stillFor = null; // the area the still copy was taken for ('x0,x1'), or null when there is none
      this.onStill = null; // (area or null): take the still copy of what is outside it now, or take it away
      this._grassAt = null; // the wind in the grass: when it last moved on, and uGrassWind
      this._grassWind = [0, 0, 0, 0];
    }

    /**
     * The browser's own window and all its tabs draw through the same GPU queue as this page, as does the
     * rest of the desktop. Frames queuing up behind each other are what makes a whole browser seem hung, on a
     * GPU that can't finish a frame in time. So only one frame is ever in flight: the main loop asks
     * frameDone() and sends nothing new until the last frame has finished.
     */
    _fenceFrame() {
      const gl = this.gl;
      if (this._frameFence !== null) gl.deleteSync(this._frameFence);
      else this._frameFenceAt = performance.now();
      this._frameFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    }

    /** Non-blocking. False while the last frame is still on the GPU. */
    frameDone() {
      const f = this._frameFence;
      if (f === null) return true;
      const gl = this.gl;
      const waited = performance.now() - this._frameFenceAt;
      if (!gl.isContextLost() && gl.getSyncParameter(f, gl.SYNC_STATUS) !== gl.SIGNALED && waited < FENCE_GIVE_UP_MS) return false;
      gl.deleteSync(f);
      this._frameFence = null;
      const ms = Math.max(waited - FENCE_NOTICED_MS, 0);
      this.gpuBusyMs = this.gpuBusyMs ? this.gpuBusyMs + (ms - this.gpuBusyMs) * 0.2 : ms;
      return true;
    }

    // ---------------------------------------------------------------- setup
    init() {
      const gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance', // a dedicated GPU where the PC has one
      });
      if (!gl) throw new Error('WebGL 2 is not available on this system.');
      if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
        throw new Error('This GPU cannot render to floating-point textures (EXT_color_buffer_float).');
      }
      this.gl = gl;
      this.floatTargets = !!gl.getExtension('EXT_color_buffer_float');
      this.timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      // compile in the background instead of freezing the page (polled in render())
      this.parallelExt = gl.getExtension('KHR_parallel_shader_compile');
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);

      const V = S.vertex;
      const X = this.parallelExt;
      this._compileT0 = nowMs();
      this.compileTimes = {};
      this.prog = {
        bake: new Program(gl, V, S.bake(), 'bake', X),
        shadow: new Program(gl, V, S.shadow(), 'shadow', X),
        trans: new Program(gl, V, S.transLUT(), 'transLUT', X),
        sky: new Program(gl, V, S.skyLUT(), 'skyLUT', X),
        volume: new Program(gl, V, S.volume(), 'volume', X),
        composite: new Program(gl, V, S.composite(), 'composite', X),
        sprites: new Program(gl, S.spriteVertex, S.spriteFragment(), 'sprites', X),
        fade: new Program(gl, V, S.fade(), 'fade', X),
        fadeRain: new Program(gl, V, S.fadeRain(), 'fadeRain', X),
        roadHeights: new Program(gl, V, S.roadHeights(), 'roadHeights', X),
        noise3D: new Program(gl, V, S.noise3D(), 'noise3D', X),
        noise2D: new Program(gl, V, S.noise2D(), 'noise2D', X),
        adapt: new Program(gl, V, S.adapt(), 'adapt', X),
        // the tree on the rock, and falling leaves (foreground.js)
        treeLight: new Program(gl, V, S.treeLight(), 'treeLight', X),
        treeBark: new Program(gl, S.treeBarkVertex(), S.treeFragment(), 'treeBark', X),
        treeLeaf: new Program(gl, S.treeLeafVertex(), S.treeFragment(), 'treeLeaf', X),
        treeFlag: new Program(gl, S.treeFlagVertex(), S.treeFragment(), 'treeFlag', X),
        treeDrift: new Program(gl, S.treeDriftVertex(), S.treeDriftFragment(), 'treeDrift', X),
        treeComp: new Program(gl, S.treeCompVertex, S.treeComp(), 'treeComp', X),
        // the goats on the rock by the tree (goats.js)
        goat: new Program(gl, S.goatVertex(), S.goatFragment(), 'goat', X),
        goatShadow: new Program(gl, S.treeCompVertex, S.goatShadow(), 'goatShadow', X),
      };
      // Chunks well under a screen refresh, so the desktop and the browser's own window get a turn on the GPU
      // in every refresh while the scene is prepared
      const T = this.timerExt;
      this._bakePacer = new GpuPacer(gl, { px: 4096, minPx: 1024, maxPx: 262144, targetMs: 12 }, T);
      this._shadowPacer = new GpuPacer(gl, { px: 16384, minPx: 2048, maxPx: 524288, targetMs: 12 }, T);
      // background shadow refreshes while running: ~4 ms of GPU per frame
      this._bgPacer = new GpuPacer(gl, { px: 8192, minPx: 1024, maxPx: 131072, targetMs: 4, grow: false }, T);
      this._bgStartPx = 8192;
      this.meter = createTarget(gl, METER_W, METER_H, [{ fmt: 'rgba16f', filter: gl.LINEAR }]);
      gl.bindTexture(gl.TEXTURE_2D, this.meter.tex[0]);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      this.adaptA = createTarget(gl, 1, 1, [{ fmt: 'rgba16f', filter: gl.NEAREST }]);
      this.adaptB = createTarget(gl, 1, 1, [{ fmt: 'rgba16f', filter: gl.NEAREST }]);
      this.adaptValue = 1;
      // instanced sprites (birds, smoke, meteors, satellites)
      this.spriteVAO = gl.createVertexArray();
      this.spriteBuf = gl.createBuffer();
      gl.bindVertexArray(this.spriteVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBuf);
      gl.bufferData(gl.ARRAY_BUFFER, LE.Life.MAX * LE.Life.FLOATS * 4, gl.DYNAMIC_DRAW);
      for (let i = 0; i < LE.Life.FLOATS / 4; i++) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, 4, gl.FLOAT, false, LE.Life.FLOATS * 4, i * 16);
        gl.vertexAttribDivisor(i, 1);
      }
      gl.bindVertexArray(this.vao);
      this.life = null;
      this.fg = new LE.Foreground(this);
      this.goats = new LE.Goats(this);

      this.transLUT = createTarget(gl, TRANS_W, TRANS_H, [{ fmt: 'rgba16f', filter: gl.LINEAR }]);
      this.skyLUT = createTarget(gl, SKY_W, SKY_H, [
        { fmt: 'rgba16f', filter: gl.LINEAR, wrapS: gl.REPEAT, wrapT: gl.CLAMP_TO_EDGE },
      ]);
      // the sky picture (skypic.js): a clear texel until there is one, so its sampler always has a texture of its kind
      this._picNone = createTexture2D(gl, 1, 1, 'rgba8');
      if (this.skyPic) this._uploadSkyPicture(this.skyPic);
      this._setStatus('compiling');
    }

    /**
     * A picture of your own in the sky (skypic.js), or null for none. pic: what LE.SkyPic.prepare gives, kept so a new
     * GL context can have it again. It shows from the next picture of the scene on; the settings are cfg.sky.
     */
    setSkyPicture(pic) {
      const gl = this.gl;
      if (this._picTex && gl) gl.deleteTexture(this._picTex);
      this._picTex = null;
      this.skyPic = pic || null;
      if (pic && gl) this._uploadSkyPicture(pic);
      this.forgetPictures();
    }

    _uploadSkyPicture(pic) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      // premultiplied, so a see-through picture's edges stay clean as it is made smaller; bottom row first, as GL counts
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, pic.canvas);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.generateMipmap(gl.TEXTURE_2D);
      this._picTex = t;
    }

    /**
     * Which pixels of a box of the picture are open sky, for the clock in the sky (skyclock.js), which stands behind the
     * land. x, y, w, h: the picture's pixels from its top left. A Uint8Array row by row from the top, 1 for sky and 0
     * for land; null when the bake can't be read. Read back from the bake as _findLedge does: once per bake and per move
     * of the clock, never per frame.
     */
    skyMask(x, y, w, h) {
      const d = this.depthMap(x, y, w, h);
      if (!d) return null;
      const out = new Uint8Array(d.length);
      for (let i = 0; i < d.length; i++) out[i] = d[i] < 0 ? 1 : 0;
      return out;
    }

    /**
     * How far off the land is in each pixel of a part of the picture (renderer pixels from the top left): km, or -1 for
     * open sky; rows from the top. From the bake's G-buffer, so only after the land is shaped; null before. The neon
     * billboard (skyclock.js) stands at a distance: nearer land hides it, farther land does not.
     */
    depthMap(x, y, w, h) {
      const gl = this.gl;
      if (!gl || !this.gbuf || !this.floatTargets || this.status !== 'running') return null;
      x = clamp(Math.round(x), 0, this.w - 1);
      y = clamp(Math.round(y), 0, this.h - 1);
      w = Math.min(Math.round(w), this.w - x);
      h = Math.min(Math.round(h), this.h - y);
      if (w < 1 || h < 1) return null;
      const g0 = new Float32Array(w * h * 4);
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(x, this.h - y - h, w, h, gl.RGBA, gl.FLOAT, g0);
      } catch (e) {
        return null;
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      const out = new Float32Array(w * h);
      for (let r = 0; r < h; r++) {
        const from = (h - 1 - r) * w; // GL's rows go up from the bottom
        for (let i = 0; i < w; i++) out[r * w + i] = g0[(from + i) * 4 + 2];
      }
      return out;
    }

    /**
     * How much of the light from beyond gets through the clouds and mist in front of a box of the picture (renderer
     * pixels from the top left): the volume pass's transmittance, 1 clear to 0 behind thick cloud, at the volume's own
     * coarse size. For the clock in the sky, which clouds pass in front of (skyclock.js).
     *
     * Read back without ever waiting on the GPU: a call starts a read into a pixel-pack buffer, fenced, when none is in
     * flight and the volume has been drawn again since the last one (or the box moved), and returns the last finished
     * read for this box: { T (rows from the top), w, h, sx, sy, sw, sh (the box within it, in its pixels), seq }; null
     * before there is one. While the scene holds still there is no volume pass, so no read at all.
     */
    cloudVeil(x, y, w, h) {
      const gl = this.gl;
      if (!gl || gl.isContextLost() || !this.volA || !this.floatTargets || this.status !== 'running' || !(this.w > 0)) return null;
      const s = this.vw / this.w;
      const vx = clamp(Math.floor(x * s), 0, this.vw - 1);
      const vy = clamp(Math.floor(y * s), 0, this.vh - 1);
      const vw = Math.min(Math.ceil((x + w) * s), this.vw) - vx;
      const vh = Math.min(Math.ceil((y + h) * s), this.vh) - vy;
      if (vw < 1 || vh < 1) return null;
      const key = `${vx},${vy},${vw},${vh}`;
      const R = this._veil || (this._veil = { buf: null, bytes: 0, fence: null, at: -1, key: '', rw: 0, rh: 0, last: null, seq: 0 });
      // the read in flight: done yet?
      if (R.fence && gl.getSyncParameter(R.fence, gl.SYNC_STATUS) === gl.SIGNALED) {
        gl.deleteSync(R.fence);
        R.fence = null;
        const px = new Float32Array(R.rw * R.rh * 4);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, R.buf);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        const T = new Float32Array(R.rw * R.rh);
        for (let r = 0; r < R.rh; r++) {
          const from = (R.rh - 1 - r) * R.rw; // GL's rows go up from the bottom
          for (let i = 0; i < R.rw; i++) T[r * R.rw + i] = clamp(px[(from + i) * 4 + 3], 0, 1);
        }
        R.last = { T, w: R.rw, h: R.rh, key: R.key, seq: ++R.seq };
      }
      // a new one: the volume drawn again since the last (it moves only then), or the box moved
      const passes = this._volPasses || 0;
      if (!R.fence && (passes !== R.at || key !== R.key)) {
        const bytes = vw * vh * 16;
        try {
          if (!R.buf || R.bytes < bytes) {
            if (R.buf) gl.deleteBuffer(R.buf);
            R.buf = gl.createBuffer();
            R.bytes = bytes;
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, R.buf);
            gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
          } else gl.bindBuffer(gl.PIXEL_PACK_BUFFER, R.buf);
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.volA.fbo);
          gl.readBuffer(gl.COLOR_ATTACHMENT0);
          gl.readPixels(vx, this.vh - vy - vh, vw, vh, gl.RGBA, gl.FLOAT, 0);
          R.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
          gl.flush();
          R.at = passes;
          R.key = key;
          R.rw = vw;
          R.rh = vh;
        } catch (e) {
          return null;
        } finally {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
      }
      const L = R.last;
      if (!L || L.key !== key) return null;
      return { T: L.T, w: L.w, h: L.h, sx: x * s - vx, sy: y * s - vy, sw: w * s, sh: h * s, seq: L.seq };
    }

    /** The largest picture side the sky picture is kept at: the GPU's limit, and no more than 4096. */
    skyPictureMax() {
      return this.gl ? Math.min(4096, this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE)) : 4096;
    }

    /** The sky picture's uniforms for this frame (skypic.js), and its texture. */
    _skyPictureUniforms(p) {
      const u = LE.SkyPic.uniforms(this.cfg.sky, this._picTex ? this.skyPic : null, this.w, this.h, this.horizonY(), this.screenFrame ? this.screenFrame.rects : null);
      for (const k in u) p.set(k, u[k]);
      return this._picTex || this._picNone;
    }

    /**
     * True once every program has compiled, been checked, and the noise textures exist. Until then it counts the
     * programs done (progress = done / all, for the start screen: a count that keeps moving tells a slow first start
     * from a stuck one) and notes when each one was done, in ms from the start of compiling.
     */
    _pollCompile() {
      if (this._compiled) return true;
      const names = Object.keys(this.prog);
      const t = nowMs() - this._compileT0;
      let done = 0;
      for (const k of names) {
        if (!(k in this.compileTimes) && this.prog[k].ready()) this.compileTimes[k] = Math.round(t);
        if (k in this.compileTimes) done++;
      }
      this.compileTotal = names.length;
      this.compileDone = done;
      if (done < names.length) {
        const p = done / names.length;
        if (p !== this.progress) {
          this.progress = p;
          if (this.onStatus) this.onStatus(this.status, p);
        }
        return false;
      }
      for (const k in this.prog) this.prog[k].finalize(); // throws with the compile log on error
      this._makeNoise();
      this._compiled = true;
      this.compileMs = Math.round(t);
      if (this.onCompiled) this.onCompiled(this.compileTimes, this.compileMs);
      return true;
    }

    _makeNoise() {
      const gl = this.gl;
      // 3D: 64³ Perlin-Worley / Worley / mist channels
      const N3 = 64;
      this.noise3D = createTexture3D(gl, N3, 'rgba8', { filter: gl.LINEAR });
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
      gl.viewport(0, 0, N3, N3);
      gl.useProgram(this.prog.noise3D.p);
      this.prog.noise3D.set('uSize', N3);
      for (let z = 0; z < N3; z++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.noise3D, 0, z);
        this.prog.noise3D.set('uSlice', z);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      // 2D: 256² tileable fbm / worley
      const N2 = 256;
      this.noise2D = createTexture2D(gl, N2, N2, 'rgba8', { filter: gl.LINEAR, wrapS: gl.REPEAT, wrapT: gl.REPEAT });
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.noise2D, 0);
      gl.viewport(0, 0, N2, N2);
      gl.useProgram(this.prog.noise2D.p);
      this.prog.noise2D.set('uSize', N2);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.bindTexture(gl.TEXTURE_2D, this.noise2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
    }

    /** Allocate size-dependent targets and start a fresh bake. */
    resize(w, h) {
      const gl = this.gl;
      this.w = w;
      this.h = h;
      this.canvas.width = w;
      this.canvas.height = h;
      deleteTarget(gl, this.gbuf);
      deleteTarget(gl, this.shadowA);
      deleteTarget(gl, this.shadowB);
      deleteTarget(gl, this.pictureA);
      deleteTarget(gl, this.pictureB);
      deleteTarget(gl, this.pictureNext);
      this.pictureA = this.pictureB = this.pictureNext = null;
      this._pictureReady = false;
      this._pictureJob = null;
      this.gbuf = createTarget(gl, w, h, [
        { fmt: 'rgba16f', filter: gl.NEAREST },
        { fmt: 'rgba8', filter: gl.NEAREST },
        { fmt: 'rgba16f', filter: gl.NEAREST },
        { fmt: 'rgba8', filter: gl.NEAREST },
      ]);
      this.shadowA = createTarget(gl, w, h, [{ fmt: 'r8', filter: gl.NEAREST }]);
      this.shadowB = createTarget(gl, w, h, [{ fmt: 'r8', filter: gl.NEAREST }]);
      this._allocVolume();
      this._layTree(true);
      if (this._compiled) this._startBake(); // otherwise the bake starts when compiling finishes
    }

    /**
     * The tree's place on the rock and the box it is drawn in follow the view (foreground.js resize). The screens' frame
     * is set just after the first resize, and a new frame may keep the size, so a bake for a new view lays it out again
     * (3.0.0: on a landscape screen beside a portrait one the tree stood off the rock, its crown cut by an old box).
     */
    _layTree(always) {
      if (!this.fg) return;
      const key = [this.w, this.h, this.horizonY(), this._hfov(this.w, this.h), this.screenFrame ? this.screenFrame.key : ''].join('|');
      if (!always && key === this._treeView) return;
      this._treeView = key;
      this.fg.resize(this.w, this.h);
    }

    _allocVolume() {
      const gl = this.gl;
      deleteTarget(gl, this.volA);
      deleteTarget(gl, this.volB);
      const s = this.quality.volScale;
      this.vw = Math.max(16, Math.round(this.w * s));
      this.vh = Math.max(16, Math.round(this.h * s));
      this.volA = createTarget(gl, this.vw, this.vh, [{ fmt: 'rgba16f', filter: gl.NEAREST }]);
      this.volB = createTarget(gl, this.vw, this.vh, [{ fmt: 'rgba16f', filter: gl.NEAREST }]);
      this._volWarm = 0;
    }

    setQuality(q) {
      const prevScale = this.quality.volScale;
      this.quality = q;
      if (this.gl && this.w && q.volScale !== prevScale) {
        this._allocVolume();
        this._holdExposure = true; // the new volume buffers warm up, but the picture's brightness must not jump
      }
    }

    /** Scene parameters that require a re-bake (seed, camera). Changing the view
     *  direction does not: the landscape stays, only the real sky turns around it. */
    sceneKey() {
      const r = this.cfg.render;
      return [r.seed, r.cameraAltitude, r.horizonY, r.maxHFovDeg, this.cfg.road !== false, this.rockOn(), Math.round(r.taskbarPx || 0), this.screenFrame ? this.screenFrame.key : ''].join('|');
    }

    /**
     * How the scene is framed on the screens (src/services/screens.js frame()). Alike screens in a row, or none known:
     * on the whole page, as always. Otherwise the main screen looks as it would on its own and the others go on with
     * the same view; a change bakes the land again (it is in sceneKey).
     */
    setFrame(f) {
      this.screenFrame = f && !f.alike ? f : null;
    }

    /** The horizon's height, a share of the picture from its bottom. */
    horizonY() {
      return this.screenFrame ? this.screenFrame.horizonY : this.cfg.render.horizonY;
    }

    /** The view's width in radians for a picture w x h: about 39.5 degrees for each screen-height across (the main
     *  screen's, when the screens are not alike), from 60 up to maxHFovDeg. */
    _hfov(w, h) {
      const r = this.cfg.render;
      const k = this.screenFrame ? this.screenFrame.mainH : 1;
      return Math.min(r.maxHFovDeg, Math.max(60, (w / Math.max(1, h) / k) * 39.5)) * D2R;
    }

    /** How far the compass is turned at the middle of the picture (degrees): on screens not alike, the great range
     *  is turned to the main screen's middle, and the compass with it, so the sun rises behind it as on one screen. */
    headingShift() {
      return this.screenFrame ? this.rangeTurn() / D2R : 0;
    }

    /**
     * How many rows at the bottom of the picture the road keeps clear of: Windows' taskbar covers them (the app says how
     * tall it is, in screen pixels; otherwise 48, Windows 11's at 100 %), and a margin above it.
     */
    clearRows() {
      const f = this.screenFrame;
      const css = (f && f.clearCss != null ? f.clearCss : (this.cfg.render.taskbarPx || 0) / ((typeof window !== 'undefined' && window.devicePixelRatio) || 1)) + 14;
      const cssH = (this.canvas && this.canvas.clientHeight) || (typeof window !== 'undefined' && window.innerHeight) || this.h;
      return (css * this.h) / Math.max(cssH, 1);
    }

    /** The rock at the left (ledge.js), with the tree, the flags and the goats on it. Turning it off bakes the land again. */
    rockOn() {
      return this.cfg.render.rock !== false;
    }

    rebake() {
      if (this.gl && this.w && this._compiled) this._startBake();
    }

    // ---- chunked full-screen work: tiles of BAND rows, or whole rows when the budget allows
    _newJob() {
      return { x: 0, y: 0, done: 0 };
    }

    _nextRect(job, px) {
      const w = this.w;
      const h = this.h;
      px = Math.max(1, Math.round(px));
      if (job.x === 0 && px >= w * BAND) return [0, job.y, w, Math.min(h - job.y, Math.floor(px / w))];
      const rows = Math.min(BAND, h - job.y);
      return [job.x, job.y, Math.min(w - job.x, Math.max(64, Math.round(px / rows))), rows];
    }

    _advance(job, r) {
      job.done += r[2] * r[3];
      job.x += r[2];
      if (job.x >= this.w) {
        job.x = 0;
        job.y += r[3];
      }
    }

    _setStatus(s) {
      this.status = s;
      if (this.onStatus) this.onStatus(s, this.progress);
    }

    _startBake() {
      this._pictureReady = false;
      this._pictureJob = null;
      this._bakeJob = this._newJob();
      this._shadow = null;
      this._shadowMix = 0;
      this._fading = false;
      this._sceneKey = this.sceneKey();
      this._layTree();
      this._layRoad();
      this._findPeaks();
      this._planFlyingSite();
      this.progress = 0;
      this._setStatus('baking');
    }

    /** The ground height at a list of points. pts = [x, z, ...] in km, packed in a texture of w by h. */
    _groundHeights(pts, w, h) {
      const gl = this.gl;
      const p = this.prog.roadHeights;
      const src = LE.GL.createTexture2D(gl, w, h, 'rg32f');
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RG, gl.FLOAT, pts);
      const target = createTarget(gl, w, h, [{ fmt: 'rgba32f', filter: gl.NEAREST }]);
      this._target(target, w, h);
      gl.useProgram(p.p);
      this._camera(p, this.w, this.h);
      this._bind(p, { uPts: src });
      this._draw();
      const out = new Float32Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, out);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      deleteTarget(gl, target);
      gl.deleteTexture(src);
      const heights = new Float32Array(w * h);
      for (let i = 0; i < w * h; i++) heights[i] = out[i * 4];
      return heights;
    }

    /** Lays the road for this landscape and gives the bake its map. A failure only costs the road. */
    _layRoad() {
      const gl = this.gl;
      if (this.roadMap) gl.deleteTexture(this.roadMap);
      this.roadMap = null;
      this.road = null;
      if (this.cfg.road !== false && this.floatTargets) {
        try {
          const R = LE.Road;
          const v = this.viewInfo();
          const heights = this._groundHeights(R.gridPoints(), R.GRID.na, R.GRID.nr);
          // along the bottom of the picture, or of the main screen when the screens are not alike
          const bottom = (this.screenFrame ? this.screenFrame.roadBottom : 0) * v.h - v.horizonY * v.h;
          const line = R.plan(heights, v.camY, bottom * v.pxAng, (bottom + this.clearRows()) * v.pxAng);
          const n = line.length / 2;
          const w = 1024;
          const h = Math.ceil(n / w);
          const pts = new Float32Array(w * h * 2);
          pts.set(line);
          const road = R.finish(line, this._groundHeights(pts, w, h));
          const map = R.vectorMap(road);
          this.roadMap = LE.GL.createTexture2D(gl, map.w, map.h, 'rg16f', { filter: gl.LINEAR });
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, map.w, map.h, gl.RG, gl.FLOAT, map.data);
          this.roadBox = map.box;
          this.road = road;
        } catch (e) {
          console.warn('road: not laid', e);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
      }
      if (this.life) this.life.setRoad(this.road);
    }

    /**
     * The summits that fly banner clouds (volume.js): the tallest, steepest ones in view, at most four and well apart.
     * Found from the land itself once per bake, so they follow the landscape variation and the turn of the range. The
     * land is sampled on a polar grid over the view, every local top above 6 km is looked at again closely, and the
     * ones the picture shows biggest and sharpest are kept. A failure only costs the banner clouds.
     */
    _findPeaks() {
      this.peaks = [];
      if (!this.floatTargets) return;
      try {
        const v = this.viewInfo();
        const camY = v.camY;
        const half = v.hfov / 2 - 2 * D2R;
        const NA = 320, NR = 128, R0 = 12, R1 = 50;
        const da = (2 * half) / NA, dr = (R1 - R0) / NR;
        const pts = new Float32Array(NA * NR * 2);
        for (let j = 0; j < NR; j++) {
          for (let i = 0; i < NA; i++) {
            const a = -half + (i + 0.5) * da, r = R0 + (j + 0.5) * dr;
            pts[(j * NA + i) * 2] = Math.sin(a) * r;
            pts[(j * NA + i) * 2 + 1] = Math.cos(a) * r;
          }
        }
        const h = this._groundHeights(pts, NA, NR);
        const real = (k, r) => h[k] + (r * r) / (2 * 6371); // the land's own height, without the earth's curve
        // local tops: the highest point within 1.8 km
        const tops = [];
        for (let j = 0; j < NR; j++) {
          const r = R0 + (j + 0.5) * dr;
          const nj = Math.ceil(1.8 / dr), ni = Math.ceil(1.8 / (r * da));
          for (let i = 0; i < NA; i++) {
            const k = j * NA + i;
            if (real(k, r) < 6) continue;
            let top = true;
            for (let y = Math.max(0, j - nj); y <= Math.min(NR - 1, j + nj) && top; y++) {
              for (let x = Math.max(0, i - ni); x <= Math.min(NA - 1, i + ni); x++) {
                const kk = y * NA + x;
                if (kk !== k && (h[kk] > h[k] || (h[kk] === h[k] && kk < k))) { top = false; break; }
              }
            }
            if (top) tops.push({ i, j, k, r, a: -half + (i + 0.5) * da });
          }
        }
        tops.sort((p, q) => h[q.k] - h[p.k]);
        tops.length = Math.min(tops.length, 16);
        if (!tops.length) return;
        // look again closely round each, 40 m apart
        const F = 16, step = 0.04;
        const fine = new Float32Array(F * F * tops.length * 2);
        tops.forEach((t, n) => {
          const cx = Math.sin(t.a) * t.r, cz = Math.cos(t.a) * t.r;
          for (let y = 0; y < F; y++) {
            for (let x = 0; x < F; x++) {
              const o = ((n * F + y) * F + x) * 2;
              fine[o] = cx + (x - (F - 1) / 2) * step;
              fine[o + 1] = cz + (y - (F - 1) / 2) * step;
            }
          }
        });
        const hf = this._groundHeights(fine, F * F, tops.length);
        const found = tops.map((t, n) => {
          let best = n * F * F;
          for (let m = n * F * F; m < (n + 1) * F * F; m++) if (hf[m] > hf[best]) best = m;
          const x = fine[best * 2], z = fine[best * 2 + 1], y = hf[best];
          const r = Math.hypot(x, z), a = Math.atan2(x, z);
          const el = Math.atan2(y - camY, r);
          // how sharply it stands up: its height over the ring 1.5 km round it
          let ring = 0;
          for (let q = 0; q < 8; q++) {
            const rx = x + 1.5 * Math.sin((q * Math.PI) / 4), rz = z + 1.5 * Math.cos((q * Math.PI) / 4);
            const ri = Math.round((Math.atan2(rx, rz) + half) / da - 0.5), rj = Math.round((Math.hypot(rx, rz) - R0) / dr - 0.5);
            ring += h[Math.min(NR - 1, Math.max(0, rj)) * NA + Math.min(NA - 1, Math.max(0, ri))] / 8;
          }
          const drop = y - ring;
          // hidden behind a nearer ridge? (its own slopes within 1.2 km don't count)
          let seen = true;
          for (let jj = 0; jj < NR && seen; jj++) {
            const rr = R0 + (jj + 0.5) * dr;
            if (rr > r - 1.2) break;
            if (Math.atan2(h[jj * NA + t.i] - camY, rr) > el + 0.002) seen = false;
          }
          return { x, y, z, r, a, el, drop, seen };
        });
        // the ones the picture shows biggest and sharpest, at least 7 degrees apart
        const score = (p) => p.el * Math.min(1, Math.max(0, (p.drop - 0.25) / 0.9));
        const keep = [];
        for (const p of found.filter((f) => f.seen && f.drop > 0.3).sort((p, q) => score(q) - score(p))) {
          if (keep.length < 4 && keep.every((k) => Math.abs(k.a - p.a) > 7 * D2R)) keep.push(p);
        }
        keep.forEach((p, n) => {
          // each its own rhythm, from where it stands
          const u = Math.abs(Math.sin(p.x * 12.9898 + p.z * 78.233) * 43758.5453) % 1;
          p.periods = [1200 + 1500 * u, 1700 + 1300 * ((u * 7.3) % 1)];
          p.phases = [u * 40, u * 17 + n];
          p.sharp = Math.min(1, 0.55 + 0.45 * Math.min(1, (p.drop - 0.3) / 1.0));
          p.seed = 13.7 * (n + 1) + u * 50;
        });
        this.peaks = keep;
      } catch (e) {
        console.warn('banner clouds: no peaks found', e);
        this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      }
    }

    /**
     * Banner clouds now. How much each summit makes: the weather's share (environment.js, `banner`), how sharply the
     * peak stands up, and a slow rhythm of its own (20 to 50 minutes of real time), so they form and dissolve one by one instead
     * of all together. They stream along the wind at the clouds, the wind the deck drifts with, and grow longer as
     * it blows harder.
     */
    bannerState(state) {
      const out = [];
      if (this.cfg.banners === false || !this.peaks || !this.peaks.length) return out;
      const w = state.weather;
      const amount = Math.max(w.banner || 0, this.bannerForce || 0);
      if (amount <= 0.01) return out;
      const kmh = Math.hypot(w.deckX || 0, w.deckZ || 0);
      const wx = kmh > 0.5 ? w.deckX / kmh : 1, wz = kmh > 0.5 ? w.deckZ / kmh : 0;
      // real seconds, not the scene's clock: in a time-lapse or the demo they must not flicker on and off
      const t = state.time;
      for (const p of this.peaks) {
        const beat = 0.5 + 0.5 * Math.sin(t / p.periods[0] * 2 * Math.PI + p.phases[0]) * Math.cos(t / p.periods[1] * 2 * Math.PI + p.phases[1]);
        // even in the best weather each one is gone for part of its rhythm
        const x = amount * p.sharp * (0.25 + 0.95 * beat);
        const s = Math.min(1, Math.max(0, (x - 0.35) / 0.4));
        const strength = s * s * (3 - 2 * s);
        if (strength < 0.02) continue;
        const len = (1.6 + 2.6 * Math.min(1, Math.max(0, (kmh - 10) / 50))) * (0.6 + 0.4 * strength);
        out.push({ p, strength, len, wx, wz });
      }
      return out;
    }

    _bannerUniforms(p, state) {
      const list = this.bannerState(state);
      // how far the air has flowed through them (km, real time at the cloud wind's speed), wrapped at 2 km, where
      // their noise repeats along the wind, so the wrap never shows
      const w = state.weather;
      const kmh = Math.hypot(w.deckX || 0, w.deckZ || 0);
      // (up to 30 s a step, as the deck's drift: at rest a scene is drawn only every 2 s, and with 1 s counted of
      // each the banners crept at half speed and looked stuck. Faster with the cloud speed setting, as the deck.)
      const dt = this._bannerT == null ? 0 : Math.min(Math.max(state.time - this._bannerT, 0), 30);
      this._bannerT = state.time;
      const speed = Math.min(Math.max((this.cfg.atmosphere && this.cfg.atmosphere.cloudSpeed) || 1, 0.5), 12);
      this._bannerFlow = ((this._bannerFlow || 0) + (dt * kmh * speed) / 3600) % 2;
      // the eddy behind the summit turns the cloud over (km of noise, upwards), wind or not; wrapped at 25 km,
      // where the noise repeats (x3.0, x2.2 and x7.04 per km)
      this._bannerChurn = ((this._bannerChurn || 0) + dt * speed * LE.Renderer.BANNER_CHURN) % 25;
      p.set('uBannerFlow', [this._bannerFlow, this._bannerChurn]);
      p.set('uBanners', list.length);
      if (!list.length) return;
      const A = new Float32Array(16), B = new Float32Array(16);
      list.forEach((b, i) => {
        A.set([b.p.x, b.p.y, b.p.z, b.strength], i * 4);
        B.set([b.wx, b.wz, b.len, b.p.seed], i * 4);
      });
      p.set('uBannerA', A);
      p.set('uBannerB', B);
    }

    /** What the bake and the shadows need to know of the road. Returns the textures to bind. */
    _roadUniforms(p) {
      this._flyUniforms(p); // (the paragliders' meadows are cut into the forest as the road is)
      p.set('uRoadOn', this.roadMap ? 1 : 0);
      if (!this.roadMap) return {};
      p.set('uRoadBox', this.roadBox);
      return { uRoadMap: this.roadMap };
    }

    // ---------------------------------------------------------------- uniforms
    _camera(prog, w, h) {
      const r = this.cfg.render;
      const hfov = this._hfov(w, h);
      prog.set('uRes', [w, h]);
      prog.set('uHFov', hfov);
      prog.set('uHorizonY', this.horizonY());
      // where the screens are: nothing is worked out off them (chunks.js unseen)
      const rects = this.screenFrame ? this.screenFrame.rects : null;
      prog.set('uScreenN', rects ? Math.min(4, rects.length) : 0);
      if (rects) {
        const a = new Float32Array(16);
        rects.slice(0, 4).forEach((q, i) => a.set(q, i * 4));
        prog.set('uScreens', a);
      }
      prog.set('uCamPos', [0, r.cameraAltitude, 0]);
      const seed = r.seed | 0;
      prog.set('uSeedOff', [((seed * 127.1) % 1000) + 13.7, ((seed * 311.7) % 1000) + 41.3]);
      const turn = this.rangeTurn(w, h);
      prog.set('uRangeTurn', [Math.cos(turn), Math.sin(turn)]);
    }

    /** How far the great range is turned (radians, positive to the right). A window this wide spans two screens side
     *  by side (as the card in main.js assumes), and the sharpest peak would stand on the bezel between them. A
     *  resize bakes the land again, so this follows the window. On screens not alike: to the main screen's middle. */
    rangeTurn(w = this.w, h = this.h) {
      if (this.screenFrame) return (this.screenFrame.centre - 0.5) * this._hfov(w, h);
      return w / Math.max(1, h) > 2.5 ? (this.cfg.render.spanTurnDeg || 0) * D2R : 0;
    }

    _bind(prog, textures) {
      const gl = this.gl;
      let unit = 0;
      for (const name in textures) {
        const tex = textures[name];
        if (!prog.has(name) || !tex) continue;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(tex._size ? gl.TEXTURE_3D : gl.TEXTURE_2D, tex);
        prog.set(name, unit);
        unit++;
      }
    }

    _target(t, w, h) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fbo : null);
      if (t) gl.drawBuffers(t.bufs);
      gl.viewport(0, 0, w, h);
      this._onScreen = !t;
      if (this._clip) this._clipNow();
    }

    /** Something is about to be drawn into a target of its own, bound without _target: the screen's clip must not cut it. */
    _offScreen() {
      this._onScreen = false;
      if (this._clip) this._clipNow();
    }

    /** The clip of area rest: on for what is drawn to the screen, off for everything else. */
    _clipNow() {
      const gl = this.gl;
      const c = this._onScreen ? this._clip : null;
      if (c) {
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(c[0], 0, c[1], this.h);
      } else gl.disable(gl.SCISSOR_TEST);
    }

    _setClip(c) {
      if (c === this._clip) return;
      this._clip = c;
      this._clipNow();
    }

    /** True when the columns from x, w wide, are wholly outside the part of the screen being drawn. */
    clipped(x, w) {
      const c = this._clip;
      return !!c && (x + w <= c[0] || x >= c[0] + c[1]);
    }

    /** r = [x, y, w, h], or null to disable scissoring. On the screen it never reaches outside the clip of area rest. */
    _scissor(r) {
      const gl = this.gl;
      const c = this._onScreen ? this._clip : null;
      if (!r) {
        if (c) this._clipNow();
        else gl.disable(gl.SCISSOR_TEST);
      } else {
        gl.enable(gl.SCISSOR_TEST);
        if (c) {
          const x0 = Math.max(r[0], c[0]);
          const x1 = Math.min(r[0] + r[2], c[0] + c[1]);
          gl.scissor(x0, r[1], Math.max(x1 - x0, 0), r[3]);
        } else gl.scissor(r[0], r[1], r[2], r[3]);
      }
    }

    _draw() {
      this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
    }

    /**
     * Full-screen draw split into horizontal bands, each flushed separately. Same pixels as one
     * draw, but Windows can schedule the desktop and other apps' GPU work between the bands
     * instead of waiting behind one long draw. That keeps the PC responsive while a frame renders.
     */
    _drawBands(w, h, n) {
      const step = Math.ceil(h / n);
      const r = this._band || (this._band = [0, 0, 0, 0]);
      for (let y = 0; y < h; y += step) {
        r[0] = 0;
        r[1] = y;
        r[2] = w;
        r[3] = Math.min(step, h - y);
        this._scissor(r);
        this._draw();
        this.gl.flush();
      }
      this._scissor(null);
    }

    // ---------------------------------------------------------------- passes
    /** One paced chunk of the terrain bake. The next chunk waits until the GPU has finished this one. */
    _bakeStep(state) {
      const pacer = this._bakePacer;
      if (!pacer.ready()) return;
      const job = this._bakeJob;
      if (job.y >= this.h) {
        this._beginShadow(state, true);
        return;
      }
      const gl = this.gl;
      const p = this.prog.bake;
      const r = this._nextRect(job, pacer.px);
      this._target(this.gbuf, this.w, this.h);
      gl.useProgram(p.p);
      this._camera(p, this.w, this.h);
      p.set('uNorth', [0, -1]); // snow lingers a little longer on the faces turned toward the viewer
      p.set('uSeason', state.season);
      p.set('uTreeSite', this.treeSite());
      p.set('uNoRock', this.rockOn() ? 0 : 1);
      this._bind(p, this._roadUniforms(p));
      this._scissor(r);
      pacer.begin();
      this._draw();
      pacer.submitted(r[2] * r[3]);
      this._scissor(null);
      this._advance(job, r);
      this.progress = Math.min(1, job.done / (this.w * this.h)) * 0.75;
      if (this.onStatus) this.onStatus(this.status, this.progress);
    }

    _beginShadow(state, initial) {
      this._shadow = {
        x: 0,
        y: 0,
        done: 0,
        dir: Float32Array.from(state.keyDir),
        isSun: state.keyIsSun,
        initial,
        target: initial ? this.shadowA : this.shadowB,
      };
      if (initial) this._setStatus('shadow');
      else this._bgPacer.px = this._bgStartPx;
    }

    /**
     * One paced chunk of a shadow job. The first shadow (part of the start-up) runs as fast as
     * the GPU allows. Background refreshes during the day use small chunks (~4 ms of GPU per frame).
     */
    _shadowStep() {
      const job = this._shadow;
      const pacer = job.initial ? this._shadowPacer : this._bgPacer;
      if (!pacer.ready()) return;
      if (job.y >= this.h) {
        this._finishShadow(job);
        return;
      }
      const gl = this.gl;
      const p = this.prog.shadow;
      const r = this._nextRect(job, pacer.px);
      this._target(job.target, this.w, this.h);
      gl.useProgram(p.p);
      this._camera(p, this.w, this.h);
      p.set('uLightDir', job.dir);
      p.set('uTreeSite', this.treeSite());
      p.set('uNoRock', this.rockOn() ? 0 : 1);
      this._bind(p, { uG0: this.gbuf.tex[0], uG2: this.gbuf.tex[2], ...this._roadUniforms(p) });
      this._scissor(r);
      pacer.begin();
      this._draw();
      pacer.submitted(r[2] * r[3]);
      this._scissor(null);
      this._advance(job, r);
      if (job.initial) {
        this.progress = 0.75 + 0.25 * Math.min(1, job.done / (this.w * this.h));
        if (this.onStatus) this.onStatus(this.status, this.progress);
      }
    }

    _finishShadow(job) {
      this._shadowDir = job.dir;
      this._shadowIsSun = job.isSun;
      this._shadow = null;
      if (job.initial) {
        // Background refreshes during the day: ~4 ms of GPU per frame. Each refresh starts at the
        // bottom of the screen (the costliest rows), so its first chunk is sized from the worst
        // cost per pixel the initial shadow pass saw.
        const perPx = this._shadowPacer.maxMsPerPx;
        const bg = this._bgPacer;
        this._bgStartPx = clamp(Math.round(perPx > 0 ? bg.targetMs / perPx : bg.maxPx), bg.minPx, bg.maxPx);
        this._shadowMix = 0;
        this._fading = false;
        this._volWarm = 0;
        this._holdExposure = false;
        this._findSmokeSources();
        this._findForestSources();
        this._findFall();
        this._findLedge();
        this.bakeCount = (this.bakeCount || 0) + 1; // the clock in the sky reads its mask again (skyMask)
        this._setStatus('running');
      } else {
        // B now holds the new shadows: cross-fade A → B, then swap
        this._fading = true;
        this._shadowMix = 0;
      }
    }

    _updateLUTs(state) {
      const gl = this.gl;
      const w = state.weather;
      // transmittance
      let p = this.prog.trans;
      this._target(this.transLUT, TRANS_W, TRANS_H);
      gl.useProgram(p.p);
      p.set('uSize', [TRANS_W, TRANS_H]);
      p.set('uMieScale', w.haze);
      this._draw();
      // sky
      p = this.prog.sky;
      this._target(this.skyLUT, SKY_W, SKY_H);
      gl.useProgram(p.p);
      p.set('uSize', [SKY_W, SKY_H]);
      p.set('uMieScale', w.haze);
      p.set('uCamAlt', this.cfg.render.cameraAltitude);
      p.set('uSunDir', state.sunDir);
      p.set('uMoonDir', state.moonDir);
      p.set('uSunE', state.sunE);
      p.set('uMoonE', state.moonE);
      p.set('uAirglow', state.airglowE);
      p.set('uTwilight', state.twilightE);
      this._bind(p, { uTransLUT: this.transLUT.tex[0] });
      this._draw();
    }

    _weatherUniforms(p, state) {
      const w = state.weather;
      p.set('uMieScale', w.haze);
      p.set('uCoverage', w.coverage);
      p.set('uOvercast', w.overcast);
      p.set('uCloudBase', w.cloudBase);
      p.set('uCloudTop', w.cloudTop);
      p.set('uCloudDensity', w.cloudDensity);
      p.set('uWind', state.wind);
      p.set('uCoverWind', state.coverWind);
      p.set('uCoverFront', state.coverFront);
      p.set('uMistWind', state.mistWind);
      p.set('uSunDir', state.sunDir);
      p.set('uMoonDir', state.moonDir);
      p.set('uMoonShowDir', state.moonShowDir);
      p.set('uMoonShowSun', state.moonShowSun);
      p.set('uSunE', state.sunE);
      p.set('uMoonE', state.moonE);
      p.set('uKeyIsSun', state.keyIsSun);
    }

    _volumePass(state) {
      const gl = this.gl;
      const p = this.prog.volume;
      const q = this.quality;
      const w = state.weather;
      const src = this.volA;
      const dst = this.volB;
      this._target(dst, this.vw, this.vh);
      gl.useProgram(p.p);
      this._camera(p, this.w, this.h);
      this._weatherUniforms(p, state);
      p.set('uVolRes', [this.vw, this.vh]);
      p.set('uFrame', this.frame % 64);
      const warm = this._volWarm < 2;
      p.set('uBlend', warm ? 1.0 : this._slow ? Math.max(q.volBlend, this._rest ? 0.4 : 0.3) : q.volBlend);
      p.set('uDetailDrift', state.detailDrift);
      p.set('uLightMarchDir', state.lightMarchDir);
      p.set('uCloudDark', w.cloudDark);
      p.set('uMist', w.mist);
      p.set('uMistBottom', w.mistBottom);
      p.set('uMistTop', w.mistTop);
      p.set('uFog', w.fog);
      p.set('uFogTop', w.fogTop);
      p.set('uCloudSteps', q.cloudSteps);
      p.set('uCloudFine', q.cloudFine);
      p.set('uMistSteps', q.mistSteps);
      p.set('uLightSteps', q.lightSteps);
      // mist rising off the forest and smoke from houses and fires (life.js decides where and how much)
      const L = this.life;
      const plumes = L && L.plumeCount ? L.plumeCount : 0;
      p.set('uPlumes', plumes);
      p.set('uPlumeSteps', q.plumeSteps || 10);
      p.set('uTime', state.time % 2400); // wrapped, as everywhere: the smoke's climb repeats exactly in that time
      p.set('uHeadE', Math.min(state.exposure * 3e-4, HEAD_CAP)); // a fire's glow on its smoke, as a lamp's
      p.set('uLampGlow', this.cfg.life === false || this.cfg.lights === false ? 0 : state.lampGlow || 0);
      if (plumes) {
        p.set('uPlumeA', L.plumeA);
        p.set('uPlumeB', L.plumeB);
        p.set('uPlumeC', L.plumeC);
      }
      this._bannerUniforms(p, state); // banner clouds streaming from the high summits
      p.set('uAirExt', 0.004 * w.haze + 0.0022 * w.valleyHaze);
      this._bind(p, {
        uG0: this.gbuf.tex[0],
        uShadow: this._shadowMix < 0.5 ? this.shadowA.tex[0] : this.shadowB.tex[0],
        uHistory: src.tex[0],
        uSkyLUT: this.skyLUT.tex[0],
        uTransLUT: this.transLUT.tex[0],
        uNoise3D: this.noise3D,
        uNoise2D: this.noise2D,
      });
      this._drawBands(this.vw, this.vh, 2);
      this.volA = dst;
      this.volB = src;
      this._volWarm++;
      this._volPasses = (this._volPasses || 0) + 1; // (the clock's cloud veil reads anew only after one: cloudVeil)
    }

    /**
     * The scene: to the screen in flushed bands, or to the meter. With a band { x, y, w, h, grass }: only that
     * rectangle, of the next kept picture, or (grass) on the screen and only the grass in it.
     */
    _compositePass(state, meter, band = null) {
      const gl = this.gl;
      const p = this.prog.composite;
      const w = state.weather;
      if (meter) this._target(this.meter, METER_W, METER_H);
      else this._target(band && !band.grass ? this.pictureNext : null, this.w, this.h);
      gl.useProgram(p.p);
      this._camera(p, this.w, this.h);
      p.set('uMeter', meter ? 1 : 0);
      p.set('uGrassOnly', band && band.grass ? 1 : 0);
      p.set('uGrassWind', this._grassWind);
      p.set('uTreeSite', this.treeSite());
      p.set('uOutScale', meter ? [this.w / METER_W, this.h / METER_H] : [1, 1]);
      this._weatherUniforms(p, state);
      p.set('uVolRes', [this.vw, this.vh]);
      p.set('uShadowMix', this._shadowMix);
      p.set('uKeyDir', state.keyDir);
      p.set('uMoonDiskE', state.moonDiskE);
      p.set('uSunVis', state.sunVis);
      p.set('uMoonVis', state.moonVis);
      p.set('uStarVis', state.starVis);
      p.set('uStarMat', state.starMat);
      p.set('uTime', state.time % 2400); // wrapped: keeps float precision after days of uptime
      p.set('uCirrus', w.cirrus);
      p.set('uCirrusWind', state.cirrusWind);
      p.set('uRain', w.rain);
      p.set('uSnow', w.snow);
      p.set('uWet', w.wet);
      // the waterfall: a thread in dry weather, in spate after rain (the land's wetness, which dries over 40 minutes)
      const fall = this.fall;
      p.set('uFallAt', fall ? [fall.x, fall.z, fall.y, fall.foot] : [0, 0, 0, 0]);
      p.set('uFallFlow', fall && this.cfg.waterfall !== false ? Renderer.fallFlow(w.wet) : 0);
      // the rainbow: the weather's own, or one called up from the test panel (it still stands where the sun puts it)
      p.set('uBow', this.cfg.rainbow === false ? 0 : Math.max(state.bow || 0, this.bowForce || 0));
      p.set('uSnowLine', state.snowLine);
      p.set('uFlash', w.flash);
      p.set('uFlashPos', w.flashPos);
      p.set('uRainSlant', w.rainSlant);
      p.set('uNight', state.night);
      p.set('uFade', this._fade);
      p.set('uRainLayers', this.quality.rainLayers);
      // Slow mode keeps its pictures without the falling drops and flakes: each fade puts them in front (drawFade).
      // The grass between scenes is drawn on the screen, after that fade, so it has them like a scene frame.
      p.set('uPrecipOff', this._slow && !meter && !(band && band.grass) ? 1 : 0);
      p.set('uFog', w.fog);
      p.set('uDebugView', this.cfg.debugView | 0);
      p.set('uValleyHaze', w.valleyHaze);
      p.set('uSmog', w.smog || 0);
      p.set('uLampE', this.cfg.life === false || this.cfg.lights === false ? 0 : state.lampE);
      p.set('uLampDark', state.lampDark);
      p.set('uFestival', this.cfg.life === false || this.cfg.lights === false ? 0 : Math.max(state.festival || 0, this.festForce || 0));
      p.set('uLocalHour', state.localHour);
      p.set('uGustDir', state.gustDir);
      p.set('uGustTravel', state.gustTravel);
      p.set('uWindAmt', state.windAmt);
      p.set('uTreeSway', state.treeSway);
      const fg = this.fg;
      const tree = fg && fg.enabled ? fg.tree : null;
      p.set('uTreeOn', tree ? 1 : 0);
      if (tree) {
        p.set('uCrownC', tree.crownC);
        p.set('uCrownR', tree.crownR);
        p.set('uTrunkTop', tree.trunkTop);
        p.set('uTreeSwayT', fg.swayOffset(state));
        p.set('uTreeDir', state.treeDir || state.gustDir);
      }
      this._bind(p, {
        uG0: this.gbuf.tex[0],
        uG1: this.gbuf.tex[1],
        uG2: this.gbuf.tex[2],
        uG3: this.gbuf.tex[3],
        uShadowA: this.shadowA.tex[0],
        uShadowB: this.shadowB.tex[0],
        uVol: this.volA.tex[0],
        uSkyLUT: this.skyLUT.tex[0],
        uTransLUT: this.transLUT.tex[0],
        uNoise2D: this.noise2D,
        uNoise3D: this.noise3D,
        uAdapt: this.adaptA.tex[0],
        ...this._roadUniforms(p), // the wet road shines
        uPic: this._skyPictureUniforms(p),
      });
      if (meter) this._draw();
      else if (band) {
        const r = this._band || (this._band = [0, 0, 0, 0]);
        r[0] = band.x;
        r[1] = band.y;
        r[2] = band.w;
        r[3] = band.h;
        this._scissor(r);
        this._draw();
        this._scissor(null);
      } else this._drawBands(this.w, this.h, 4);
    }

    _meterAndAdapt(dtSec) {
      const gl = this.gl;
      this._compositePass(this._lastState, true);
      gl.bindTexture(gl.TEXTURE_2D, this.meter.tex[0]);
      gl.generateMipmap(gl.TEXTURE_2D);
      const p = this.prog.adapt;
      this._target(this.adaptB, 1, 1);
      gl.useProgram(p.p);
      p.set('uMaxLod', Math.floor(Math.log2(Math.max(METER_W, METER_H))));
      p.set('uRate', this._adaptReset ? 1 : 1 - Math.exp(-Math.min(dtSec, 1) / 2.5));
      p.set('uKey', 0.17);
      this._bind(p, { uMeterTex: this.meter.tex[0], uPrev: this.adaptA.tex[0] });
      this._draw();
      const t = this.adaptA;
      this.adaptA = this.adaptB;
      this.adaptB = t;
      this._adaptReset = false;
    }

    /** How much water the fall carries (0 to 1) for how wet the land is: never dry, three times as much after rain. */
    static fallFlow(wet) {
      return 0.3 + 0.7 * clamp(wet, 0, 1);
    }

    /** Projection parameters shared with the life simulation. */
    viewInfo() {
      const r = this.cfg.render;
      const hfov = this._hfov(this.w, this.h);
      return { w: this.w, h: this.h, hfov, pxAng: hfov / this.w, horizonY: this.horizonY(), camY: r.cameraAltitude };
    }

    /** Where the tree stands on the rock (ledge.js): x, y, z in metres from the eye, and the radius of its level patch. */
    treeSite() {
      const v = this.viewInfo();
      const u = this.screenFrame && this.screenFrame.treeU != null ? this.screenFrame.treeU : TREE.u;
      const a = (u * v.hfov) / 2;
      return [Math.sin(a) * TREE.r, TREE.y, Math.cos(a) * TREE.r, TREE.patch];
    }

    /**
     * The living layer. Most of it goes under the tree; a bird at the tree (life.nearFrom on) is drawn in a second
     * pass after the tree, in front of it (`near`), which costs nothing when there is none.
     */
    _spritePass(state, near = false) {
      const life = this.life;
      if (!life || !life.count) return;
      const split = Math.min(life.nearFrom ?? life.count, life.count);
      const first = near ? split : 0;
      const count = near ? life.count - split : split;
      if (count <= 0) return;
      const gl = this.gl;
      const p = this.prog.sprites;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, life.data, first * LE.Life.FLOATS, count * LE.Life.FLOATS);
      this._target(null, this.w, this.h);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(p.p);
      this._camera(p, this.w, this.h);
      const w = state.weather;
      p.set('uVolRes', [this.vw, this.vh]);
      p.set('uSunDir', state.sunDir);
      p.set('uSunE', state.sunE);
      p.set('uMoonDir', state.moonDir);
      p.set('uMoonE', state.moonE);
      p.set('uOvercast', w.overcast);
      p.set('uValleyHaze', w.valleyHaze);
      p.set('uMieScale', w.haze);
      p.set('uNight', state.night);
      p.set('uTime', state.time % 2400);
      // About 30 lux close in front of the lamps, against the sun's 100 000 at an irradiance of 1: capped, so on a
      // moonless night the patch reads as lamplight on the road instead of burning out white
      p.set('uHeadE', Math.min(state.exposure * 3e-4, HEAD_CAP));
      p.set('uWet', w.wet);
      this._bind(p, {
        ...this._roadUniforms(p), // lamps show in a wet road
        uG0: this.gbuf.tex[0],
        uG1: this.gbuf.tex[1],
        uVol: this.volA.tex[0],
        uAdapt: this.adaptA.tex[0],
        uSkyLUT: this.skyLUT.tex[0],
        uTransLUT: this.transLUT.tex[0],
        uShadow: this.shadowA.tex[0],
      });
      gl.bindVertexArray(this.spriteVAO);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
      gl.bindVertexArray(this.vao);
      gl.disable(gl.BLEND);
    }

    /**
     * Houses (each {t km away, a its azimuth, x, y, z}) into villages, each smoking from the house nearest its middle; at
     * most 14 of them, from every part of the view: the nearest village in each of seven slices of it, then the next.
     */
    /**
     * The place for the waterfall: the tallest steep, bare rock face in view between 3 and 10 km away, below the
     * snow. `dist(x, y)` is the baked distance (km, 0 for sky), `normalY(x, y)` how far the ground there faces up
     * (1 level, 0 a wall), `bare(x, y)` false under forest; rows count upwards. Returns the top of the face in the
     * scene's km, the height of its foot and its distance, or null when no face is tall enough to carry a fall.
     */
    static pickFall(w, y0, y1, dist, normalY, bare, v, maxY) {
      const at = (x, y) => {
        const t = dist(x, y);
        const a = (x - 0.5 * w) * v.pxAng;
        const ty = (y - v.horizonY * v.h) * v.pxAng;
        const n = Math.hypot(Math.sin(a), ty, Math.cos(a));
        return { t, x: (Math.sin(a) / n) * t, y: v.camY + (ty / n) * t, z: (Math.cos(a) / n) * t };
      };
      const ok = (x, y) => {
        const t = dist(x, y);
        return t > 3 && t < 10 && normalY(x, y) < 0.6 && bare(x, y);
      };
      let best = null;
      const x0 = Math.round(w * 0.06);
      for (let x = x0; x < w - x0; x += 4) {
        let y = y0;
        while (y < y1) {
          if (!ok(x, y)) {
            y++;
            continue;
          }
          const foot = at(x, y);
          let top = foot;
          let yy = y;
          while (yy + 1 < y1 && ok(x, yy + 1) && Math.abs(dist(x, yy + 1) - top.t) < 0.04 * top.t) {
            yy++;
            top = at(x, yy);
          }
          const gain = top.y - foot.y;
          // how tall it stands in the picture decides; a fall above the snow would be frozen all year
          if (gain >= 0.12 && top.y < maxY && (!best || gain / top.t > best.score)) {
            best = { x: top.x, y: top.y, z: top.z, foot: foot.y, t: top.t, score: gain / top.t };
          }
          y = yy + 1;
        }
      }
      return best;
    }

    /**
     * Meadows for grazing animals: open grass on a gentle slope, 0.6 to 3.5 km off (further, an animal is too small to
     * show), with grass on both sides of it. Up to three, nearest first, at least 400 m apart. `normal(x, y)` is the
     * baked normal [x, up, z]; `grass(x, y)` true on open meadow.
     */
    static pickPastures(w, y0, y1, dist, normal, grass, v) {
      const found = [];
      for (let y = y0; y < y1; y += 6) {
        for (let x = 12; x < w - 12; x += 6) {
          const t = dist(x, y);
          if (!(t > 0.6 && t < 3.5) || !grass(x, y) || !grass(x - 6, y) || !grass(x + 6, y)) continue;
          const n = normal(x, y);
          if (n[1] < 0.9) continue;
          const a = (x - 0.5 * w) * v.pxAng;
          const ty = (y - v.horizonY * v.h) * v.pxAng;
          const len = Math.hypot(Math.sin(a), ty, Math.cos(a));
          found.push({ t, x: (Math.sin(a) / len) * t, y: v.camY + (ty / len) * t, z: (Math.cos(a) / len) * t, n });
        }
      }
      found.sort((a, b) => a.t - b.t);
      const out = [];
      for (const f of found) {
        if (out.length >= 3) break;
        if (out.every((o) => Math.hypot(o.x - f.x, o.z - f.z) > 0.4)) out.push(f);
      }
      return out;
    }

    /**
     * The top of the rock by the tree as the eye sees it, for the goats that graze there (life.js): the rock's pixels
     * (baked distance under 0.4 km, ledge.js) turned into a map of 0.5 m cells in the rock's frame: X across the view and
     * D away from the eye, both from the tree, as ledge.js hillFrame has them. Each cell holds the highest point seen in
     * it (m above the tree's foot; NaN where none is seen), which is the top where the top shows, and how much of it is
     * grass. `dist(x, y)` km and `grass(x, y)` 0 to 1 at picture pixels from the bottom left; `site` = treeSite() (m).
     */
    static ledgeMap(w, h, dist, grass, v, site) {
      const cell = 0.5;
      const x0 = -40;
      const d0 = -25;
      const nx = 90;
      const nd = 100;
      const hs = new Float32Array(nx * nd).fill(NaN);
      const gs = new Float32Array(nx * nd);
      const ns = new Uint16Array(nx * nd);
      const al = Math.hypot(site[0], site[2]);
      const ax = site[0] / al;
      const az = site[2] / al;
      let minX = Infinity;
      for (let y = 0; y < h; y++) {
        const ty = (y - v.horizonY * v.h) * v.pxAng;
        for (let x = 0; x < w; x++) {
          const t = dist(x, y);
          if (!(t > 0 && t < 0.4)) continue;
          const a = (x - 0.5 * v.w) * v.pxAng;
          const T = (t * 1000) / Math.hypot(Math.sin(a), ty, Math.cos(a));
          const qx = Math.sin(a) * T - site[0];
          const qz = Math.cos(a) * T - site[2];
          const X = qx * az - qz * ax;
          const D = qx * ax + qz * az;
          const i = Math.floor((X - x0) / cell);
          const k = Math.floor((D - d0) / cell);
          if (i < 0 || k < 0 || i >= nx || k >= nd) continue;
          const c = k * nx + i;
          const Y = ty * T - site[1];
          if (!(hs[c] >= Y)) hs[c] = Y;
          gs[c] += grass(x, y);
          ns[c]++;
          minX = Math.min(minX, x0 + i * cell);
        }
      }
      for (let c = 0; c < nx * nd; c++) gs[c] = ns[c] ? gs[c] / ns[c] : 0;
      return { cell, x0, d0, nx, nd, h: hs, grass: gs, site: [site[0], site[1], site[2]], ax, az, minX };
    }

    /** Once after the bake: the rock's top for the goats, from the lower left of the picture where the rock is. */
    _findLedge() {
      const gl = this.gl;
      this.ledge = null;
      if (!this.rockOn()) {
        if (this.life) this.life.setLedge(null); // no rock, nowhere for the goats
        return;
      }
      try {
        const w = Math.ceil(this.w * 0.32);
        const h = Math.ceil(this.h * 0.5);
        const g0 = new Float32Array(w * h * 4);
        const g3 = new Uint8Array(w * h * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, g0);
        gl.readBuffer(gl.COLOR_ATTACHMENT3);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, g3);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const i = (x, y) => (y * w + x) * 4;
        this.ledge = Renderer.ledgeMap(w, h, (x, y) => g0[i(x, y) + 2], (x, y) => g3[i(x, y) + 3] / 255, this.viewInfo(), this.treeSite());
        if (this.life) this.life.setLedge(this.ledge);
      } catch (e) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }

    /**
     * The place for the monastery: a point on a ridge line 3 to 9 km off, below the snow, that stands against the
     * sky or against land at least 2 km further away, the most open such point (the largest step behind it).
     */
    static pickRidge(w, y0, y1, dist, v, maxY) {
      let best = null;
      const x0 = Math.round(w * 0.1);
      for (let x = x0; x < w - x0; x += 8) {
        for (let y = y0; y < y1 - 4; y++) {
          const t = dist(x, y);
          if (!(t > 3 && t < 9)) continue;
          const behind = dist(x, y + 3);
          const step = behind > 0 ? behind - t : 20;
          if (step < 2) continue;
          const a = (x - 0.5 * w) * v.pxAng;
          const ty = (y - v.horizonY * v.h) * v.pxAng;
          const len = Math.hypot(Math.sin(a), ty, Math.cos(a));
          const py = v.camY + (ty / len) * t;
          const score = Math.min(step, 20) / t;
          if (py < maxY && (!best || score > best.score)) best = { x: (Math.sin(a) / len) * t, y: py, z: (Math.cos(a) / len) * t, t, score };
        }
      }
      return best;
    }

    /** Once after the bake: reads the baked distances and slopes of the middle rows and picks the waterfall's place. */
    _findFall() {
      const gl = this.gl;
      this.fall = null;
      try {
        const w = this.w;
        const h = this.h;
        const y0 = Math.floor(h * 0.2);
        const rows = Math.floor(h * 0.85) - y0;
        const g0 = new Float32Array(w * rows * 4);
        const g1 = new Uint8Array(w * rows * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(0, y0, w, rows, gl.RGBA, gl.FLOAT, g0);
        gl.readBuffer(gl.COLOR_ATTACHMENT1);
        gl.readPixels(0, y0, w, rows, gl.RGBA, gl.UNSIGNED_BYTE, g1);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const i = (x, y) => ((y - y0) * w + x) * 4;
        const normalY = (x, y) => {
          // the baked normal (chunks.js octDecodeY): only how far it faces up is wanted
          let ex = g0[i(x, y)];
          let ey = g0[i(x, y) + 1];
          const up = 1 - Math.abs(ex) - Math.abs(ey);
          if (up < 0) {
            const fx = (1 - Math.abs(ey)) * (ex >= 0 ? 1 : -1);
            ey = (1 - Math.abs(ex)) * (ey >= 0 ? 1 : -1);
            ex = fx;
          }
          return up / Math.hypot(ex, ey, up);
        };
        // (the same rows serve for the meadows where animals graze and for the ridge with the monastery)
        const g3 = new Uint8Array(w * rows * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT3);
        gl.readPixels(0, y0, w, rows, gl.RGBA, gl.UNSIGNED_BYTE, g3);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const normal = (x, y) => {
          let ex = g0[i(x, y)];
          let ey = g0[i(x, y) + 1];
          const up = 1 - Math.abs(ex) - Math.abs(ey);
          if (up < 0) {
            const fx = (1 - Math.abs(ey)) * (ex >= 0 ? 1 : -1);
            ey = (1 - Math.abs(ex)) * (ey >= 0 ? 1 : -1);
            ex = fx;
          }
          const l = Math.hypot(ex, ey, up) || 1;
          return [ex / l, up / l, ey / l];
        };
        const distAt = (x, y) => g0[i(x, y) + 2];
        this.pastures = Renderer.pickPastures(w, y0, y0 + rows, distAt, normal, (x, y) => g3[i(x, y) + 3] > 150 && g1[i(x, y) + 3] < 60, this.viewInfo());
        const snow = this._lastState ? this._lastState.snowLine : 4.2;
        this.gompa = Renderer.pickRidge(w, y0, y0 + rows, distAt, this.viewInfo(), Math.min(snow, 4.2) - 0.3);
        if (this.life) {
          this.life.setPastures(this.pastures);
          this.life.setGompa(this.gompa);
        }
        this.fall = Renderer.pickFall(w, y0, y0 + rows, (x, y) => g0[i(x, y) + 2], normalY, (x, y) => g1[i(x, y) + 3] < 100, this.viewInfo(), Math.min(snow, 4.2) - 0.3);
        // the paragliders' takeoff and field were planned before the bake (_planFlyingSite), which cleared them
        if (this.life) this.life.setFlyingSite(this.flyingSite);
      } catch (e) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }

    /**
     * Where paragliders fly from (3.0.0), as pilots choose one, planned on the land's heights before the bake: a takeoff
     * on a slope of 12 to 35 degrees facing the viewer, 0.7 to 4.5 km off, with 300 m or more of fall below it within
     * 1.5 km downhill, below the snow, seen from the viewpoint (nothing nearer stands in the way, and it is on a
     * screen, a tenth of its height or more above its bottom edge, clear of the taskbar, and not behind the tree); and a
     * landing field: near-level ground (8 degrees or less, over 75 m round it) at least 250 m lower, 0.5 to 4 km from the
     * takeoff, near enough to glide to without lift (6 to 1), best out ahead of it, and seen as the takeoff is (3.0.1:
     * before, a field under the nearer slopes, below the picture, served, and no landing was ever seen). A takeoff with
     * such a field is preferred; with none in view anywhere, they land back on the takeoff's meadow (landing.top). The
     * bake clears a meadow in the forest round each (chunks.js
     * flyClearing), as real ones are: the forest stands on nearly every slope below 3.3 km.
     *   heightAt(x, z)  the land's height (km; as the bake draws it, the earth's curve included)
     *   v               viewInfo()
     *   maxY            where the snow starts
     *   avoid           [a0, a1] the azimuths (rad) the tree stands in front of, or null
     *   rects           the screens, [x0, y0, x1, y1] fractions from the bottom left (screens not alike), or null
     * { takeoff: {x, y, z, t, n, dir: [x, z] downhill, drop}, landing: {x, y, z, t, top} }, or null.
     */
    static planFlyingSite(heightAt, v, maxY, avoid = null, rects = null) {
      const step = 0.075;
      const e = 0.03;
      const camY = v.camY;
      // where it shows, from the bottom left (px)
      const at = (x, y, z) => [v.w / 2 + Math.atan2(x, z) / v.pxAng, v.horizonY * v.h + ((y - camY) / Math.hypot(x, z)) / v.pxAng];
      // on a screen, from a tenth to 0.85 of its height up (lo 0.1), or anywhere on it (lo 0)
      const screens = rects || [[0, 0, 1, 1]];
      const onScreen = (sx, sy, lo) => screens.some((q) => sx >= q[0] * v.w && sx < q[2] * v.w && sy >= (q[1] + lo * (q[3] - q[1])) * v.h && sy < (q[1] + (lo ? 0.85 : 1) * (q[3] - q[1])) * v.h);
      const inPicture = (x, y, z) => {
        const a = Math.atan2(x, z);
        if (Math.abs(a) > v.hfov / 2 - 0.04 * v.hfov) return false;
        if (avoid && a > avoid[0] && a < avoid[1]) return false;
        const [sx, sy] = at(x, y, z);
        return onScreen(sx, sy, 0.1);
      };
      // the eye sees it: no land between, along the line to a point a little above it
      const inSight = (x, y, z) => {
        const r = Math.hypot(x, z);
        const n = Math.ceil(r / 0.025);
        for (let k = 2; k < n - 1; k++) {
          const s = k / n;
          if (camY + (y + 0.004 - camY) * s < heightAt(x * s, z * s)) return false;
        }
        return true;
      };
      const takeoffs = [];
      const fields = [];
      const slopeAt = (x, z) => Math.hypot(heightAt(x + e, z) - heightAt(x - e, z), heightAt(x, z + e) - heightAt(x, z - e)) / (2 * e);
      for (let z = 0.5; z <= 4.6; z += step) {
        for (let x = -4.6; x <= 4.6; x += step) {
          const r = Math.hypot(x, z);
          if (r < 0.5 || r > 4.6) continue;
          const y = heightAt(x, z);
          if (!(y < maxY) || Math.abs(Math.atan2(x, z)) > v.hfov / 2) continue;
          const gx = (heightAt(x + e, z) - heightAt(x - e, z)) / (2 * e);
          const gz = (heightAt(x, z + e) - heightAt(x, z - e)) / (2 * e);
          const g = Math.hypot(gx, gz);
          if (g <= 0.2) {
            // a field to land in (3.0.1): level for 75 m round it (8 degrees), so the clearing round it is a real field;
            // or, failing those, gentle ground, 11 degrees for 50 m round
            const level = g <= 0.14 && [[step, 0], [-step, 0], [0, step], [0, -step]].every(([dx, dz]) => slopeAt(x + dx, z + dz) <= 0.14);
            if (level || [[0.05, 0], [-0.05, 0], [0, 0.05], [0, -0.05]].every(([dx, dz]) => slopeAt(x + dx, z + dz) <= 0.2)) fields.push({ x, y, z, t: Math.hypot(x, y - camY, z), level });
            continue;
          }
          if (!inPicture(x, y, z)) continue;
          if (r < 0.7 || r > 4.5 || g < 0.21 || g > 0.7) continue;
          const dir = [-gx / g, -gz / g];
          const facing = (dir[0] * -x + dir[1] * -z) / r;
          if (facing < 0.25) continue;
          let low = y;
          for (let k = 1; k <= 15; k++) low = Math.min(low, heightAt(x + dir[0] * 0.1 * k, z + dir[1] * 0.1 * k));
          const drop = y - low;
          if (drop < 0.3) continue;
          const l = Math.hypot(gx, 1, gz);
          takeoffs.push({ x, y, z, t: Math.hypot(x, y - camY, z), n: [-gx / l, 1 / l, -gz / l], dir, drop, score: (Math.min(drop, 1.2) * (0.5 + facing)) / Math.pow(r, 1.3) });
        }
      }
      // a field counts only where the eye sees it land (3.0.1, the user: "when paraglider takeoff from mountain it should
      // land on ground"): in the picture as the takeoff is (on a screen a tenth or more up it, not behind the tree), and
      // nothing in front of it. Before, a field below the picture served, and no landing was ever seen.
      const seenFields = new Map();
      const fieldSeen = (f) => {
        if (!seenFields.has(f)) seenFields.set(f, inPicture(f.x, f.y, f.z) && inSight(f.x, f.y, f.z));
        return seenFields.get(f);
      };
      // Each takeoff's best field in reach, seen; the best takeoff with one the eye sees. Asked for in turn, as pilots
      // would take them: a level field well below, in a glide; gentle ground a little below; and, where from a high
      // viewpoint every valley floor is hidden under the nearer slopes and the flat ground in view is the plateau round
      // the takeoff (the user's land, 2026-12-07), a level field up there, near it, which they land in after climbing
      const tiers = [
        (f, d, below) => f.level && below >= 0.25 && d >= 0.5 && d <= 4 && d <= 6 * below,
        (f, d, below) => below >= 0.12 && d >= 0.4 && d <= 4 && d <= 6 * below,
        (f, d, below) => f.level && below >= -0.05 && d >= 0.25 && d <= 1.5,
      ];
      const sighted = takeoffs.filter((T) => inSight(T.x, T.y, T.z));
      if (!sighted.length) return null;
      let best = null;
      for (const ok of tiers) {
        for (const T of sighted) {
          T.landing = null;
          for (const f of fields) {
            const dx = f.x - T.x;
            const dz = f.z - T.z;
            const d = Math.hypot(dx, dz);
            if (!ok(f, d, T.y - f.y)) continue;
            const score = (1.2 + (dx * T.dir[0] + dz * T.dir[1]) / d) / (0.6 + d);
            if (T.landing && score <= T.landing.score) continue;
            if (fieldSeen(f)) T.landing = { ...f, score };
          }
        }
        const withField = sighted.filter((T) => T.landing).sort((p, q) => q.score - p.score);
        if (withField.length) {
          best = withField[0];
          break;
        }
      }
      if (!best) best = sighted.slice().sort((p, q) => q.score - p.score)[0];
      const { score, landing: F, ...T } = best;
      // no field seen from any takeoff: they land back on the takeoff's meadow, 40 m along the slope from where they lay
      // out, so a landing is always seen
      const L = F
        ? { x: F.x, y: F.y, z: F.z, t: F.t, top: false }
        : (() => {
            const x = T.x - T.dir[1] * 0.04;
            const z = T.z + T.dir[0] * 0.04;
            const y = heightAt(x, z);
            return { x, y, z, t: Math.hypot(x, y - camY, z), top: true };
          })();
      return { takeoff: T, landing: L };
    }

    /**
     * Before the bake: the land's heights round the view (to 4.6 km, every 50 m), the flying site planned on them, and
     * the land round it for the flight. A failure only costs the paragliders.
     */
    _planFlyingSite() {
      this.flyingSite = null;
      if (!this.floatTargets) return;
      try {
        const step = 0.05;
        const x0 = -4.8;
        const z0 = 0;
        const nx = 193;
        const nz = 97;
        const pts = new Float32Array(nx * nz * 2);
        for (let j = 0; j < nz; j++) {
          for (let i = 0; i < nx; i++) {
            pts[(j * nx + i) * 2] = x0 + i * step;
            pts[(j * nx + i) * 2 + 1] = z0 + j * step;
          }
        }
        const h = this._groundHeights(pts, nx, nz);
        const heightAt = (x, z) => {
          const fx = Math.min(Math.max((x - x0) / step, 0), nx - 1.001);
          const fz = Math.min(Math.max((z - z0) / step, 0), nz - 1.001);
          const i = Math.floor(fx);
          const j = Math.floor(fz);
          const u = fx - i;
          const w = fz - j;
          return (h[j * nx + i] * (1 - u) + h[j * nx + i + 1] * u) * (1 - w) + (h[(j + 1) * nx + i] * (1 - u) + h[(j + 1) * nx + i + 1] * u) * w;
        };
        const v = this.viewInfo();
        const snow = this._lastState ? this._lastState.snowLine : 4.2;
        // not behind the tree: the azimuths it covers on its screen
        const treeU = this.screenFrame && this.screenFrame.treeU != null ? this.screenFrame.treeU : TREE.u;
        const ta = treeU * 0.5 * v.hfov;
        const rects = this.screenFrame ? this.screenFrame.rects : null;
        const avoid = [ta - 0.16 * v.hfov, ta + 0.16 * v.hfov];
        this.flyingSite = Renderer.planFlyingSite(heightAt, v, Math.min(snow, 4.2) - 0.3, avoid, rects);
        if (this.flyingSite) {
          // the land the gliders keep clear of, over all they roam (3.0.1): these same heights, the whole view out to 4.8 km
          this.flyingSite.ground = { x0, z0, step, nx, nz, h };
          // and where they show: the screens, and where the tree stands in front (their roaming stays where it is seen)
          this.flyingSite.rects = rects;
          this.flyingSite.avoid = avoid;
        }
      } catch (e) {
        this.flyingSite = null;
      }
    }

    /** The bake's clearings for the takeoff and the field (chunks.js flyClearing). */
    _flyUniforms(p) {
      const S = this.flyingSite;
      p.set('uFlyOn', S ? 1 : 0);
      if (S) p.set('uFlySite', [S.takeoff.x, S.takeoff.z, S.landing ? S.landing.x : 1e4, S.landing ? S.landing.z : 1e4]);
    }

    static villageChimneys(houses, hfov) {
      const sorted = Array.from(houses).sort((p, q) => p.t - q.t);
      const villages = [];
      for (const pt of sorted) {
        const vg = villages.find((g) => Math.hypot(g.x - pt.x, g.z - pt.z) < 0.6);
        if (vg) vg.houses.push(pt);
        else villages.push({ x: pt.x, z: pt.z, houses: [pt] });
      }
      const slices = Array.from({ length: 7 }, () => []);
      for (const vg of villages) {
        const mx = vg.houses.reduce((s, p) => s + p.x, 0) / vg.houses.length;
        const mz = vg.houses.reduce((s, p) => s + p.z, 0) / vg.houses.length;
        const home = vg.houses.reduce((p, q) => (Math.hypot(p.x - mx, p.z - mz) <= Math.hypot(q.x - mx, q.z - mz) ? p : q));
        const k = Math.min(6, Math.max(0, Math.floor((home.a / hfov + 0.5) * 7)));
        slices[k].push({ x: home.x, y: home.y, z: home.z }); // nearest first in each, as the villages were made
      }
      const out = [];
      for (let round = 0; out.length < 14 && slices.some((s) => s.length > round); round++) {
        for (const s of slices) if (s[round] && out.length < 14) out.push(s[round]);
      }
      return out;
    }

    /**
     * One-time read of the house-light map for the villages in view: a chimney in each, across the whole picture and out
     * to the far side of the valley, so smoke can rise from any of them (life.js decides when and how much). It used to
     * take the ten nearest houses, which were all in the one or two villages closest by, and the rest never smoked.
     */
    _findSmokeSources() {
      const gl = this.gl;
      try {
        const step = 1;
        const w = this.w;
        const h = this.h;
        const g3 = new Uint8Array(w * h * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT3);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, g3);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        const v = this.viewInfo();
        // houses: the pixels most covered by a house's light. On a small window a house is smaller than a pixel and
        // never covers one fully, so take the best covered ones there are, down to a little
        const all = [];
        for (let y = 0; y < h; y += step) {
          for (let x = 0; x < w; x += step) {
            const i = (y * w + x) * 4;
            if (g3[i] > 20 && g3[i + 2] > 30) all.push([x, y, g3[i]]);
          }
        }
        let cands = [];
        for (const least of [200, 120, 60, 20]) {
          cands = all.filter((c) => c[2] > least);
          if (cands.length >= 40) break;
        }
        // the best covered pixel in each small patch of the picture, so a big village close by leaves room for the rest
        const cells = new Map();
        for (const c of cands) {
          const k = ((c[0] / 8) | 0) * 8192 + ((c[1] / 4) | 0);
          const o = cells.get(k);
          if (!o || c[2] > o[2]) cells.set(k, c);
        }
        let pick = [...cells.values()];
        if (pick.length > 2000) {
          for (let i = pick.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [pick[i], pick[j]] = [pick[j], pick[i]];
          }
          pick = pick.slice(0, 2000);
        }
        // their distances: G0 read once for just the rows these and their occlusion test need, instead of hundreds of
        // 1-pixel reads (each one stalls the page until the GPU catches up)
        let y0 = h;
        let y1 = 0;
        for (const c of pick) {
          y0 = Math.min(y0, c[1]);
          y1 = Math.max(y1, c[1] + 22);
        }
        y1 = Math.min(h - 1, y1);
        const bandH = Math.max(0, y1 - y0 + 1);
        const g0 = new Float32Array(w * bandH * 4);
        if (bandH > 0) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
          gl.readBuffer(gl.COLOR_ATTACHMENT0);
          gl.readPixels(0, y0, w, bandH, gl.RGBA, gl.FLOAT, g0);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        const dist = (x, y) => g0[((y - y0) * w + x) * 4 + 2];
        const found = [];
        for (const [x, y] of pick) {
          const t = dist(x, y);
          // Villages across the valley too: smoke is drawn in 3D, so from behind a nearer ridge it shows rising above
          // it, as it would. Only one hidden right up past its first hundred metres or so is no use, and beyond 16 km
          // a village's smoke is lost in the haze.
          if (!(t > 1.5 && t < 16)) continue;
          let blocked = true;
          for (const up of [5, 12, 22]) {
            if (y + up >= h) break;
            const d = dist(x, y + up);
            if (!(d > 0 && d < t - 0.25)) blocked = false;
          }
          if (blocked) continue;
          const a = (x - 0.5 * w) * v.pxAng;
          const ty = (y - v.horizonY * h) * v.pxAng;
          const n = Math.hypot(Math.sin(a), ty, Math.cos(a));
          found.push({ t, a, x: (Math.sin(a) / n) * t, y: v.camY + (ty / n) * t, z: (Math.cos(a) / n) * t });
        }
        this.smokeSources = Renderer.villageChimneys(found, w * v.pxAng);
        const out = this.smokeSources;
        if (this.life) this.life.setSmokeSources(out);
      } catch (e) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this.smokeSources = [];
      }
    }

    /**
     * Once after the bake: places on the forested slopes where mist can rise off the canopy after rain, or a field
     * be burned. Reads the canopy map whole (8 bits a pixel), and the distances only in a few bands of rows spread
     * from the near slopes to the far ones, instead of the whole depth buffer.
     */
    _findForestSources() {
      const gl = this.gl;
      const w = this.w;
      const h = this.h;
      const STEP = 6;
      const BAND = 30;
      try {
        const v = this.viewInfo();
        const g1 = new Uint8Array(w * h * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.gbuf.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT1);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, g1);
        const forest = (x, y) => g1[(y * w + x) * 4 + 3] > 140;
        const rows = [];
        for (let y = 0; y < h - BAND; y += STEP) {
          let n = 0;
          for (let x = 0; x < w; x += STEP) if (forest(x, y)) n++;
          if (n > 6) rows.push(y);
        }
        // six bands, spread through the rows that have forest: near slopes low in the picture, far ones higher up
        const bands = [];
        for (let k = 0; k < 6 && rows.length; k++) {
          const y = rows[Math.min(rows.length - 1, Math.floor(((k + 0.5) / 6) * rows.length))];
          if (bands.every((b) => Math.abs(b - y) >= BAND)) bands.push(y);
        }
        const g0 = new Float32Array(w * BAND * 4);
        const found = [];
        for (const y0 of bands) {
          gl.readBuffer(gl.COLOR_ATTACHMENT0);
          gl.readPixels(0, y0, w, BAND, gl.RGBA, gl.FLOAT, g0);
          const dist = (x, y) => g0[((y - y0) * w + x) * 4 + 2];
          for (let y = y0; y < y0 + 8; y += 2) {
            for (let x = (y * 7) % STEP; x < w; x += STEP) {
              if (!forest(x, y)) continue;
              const t = dist(x, y);
              if (!(t > 1.2 && t < 14)) continue;
              // the mist must rise in open view, not straight behind a nearer ridge
              let blocked = false;
              for (const up of [5, 12, 21]) {
                const d = dist(x, y + up);
                if (d > 0 && d < t - 0.25) blocked = true;
              }
              if (blocked) continue;
              const a = (x - 0.5 * w) * v.pxAng;
              const ty = (y - v.horizonY * h) * v.pxAng;
              const n = Math.hypot(Math.sin(a), ty, Math.cos(a));
              found.push({ t, x: (Math.sin(a) / n) * t, y: v.camY + (ty / n) * t, z: (Math.cos(a) / n) * t });
            }
          }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        // spread out over the view, a few hundred metres apart at least
        for (let i = found.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [found[i], found[j]] = [found[j], found[i]];
        }
        const out = [];
        for (const pt of found) {
          if (out.every((o) => Math.hypot(o.x - pt.x, o.z - pt.z) > 0.4)) out.push({ x: pt.x, y: pt.y, z: pt.z });
          if (out.length >= 24) break;
        }
        this.forestSources = out;
        if (this.life) this.life.setForestSources(out);
      } catch (e) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this.forestSources = [];
      }
    }

    /** Debug helper: reads back the current exposure correction and metered luminance. */
    readAdapt() {
      const gl = this.gl;
      const buf = new Float32Array(4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.adaptA.fbo);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, buf);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { correction: buf[0], meteredLum: buf[1] };
    }

    // ---------------------------------------------------------------- frame
    /**
     * Slow mode: the scene is drawn rarely, so each time must do more. A shadow pass advances one chunk per
     * scene, so chunks grow to keep up with the sun. Clouds update each scene and count for more against their
     * history, or they would trail behind the wind. rest = the Windows app's rest mode, far slower than a calm spell.
     * held = held still while you work (holdBegin): a shadow refresh keeps to small chunks, as the app in front must
     * never wait for the GPU.
     */
    setSlowMode(on, rest = on, held = false) {
      this._slow = on;
      this._rest = on && rest;
      if (!on) {
        this._pictureReady = false;
        this._pictureJob = null;
      }
      const ms = !on || held ? 4 : rest ? 25 : 12;
      this._bgPacer.targetMs = ms;
      this._bgPacer.maxPx = 32768 * ms;
    }

    /**
     * The Windows app's rest while you work on one screen and another shows the desktop: the scene is drawn again only
     * in [x0, x1] of the width (0 to 1), and the rest keeps its last picture. null draws all of it.
     */
    setArea(a) {
      this._area = a && a[1] > a[0] ? a : null;
    }

    /** After a pause: the kept pictures are old, so the next scene is drawn whole and kept again. */
    forgetPictures() {
      this._pictureReady = false;
      this._pictureJob = null;
    }

    /**
     * Going on after a pause: the frame sent before it finished long ago. Timed when it is next looked at, the minutes
     * away made one frame seem many seconds long on the GPU, and the frames after it were spaced that far apart: after
     * every return to the desktop the wallpaper stood nearly still for minutes (seen 2026-11-10).
     */
    forgetFrame() {
      if (this._frameFence !== null && this.gl) this.gl.deleteSync(this._frameFence);
      this._frameFence = null;
    }

    /** After a pause: the sky tables follow the sun at the next scene, not a second of the scene's time later. */
    refreshSky() {
      this._lutAt = -1e9;
    }

    _makePictures() {
      if (this.pictureA) return;
      const gl = this.gl;
      const make = () => createTarget(gl, this.w, this.h, [{ fmt: 'rgba8', filter: gl.NEAREST }]);
      this.pictureA = make();
      this.pictureB = make();
      this.pictureNext = make();
    }

    /** Slow mode starts: keeps the scene just drawn on the screen, with nothing to fade from yet. */
    _keepPicture() {
      const gl = this.gl;
      const { w, h } = this;
      this._makePictures();
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.pictureB.fbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.pictureB.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.pictureA.fbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._pictureReady = true;
      this.pictureAt = performance.now();
    }

    /** The wind in the grass moves on: the same air the tree feels, so the two always agree. Called every frame. */
    _grassStep(state) {
      const dt = this._grassAt === null ? 0 : Math.min(Math.max(state.time - this._grassAt, 0), 0.25);
      this._grassAt = state.time;
      const x = state.treeDir[0];
      const z = state.treeDir[1];
      const gw = this._grassWind;
      // Gusts cross grass slower than the wind blows, and light air still moves through it at a walking pace
      const speed = state.treeKmh > 0.5 ? Math.max((state.treeKmh / 3.6) * 0.6, 0.6) : 0;
      gw[0] = (gw[0] + x * speed * dt) % GRASS_WRAP_M;
      gw[1] = (gw[1] + z * speed * dt * 0.3) % GRASS_WRAP_M; // far along the ground is only a little way up the picture
      // Grass answers the lightest air, which hardly moves a tree. The weather state only changes with each scene, so ease.
      const amount = state.windAmt > 0 ? Math.sqrt(state.windAmt / 0.6) : 0;
      const ease = Math.min(dt * 2, 1);
      gw[3] += (amount - gw[3]) * ease;
      gw[2] += (x * amount - gw[2]) * ease;
    }

    /** The part of the picture that can hold the grass, in pixels from the bottom left. */
    _grassBox() {
      const v = this.viewInfo();
      const rowAt = (r) => v.horizonY * v.h + TREE.y / r / v.pxAng;
      const y = Math.max(Math.floor(rowAt(TREE.r * 0.55)), 0);
      const top = Math.min(Math.ceil(rowAt(TREE.r * 2.2)) + 4, v.h);
      const u = this.screenFrame && this.screenFrame.treeU != null ? this.screenFrame.treeU : TREE.u;
      const right = ((u + 1) / 2) * v.w + (HILL_TIP_M + 2) / TREE.r / v.pxAng;
      return { x: 0, y, w: Math.min(Math.ceil(right), v.w), h: Math.max(top - y, 0), grass: true };
    }

    /** Between scenes: the grass alone, in the wind. It is a small part of the picture, so a small part of a frame. */
    _grassPass(state) {
      if (!this.grassMoving()) return;
      this._compositePass(state, false, this._grassBox());
    }

    /** True while the grass is being drawn again between scenes. */
    grassMoving() {
      return !this._rest && this._grassWind[3] >= 0.002 && this.rockOn();
    }

    /** True while the next kept picture is being drawn or waits for its turn. */
    pictureBusy() {
      return this._pictureJob !== null;
    }

    /**
     * One more band of the next picture. Waits a frame after it is begun: that frame has the clouds to draw.
     * With an area, the bands cover only that part of the width, and the rest of the next picture is the latest one.
     */
    _pictureStep() {
      const job = this._pictureJob;
      if (job.fresh) {
        job.fresh = false;
        job.x = 0;
        job.w = this.w;
        const a = this._area;
        if (a) {
          job.x = Math.max(0, Math.floor(a[0] * this.w));
          job.w = Math.max(1, Math.min(this.w, Math.ceil(a[1] * this.w)) - job.x);
          const gl = this.gl;
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.pictureB.fbo);
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.pictureNext.fbo);
          gl.blitFramebuffer(0, 0, this.w, this.h, 0, 0, this.w, this.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        return;
      }
      if (job.y >= this.h) return;
      const n = Math.min(Math.ceil(this.h / this.pictureBands), this.h - job.y);
      const now = job.state.time;
      job.state.time = job.time; // the fade moves the clock on, and the bands must match each other
      this._compositePass(job.state, false, { x: job.x, y: job.y, w: job.w, h: n });
      job.state.time = now;
      job.y += n;
    }

    /** Every frame should fit one screen refresh: a slow GPU gets more, thinner bands. Only the scene comes later. */
    _tunePictureBands() {
      if (this.gpuBusyMs > 14) this.pictureBands = Math.min(this.pictureBands + 2, 32);
      else if (this.gpuBusyMs < 10) this.pictureBands = Math.max(this.pictureBands - 1, 4);
    }

    /**
     * Slow mode, between scene frames: fades from the previous picture to the latest one (f = 0 to 1) and draws
     * the birds and the tree where they are now. On the way it draws a band of the next picture, which takes over
     * once it is whole and this fade has ended, so nothing jumps. Returns false when there is nothing to show yet.
     */
    drawFade(f, state) {
      const gl = this.gl;
      if (!gl || gl.isContextLost() || this.status !== 'running' || !this._pictureReady) return false;
      this._grassStep(state);
      const job = this._pictureJob;
      if (job) {
        this._pictureStep();
        if (job.y >= this.h && f >= 1) {
          const older = this.pictureA;
          this.pictureA = this.pictureB;
          this.pictureB = this.pictureNext;
          this.pictureNext = older;
          this._pictureJob = null;
          this.pictureAt = performance.now();
          this._tunePictureBands();
          f = 0;
        }
      }
      // Area rest: only the free part of the screen is drawn. The first frame for an area, and the first after it
      // ends, are drawn whole: the still copy over the rest is taken from the one and taken away after the other.
      const area = this._area;
      const areaKey = area ? area[0] + ',' + area[1] : null;
      const whole = areaKey !== this._stillFor;
      let clip = null;
      if (area) {
        const x = Math.max(0, Math.floor(area[0] * this.w));
        clip = [x, Math.max(1, Math.min(this.w, Math.ceil(area[1] * this.w)) - x)];
      }
      this._setClip(whole ? null : clip);
      this._target(null, this.w, this.h);
      const w = state.weather;
      const falling = w.rain > 0.003 || w.snow > 0.003;
      const p = falling ? this.prog.fadeRain : this.prog.fade;
      gl.useProgram(p.p);
      p.set('uMix', f);
      const tex = { uFrom: this.pictureA.tex[0], uTo: this.pictureB.tex[0] };
      if (falling) {
        // the drops and flakes as _compositePass draws them, at this frame's time
        p.set('uRes', [this.w, this.h]);
        p.set('uTime', state.time % 2400);
        p.set('uRain', w.rain);
        p.set('uSnow', w.snow);
        p.set('uRainSlant', w.rainSlant);
        p.set('uRainLayers', this.quality.rainLayers);
        p.set('uFlash', w.flash);
        p.set('uNight', state.night);
        p.set('uFade', this._fade);
        tex.uSkyLUT = this.skyLUT.tex[0];
      }
      this._bind(p, tex);
      this._draw();
      this._grassPass(state);
      // (the birds and the traffic never go into the still copy: there they would hang in the air for as long as it lies)
      this._setClip(clip);
      this._spritePass(state);
      this.goats.draw(state, false); // (as the birds: never in the still copy)
      this._setClip(whole ? null : clip);
      this.fg.draw(state);
      if (whole) {
        this._stillFor = areaKey;
        if (this.onStill) this.onStill(area);
      }
      this._setClip(clip);
      this._spritePass(state, true);
      this.goats.draw(state, true);
      this._setClip(null);
      this._fenceFrame();
      return true;
    }

    /**
     * Held still while you work (the Windows app's hold, main.js holdPicture): begins one new picture of the scene.
     * Like a scene frame of slow mode it brings the sky tables, the clouds and the exposure up to date, and draws
     * nothing on the screen: holdStep draws the picture. False when there is nothing to draw yet.
     */
    holdBegin(state, dtSec) {
      const gl = this.gl;
      if (!gl || gl.isContextLost() || this.status !== 'running') return false;
      this.setSlowMode(true, true, true);
      this.setArea(null);
      this._makePictures();
      // What the kept pictures hold does not matter here: holdStep shows the new one whole, without fading from them
      this._pictureReady = true;
      // The clouds have moved on as much as 25 s since the last picture, and each pass of the volume keeps 60 % of the
      // one before: a few more passes, one a frame, so they don't show twice (0.6^4: 13 % of where they were)
      this._holdVolPasses = 3;
      return this.render(state, dtSec) && this._pictureJob !== null;
    }

    /**
     * Held still: one more band of the new picture, off the screen, so the screen keeps the picture it has and no frame
     * is long on the GPU; and a chunk of a shadow refresh when one is due. Once the picture is whole it goes on the
     * screen in one frame, with the tree, the goats and the birds where they were, and this returns true.
     */
    holdStep(state) {
      const gl = this.gl;
      const job = this._pictureJob;
      if (!gl || gl.isContextLost() || this.status !== 'running' || !job) return true;
      if (this._holdVolPasses > 0) {
        this._holdVolPasses--;
        this.frame++; // the volume's jitter moves on, as from frame to frame
        this._volumePass(job.state);
        this._fenceFrame();
        return false;
      }
      if (job.fresh || job.y < this.h) {
        this._pictureStep();
        if (this._shadow) this._shadowStep();
        this._fenceFrame();
        return false;
      }
      const older = this.pictureA;
      this.pictureA = this.pictureB;
      this.pictureB = this.pictureNext;
      this.pictureNext = older;
      this._pictureJob = null;
      this.pictureAt = performance.now();
      this._tunePictureBands();
      this.drawFade(1, state);
      return true;
    }

    /** True while the tree is moving in the wind or leaves are falling (the rest mode's frame rate). */
    foregroundMoving() {
      return !!(this.fg && this.fg.enabled && this.fg.moving);
    }

    /** Returns true when a visible frame was produced. */
    render(state, dtSec) {
      const gl = this.gl;
      if (!gl || gl.isContextLost() || this.status === 'error') return false;
      this.frame++;

      if (this.status === 'compiling') {
        try {
          if (!this._pollCompile()) return false;
        } catch (err) {
          this._setStatus('error');
          if (this.onError) this.onError(err);
          return false;
        }
        if (!this.w) return false;
        this._startBake();
      }

      if (this._sceneKey !== this.sceneKey()) this._startBake();

      if (this.status === 'baking') {
        this._bakeStep(state);
        return false;
      }
      if (this.status === 'shadow') {
        this._shadowStep();
        if (this.status !== 'running') return false;
      }

      // LUTs (≈1 Hz, or immediately after a big light change)
      if (state.time - this._lutAt > 1.0 || state.time < this._lutAt || this._volWarm === 0) {
        this._lutAt = state.time;
        this._updateLUTs(state);
      }

      // shadow refresh when the key light has moved
      if (!this._shadow && !this._fading) {
        const d = this._shadowDir;
        const k = state.keyDir;
        const dot = d ? d[0] * k[0] + d[1] * k[1] + d[2] * k[2] : -1;
        const moved = Math.acos(Math.min(1, Math.max(-1, dot))) / D2R;
        if (moved > 0.35 || state.keyIsSun !== this._shadowIsSun) this._beginShadow(state, false);
      }
      if (this._shadow) this._shadowStep();
      if (this._fading) {
        this._shadowMix = Math.min(1, this._shadowMix + Math.min(dtSec, 0.25) / 2.5);
        if (this._shadowMix >= 1) {
          const t = this.shadowA;
          this.shadowA = this.shadowB;
          this.shadowB = t;
          this._shadowMix = 0;
          this._fading = false;
        }
      }

      const timing = this._beginFrameTimer(state.time);
      this._grassStep(state);

      // volumetrics
      const every = this._slow ? 1 : this.quality.volEvery;
      if (this._volWarm < 4 || this.frame % every === 0) {
        this._volumePass(state);
        if (this._volWarm < 4) this._volumePass(state);
      }

      this._fade = Math.min(1, this._fade + dtSec / 2.5);
      this._lastState = state;
      if (this._volWarm > 5) this._holdExposure = false;
      else if (!this._holdExposure) this._adaptReset = true;
      // auto exposure adapts over ~2.5 s, so metering 10× a second looks the same as every frame
      this._meterDt = (this._meterDt || 0) + dtSec;
      if (this._adaptReset || this._meterDt >= 0.1) {
        this._meterAndAdapt(this._meterDt);
        this._meterDt = 0;
      }
      // In slow mode a kept picture has no birds and no tree: drawFade() draws them where they are now
      if (this._slow && this._pictureReady) {
        this._pictureJob = { state, time: state.time, y: 0, fresh: true };
      } else {
        this._compositePass(state, false);
        // the whole screen has just been drawn: a still copy from area rest has nothing left to cover
        if (this._stillFor !== null) {
          this._stillFor = null;
          if (this.onStill) this.onStill(null);
        }
        if (this._slow) this._keepPicture();
        else {
          this._spritePass(state);
          this.goats.draw(state, false);
          this.fg.draw(state);
          this._spritePass(state, true);
          this.goats.draw(state, true);
        }
      }
      if (timing) gl.endQuery(this.timerExt.TIME_ELAPSED_EXT);
      this._fenceFrame();
      return true;
    }

    /**
     * Measures a frame's GPU time about once a second, for the quality governor. Starts after the
     * background shadow chunk, because timer queries can't overlap. Never waits for a result.
     */
    _beginFrameTimer(nowSec) {
      const ext = this.timerExt;
      if (!ext) return false;
      const gl = this.gl;
      if (this._frameQuery) {
        if (!gl.getQueryParameter(this._frameQuery, gl.QUERY_RESULT_AVAILABLE)) return false;
        if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) this.gpuFrameMs = gl.getQueryParameter(this._frameQuery, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(this._frameQuery);
        this._frameQuery = null;
      }
      if (Math.abs(nowSec - this._frameQueryAt) < 1) return false;
      this._frameQueryAt = nowSec;
      this._frameQuery = gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, this._frameQuery);
      return true;
    }

    gpuInfo() {
      const gl = this.gl;
      if (!gl) return '';
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    }

    dispose() {
      const gl = this.gl;
      if (!gl) return;
      [this.gbuf, this.shadowA, this.shadowB, this.volA, this.volB, this.transLUT, this.skyLUT, this.meter, this.adaptA, this.adaptB].forEach((t) => deleteTarget(gl, t));
      gl.deleteTexture(this.noise2D);
      gl.deleteTexture(this.noise3D);
      gl.deleteBuffer(this.spriteBuf);
      gl.deleteVertexArray(this.spriteVAO);
      if (this._veil) {
        if (this._veil.fence) gl.deleteSync(this._veil.fence);
        if (this._veil.buf) gl.deleteBuffer(this._veil.buf);
        this._veil = null;
      }
      if (this.fg) this.fg.dispose();
      if (this.goats) this.goats.dispose();
      [this._bakePacer, this._shadowPacer, this._bgPacer].forEach((pc) => pc && pc.dispose());
      if (this._frameQuery) gl.deleteQuery(this._frameQuery);
      if (this._frameFence !== null) gl.deleteSync(this._frameFence);
      this._frameFence = null;
      Object.values(this.prog || {}).forEach((p) => gl.deleteProgram(p.p));
    }
  }

  Renderer.BANNER_CHURN = 0.004; // km of their noise a second that banner clouds turn over: a lump is another in 20 s
  LE.Renderer = Renderer;
})();
