/*
 * The prayer flags by the tree: a line of them from the trunk to a stake on the rock, moved by the real wind.
 *
 * Not a picture made to look like flags in the wind, but the flags themselves worked out (2.9.2). The cord is a
 * chain of small weights joined by links that do not stretch, and every flag is a sheet of thin cotton sewn to the
 * cord along its top edge, so the flags hang on the cord and pull on it. Gravity pulls everything down, and the air
 * pushes on every small piece of cloth as it really does: by how fast the air goes past it and how squarely it meets
 * it (½ρC|v|(v·n)A, the usual model of cloth in the wind), and rubs a little along it. Moving through still air slows
 * it the same way, so every swing dies away. And the air by a tree is never quite still: even at 0 km/h light air comes
 * and goes with the gusts that make the leaves tremble, and the flags stir in it.
 *
 * The wind is the tree's own (foreground.js TreeWind): the same gusts that bend the tree reach the flags when they
 * reach that part of the tree, so the two move together. The tree end of the cord is where the trunk is drawn, moved
 * by the wind as the trunk is. On top of the gusts there are small eddies carried along with the air, so neighbouring
 * flags never move alike, and the flapping of a flag in a stream of air: a wave that runs over it with the air at
 * about St·U/L a second (St ≈ 0.25, the Strouhal number measured for flags), so a flag flaps faster the harder it
 * blows, and in a lull it slows and sags instead of playing in slow motion.
 *
 * It is worked out on the CPU in small fixed steps (XPBD, 1/200 s), the same at any frame rate, a few hundred points.
 * The GPU only draws the points where they are (shaders/tree.js treeFlagVertex).
 *
 * (2026-11-26 the user, of 2.9.1: "prayer flag animation moviement and rope animation movement looks not reasltic its
 * looks like geting frzze and slow wind too much movement and and its not look like moving with wind and its tie with
 * tree so based on tree movement rope should be affective for real physcis". The shader had moved the line and the
 * cloth by sine waves on the tree's leaf clock, which runs at a third of its speed in a lull.)
 *
 * Units: metres, kilograms and seconds, in the tree's frame (from the foot of the trunk; x right, y up, z ahead).
 */
(function () {
  'use strict';
  const LE = (window.LE = window.LE || {});
  // (as plain names: this runs a hundred thousand times a second)
  const { sqrt, sin, cos, tanh, floor, hypot, imul, min, max, ceil, round, abs, PI } = Math;

  // ---------------------------------------------------------------- the line as it is put up
  const FLAG_W = 0.27; // m along the line
  const FLAG_L = 0.36; // m down
  const COLS = 5; // squares across a flag
  const ROWS = 6; // and down it
  const PITCH = FLAG_W + 0.03; // edge to edge with a finger's gap
  const FIRST = 0.3; // m of bare cord from the trunk to the first flag
  // a real line of flags sags a tenth of its length or so; 0.2 m (5 %) looked straight from the viewpoint
  const SAG = 0.4;
  const BARE = 0.15; // m: the longest link of bare cord
  const RIBBON = 0.006; // m: the cord is drawn as a ribbon on edge, this far above and below its middle
  const STAKE_R = 0.028;
  // blue, white, red, green, yellow: sky, air, fire, water, earth, always in that order
  const FLAG_COLOURS = [[0.03, 0.09, 0.42], [0.72, 0.72, 0.68], [0.52, 0.03, 0.03], [0.04, 0.28, 0.07], [0.68, 0.5, 0.04]];

  // ---------------------------------------------------------------- what they are made of, and the air
  const CLOTH = 0.09; // kg/m²: thin printed cotton, about 9 g a flag with the sleeve sewn round the cord
  const CORD = 0.008; // kg/m
  const CORD_D = 0.004; // m thick
  const RHO = 1.2; // kg/m³
  // The push on the cloth, across it, by how squarely the air meets it (s = sin of the angle between them): as on a flat
  // plate it rises steeply from the air running along it (the slope that also damps the cloth's moving across a stream)
  // and levels off when it faces the air, here under half a solid plate's, for cotton that lets air through and gives
  const CN = 0.5;
  const CN_SLOPE = 2;
  const CF = 0.03; // the rub of the air along it, both faces together
  const CD_CORD = 1.2; // a thin cylinder across the stream
  const ST = 0.25; // a flapping flag's Strouhal number: f = St·U/L
  const FLAP = 0.12; // the flapping wave's pressure, as a share of the dynamic pressure ½ρU²
  const WAVE = [14, 23]; // rad/m: its two waves (0.45 and 0.27 m long), running over the cloth with the air
  const GUST = 0.35; // a gust or a lull changes the speed by this share: the tree's force (1 ± 0.8) is about (1 ± 0.35)²
  const EDDY = [0.5, 0.4, 0.22]; // small eddies: along the wind, across it, up and down, as shares of its speed
  const EDDY_SIZE = [1.2, 0.7]; // m: their size along the wind and across it
  // kg/m²: the air a sheet has to move with it when it moves across itself (its added mass, about ρ·π/4·w²·L for a
  // flag w wide and L long: 25 g against 9 g of cloth). It makes thin cloth answer slowly across its face, and a light
  // line of flags in a wind along it swings a fifth less for it
  const ADDED = 0.25;
  // m/s at the flags: the air by a tree is never quite still, even when the weather says 0 km/h. Drafts and warm air
  // rising off the rock come and go (half this most of the time, a third again in a puff, none in a lull), with the same
  // gusts that make the leaves tremble more and less (they tremble in still air too): the flags stir and ripple slowly,
  // their hems a few centimetres
  const LIGHT = 0.9;
  const CALM = 0.15; // m/s: below this the air is still
  const NEAR = 0.75; // the wind 2 m above the rock against the weather's (10 m up): the log profile over rough ground
  // km/h (of the weather's wind): beyond it the flags are blown straight out and only flap harder, and harder still would
  // only tear real ones
  const WILD = 45;
  const G = 9.81;

  // the light air at the flags in a gust g (-1 to 1) of the tree's: none in a lull, a puff in a gust (see LIGHT)
  const puff = (g) => LIGHT * max(0, 0.5 + 0.8 * g);

  // ---------------------------------------------------------------- the steps
  const H = 1 / 200; // s
  const AIR_EVERY = 4; // steps: the air is looked at 50 times a second, often enough for eddies of 1 m at 20 m/s
  const FINE = 4.5; // m/s at the flags (about 22 km/h of the weather's wind): above it each step is taken in two halves,
  // so that no point of cloth moves further in one than a small part of its squares (in whole steps the cord under
  // the flags, blown straight out, stretched by a tenth now and then at 25 km/h)
  const GALE = 7.5; // m/s at the flags (36 km/h): and above this, in three
  const CATCH_UP = 0.25; // s at most worked through in one frame; more is let go
  const PAUSE = 2; // s: after a longer gap it starts again from hanging still, as the tree does (TreeWind.step)
  const SETTLE = 1.5; // s worked through at once at a start, so it never shows the shape it was built in
  const VMAX = 40; // m/s
  // How much each kind of link gives (XPBD compliance, m/N): the cord and the cloth along and down hardly stretch,
  // the cloth gives a little on the slant and bends easily, as thin cotton does
  const GIVE = [0, 0, 0.15, 2.5];
  // the share of the difference in speed between two points next to each other on the cord or along the cloth's weave
  // taken out every step: the fibres rubbing on each other. A shiver from point to point is gone in a few hundredths
  // of a second, a whole flag swinging hardly feels it, and in still air the flags come to rest in a few seconds
  // instead of swaying on, a fraction of a millimetre, for ever (the air's drag goes as the speed squared: next to
  // nothing at a crawl)
  const RUB = 0.04;
  const LINK_CORD = 0;
  const LINK_CLOTH = 1;
  const LINK_SHEAR = 2;
  const LINK_BEND = 3;

  // ---------------------------------------------------------------- small helpers
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const len = (a) => hypot(a[0], a[1], a[2]);
  const norm = (a) => {
    const l = len(a) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  };

  // smooth noise in two dimensions, -1 to 1 (value noise on a hashed grid)
  function hash(i, j, s) {
    let h = (imul(i, 0x27d4eb2d) ^ imul(j, 0x165667b1) ^ imul(s, 0x3c6ef372)) | 0;
    h = imul(h ^ (h >>> 15), 0x85ebca6b);
    h = imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function noise2(x, y, s) {
    const i = floor(x);
    const j = floor(y);
    const fx = x - i;
    const fy = y - j;
    const u = fx * fx * (3 - 2 * fx);
    const v = fy * fy * (3 - 2 * fy);
    const a = hash(i, j, s);
    const b = hash(i + 1, j, s);
    const c = hash(i, j + 1, s);
    const d = hash(i + 1, j + 1, s);
    return 2 * ((a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v) - 1;
  }

  /**
   * The line of prayer flags from the tree's trunk to a stake on the rock, as it is put up: the points that are worked
   * out (the cord from the trunk to the stake, each flag's top edge part of it, then the cloth below), what they weigh,
   * the links between them, the cloth's triangles, and what is drawn. `left` and `toCam` are unit vectors on the ground:
   * to the viewer's left at the tree, and towards the viewer. The stake starts below the ground, whatever its height
   * there: the rock in front hides what is under it (the tree's shader leaves out what is behind nearer rock).
   */
  function buildFlags(T, left, toCam) {
    const trunk = T.branches.find((b) => b.level === 0);
    let tie = trunk.nodes[0];
    for (const nd of trunk.nodes) if (abs(nd.p[1] - 2.5) < abs(tie.p[1] - 2.5)) tie = nd;
    const stake = [left[0] * 3.6 + toCam[0] * 0.8, 0, left[2] * 3.6 + toCam[2] * 0.8];
    const top = [stake[0], 1.9, stake[2]];
    const out = norm([top[0] - tie.p[0], 0, top[2] - tie.p[2]]);
    const from = [tie.p[0] + out[0] * tie.r, tie.p[1], tie.p[2] + out[2] * tie.r];
    const span = sub(top, from);
    const L = len(span);
    const at = (t) => [from[0] + span[0] * t, from[1] + span[1] * t - 4 * SAG * t * (1 - t), from[2] + span[2] * t];
    const count = max(0, floor((L - 0.5) / PITCH));

    // the cord, by where each point is along it (0 at the trunk, 1 at the stake): bare links of at most BARE, and
    // every flag's top edge, which is sewn to it
    const ropeT = [0];
    const tops = [];
    const bare = (t0, t1) => {
      const k = max(1, ceil(((t1 - t0) * L) / BARE));
      for (let i = 1; i < k; i++) ropeT.push(t0 + ((t1 - t0) * i) / k);
    };
    let edge = 0;
    for (let f = 0; f < count; f++) {
      const mid = (FIRST + PITCH * (f + 0.5)) / L;
      if (f === 0) bare(0, mid - FLAG_W / 2 / L);
      const row = [];
      for (let i = 0; i <= COLS; i++) {
        row.push(ropeT.length);
        ropeT.push(mid + ((i / COLS - 0.5) * FLAG_W) / L);
      }
      tops.push(row);
      edge = ropeT[ropeT.length - 1];
    }
    bare(edge, 1);
    ropeT.push(1);

    const nRope = ropeT.length;
    const C1 = COLS + 1;
    const n = nRope + count * C1 * ROWS;
    const rest = new Float64Array(n * 3);
    const mass = new Float64Array(n);
    for (let k = 0; k < nRope; k++) rest.set(at(ropeT[k]), k * 3);
    const dist = (i, j) => hypot(rest[j * 3] - rest[i * 3], rest[j * 3 + 1] - rest[i * 3 + 1], rest[j * 3 + 2] - rest[i * 3 + 2]);
    for (let k = 0; k + 1 < nRope; k++) {
      const m = (CORD * dist(k, k + 1)) / 2;
      mass[k] += m;
      mass[k + 1] += m;
    }
    // each flag: its grid of points, the top row on the cord, the rest hanging straight down from it
    const flags = [];
    const cell = (FLAG_W / COLS) * (FLAG_L / ROWS);
    const area = new Float64Array(n); // m² of cloth each point carries
    for (let f = 0; f < count; f++) {
      const grid = new Int32Array(C1 * (ROWS + 1));
      for (let i = 0; i < C1; i++) grid[i] = tops[f][i];
      for (let j = 1; j <= ROWS; j++) {
        for (let i = 0; i < C1; i++) {
          const k = nRope + (f * ROWS + (j - 1)) * C1 + i;
          grid[j * C1 + i] = k;
          const t = grid[i];
          rest[k * 3] = rest[t * 3];
          rest[k * 3 + 1] = rest[t * 3 + 1] - (j * FLAG_L) / ROWS;
          rest[k * 3 + 2] = rest[t * 3 + 2];
        }
      }
      for (let j = 0; j < ROWS; j++) {
        for (let i = 0; i < COLS; i++) {
          for (const q of [0, 1, C1, C1 + 1]) {
            mass[grid[j * C1 + i + q]] += (cell * CLOTH) / 4;
            area[grid[j * C1 + i + q]] += cell / 4;
          }
        }
      }
      flags.push({ grid, phase: f * 2.399 });
    }

    // the links: the cord first (worked out both ways, from each end), then the cloth
    const L1 = [];
    const link = (i, j, kind) => L1.push([i, j, dist(i, j), kind]);
    for (let k = 0; k + 1 < nRope; k++) link(k, k + 1, LINK_CORD);
    for (const { grid } of flags) {
      const g = (i, j) => grid[j * C1 + i];
      for (let j = 0; j < ROWS; j++) for (let i = 0; i < C1; i++) link(g(i, j), g(i, j + 1), LINK_CLOTH);
      for (let j = 1; j <= ROWS; j++) for (let i = 0; i < COLS; i++) link(g(i, j), g(i + 1, j), LINK_CLOTH);
      for (let j = 0; j < ROWS; j++) {
        for (let i = 0; i < COLS; i++) {
          link(g(i, j), g(i + 1, j + 1), LINK_SHEAR);
          link(g(i + 1, j), g(i, j + 1), LINK_SHEAR);
        }
      }
      for (let j = 0; j <= ROWS; j++) for (let i = 0; i + 2 <= COLS; i++) link(g(i, j), g(i + 2, j), LINK_BEND);
      for (let j = 0; j + 2 <= ROWS; j++) for (let i = 0; i < C1; i++) link(g(i, j), g(i, j + 2), LINK_BEND);
    }
    const links = { i: new Int32Array(L1.length), j: new Int32Array(L1.length), rest: new Float64Array(L1.length), kind: new Uint8Array(L1.length), cord: nRope - 1 };
    L1.forEach(([i, j, r, kind], c) => {
      links.i[c] = i;
      links.j[c] = j;
      links.rest[c] = r;
      links.kind[c] = kind;
    });
    // which flag each link of the cord is under (-1 for bare cord)
    const cordFlag = new Int32Array(nRope - 1).fill(-1);
    tops.forEach((row, f) => {
      for (let i = 0; i < COLS; i++) cordFlag[row[i]] = f;
    });

    // the cloth's triangles, two to a square with the diagonals alternating; where each one's middle is on its flag
    // (m along the line from the flag's middle, m down), for the flapping wave
    const nTri = count * COLS * ROWS * 2;
    const tris = new Int32Array(nTri * 4);
    const triAt = new Float64Array(nTri * 2);
    let nt = 0;
    flags.forEach(({ grid }, f) => {
      const g = (i, j) => grid[j * C1 + i];
      const put = (a, b, c) => {
        tris.set([g(...a), g(...b), g(...c), f], nt * 4);
        triAt[nt * 2] = ((a[0] + b[0] + c[0]) / 3 / COLS - 0.5) * FLAG_W;
        triAt[nt * 2 + 1] = ((a[1] + b[1] + c[1]) / 3 / ROWS) * FLAG_L;
        nt++;
      };
      for (let j = 0; j < ROWS; j++) {
        for (let i = 0; i < COLS; i++) {
          if ((i + j) % 2) {
            put([i, j], [i + 1, j], [i + 1, j + 1]);
            put([i, j], [i + 1, j + 1], [i, j + 1]);
          } else {
            put([i, j], [i + 1, j], [i, j + 1]);
            put([i + 1, j], [i + 1, j + 1], [i, j + 1]);
          }
        }
      }
    });

    // What is drawn, in this order: every flag's grid (its top row too, as cloth), the cord as a ribbon on edge (two
    // points to each of its points), the stake. Per point, what never changes: kind (5 cloth, 0 cord or stake), a
    // variation, where it is on its flag (across, down: 0 to 1) and the flag's colour.
    const clothVerts = count * C1 * (ROWS + 1);
    const verts = clothVerts + nRope * 2 + 16;
    const stat = new Float32Array(verts * 7);
    const index = [];
    for (let f = 0; f < count; f++) {
      const vr = flags[f].phase * 0.37 - floor(flags[f].phase * 0.37);
      const col = FLAG_COLOURS[f % 5];
      const base = f * C1 * (ROWS + 1);
      for (let j = 0; j <= ROWS; j++) for (let i = 0; i < C1; i++) stat.set([5, vr, i / COLS, j / ROWS, col[0], col[1], col[2]], (base + j * C1 + i) * 7);
      for (let j = 0; j < ROWS; j++) {
        for (let i = 0; i < COLS; i++) {
          const a = base + j * C1 + i;
          index.push(a, a + 1, a + C1 + 1, a, a + C1 + 1, a + C1);
        }
      }
    }
    for (let k = 0; k + 1 < nRope; k++) {
      const a = clothVerts + k * 2;
      index.push(a, a + 2, a + 3, a, a + 3, a + 1);
    }
    // the stake: four sides, from under the ground to where the line is tied (it never moves)
    const stakeData = new Float32Array(16 * 6);
    const sv = clothVerts + nRope * 2;
    for (let k = 0; k < 4; k++) {
      const a0 = (k / 4) * PI * 2;
      const a1 = ((k + 1) / 4) * PI * 2;
      const nn = [cos((a0 + a1) / 2), 0, sin((a0 + a1) / 2)];
      const c0 = [stake[0] + cos(a0) * STAKE_R, stake[2] + sin(a0) * STAKE_R];
      const c1 = [stake[0] + cos(a1) * STAKE_R, stake[2] + sin(a1) * STAKE_R];
      [[c0[0], -0.8, c0[1]], [c1[0], -0.8, c1[1]], [c1[0], top[1] + 0.06, c1[1]], [c0[0], top[1] + 0.06, c0[1]]].forEach((p, q) => stakeData.set([...p, ...nn], (k * 4 + q) * 6));
      const a = sv + k * 4;
      index.push(a, a + 1, a + 2, a, a + 2, a + 3);
    }

    // Room for the line blown about: it cannot stretch, so its middle gets at most ~0.47 m from the straight line
    // between its ends, a flag reaches 0.36 m from the cord, and the trunk end moves a few cm
    const room = FLAG_L + 1.5 * SAG;
    const lo = [1e9, 1e9, 1e9];
    const hi = [-1e9, -1e9, -1e9];
    const grow = (p) => {
      for (let k = 0; k < 3; k++) {
        lo[k] = min(lo[k], p[k]);
        hi[k] = max(hi[k], p[k]);
      }
    };
    for (let i = 0; i < n; i++) grow([rest[i * 3], rest[i * 3 + 1] - RIBBON, rest[i * 3 + 2]]);
    for (let q = 0; q < 16; q++) grow(stakeData.subarray(q * 6, q * 6 + 3));
    return {
      count,
      from,
      top,
      sag: SAG,
      length: L,
      lo: lo.map((x) => x - room),
      hi: hi.map((x) => x + room),
      tie: { p: tie.p.slice(), r: tie.r },
      trunk: trunk.nodes.map((nd) => [nd.p[0], nd.p[1], nd.p[2], nd.r]),
      n,
      nRope,
      ropeT,
      rest,
      mass,
      area,
      links,
      cordFlag,
      flags,
      tris,
      triAt,
      verts,
      clothVerts,
      stat,
      stake: stakeData,
      index: new Uint16Array(index),
    };
  }

  /**
   * The flags moving: step(dt, air) moves them on by dt seconds of the scene, write(out) gives where every drawn
   * point is now and which way it faces. air: { speed (m/s), dir (where the air goes: a level unit vector), gust (tw,
   * P) the gust (-1 to 1) at the tree's wind clock tw where the point P is, tw (that clock now), tie0 and tie1 (where
   * the trunk has the cord's end at the start and the end of dt), hz (how often the flags are drawn a second) }.
   */
  class FlagSim {
    constructor(F) {
      this.F = F;
      const n = F.n;
      this.x = Float64Array.from(F.rest);
      this.prev = new Float64Array(n * 3);
      this.v = new Float64Array(n * 3);
      this.f = new Float64Array(n * 3);
      this.w = new Float64Array(n);
      for (let i = 0; i < n; i++) this.w[i] = F.mass[i] > 0 && i !== 0 && i !== F.nRope - 1 ? 1 / F.mass[i] : 0;
      // the share of a push across the cloth that moves it, the rest going into the air it has to move too
      this.across = new Float64Array(n);
      for (let i = 0; i < n; i++) this.across[i] = F.mass[i] > 0 ? F.mass[i] / (F.mass[i] + ADDED * F.area[i]) : 1;
      this.nrm = new Float64Array(n * 3); // which way the cloth faces at each point (unnormalised)
      this.give = new Float64Array(F.links.i.length);
      this._give(H);
      // the smallest weight in each triangle, for keeping the air's push from overshooting (see _cloth)
      const nTri = F.tris.length / 4;
      this.triW = new Float64Array(nTri);
      for (let t = 0; t < nTri; t++) this.triW[t] = max(this.w[F.tris[t * 4]], this.w[F.tris[t * 4 + 1]], this.w[F.tris[t * 4 + 2]]);
      // the air at each flag and at each link of bare cord now, and each flag's flapping
      this.air = new Float64Array(F.count * 3);
      this.cordAir = new Float64Array((F.nRope - 1) * 3);
      this.flow = new Float64Array(F.count * 2);
      this.q = new Float64Array(F.count);
      this.fq = new Float64Array(F.count);
      this.waveMean = new Float64Array(F.count * 4);
      this.waveOff = new Float64Array(F.count);
      this.phase = new Float64Array(F.count * 2);
      F.flags.forEach((fl, f) => {
        this.phase[f * 2] = fl.phase % (PI * 2);
        this.phase[f * 2 + 1] = (fl.phase * 1.7) % (PI * 2);
      });
      // the points that may meet the trunk: within reach of it at rest
      const tr = F.tie.p;
      this.nearTrunk = [];
      for (let i = 1; i < n; i++) if (hypot(F.rest[i * 3] - tr[0], F.rest[i * 3 + 2] - tr[2]) < 1.4) this.nearTrunk.push(i);
      // each point of cloth never further from where its column is sewn on than the cloth's length between them
      // (a long-range attachment: links worked out one at a time let a hanging sheet stretch)
      const C1 = COLS + 1;
      const teth = [];
      for (const { grid } of F.flags) for (let j = 1; j <= ROWS; j++) for (let i = 0; i < C1; i++) teth.push(grid[j * C1 + i], grid[i], (j * FLAG_L) / ROWS);
      this.teth = Float64Array.from(teth);
      // the cord, solved as one chain (see _cordSolve)
      const m = F.nRope - 1;
      this.cn = new Float64Array(m * 3);
      this.cdiag = new Float64Array(m);
      this.coff = new Float64Array(m);
      this.crhs = new Float64Array(m);
      this.ccp = new Float64Array(m);
      this.cdl = new Float64Array(m);
      this.P = [0, 0, 0];
      this.k = 0;
      this.acc = 0;
      this.adv = 0; // m the air has gone: the small eddies are carried along with it
      this.fresh = true;
      this.asleep = false;
      this.snap = new Float64Array(n * 3); // where everything was a moment ago, and how many steps ago (see step)
      this.snapAt = -1;
      this.tie = F.from.slice();
      this.steps = 0;
      this.hz = 15;
    }

    // the links' give, for steps of h seconds (XPBD: compliance over the step squared)
    _give(h) {
      const kind = this.F.links.kind;
      for (let c = 0; c < kind.length; c++) this.give[c] = GIVE[kind[c]] / (h * h);
      this.hNow = h;
    }

    /** Back to hanging as built, still. */
    reset() {
      this.x.set(this.F.rest);
      this.v.fill(0);
      this.acc = 0;
      this.asleep = false;
      this.snapAt = -1;
      this.fresh = true;
    }

    step(dt, air) {
      if (!(dt >= 0)) return;
      const speed = min(max(air.speed || 0, 0), WILD / 3.6) * NEAR;
      const tie1 = air.tie1 || this.F.from;
      const tie0 = air.tie0 || tie1;
      this.hz = air.hz > 0 ? air.hz : 15;
      // a start, or back after a pause: from hanging still, worked through at once to where the wind has it now
      if (this.fresh || dt > PAUSE) {
        this.reset();
        this.fresh = false;
        this._run(round(SETTLE / H), air, speed, tie1, tie1);
        this.acc = 0;
        this.tie = tie1.slice();
        return;
      }
      const still = speed < CALM && this._lull(air);
      if (this.asleep) {
        if (still && hypot(tie1[0] - this.tie[0], tie1[1] - this.tie[1], tie1[2] - this.tie[2]) < 1e-4) return;
        this.asleep = false;
        this.acc = 0;
      }
      this.acc += dt;
      let n = floor(this.acc / H);
      this.acc -= n * H;
      if (n > CATCH_UP / H) {
        n = round(CATCH_UP / H);
        this.acc = 0;
      }
      if (n > 0) this._run(n, air, speed, tie0, tie1);
      this.tie = tie1.slice();
      // Still air and nothing moving: no more work until the air stirs or the trunk moves. Nothing has moved half a
      // millimetre in the last fifth of a second, that is (from one step to the next the loaded cord can shiver by a
      // hundredth of a millimetre, there and back, for ever: it comes to nothing, but its speed is not nothing)
      if (still && n > 0) {
        const x = this.x;
        const snap = this.snap;
        if (this.snapAt < 0) {
          snap.set(x);
          this.snapAt = this.steps;
        } else if (this.steps - this.snapAt >= 40) {
          let d = 0;
          for (let i = 0; i < x.length; i++) d = max(d, abs(x[i] - snap[i]));
          if (d < 5e-4) this.asleep = true;
          snap.set(x);
          this.snapAt = this.steps;
        }
      } else this.snapAt = -1;
    }

    // no puff of light air at the middle of the line now
    _lull(air) {
      if (!air.gust) return puff(0) < CALM;
      const m = this.F.flags[this.F.count >> 1].grid[COLS >> 1] * 3;
      const P = [this.x[m], this.x[m + 1], this.x[m + 2]];
      return puff(max(-1, min(1, air.gust(air.tw || 0, P) || 0))) < CALM;
    }

    _run(n, air, speed, tie0, tie1) {
      const tw = air.tw || 0;
      const T = [0, 0, 0];
      const split = speed > GALE ? 3 : speed > FINE ? 2 : 1;
      for (let k = 0; k < n; k++) {
        for (let q = 1; q <= split; q++) {
          const a = (k + q / split) / n;
          for (let c = 0; c < 3; c++) T[c] = tie0[c] + (tie1[c] - tie0[c]) * a;
          this._sub(air, speed, T, tw - (n - 1 - k) * H - (split - q) * (H / split), H / split);
        }
      }
      this.steps += n;
      this._guard();
    }

    // one step of H seconds
    _sub(air, speed, tie, tw, h) {
      const F = this.F;
      const x = this.x;
      const v = this.v;
      const w = this.w;
      const f = this.f;
      const prev = this.prev;
      const n = F.n;
      f.fill(0);
      this.nrm.fill(0);
      if (this.k++ % AIR_EVERY === 0) this._air(air, speed, tw, h * AIR_EVERY);
      if (h !== this.hNow) this._give(h);
      this._flap(h);
      this._cloth(h);
      this._cord();
      // gravity and the air move every point that is free; across the cloth, the air it has to move with it holds it back
      const nrm = this.nrm;
      const acr = this.across;
      for (let i = 0; i < n; i++) {
        const o = i * 3;
        prev[o] = x[o];
        prev[o + 1] = x[o + 1];
        prev[o + 2] = x[o + 2];
        const wi = w[i];
        if (wi === 0) continue;
        let ax = f[o] * wi;
        let ay = f[o + 1] * wi - G;
        let az = f[o + 2] * wi;
        const nl = nrm[o] * nrm[o] + nrm[o + 1] * nrm[o + 1] + nrm[o + 2] * nrm[o + 2];
        if (nl > 1e-24 && acr[i] < 1) {
          const an = (ax * nrm[o] + ay * nrm[o + 1] + az * nrm[o + 2]) / nl;
          const k = an * (1 - acr[i]);
          ax -= nrm[o] * k;
          ay -= nrm[o + 1] * k;
          az -= nrm[o + 2] * k;
        }
        let vx = v[o] + h * ax;
        let vy = v[o + 1] + h * ay;
        let vz = v[o + 2] + h * az;
        const s2 = vx * vx + vy * vy + vz * vz;
        if (s2 > VMAX * VMAX) {
          const k = VMAX / sqrt(s2);
          vx *= k;
          vy *= k;
          vz *= k;
        }
        x[o] += h * vx;
        x[o + 1] += h * vy;
        x[o + 2] += h * vz;
      }
      // the cord's end goes where the trunk has it; the stake's end stays
      x[0] = tie[0];
      x[1] = tie[1];
      x[2] = tie[2];
      // the links: the cord exactly its length, then twice the cloth, the cloth never longer down a column than it is,
      // and the cord again. (The cloth worked out on a cord that had only just been pulled about, and the cord then put
      // right under it, set the loaded cord shivering from step to step, never at rest: the cord first gives the cloth
      // one to hang on. Once round, a strong wind's pull on the cloth left its first row a third further below the cord
      // than it is.)
      const L = F.links;
      for (let it = 0; it < 3; it++) this._cordSolve();
      for (let r = 0; r < 2; r++) {
        this._links(L.cord, L.i.length, 1);
        this._tethers();
        for (let it = 0; it < 2; it++) this._cordSolve();
      }
      this._trunk(tie);
      for (let i = 0; i < n * 3; i++) v[i] = (x[i] - prev[i]) / h;
      this._rub();
    }

    // the fibres rubbing: each pair of neighbours along the cord and the weave a little nearer the same speed (see RUB)
    _rub() {
      const L = this.F.links;
      const li = L.i;
      const lj = L.j;
      const kind = L.kind;
      const v = this.v;
      const w = this.w;
      for (let c = 0; c < li.length; c++) {
        if (kind[c] > 1) continue;
        const wi = w[li[c]];
        const wj = w[lj[c]];
        const ws = wi + wj;
        if (ws <= 0) continue;
        const i = li[c] * 3;
        const j = lj[c] * 3;
        const q = RUB / ws;
        for (let k = 0; k < 3; k++) {
          const p = (v[j + k] - v[i + k]) * q;
          v[i + k] += wi * p;
          v[j + k] -= wj * p;
        }
      }
    }

    // the air at each flag and at each link of bare cord: the tree's gusts where it is, and small eddies carried with it
    _air(air, speed, tw, h) {
      const F = this.F;
      const x = this.x;
      const d = air.dir || [1, 0, 0];
      const dl = hypot(d[0], d[2]) || 1;
      const W0 = d[0] / dl;
      const W2 = d[2] / dl;
      this.adv += max(speed, LIGHT) * h;
      const P = this.P;
      const at = (out, o) => {
        const g = air.gust ? max(-1, min(1, air.gust(tw, P) || 0)) : 0;
        const s = max(speed * (1 + GUST * g), puff(g)); // (the light air only where the wind is lighter still)
        const xi = (P[0] * W0 + P[2] * W2 - this.adv) / EDDY_SIZE[0];
        const eta = (P[2] * W0 - P[0] * W2) / EDDY_SIZE[1];
        const u = s * (1 + EDDY[0] * noise2(xi, eta, 1));
        const c = s * EDDY[1] * noise2(xi + 17.3, eta, 2);
        out[o] = W0 * u - W2 * c;
        out[o + 1] = s * EDDY[2] * noise2(xi + 41.9, eta, 3);
        out[o + 2] = W2 * u + W0 * c;
      };
      const C1 = COLS + 1;
      for (let fl = 0; fl < F.count; fl++) {
        const row = F.flags[fl].grid;
        const a = row[0] * 3;
        const b = row[COLS] * 3;
        // the middle of the flag
        const m = row[(ROWS >> 1) * C1 + (COLS >> 1)] * 3;
        P[0] = x[m];
        P[1] = x[m + 1];
        P[2] = x[m + 2];
        at(this.air, fl * 3);
        // how the air runs over it: along its top edge, or down it from the top
        const ex = x[b] - x[a];
        const ez = x[b + 2] - x[a + 2];
        const el = hypot(ex, x[b + 1] - x[a + 1], ez) || 1;
        const along = (ex * W0 + ez * W2) / el;
        this.flow[fl * 2] = along;
        this.flow[fl * 2 + 1] = sqrt(max(1 - along * along, 0));
        // its flapping: as often as St·U/L, never faster than the frames can show
        const U = hypot(this.air[fl * 3], this.air[fl * 3 + 1], this.air[fl * 3 + 2]);
        this.q[fl] = 0.5 * RHO * U * U;
        this.fq[fl] = min((ST * U) / FLAG_L, 0.3 * this.hz, 6);
        // what the flapping wave comes to over the whole flag (its squares' middles), taken off again in _cloth: the
        // flapping ripples the cloth but does not shake the cord as a whole
        const al = this.flow[fl * 2];
        const ac = this.flow[fl * 2 + 1];
        for (let wv = 0; wv < 2; wv++) {
          let xr = 0;
          let xi = 0;
          for (let i = 0; i < COLS; i++) {
            const a1 = -WAVE[wv] * al * ((i + 0.5) / COLS - 0.5) * FLAG_W;
            xr += cos(a1);
            xi += sin(a1);
          }
          let yr = 0;
          let yi = 0;
          for (let j = 0; j < ROWS; j++) {
            const a1 = -WAVE[wv] * ac * ((j + 0.5) / ROWS) * FLAG_L;
            yr += cos(a1);
            yi += sin(a1);
          }
          this.waveMean[fl * 4 + wv * 2] = (xr * yr - xi * yi) / (COLS * ROWS);
          this.waveMean[fl * 4 + wv * 2 + 1] = (xr * yi + xi * yr) / (COLS * ROWS);
        }
      }
      const cf = F.cordFlag;
      for (let k = 0; k < cf.length; k++) {
        if (cf[k] >= 0) continue;
        const a = k * 3;
        P[0] = (x[a] + x[a + 3]) / 2;
        P[1] = (x[a + 1] + x[a + 4]) / 2;
        P[2] = (x[a + 2] + x[a + 5]) / 2;
        at(this.cordAir, a);
      }
    }

    // each flag's flapping goes on at the rate the air sets now, so a change of speed never makes it jump
    _flap(h) {
      const TAU = PI * 2;
      const ph = this.phase;
      const M = this.waveMean;
      for (let fl = 0; fl < this.fq.length; fl++) {
        const p1 = (ph[fl * 2] = (ph[fl * 2] + TAU * this.fq[fl] * h) % TAU);
        const p2 = (ph[fl * 2 + 1] = (ph[fl * 2 + 1] + TAU * 1.63 * this.fq[fl] * h) % TAU) + 1.1;
        // the wave's average over the flag now: Im(e^(i phase) · mean of e^(-i k s))
        this.waveOff[fl] = 0.7 * (sin(p1) * M[fl * 4] + cos(p1) * M[fl * 4 + 1]) + 0.3 * (sin(p2) * M[fl * 4 + 2] + cos(p2) * M[fl * 4 + 3]);
      }
    }

    // the air on the cloth, triangle by triangle: its push where it meets the cloth, its rub along it, and the flapping
    _cloth(h) {
      const F = this.F;
      const x = this.x;
      const v = this.v;
      const f = this.f;
      const tris = F.tris;
      const triAt = F.triAt;
      const nrm = this.nrm;
      const nTri = tris.length / 4;
      for (let t = 0; t < nTri; t++) {
        const a = tris[t * 4] * 3;
        const b = tris[t * 4 + 1] * 3;
        const c = tris[t * 4 + 2] * 3;
        const fl = tris[t * 4 + 3];
        const e1x = x[b] - x[a];
        const e1y = x[b + 1] - x[a + 1];
        const e1z = x[b + 2] - x[a + 2];
        const e2x = x[c] - x[a];
        const e2y = x[c + 1] - x[a + 1];
        const e2z = x[c + 2] - x[a + 2];
        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;
        const nl = sqrt(nx * nx + ny * ny + nz * nz);
        if (nl < 1e-12) continue;
        const A = nl / 2;
        nrm[a] += nx;
        nrm[a + 1] += ny;
        nrm[a + 2] += nz;
        nrm[b] += nx;
        nrm[b + 1] += ny;
        nrm[b + 2] += nz;
        nrm[c] += nx;
        nrm[c + 1] += ny;
        nrm[c + 2] += nz;
        nx /= nl;
        ny /= nl;
        nz /= nl;
        const rx = this.air[fl * 3] - (v[a] + v[b] + v[c]) / 3;
        const ry = this.air[fl * 3 + 1] - (v[a + 1] + v[b + 1] + v[c + 1]) / 3;
        const rz = this.air[fl * 3 + 2] - (v[a + 2] + v[b + 2] + v[c + 2]) / 3;
        const r = sqrt(rx * rx + ry * ry + rz * rz);
        const rn = rx * nx + ry * ny + rz * nz;
        // never more than stops the cloth moving with the air in one step (as if the drag were worked out implicitly)
        const k = (0.5 * RHO * CN_SLOPE * r * A * h * this.triW[t]) / 3;
        const keep = k > 0.8 ? 0.8 / k : 1;
        // the flapping wave runs over the flag the way the air does: down it in a wind across the line, from one side
        // to the other in a wind along it
        const s = triAt[t * 2] * this.flow[fl * 2] + triAt[t * 2 + 1] * this.flow[fl * 2 + 1];
        const wave = sin(this.phase[fl * 2] - WAVE[0] * s) * 0.7 + sin(this.phase[fl * 2 + 1] + 1.1 - WAVE[1] * s) * 0.3 - this.waveOff[fl];
        const sa = rn / (r || 1);
        const push = (0.5 * RHO * r * r * A * CN * tanh((CN_SLOPE * sa) / CN) + FLAP * this.q[fl] * A * wave) * keep;
        const rub = RHO * CF * r * A * keep;
        const fx = (nx * push + (rx - nx * rn) * rub) / 3;
        const fy = (ny * push + (ry - ny * rn) * rub) / 3;
        const fz = (nz * push + (rz - nz * rn) * rub) / 3;
        f[a] += fx;
        f[a + 1] += fy;
        f[a + 2] += fz;
        f[b] += fx;
        f[b + 1] += fy;
        f[b + 2] += fz;
        f[c] += fx;
        f[c + 1] += fy;
        f[c + 2] += fz;
      }
    }

    // the air on the cord: on a thin cylinder, only the part of the air that crosses it
    _cord() {
      const F = this.F;
      const x = this.x;
      const v = this.v;
      const f = this.f;
      const cf = F.cordFlag;
      for (let k = 0; k < cf.length; k++) {
        const a = k * 3;
        const b = a + 3;
        const U = cf[k] >= 0 ? this.air : this.cordAir;
        const u = cf[k] >= 0 ? cf[k] * 3 : a;
        let ex = x[b] - x[a];
        let ey = x[b + 1] - x[a + 1];
        let ez = x[b + 2] - x[a + 2];
        const l = sqrt(ex * ex + ey * ey + ez * ez);
        if (l < 1e-9) continue;
        ex /= l;
        ey /= l;
        ez /= l;
        let rx = U[u] - (v[a] + v[b]) / 2;
        let ry = U[u + 1] - (v[a + 1] + v[b + 1]) / 2;
        let rz = U[u + 2] - (v[a + 2] + v[b + 2]) / 2;
        const ra = rx * ex + ry * ey + rz * ez;
        rx -= ex * ra;
        ry -= ey * ra;
        rz -= ez * ra;
        const k2 = (0.5 * RHO * CD_CORD * CORD_D * l * sqrt(rx * rx + ry * ry + rz * rz)) / 2;
        f[a] += rx * k2;
        f[a + 1] += ry * k2;
        f[a + 2] += rz * k2;
        f[b] += rx * k2;
        f[b + 1] += ry * k2;
        f[b + 2] += rz * k2;
      }
    }

    // links from c0 towards c1 (c1 not included), each put back to its length as far as its give lets it
    _links(c0, c1, dir) {
      const L = this.F.links;
      const li = L.i;
      const lj = L.j;
      const lr = L.rest;
      const give = this.give;
      const x = this.x;
      const w = this.w;
      for (let c = c0; c !== c1; c += dir) {
        const i = li[c] * 3;
        const j = lj[c] * 3;
        const wi = w[li[c]];
        const wj = w[lj[c]];
        const ws = wi + wj + give[c];
        if (ws <= 0) continue;
        const dx = x[j] - x[i];
        const dy = x[j + 1] - x[i + 1];
        const dz = x[j + 2] - x[i + 2];
        const d = sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 1e-9) continue;
        const s = (d - lr[c]) / (ws * d);
        x[i] += wi * s * dx;
        x[i + 1] += wi * s * dy;
        x[i + 2] += wi * s * dz;
        x[j] -= wj * s * dx;
        x[j + 1] -= wj * s * dy;
        x[j + 2] -= wj * s * dz;
      }
    }

    // Every point of cloth back within its column's length of where the column is sewn on (only ever pulled in), both
    // ends moved by their weights as any link: a pull on one end only would push the line along for nothing (it made a
    // slack line whirl in a wind along it)
    _tethers() {
      const x = this.x;
      const w = this.w;
      const t = this.teth;
      for (let k = 0; k < t.length; k += 3) {
        const pi = t[k];
        const pa = t[k + 1];
        const i = pi * 3;
        const a = pa * 3;
        const dx = x[i] - x[a];
        const dy = x[i + 1] - x[a + 1];
        const dz = x[i + 2] - x[a + 2];
        const d2 = dx * dx + dy * dy + dz * dz;
        const L = t[k + 2];
        if (d2 <= L * L) continue;
        const ws = w[pi] + w[pa];
        if (ws <= 0) continue;
        const d = sqrt(d2);
        const s = (d - L) / (d * ws);
        x[i] -= w[pi] * s * dx;
        x[i + 1] -= w[pi] * s * dy;
        x[i + 2] -= w[pi] * s * dz;
        x[a] += w[pa] * s * dx;
        x[a + 1] += w[pa] * s * dy;
        x[a + 2] += w[pa] * s * dz;
      }
    }

    /**
     * The cord, every link exactly its length at once. Links worked out one at a time let a long chain stretch (a fifth,
     * with this one's 60 links and its flags); as one system, linearised, it is a tridiagonal one, solved directly
     * (the Thomas algorithm), as direct solvers for ropes and rods do.
     */
    _cordSolve() {
      const x = this.x;
      const w = this.w;
      const lr = this.F.links.rest;
      const m = this.cdiag.length;
      const n = this.cn;
      const b = this.cdiag;
      const c = this.coff;
      const d = this.crhs;
      const cp = this.ccp;
      const dl = this.cdl;
      for (let k = 0; k < m; k++) {
        const i = k * 3;
        const ex = x[i + 3] - x[i];
        const ey = x[i + 4] - x[i + 1];
        const ez = x[i + 5] - x[i + 2];
        const l = sqrt(ex * ex + ey * ey + ez * ez) || 1e-9;
        n[i] = ex / l;
        n[i + 1] = ey / l;
        n[i + 2] = ez / l;
        b[k] = w[k] + w[k + 1];
        d[k] = lr[k] - l;
      }
      for (let k = 0; k + 1 < m; k++) {
        const i = k * 3;
        c[k] = -w[k + 1] * (n[i] * n[i + 3] + n[i + 1] * n[i + 4] + n[i + 2] * n[i + 5]);
      }
      // forward, then back
      let den = b[0] || 1e-12;
      cp[0] = c[0] / den;
      dl[0] = d[0] / den;
      for (let k = 1; k < m; k++) {
        den = b[k] - c[k - 1] * cp[k - 1] || 1e-12;
        cp[k] = k + 1 < m ? c[k] / den : 0;
        dl[k] = (d[k] - c[k - 1] * dl[k - 1]) / den;
      }
      for (let k = m - 2; k >= 0; k--) dl[k] -= cp[k] * dl[k + 1];
      // each point moves by its links' share: along the link behind it, against the one ahead
      for (let p = 0; p <= m; p++) {
        const wp = w[p];
        if (wp === 0) continue;
        const o = p * 3;
        const back = p > 0 ? dl[p - 1] : 0;
        const ahead = p < m ? dl[p] : 0;
        const ob = (p - 1) * 3;
        for (let q = 0; q < 3; q++) x[o + q] += wp * ((p > 0 ? n[ob + q] * back : 0) - (p < m ? n[o + q] * ahead : 0));
      }
    }

    // nothing goes into the trunk: the points that can reach it are pushed back out to its bark
    _trunk(tie) {
      const F = this.F;
      const x = this.x;
      const tr = F.trunk;
      const sx = tie[0] - F.from[0];
      const sz = tie[2] - F.from[2];
      for (const i of this.nearTrunk) {
        const o = i * 3;
        const y = x[o + 1];
        let k = 0;
        while (k < tr.length - 2 && tr[k + 1][1] < y) k++;
        const a = tr[k];
        const b = tr[k + 1];
        const t = max(0, min(1, (y - a[1]) / (b[1] - a[1] || 1)));
        const cx = a[0] + (b[0] - a[0]) * t + sx;
        const cz = a[2] + (b[2] - a[2]) * t + sz;
        const R = a[3] + (b[3] - a[3]) * t + 0.012;
        const dx = x[o] - cx;
        const dz = x[o + 2] - cz;
        const d = hypot(dx, dz);
        if (d >= R || d < 1e-9 || y > tr[tr.length - 1][1]) continue;
        x[o] = cx + (dx / d) * R;
        x[o + 2] = cz + (dz / d) * R;
      }
    }

    // never anything broken, and never anywhere outside the room the tree's picture keeps for the flags
    _guard() {
      const F = this.F;
      const x = this.x;
      const v = this.v;
      let sum = 0;
      for (let i = 0; i < x.length; i++) sum += x[i] + v[i];
      if (!Number.isFinite(sum)) {
        this.reset();
        this.fresh = false;
        return;
      }
      for (let i = 0; i < F.n; i++) {
        for (let k = 0; k < 3; k++) {
          const o = i * 3 + k;
          if (x[o] < F.lo[k]) {
            x[o] = F.lo[k];
            v[o] = 0;
          } else if (x[o] > F.hi[k]) {
            x[o] = F.hi[k];
            v[o] = 0;
          }
        }
      }
    }

    /** Where every drawn point is now and which way it faces (pos3 normal3 each, in buildFlags' order), into out. */
    write(out) {
      const F = this.F;
      const x = this.x;
      const C1 = COLS + 1;
      let o = 0;
      const put = (p, nx, ny, nz) => {
        out[o] = x[p];
        out[o + 1] = x[p + 1];
        out[o + 2] = x[p + 2];
        const l = sqrt(nx * nx + ny * ny + nz * nz);
        if (l > 1e-12) {
          out[o + 3] = nx / l;
          out[o + 4] = ny / l;
          out[o + 5] = nz / l;
        } else {
          out[o + 3] = 0;
          out[o + 4] = 0;
          out[o + 5] = 1;
        }
        o += 6;
      };
      for (const { grid } of F.flags) {
        for (let j = 0; j <= ROWS; j++) {
          for (let i = 0; i < C1; i++) {
            const r0 = grid[j * C1 + max(i - 1, 0)] * 3;
            const r1 = grid[j * C1 + min(i + 1, COLS)] * 3;
            const d0 = grid[max(j - 1, 0) * C1 + i] * 3;
            const d1 = grid[min(j + 1, ROWS) * C1 + i] * 3;
            const ux = x[r1] - x[r0];
            const uy = x[r1 + 1] - x[r0 + 1];
            const uz = x[r1 + 2] - x[r0 + 2];
            const vx = x[d1] - x[d0];
            const vy = x[d1 + 1] - x[d0 + 1];
            const vz = x[d1 + 2] - x[d0 + 2];
            put(grid[j * C1 + i] * 3, uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
          }
        }
      }
      // the cord: a ribbon on edge, facing level across the cord
      const nR = F.nRope;
      for (let k = 0; k < nR; k++) {
        const a = max(k - 1, 0) * 3;
        const b = min(k + 1, nR - 1) * 3;
        const tx = x[b] - x[a];
        const tz = x[b + 2] - x[a + 2];
        for (const h of [RIBBON, -RIBBON]) {
          put(k * 3, -tz, 0, tx);
          out[o - 5] += h;
        }
      }
      out.set(F.stake, o);
      return out;
    }
  }

  LE.buildFlags = buildFlags;
  LE.FlagSim = FlagSim;
  LE.FlagSim.H = H;
  LE.FlagSim.size = { FLAG_W, FLAG_L, COLS, ROWS };
})();
