/*
 * Sprites — the living layer drawn over the composite each frame:
 *   type 0 raptor · 1 chough · 2 goose/crane  (procedural flapping silhouettes)
 *   type 3 meteor · 4 satellite · 5 the glow of a fire on the hills by night · 6 road vehicle · 7 the light a vehicle throws ahead
 *   type 8 an airliner high above, and a piece of its contrail
 *   type 9 a bird of prey sitting on the tree
 *   type 13 a paraglider: its wing an arc seen in 3D, the pilot and the lines (3.0.0; 12 was the flat goat, gone)
 * Each instance is a rotated quad. Fragments are depth-tested against the baked
 * terrain, lit with the same sky/sun as the scene, hazed by distance, and
 * tone-mapped exactly like the composite so they sit naturally in the image.
 *
 * Instance layout (5 × vec4):
 *   a0 = centre x, centre y (px), half width, half height (px)
 *   a1 = rotation (rad), type, alpha, distance (km)
 *   a2, a3, a4 = per-type parameters (see life.js)
 */
(function () {
  'use strict';
  const S = window.LE.shaders;

  S.spriteVertex = `#version 300 es
layout(location = 0) in vec4 aA;
layout(location = 1) in vec4 aB;
layout(location = 2) in vec4 aC;
layout(location = 3) in vec4 aD;
layout(location = 4) in vec4 aE;
uniform vec2 uRes;
out vec2 vLocal;
flat out vec4 vA;
flat out vec4 vB;
flat out vec4 vC;
flat out vec4 vD;
flat out vec4 vE;
void main() {
  int id = gl_VertexID % 6;
  vec2 corner = vec2((id == 1 || id == 2 || id == 4) ? 1.0 : -1.0, (id == 2 || id == 4 || id == 5) ? 1.0 : -1.0);
  vec2 local = corner * aA.zw;
  float c = cos(aB.x), s = sin(aB.x);
  vec2 px = aA.xy + vec2(c * local.x - s * local.y, s * local.x + c * local.y);
  gl_Position = vec4(px / uRes * 2.0 - 1.0, 0.0, 1.0);
  vLocal = local;
  vA = aA; vB = aB; vC = aC; vD = aD; vE = aE;
}`;

  // Between two slow-mode pictures: far cheaper than drawing the scene, and clouds drift a few pixels
  // at most between them, so a dissolve reads as smooth movement.
  S.fade = () => `${S.header}
uniform sampler2D uFrom;
uniform sampler2D uTo;
uniform float uMix;
out vec4 fragColor;
void main() {
  ivec2 c = ivec2(gl_FragCoord.xy);
  fragColor = vec4(mix(texelFetch(uFrom, c, 0).rgb, texelFetch(uTo, c, 0).rgb, uMix), 1.0);
}`;

  // The same fade in rain or snow. The pictures are kept without the falling drops and flakes, and they are put
  // in front here, every frame, as the scene would: on the light before grading (gradeColor run backwards), so
  // they look the same as in a scene frame and line up with the tree's own (S.post in tree.js).
  S.fadeRain = () => `${S.header}
${S.noise}
uniform vec2 uRes;
uniform float uTime;
uniform float uFlash;
uniform float uOvercast;
uniform vec3 uSunDir;
uniform sampler2D uSkyLUT;
${S.post}
uniform sampler2D uFrom;
uniform sampler2D uTo;
uniform float uMix;
out vec4 fragColor;

void main() {
  ivec2 ic = ivec2(gl_FragCoord.xy);
  vec3 c = mix(texelFetch(uFrom, ic, 0).rgb, texelFetch(uTo, ic, 0).rgb, uMix);
  vec2 m = precipMask(gl_FragCoord.xy);
  // most pixels have no drop or flake on them: the picture as it is
  if (m.x + m.y < 4e-4) {
    fragColor = vec4(c, 1.0);
    return;
  }
  fragColor = gradeColor(precipApply(ungrade(c), m), gl_FragCoord.xy);
}`;

  S.spriteFragment = () => `${S.header}
${S.camera}
${S.noise}
${S.atmosphere}
${S.atmosphereLookup}
${S.octahedral}
uniform sampler2D uG0;
uniform sampler2D uG1;
uniform sampler2D uVol;
uniform sampler2D uAdapt;
uniform sampler2D uShadow;
uniform vec2 uVolRes;
uniform vec3 uSunDir;
uniform vec3 uSunE;
uniform vec3 uMoonE;
uniform vec3 uMoonDir;
uniform float uOvercast;
uniform float uValleyHaze;
uniform float uNight;
uniform float uTime;
uniform float uHeadE; // a vehicle's headlights, in the scene's light units at this exposure
in vec2 vLocal;
flat in vec4 vA;
flat in vec4 vB;
flat in vec4 vC;
flat in vec4 vD;
flat in vec4 vE;
out vec4 fragColor;

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}

// A paraglider's cloth, linear albedo, at u -1 (left tip) to 1 (right tip): a main colour with tips or a band in another,
// as real wings come
vec3 gliderColour(int scheme, float u) {
  float au = abs(u);
  if (scheme == 0) return au > 0.55 ? vec3(0.8) : vec3(0.62, 0.04, 0.03);           // red, white tips
  if (scheme == 1) return au > 0.5 ? vec3(0.75, 0.6, 0.03) : vec3(0.03, 0.12, 0.5);  // blue, yellow tips
  if (scheme == 2) return au < 0.2 ? vec3(0.8) : vec3(0.75, 0.22, 0.02);             // orange, a white band
  if (scheme == 3) return au > 0.6 ? vec3(0.06) : vec3(0.3, 0.6, 0.04);              // lime, dark tips
  if (scheme == 4) return au > 0.65 ? vec3(0.6, 0.05, 0.05) : vec3(0.78);            // white, red tips (a school's tandem)
  return au < 0.3 ? vec3(0.75, 0.6, 0.03) : vec3(0.35, 0.04, 0.4);                  // purple, a yellow middle
}

// Bird silhouette in half-wingspan units. c = (flap phase, flap amount, span factor, dihedral)
float birdSDF(vec2 q, int type, vec4 c, vec2 body, float pxu) {
  float s1 = sin(c.x);
  float s2 = sin(c.x - 0.85);
  float amp = c.y, spanF = c.z, dih = c.w;
  vec2 p = vec2(abs(q.x), q.y);
  float thIn, thOut, elbow, bodyLen, bodyTh;
  if (type == 0) { thIn = 0.14; thOut = 0.09; elbow = 0.45; bodyLen = 0.34; bodyTh = 0.075; }      // vulture/eagle: broad wings
  else if (type == 1) { thIn = 0.11; thOut = 0.06; elbow = 0.5; bodyLen = 0.44; bodyTh = 0.07; }   // chough
  else { thIn = 0.085; thOut = 0.05; elbow = 0.47; bodyLen = 0.8; bodyTh = 0.05; }                 // goose/crane: long neck
  thIn = max(thIn, 0.62 * pxu);
  thOut = max(thOut, 0.45 * pxu);
  bodyTh = max(bodyTh, 0.6 * pxu);
  vec2 sh = vec2(0.05 * spanF, 0.0);
  vec2 el = vec2(elbow * spanF, 0.32 * amp * s1 + dih * 0.4);
  vec2 tp = vec2(spanF, 0.6 * amp * s2 + dih);
  float d = sdSegment(p, sh, el) - thIn;
  vec2 pa = p - el, ba = tp - el;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  d = min(d, length(pa - ba * h) - mix(thIn * 0.85, thOut * 0.55, h));
  if (type == 0) {
    // splayed primary "fingers" of a soaring raptor
    vec2 f = p - tp;
    d = min(d, sdSegment(f, vec2(0.0), vec2(0.07 * spanF, 0.03 + 0.05 * dih)) - thOut * 0.35);
  }
  d = min(d, sdSegment(q, -body * bodyLen * 0.45, body * bodyLen * 0.55) - bodyTh);
  return d;
}

vec3 grade(vec3 col) {
  col *= texelFetch(uAdapt, ivec2(0), 0).r;
  col *= 1.0 + uNight * (0.3 + 1.1 * uOvercast); // same night lift and tone curve as the scene (composite.js)
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(col, lum * vec3(0.6, 0.74, 1.0) * 1.15, uNight * 0.5);
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  vec3 tone = clamp((col * (a * col + b)) / (col * (c * col + d) + e), 0.0, 1.0);
  col = mix(tone, 1.0 - exp(-col * 1.4), uNight);
  return pow(col, vec3(1.0 / 2.2));
}

// The same, for lamplight: the eye keeps the colour of a lamp at night, which grade() would turn grey-blue
uniform float uWet; // how wet the land is (0 to 1): the road shines
// The road (road.js): its map holds the way from a point to its centre line. How much of its surface is here, 0 to 1.
uniform sampler2D uRoadMap;
uniform vec4 uRoadBox; // x0, z0, 1/width, 1/depth
uniform float uRoadOn;
float onRoad(vec2 p) {
  vec2 uv = (p - uRoadBox.xy) * uRoadBox.zw;
  if (uRoadOn < 0.5 || uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  return 1.0 - smoothstep(0.0025, 0.004, length(textureLod(uRoadMap, uv, 0.0).xy));
}
// how far p is from the line from a to b
float segD(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
}

vec3 gradeLamp(vec3 col) {
  col *= texelFetch(uAdapt, ivec2(0), 0).r;
  col *= 1.0 + uNight * (0.3 + 1.1 * uOvercast);
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  vec3 tone = clamp((col * (a * col + b)) / (col * (c * col + d) + e), 0.0, 1.0);
  col = mix(tone, 1.0 - exp(-col * 1.4), uNight);
  return pow(col, vec3(1.0 / 2.2));
}

// Is a lamp at this point of the picture in sight? Judged where the lamp is, against the ground the bake stored there.
bool lampSeen(vec2 px, float dist) {
  float lt = texelFetch(uG0, ivec2(px), 0).z;
  return lt <= 0.0 || lt >= dist - 0.012;
}

// A small round lamp: a bright core and a soft halo, in pixels squared
float lampGlow(vec2 d, float core, float halo, float haloAmt) {
  float r = dot(d, d);
  return exp(-r / core) + haloAmt * exp(-r / halo);
}

// A box seen from above is three segments added together, the sum of its length, width and height on the picture.
// The distance to the outside of such a shape is the largest over those three directions.
// A bird of prey sitting, wings folded, in units of its height with its feet at the origin. face: 1 looking right,
// -1 left; look: its head turned a little, -1 to 1.
float perchedSDF(vec2 q, float face, float look, float pxu) {
  q.x *= face;
  float d = sdSegment(q, vec2(-0.03, 0.22), vec2(0.03, 0.62)) - max(0.17, 0.7 * pxu);                 // body, leaning a little forward
  d = min(d, sdSegment(q, vec2(-0.06, 0.2), vec2(-0.13, -0.24)) - max(0.065, 0.5 * pxu));             // tail, below the perch
  d = min(d, sdSegment(q, vec2(-0.1, 0.5), vec2(-0.12, 0.12)) - max(0.075, 0.5 * pxu));               // the folded wing down its back
  vec2 head = vec2(0.07 + 0.03 * look, 0.86);
  d = min(d, length(q - head) - max(0.115, 0.6 * pxu));
  d = min(d, sdSegment(q, head + vec2(0.1, -0.01), head + vec2(0.17 + 0.02 * look, -0.06)) - max(0.03, 0.4 * pxu)); // beak
  d = min(d, sdSegment(q, vec2(0.0, 0.1), vec2(0.0, 0.0)) - max(0.035, 0.4 * pxu));                   // legs
  return d;
}

float boxEdge(vec2 q, vec2 e, vec2 A, vec2 B, vec2 U) {
  float l = length(e);
  if (l < 1e-3) return -1e3;
  vec2 n = vec2(-e.y, e.x) / l;
  return abs(dot(q, n)) - abs(dot(A, n)) - abs(dot(B, n)) - abs(dot(U, n));
}

float volT() {
  return texelFetch(uVol, ivec2(gl_FragCoord.xy * uVolRes / uRes), 0).a;
}

// The cloud and mist in front of what lies at this pixel, tFull away: the volume pass's light and how much it lets
// through, from its low-resolution picture the way the scene takes them (composite.js sampleVolume), weighted towards
// the texels that ended at about that distance. So a vehicle on the road gets the mist over the road, not what lay over
// the trees in front of it.
vec4 volAt(float tFull) {
  vec2 scale = uVolRes / uRes;
  vec2 vp = gl_FragCoord.xy * scale - 0.5;
  vec2 base = floor(vp);
  vec2 f = vp - base;
  float zf = log(max(tFull, 0.01));
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int j = 0; j < 2; j++)
  for (int i = 0; i < 2; i++) {
    ivec2 vc = clamp(ivec2(base) + ivec2(i, j), ivec2(0), ivec2(uVolRes) - 1);
    float tv = texelFetch(uG0, ivec2((vec2(vc) + 0.5) / scale), 0).z;
    float zv = log(tv < 0.0 ? 250.0 : max(tv, 0.01));
    float wb = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
    float w = (wb + 1e-3) * exp(-abs(zv - zf) * 5.0);
    acc += texelFetch(uVol, vc, 0) * w;
    wsum += w;
  }
  return wsum > 1e-6 ? acc / wsum : vec4(0.0, 0.0, 0.0, 1.0);
}

// A road vehicle at one point q of its picture (px from its middle): the colour of the face there, and how much sun
// that face takes. Roof, sides, windows and wheels. (A, B, U: half its length, width and height on the picture.)
vec4 vehicleFace(vec2 q, vec2 A, vec2 B, vec2 U, int kind, vec3 paint, float sideSun) {
  // which face this point is on. The corner nearest the viewer is the lowest on the picture.
  float sa = A.y <= 0.0 ? 1.0 : -1.0;
  float sb = B.y <= 0.0 ? 1.0 : -1.0;
  vec2 corner = A * sa + B * sb - U;
  vec2 top = q - U;
  float det = A.x * B.y - A.y * B.x;
  float tu = abs(det) > 1e-3 ? (top.x * B.y - top.y * B.x) / det : 9.0;
  float tv = abs(det) > 1e-3 ? (A.x * top.y - A.y * top.x) / det : 9.0;
  // a lorry (3, and the army's 4): its cab is the front third, the rest a load under a tarpaulin, canvas for the army
  bool lorry = kind == 3 || kind == 4;
  vec3 tarp = kind == 4 ? paint * 0.7 + vec3(0.012, 0.012, 0.004) : mix(vec3(0.4, 0.37, 0.3), paint, 0.18);
  const float CAB = 0.38;                       // where the cab ends, along its length from -1 at the back to 1
  if (max(abs(tu), abs(tv)) <= 1.0 && kind != 2) {
    vec3 roof = kind == 0 ? mix(paint, vec3(0.6), 0.5) : paint * 0.9;          // a bus's pale roof
    if (lorry && tu < CAB) roof = tarp;
    return vec4(roof, max(uSunDir.y, 0.0));
  }
  // up its side, 0 at the road, 1 at the roof
  bool longSide = (q.x - corner.x) * A.x * sa <= 0.0 && abs(A.x) > 1e-3;
  vec2 run = longSide ? -2.0 * sa * A : -2.0 * sb * B;
  float along = abs(run.x) > 1e-3 ? clamp((q.x - corner.x) / run.x, 0.0, 1.0) : 0.0;
  float up = clamp((q.y - corner.y - along * run.y) / max(2.0 * U.y, 1e-3), 0.0, 1.0);
  // where along its length this point is: on its long side from the nearer end, else the whole of that end
  float fore = longSide ? sa * (1.0 - 2.0 * along) : sa;
  vec3 alb;
  if (kind == 2) alb = up > 0.48 ? paint : vec3(0.03);                         // the rider above the machine
  else if (lorry) {
    bool cab = fore > CAB;
    alb = cab ? paint : up > 0.36 ? tarp : paint * 0.55;                       // the load, over the boards of its bed
    if (cab && up > 0.5 && up < 0.86) alb = vec3(0.035, 0.05, 0.06);           // the cab's windows
    if (up < 0.2) alb = vec3(0.02);
  } else if (kind == 6) {
    alb = paint;                                                                // an ambulance: white,
    if (up > 0.3 && up < 0.45) alb = vec3(0.62, 0.015, 0.015);                 // a red stripe along it,
    if (fore > 0.25 && up > 0.55 && up < 0.86) alb = vec3(0.035, 0.05, 0.06);  // windows at the front only
    if (up < 0.2) alb = vec3(0.02);
  } else {
    alb = paint;
    if (up > 0.5 && up < 0.86) alb = vec3(0.035, 0.05, 0.06);                  // windows
    if (up < 0.2) alb = vec3(0.02);                                             // wheels, and the dark under it
  }
  return vec4(alb, sideSun);
}

void main() {
  int type = int(vB.y + 0.5);
  float alpha = vB.z;
  float dist = vB.w;
  ivec2 ic = ivec2(gl_FragCoord.xy);
  float t = texelFetch(uG0, ic, 0).z;
  vec3 rd = cameraRay(gl_FragCoord.xy);
  vec3 col = vec3(0.0);
  float a = 0.0;

  if (type <= 2 || type == 9) {
    // ---------------- birds ----------------
    if (t > 0.0 && t < dist) discard;
    float halfSpan = vA.z / 1.3;
    float pxu = 1.0 / halfSpan;
    float d;
    if (type == 9) {
      // sitting on the tree: vC = (which way it faces, its head's turn, its height in px)
      pxu = 1.0 / vC.z;
      d = perchedSDF((vLocal + vec2(0.0, vC.z * 0.3)) / vC.z, vC.x, vC.y, pxu);
    } else d = birdSDF(vLocal / halfSpan, type, vC, vD.xy, pxu);
    a = clamp(0.5 - d / pxu, 0.0, 1.0) * alpha;
    if (a <= 0.002) discard;
    vec3 alb = type == 0 || type == 9 ? vec3(0.075, 0.06, 0.05) : type == 1 ? vec3(0.022, 0.022, 0.025) : vec3(0.30, 0.29, 0.27);
    vec3 here = uCamPos + rd * dist;
    vec3 Ts = transmittance(here.y, uSunDir.y);
    vec3 amb = skyLUT(vec3(0.0, 1.0, 0.0)) * PI * 0.5 + skyLUT(normalize(vec3(rd.x, 0.1, rd.z))) * PI * 0.25;
    float front = max(0.0, -dot(rd, uSunDir));           // sun behind the viewer lights the side we see
    float topSeen = vD.z;                                  // looking down on the bird shows its sunlit back
    vec3 L = alb / PI * (amb + uSunE * Ts * (0.3 * front + 0.6 * topSeen * max(uSunDir.y, 0.0)) * (1.0 - 0.85 * uOvercast));
    // feathers glow at the edges when backlit
    float back = pow(max(dot(rd, uSunDir), 0.0), 6.0);
    L += uSunE * Ts * back * 0.02 * smoothstep(-2.5 * pxu, 0.0, d) * (1.0 - uOvercast);
    float T = exp(-dist * (0.012 + 0.0084 * uValleyHaze * 0.25 + 0.003 * uMieScale));
    vec3 skyH = skyLUT(normalize(vec3(rd.x, max(rd.y, 0.02), rd.z)));
    col = grade(L * T + skyH * (1.0 - T));
    fragColor = vec4(col * a, a);
    return;
  }

  if (type == 13) {
    // ---------------- a paraglider (life.js _pushGlider, gliderFrame) ----------------
    // The wing as the eye sees it: an arc of 7 m radius (8.4 m for a tandem) round the pilot, 0.78 rad each side of its
    // top, 2.6 m of chord in the middle narrowing to 40% at the tips, in 12 strips across the span. Each strip is a
    // parallelogram on the screen from its leading to its trailing edge, so the wing foreshortens as it turns and banks,
    // and is a thin curve seen edge-on. vC = how a metre along the span and up shows (px), vD.xy along the chord; vD.z
    // its colours + 8 for a tandem + 16 on the ground; vE = the span and up axes against the sun and towards the eye.
    float flags = vD.z + 0.01;
    bool onGround = flags >= 16.0;
    float tandem = mod(floor(flags / 8.0), 2.0);
    int scheme = int(mod(flags, 8.0));
    // (on the ground it lies on the land the bake drew, which may stand a little in front of it)
    if (t > 0.0 && t < dist - (onGround ? 0.03 : 0.0)) discard;
    vec2 R = vC.xy, U = vC.zw, F = vD.xy;
    float k = 1.0 + 0.2 * tandem;
    float arcR = 7.0 * k, th0 = 0.78, chord0 = 2.6 * k, lineL = 7.4 * k;
    vec2 q = vLocal;
    float dWing = 1e9, nearest = -1e9, hitTh = 0.0, hitU = 0.0;
    for (int i = 0; i < 12; i++) {
      float ta = th0 * (float(i) / 6.0 - 1.0);
      float tb = th0 * (float(i + 1) / 6.0 - 1.0);
      float tm = 0.5 * (ta + tb);
      float u = tm / th0;
      float c = chord0 * (0.4 + 0.6 * sqrt(max(1.0 - u * u, 0.0)));
      vec2 Pa = arcR * (sin(ta) * R + (cos(ta) - 1.0) * U);
      vec2 Pb = arcR * (sin(tb) * R + (cos(tb) - 1.0) * U);
      vec2 lead = 0.35 * c * F, trail = -0.65 * c * F;
      vec2 A0 = Pa + trail, A1 = Pb + trail, B1 = Pb + lead, B0 = Pa + lead;
      float d = min(min(sdSegment(q, A0, A1), sdSegment(q, A1, B1)), min(sdSegment(q, B1, B0), sdSegment(q, B0, A0)));
      vec2 e1 = Pb - Pa, e2 = lead - trail;
      float det = e1.x * e2.y - e1.y * e2.x;
      if (abs(det) > 1e-4) {
        vec2 w = q - A0;
        float s1 = (w.x * e2.y - w.y * e2.x) / det;
        float s2 = (e1.x * w.y - e1.y * w.x) / det;
        if (s1 >= 0.0 && s1 <= 1.0 && s2 >= 0.0 && s2 <= 1.0) d = -d;
      }
      d -= 0.3; // the wing's own thickness: seen edge-on it is still a hair
      dWing = min(dWing, d);
      // where strips overlap, the one nearest the eye shows
      float toEye = sin(tm) * vE.z + (cos(tm) - 1.0) * vE.w;
      if (d < 0.5 && toEye > nearest) {
        nearest = toEye;
        hitTh = tm;
        hitU = u;
      }
    }
    float aWing = clamp(0.5 - dWing, 0.0, 1.0);
    // the pilot, a line's length under the wing's top, and four bundles of lines up to the wing
    float pxm = max(length(R), length(U));
    vec2 P = -lineL * U;
    float aPilot = clamp(0.5 - (length(q - P) - max(0.55 * k * pxm, 0.55)), 0.0, 1.0);
    float aLines = 0.0;
    for (int i = 0; i < 4; i++) {
      float tl = th0 * (i < 2 ? (i == 0 ? -0.85 : -0.3) : (i == 2 ? 0.3 : 0.85));
      vec2 A = arcR * (sin(tl) * R + (cos(tl) - 1.0) * U);
      aLines += clamp(0.6 - sdSegment(q, A, P), 0.0, 1.0) * 0.14 * smoothstep(0.6, 1.5, pxm);
    }
    aLines = min(aLines, 0.35);
    if (aWing + aPilot + aLines < 0.002) discard;
    vec3 here = uCamPos + rd * dist;
    vec3 Ts = transmittance(here.y, uSunDir.y);
    vec3 amb = skyLUT(vec3(0.0, 1.0, 0.0)) * PI * 0.5 + skyLUT(normalize(vec3(rd.x, 0.1, rd.z))) * PI * 0.25;
    vec3 sunL = uSunE * Ts * (1.0 - 0.85 * uOvercast);
    // the wing: its top in the sun; seen from under it, the light the cloth lets through glows in its colour
    vec3 alb = gliderColour(scheme, hitU);
    float nv = sin(hitTh) * vE.z + cos(hitTh) * vE.w;
    float ns = sin(hitTh) * vE.x + cos(hitTh) * vE.y;
    vec3 Lw = nv > 0.0
      ? alb / PI * (amb * 0.8 + sunL * max(ns, 0.0))
      : alb / PI * (amb * 0.35 + sunL * max(-ns, 0.0)) + alb * alb * sunL * max(ns, 0.0) * (0.25 / PI);
    vec3 Lp = vec3(0.05, 0.05, 0.06) / PI * (amb + sunL * 0.4);
    vec3 Ll = vec3(0.12) / PI * amb;
    float aBody = max(aPilot, aLines);
    vec4 wing = vec4(Lw * aWing, aWing);
    vec4 body = vec4((aPilot >= aLines ? Lp : Ll) * aBody, aBody);
    // seen from below the pilot hangs in front of the wing, from above behind it
    vec4 o = vE.w < 0.0 ? body + wing * (1.0 - body.a) : wing + body * (1.0 - wing.a);
    a = o.a * alpha;
    if (a <= 0.002) discard;
    vec3 L = o.rgb / max(o.a, 1e-4);
    float T = exp(-dist * (0.012 + 0.0084 * uValleyHaze * 0.25 + 0.003 * uMieScale));
    vec3 skyH = skyLUT(normalize(vec3(rd.x, max(rd.y, 0.02), rd.z)));
    col = grade(L * T + skyH * (1.0 - T));
    fragColor = vec4(col * a, a);
    return;
  }

  if (type == 3) {
    // ---------------- meteor ----------------
    if (t > 0.0) discard;
    float halfLen = vA.z - 3.0;
    float x = vLocal.x;
    float y = vLocal.y;
    float u = clamp((x + halfLen) / (2.0 * halfLen), 0.0, 1.0); // 0 = tail end, 1 = head
    float w = vC.w;
    // a hair-thin line, its ends soft
    float core = exp(-y * y / (w * w)) * smoothstep(-halfLen - 1.0, -halfLen + 1.0, x) * (1.0 - smoothstep(halfLen, halfLen + 1.0, x));
    float trail = exp(-(1.0 - u) * 2.5);                         // brightest just behind the head, dimmer back along it
    float head = exp(-((x - halfLen) * (x - halfLen) + y * y) / 0.7) * vC.x; // only while it still burns
    vec3 c = mix(vec3(1.0, 0.78, 0.55), vec3(0.85, 1.0, 0.9), u * u); // the train warm, the head green-white
    col = c * vC.y * (core * trail * 1.1 + head * 0.8) * volT();
    fragColor = vec4(grade(col) * alpha, 0.0);
    return;
  }

  if (type == 4) {
    // ---------------- satellite ----------------
    if (t > 0.0) discard;
    float r2 = dot(vLocal, vLocal);
    col = vec3(1.0, 0.98, 0.94) * vC.x * exp(-r2 / 0.8) * volT();
    fragColor = vec4(grade(col) * alpha, 0.0);
    return;
  }

  if (type == 10) {
    // ---------------- a firework over a village ----------------
    // vC = (seconds since it burst, below zero while the rocket climbs; how long its sparks last; its own number; the
    // radius of the burst in px), vD = its colour
    if (t > 0.0 && t < dist) discard;
    float age = vC.x;
    float R = vC.w;
    vec3 c = vec3(0.0);
    if (age < 0.0) {
      // the rocket: a small warm spark, and the short trail of fire it leaves below it
      float trail = exp(-vLocal.x * vLocal.x / 0.35) * step(vLocal.y, 0.0) * exp(vLocal.y / 2.5);
      c = vec3(1.0, 0.7, 0.4) * (exp(-dot(vLocal, vLocal) / 0.8) * 0.4 + trail * 0.12);
    } else {
      // A ball of sparks: each thrown out fast, slowed by the air, sinking as it burns out, and crackling at the end.
      // Each is seen as the streak it draws in the last third of a second (as the eye sees a spark), brightest at its
      // head, so even a burst a few km off shows as lines of sparks and not as a dot (2026-11-19, the user: "rockset
      // blast should show spark").
      float fade = 1.0 - smoothstep(0.5, 1.0, age / vC.y);
      float tail = max(age - 0.3, 0.0);
      float outA = 1.0 - exp(-age * 3.0);
      float outB = 1.0 - exp(-tail * 3.0);
      vec2 sinkA = vec2(0.0, 0.1 * R * age * age);
      vec2 sinkB = vec2(0.0, 0.1 * R * tail * tail);
      float crackle = smoothstep(0.55, 0.8, age / vC.y);
      for (int i = 0; i < 36; i++) {
        float fi = float(i);
        float a1 = fract(sin(fi * 12.9898 + vC.z) * 43758.5453) * 6.2832;
        float z1 = fract(sin(fi * 78.233 + vC.z * 1.7) * 24634.6345) * 2.0 - 1.0;
        float speed = (0.75 + 0.25 * fract(sin(fi * 39.35 + vC.z * 0.7) * 15731.743)) * R;
        // all over a ball, seen from the side
        vec2 dir = vec2(cos(a1), sin(a1)) * sqrt(1.0 - z1 * z1) * speed;
        vec2 head = dir * outA - sinkA;
        vec2 back = dir * outB - sinkB;
        vec2 ab = head - back;
        float L2 = dot(ab, ab);
        float h = L2 > 1e-3 ? clamp(dot(vLocal - back, ab) / L2, 0.0, 1.0) : 1.0;
        vec2 dd = vLocal - back - ab * h;
        float tw = mix(1.0, step(0.45, fract(uTime * 9.0 + fi * 0.37)), crackle);
        c += vD.rgb * exp(-dot(dd, dd) / 0.5) * mix(0.08, 1.0, h * h) * tw;
      }
      // Far off the sparks of a burst fall on fewer pixels: as bright in all as near, which is dimmer in each (as the
      // square of its size), so it keeps its colour instead of burning out to white
      float few = clamp(R * R / 1200.0, 0.0025, 0.5);
      // and in the first moments, while they are still bunched together, each a little dimmer, so they show as sparks
      // and not as one white ball
      c *= fade * few * clamp(outA * outA * 2.5, 0.25, 1.0);
      // the air round it lit in its colour for a moment (gone well inside the sprite's edge), and the flash it went off with
      float r2 = dot(vLocal, vLocal) / (R * R);
      c += vD.rgb * exp(-r2 * 4.0) * 0.0025 * (1.0 - smoothstep(0.0, 0.6, age));
      c += vec3(1.0, 0.95, 0.85) * exp(-r2 * 12.0) * exp(-age * 25.0) * 0.2 * max(few, 0.1);
    }
    float Tf = exp(-dist * (0.012 + 0.003 * uMieScale));
    fragColor = vec4(gradeLamp(c * uHeadE * 9.0 * Tf) * alpha, 0.0);
    return;
  }

  if (type == 11) {
    // ---------------- small things on the land and over it ----------------
    // vC.x = what: 0 a grazing animal (vC.y its shade, vC.z which way it faces), 1 the lamp of a monastery on a ridge,
    // 2 a helicopter (vC.y its rotor's turn, vC.z which way it flies, vC.w its paint; vD = half its length in px, how
    // dark it is, its flashing light)
    int what = int(vC.x + 0.5);
    // they stand on the ground or just above it: only a ridge clearly nearer hides them
    if (t > 0.0 && t < dist * 0.985 - 0.03) discard;
    if (what == 1) {
      float r2 = dot(vLocal, vLocal);
      float flick = 0.9 + 0.1 * sin(uTime * 5.1) * sin(uTime * 3.3);
      float Tl = exp(-dist * (0.012 + 0.003 * uMieScale));
      fragColor = vec4(gradeLamp(vec3(1.0, 0.6, 0.28) * exp(-r2 / 1.1) * uHeadE * 2.2 * flick * Tl) * alpha, 0.0);
      return;
    }
    vec2 q = vLocal / vA.zw; // -1 to 1 across the patch
    q.x *= vC.z;
    float d;
    vec3 alb;
    float pxu = 1.0 / max(min(vA.z, vA.w), 0.5);
    float cover = -1.0;
    vec3 lamps = vec3(0.0);
    if (what == 0) {
      // a body, and a head held low at the front
      d = length(q * vec2(1.0, 1.55) - vec2(-0.08, 0.1)) - 0.72;
      d = min(d, length((q - vec2(0.72, -0.25)) * vec2(1.3, 1.6)) - 0.3);
      alb = mix(vec3(0.02, 0.017, 0.015), mix(vec3(0.16, 0.11, 0.07), vec3(0.42, 0.4, 0.36), step(0.75, vC.y)), step(0.4, vC.y));
    } else {
      // A transport helicopter from the side, in units of half its length, its nose a little down as it flies:
      // the cabin with dark glass at the nose, the tail boom thinning to the fin, the tail rotor, the mast, the
      // wheels; the main rotor is a blur one can see through, the blades showing in it as they come round.
      vec2 s = vLocal / vD.x;
      s.x *= vC.z;
      s = vec2(s.x * 0.996 - s.y * 0.09, s.x * 0.09 + s.y * 0.996);
      pxu = 1.0 / vD.x;
      float cabin = (length((s - vec2(0.3, -0.04)) / vec2(0.42, 0.17)) - 1.0) * 0.17;
      float boom = segD(s, vec2(0.0, 0.02), vec2(-0.84, 0.05)) - mix(0.022, 0.05, smoothstep(-0.84, 0.0, s.x));
      float fin = segD(s, vec2(-0.8, 0.04), vec2(-0.92, 0.25)) - 0.028;
      float hull = min(cabin, min(boom, fin));
      float gear = min(segD(s, vec2(0.12, -0.18), vec2(0.1, -0.27)), segD(s, vec2(0.48, -0.17), vec2(0.5, -0.27))) - 0.014;
      gear = min(gear, min(length(s - vec2(0.1, -0.28)), length(s - vec2(0.5, -0.28))) - 0.035);
      float fit = min(gear, segD(s, vec2(0.22, 0.1), vec2(0.22, 0.21)) - 0.03); // wheels and mast
      d = min(hull, fit);
      float solid = clamp(0.5 - d / pxu, 0.0, 1.0);
      float blade = max(abs(s.y - 0.225) - max(0.012, 0.45 * pxu), abs(s.x - 0.22) - 0.8); // never thinner than a pixel
      float disc = clamp(0.5 - blade / pxu, 0.0, 1.0) * (0.45 + 0.25 * sin(vC.y + s.x * 9.0));
      float tailRotor = clamp(0.5 - (length(s - vec2(-0.92, 0.25)) - 0.1) / pxu, 0.0, 1.0) * 0.3;
      cover = max(solid, max(disc, tailRotor));
      vec3 paint = vC.w < 0.5 ? vec3(0.5, 0.045, 0.035) : (vC.w < 1.5 ? vec3(0.085, 0.1, 0.055) : vec3(0.06, 0.14, 0.38));
      vec3 upper = vC.w > 0.5 && vC.w < 1.5 ? paint : vec3(0.58);
      alb = mix(upper, paint, max(step(s.y, -0.07), step(s.x, -0.45))); // the belly and the tail in its colour
      if (cabin < 0.0 && s.x > 0.48 && s.y > -0.08) alb = vec3(0.03, 0.04, 0.06); // glass
      if (fit < hull || solid < 0.5) alb = vec3(0.045, 0.047, 0.05);              // mast, wheels, blades
      if (vD.y > 0.01) {
        // its lights as the day goes: a red flash on the back, the side light that faces us (red on its left,
        // green on its right), a white one at the tail and the lamp under its nose
        float k = vD.x * vD.x;
        vec2 e;
        e = s - vec2(0.05, 0.15);
        lamps += vec3(1.0, 0.1, 0.06) * vD.z * 1.4 * exp(-dot(e, e) * k / 1.4);
        e = s - vec2(0.3, -0.06);
        lamps += (vC.z > 0.0 ? vec3(1.0, 0.08, 0.05) : vec3(0.1, 1.0, 0.35)) * 0.5 * exp(-dot(e, e) * k / 0.8);
        e = s - vec2(-0.9, 0.1);
        lamps += vec3(1.0, 0.97, 0.9) * 0.3 * exp(-dot(e, e) * k / 0.8);
        e = s - vec2(0.68, -0.14);
        lamps += vec3(1.0, 0.95, 0.85) * 0.8 * exp(-dot(e, e) * k / 1.2);
        lamps = gradeLamp(lamps * vD.y * uHeadE * 0.45 * exp(-dist * (0.012 + 0.003 * uMieScale))) * alpha;
      }
    }
    a = (cover >= 0.0 ? cover : clamp(0.5 - d / pxu, 0.0, 1.0)) * alpha;
    if (a <= 0.002 && dot(lamps, lamps) < 1e-6) discard;
    vec3 here = uCamPos + rd * dist;
    vec3 Ts = transmittance(here.y, uSunDir.y);
    vec3 amb = skyLUT(vec3(0.0, 1.0, 0.0)) * PI * 0.5 + skyLUT(normalize(vec3(rd.x, 0.1, rd.z))) * PI * 0.25;
    vec3 L = alb / PI * (amb + uSunE * Ts * 0.45 * max(uSunDir.y, 0.0) * (1.0 - 0.85 * uOvercast));
    float T = exp(-dist * (0.012 + 0.0084 * uValleyHaze * 0.25 + 0.003 * uMieScale));
    vec3 skyH = skyLUT(normalize(vec3(rd.x, max(rd.y, 0.02), rd.z)));
    fragColor = vec4(grade(L * T + skyH * (1.0 - T)) * a + lamps, a);
    return;
  }

  if (type == 8) {
    // ---------------- an airliner, and a piece of its contrail ----------------
    // Against the sky only, so the mountains hide it, and dimmed by whatever cloud is in front of it.
    if (t > 0.0) discard;
    float seen = volT() * smoothstep(0.0, 0.05, rd.y);
    if (vD.w > 0.5) {
      // the aircraft: a pale sunlit fleck by day; by night a steady red light and a white flash
      float r2 = dot(vLocal, vLocal);
      float day = 1.0 - uNight;
      vec3 lit = uSunE * transmittance(10.5, uSunDir.y) * 0.1 + skyLUT(vec3(0.0, 1.0, 0.0)) * 0.8;
      a = exp(-r2 / 0.7) * 0.75 * day * vC.z * seen;
      vec3 lamps = (vec3(1.0, 0.12, 0.08) * 0.3 + vec3(1.0, 0.98, 0.95) * vC.x) * vC.y * exp(-r2 / 0.8) * vC.z * seen;
      if (a <= 0.002 && dot(lamps, lamps) < 1e-5) discard;
      fragColor = vec4(grade(lit) * a + lamps, a);
      return;
    }
    // The trail: ice cloud, white in the sun, pink at sunset, faint under the moon. Narrow and dense behind the
    // aircraft, wider and thinner with age, torn into pieces by the air, and gone at the end of its time.
    float hl = vD.z;
    if (abs(vLocal.x) > hl) discard;
    float u = vLocal.x / (2.0 * hl) + 0.5;
    float flown = mix(vC.x, vC.y, u);            // when the aircraft was here (s of its flight)
    float age = vC.z - flown;
    float wpx = mix(vD.x, vD.y, u);
    float thin = min(wpx / 0.6, 1.0);            // under a pixel wide: fainter, not narrower
    wpx = max(wpx, 0.6);
    float across = vLocal.y / wpx;
    float dens = exp(-across * across) * smoothstep(1.0, 4.0, age) * (1.0 - smoothstep(0.55 * vC.w, vC.w, age))
               * pow(0.012 / (0.01 + 0.0008 * age), 0.35);
    float n = noise2(vec2(flown * 0.33 + vE.x, across * 0.7 + vE.x * 3.1)) * 0.5 + 0.5;
    float n2 = noise2(vec2(flown * 0.08 + vE.x * 1.7, 0.5)) * 0.5 + 0.5;
    dens *= mix(1.0, smoothstep(0.2, 0.8, n) * 1.3 * (0.4 + 0.9 * n2), smoothstep(15.0, 150.0, age));
    // In the dark it hides far less of the sky behind it (thin ice lets the stars through)...
    a = clamp(dens * thin * 0.85, 0.0, 0.9) * seen * alpha * mix(1.0, 0.4, uNight);
    if (a <= 0.002) discard;
    float cs = dot(rd, uSunDir);
    vec3 lightC = uSunE * transmittance(10.5, uSunDir.y) * (0.07 + 0.5 * pow(max(cs, 0.0), 6.0))
                + uMoonE * transmittance(10.5, uMoonDir.y) * 0.05
                + skyLUT(vec3(0.0, 1.0, 0.0)) * 1.3;
    // ...and it is never darker than that sky: ice scatters light, it does not soak it up. (It was laid over the
    // night sky with next to no light of its own, and showed as a black line.)
    lightC = max(lightC, skyLUT(rd) * 1.15);
    fragColor = vec4(grade(lightC) * a, a);
    return;
  }

  if (type == 6) {
    // ---------------- road vehicle ----------------
    vec2 q = vLocal;
    vec2 A = vC.xy;                              // half its length, pointing to the front
    vec2 B = vC.zw;                              // half its width
    vec2 U = vec2(0.0, vD.x);                    // half its height
    int kind = int(vD.w + 0.5);                  // 0 bus, 1 jeep, 2 motorcycle, 3 lorry, 4 army lorry, 5 army jeep, 6 ambulance
    float d = max(boxEdge(q, A, A, B, U), max(boxEdge(q, B, A, B, U), boxEdge(q, U, A, B, U)));
    a = clamp(0.5 - d, 0.0, 1.0) * alpha;
    if (t > 0.0 && t < dist - 0.012) a = 0.0;    // behind a nearer slope, a tree or the rock

    // its paint, as 5 bits each of red, green, blue
    float pk = vD.y;
    vec3 paint = vec3(mod(pk, 32.0), mod(floor(pk / 32.0), 32.0), floor(pk / 1024.0)) / 31.0;
    paint *= paint;
    vec3 toEye = normalize(vec3(-rd.x, 0.0, -rd.z));
    float sideSun = max(dot(toEye, uSunDir), 0.0) * 0.8 + 0.1;
    // Its roof, windows and wheels are a pixel or two across: taken at four points in this pixel and averaged, so they
    // stay still as it moves instead of flickering from pixel to pixel. Points outside it hardly count.
    vec4 face = vec4(0.0);
    float wsum = 0.0;
    for (int k = 0; k < 4; k++) {
      vec2 o = k == 0 ? vec2(0.125, 0.375) : k == 1 ? vec2(-0.375, 0.125) : k == 2 ? vec2(-0.125, -0.375) : vec2(0.375, -0.125);
      vec2 qs = q + o;
      float ws = max(boxEdge(qs, A, A, B, U), max(boxEdge(qs, B, A, B, U), boxEdge(qs, U, A, B, U))) <= 0.0 ? 1.0 : 0.02;
      face += vehicleFace(qs, A, B, U, kind, paint, sideSun) * ws;
      wsum += ws;
    }
    face /= wsum;
    vec3 alb = face.rgb;
    float lit = face.a;
    vec3 here = uCamPos + rd * dist;
    vec3 Ts = transmittance(here.y, uSunDir.y);
    vec3 amb = skyLUT(vec3(0.0, 1.0, 0.0)) * PI * 0.5 + skyLUT(normalize(vec3(rd.x, 0.1, rd.z))) * PI * 0.25;
    // The shadow on the road under it, one for the whole of it, read along its length. Not at its own pixels: there
    // the map holds whatever lies behind it on the picture, often dappled forest beyond the road, and that pattern
    // would slide across its roof as it moves.
    ivec2 lim = ivec2(uRes) - 1;
    vec2 foot = vA.xy - U;
    float sh = (texelFetch(uShadow, clamp(ivec2(foot), ivec2(0), lim), 0).r
              + texelFetch(uShadow, clamp(ivec2(foot + A * 0.6), ivec2(0), lim), 0).r
              + texelFetch(uShadow, clamp(ivec2(foot - A * 0.6), ivec2(0), lim), 0).r) / 3.0;
    vec3 L = alb / PI * (amb + uSunE * Ts * lit * sh * (1.0 - 0.85 * uOvercast) + uMoonE * 0.3);
    float T = exp(-dist * (0.012 + 0.0084 * uValleyHaze * 0.3));
    vec3 skyH = skyLUT(normalize(vec3(rd.x, max(rd.y, 0.02), rd.z)));
    // Cloud or mist between it and the eye, as the scene has it: it shows through as much as they let through, and
    // their own light is laid over it (only fading it out, without that light, left it a sharp dark shape in a cloud)
    vec4 veil = volAt(dist);
    col = grade((L * T + skyH * (1.0 - T)) * veil.a + veil.rgb);
    float fog = veil.a;

    // Its lamps: one of each on a motorcycle, a pair otherwise. Added to the picture as it is shown, so they read the
    // same through the night's exposure. Whether a lamp is in sight is judged where the lamp is: its glow spreads over
    // ground nearer than the vehicle, which must not cut it off, and a lamp behind a tree or the crest gives no glow.
    vec3 glow = vec3(0.0);
    float lamp = vD.z;                           // headlights, by the way it faces
    float tail = vE.x;                           // tail lights, brighter when braking
    float beam = vE.y;                           // 1 main beam, 0 dipped
    int blink = int(vE.z + 0.5);                 // indicators lit at this moment: 1 left, 2 right, 3 both; and an
                                                 // ambulance's roof light: 4 red, 8 blue
    vec2 spread = kind == 2 ? vec2(0.0) : B * 0.8;
    float seeThrough = 0.25 + 0.75 * fog;
    // in daylight a lamp is a small point of colour: the glow round it belongs to the dark
    float dark = uNight;
    float haloBy = 0.08 + 0.92 * dark;
    vec2 front = A - U * 0.4;
    if (lamp > 0.003 && lampSeen(vA.xy + front, dist)) {
      // main beam dazzles: a wider, brighter halo, when it points at the eye (beam is that glare, Life.headGlow). Far
      // off the halo is smaller, as it is in life.js: a car on the far slope is a point, not a flare
      float near = clamp(1.5 / dist, 0.25, 1.0);
      float halo = mix(12.0, 28.0, beam) * near * near;
      float amt = mix(0.12, 0.3, beam);
      float g = lampGlow(q - front - spread, 0.8, halo, amt);
      if (kind != 2) g = 0.5 * (g + lampGlow(q - front + spread, 0.8, halo, amt)) + 0.5 * max(exp(-dot(q - front - spread, q - front - spread) / 0.8), exp(-dot(q - front + spread, q - front + spread) / 0.8));
      glow += vec3(1.0, 0.93, 0.78) * g * lamp * (0.7 + 0.3 * beam) * seeThrough;
    }
    vec2 back = -A - U * 0.45;
    if (tail > 0.003 && lampSeen(vA.xy + back, dist)) {
      // red, always on with the headlights; braking makes them brighter and their glow wider
      float braking = vE.w;
      float halo = mix(5.0, 10.0, braking * dark);
      float amt = mix(0.14, 0.3, braking) * haloBy;
      float g = lampGlow(q - back - spread * 0.95, 0.7, halo, amt);
      if (kind != 2) g = max(g, lampGlow(q - back + spread * 0.95, 0.7, halo, amt));
      glow += vec3(1.0, 0.06, 0.02) * g * tail * mix(0.55, 0.9, dark) * seeThrough;
    }
    if (blink >= 4) {
      // an ambulance's roof light, red and blue in turn: a point that shows in daylight too, with a glow in the dark
      vec2 roof = U + A * 0.3;
      if (lampSeen(vA.xy + roof, dist)) {
        vec3 c = (blink & 4) != 0 ? vec3(1.0, 0.06, 0.04) : vec3(0.1, 0.32, 1.0);
        glow += c * lampGlow(q - roof, 0.75, 24.0, mix(0.07, 0.2, dark)) * mix(0.9, 1.0, dark) * seeThrough;
      }
    }
    if ((blink & 3) != 0) {
      // amber at the front and back corners of that side: B points to its right. By day a little stronger than a
      // brake light, so a column's hazard lights can be seen
      float night = mix(0.5, 1.0, dark);
      for (int side = 1; side <= 2; side++) {
        if ((blink & side) == 0) continue;
        vec2 sideV = (side == 2 ? B : -B) * (kind == 2 ? 1.6 : 0.95) - U * 0.4;
        vec2 f1 = A * 0.95 + sideV;
        vec2 b1 = -A * 0.95 + sideV;
        float g = 0.0;
        if (lampSeen(vA.xy + f1, dist)) g += lampGlow(q - f1, 0.45, 5.0, 0.12 * haloBy);
        if (lampSeen(vA.xy + b1, dist)) g += lampGlow(q - b1, 0.45, 5.0, 0.12 * haloBy);
        glow += vec3(1.0, 0.5, 0.06) * g * 0.75 * night * seeThrough;
      }
    }
    // every glow fades out before the edge of the patch it is drawn on, so it never ends in a straight line
    glow *= 1.0 - smoothstep(0.7, 1.0, max(abs(q.x) / vA.z, abs(q.y) / vA.w));
    if (a <= 0.002 && dot(glow, glow) < 1e-5) discard;
    fragColor = vec4(col * a + glow, a);
    return;
  }

  if (type == 7) {
    // ---------------- the light a vehicle throws ahead of it ----------------
    // Lights whatever the bake stored at this pixel, road or treetops or slope, by its own colour and the way it faces:
    // brightest along the beam, falling off with distance, and none behind the lamp.
    vec3 lampP = vC.xyz;
    float range = vC.w;
    vec3 fwd = vD.xyz;
    float cone = vD.w;
    float strength = alpha;
    vec3 add = vec3(0.0);
    if (t > 0.0) {
      vec3 P = uCamPos + rd * t;
      vec3 d = P - lampP;
      float r = length(d);
      vec3 l = d / max(r, 1e-6);
      float ax = dot(l, fwd);
      // brightest along its axis and softening all the way out to the edge of the cone, with no rim anywhere: the
      // same outer angle as life.js uses for the patch it is drawn on
      float outer = max(cone - 0.22, 0.35);
      float across = smoothstep(outer, 1.0 - (1.0 - cone) * 0.3, ax);
      float inBeam = across * across * (0.55 + 0.45 * across);
      // A dipped headlight has a cut-off: it lights the road and what is below the lamp, and next to nothing above
      // the lamp's own height, so it does not dazzle. Without it every vehicle lit a fan of treetops like a
      // floodlight. Main beam (vE.y) has none and does reach the trees.
      inBeam *= mix(1.0, mix(0.05, 1.0, vE.y), smoothstep(-0.01, 0.05, l.y - fwd.y));
      // a flashing lamp (hazard lights, an indicator, an ambulance's roof light) shines all round, in its own colour
      if (cone < -1.5) inBeam = 1.0;
      vec3 tint = cone < -1.5 ? vE.yzw : vec3(1.0, 0.88, 0.72);
      float rr = r / (range * 0.3);
      float fall = (1.0 - smoothstep(range * 0.3, range, r)) / (1.0 + rr * rr);
      vec4 g0 = texelFetch(uG0, ic, 0);
      vec3 N = octDecodeY(g0.xy);
      float nl = dot(N, -l);
      float ndl = clamp(nl, 0.0, 1.0) * 0.75 + 0.25 * smoothstep(-0.6, 0.0, nl); // leaves catch it from any side
      vec3 g1 = texelFetch(uG1, ic, 0).rgb;
      vec3 alb = g1 * g1;
      vec3 E = tint * strength * uHeadE * inBeam * fall * ndl;
      add = gradeLamp(alb / PI * E);
      // On a wet road the lamps themselves show in the tarmac: a streak of light between the vehicle and the eye
      if (uWet > 0.01 && cone > -1.5) {
        float road = onRoad(P.xz) * uWet;
        if (road > 0.01) {
          vec3 hv = normalize(-l - rd);
          float glint = pow(max(dot(N, hv), 0.0), 120.0) * smoothstep(0.0, 0.3, ax);
          add += gradeLamp(vec3(1.0, 0.88, 0.72) * strength * uHeadE * fall * glint * 1.5) * road;
        }
      }
    }
    // In rain, snow or mist the beam itself shows in the air, where the view passes closest to its axis
    float haze = vE.x;
    if (haze > 0.01) {
      vec3 w0 = uCamPos - lampP;
      float b = dot(rd, fwd);
      float den = max(1.0 - b * b, 1e-5);
      float u = clamp((dot(fwd, w0) - b * dot(rd, w0)) / den, 0.0, range * 0.7);
      vec3 Q = lampP + fwd * u;
      float along = dot(Q - uCamPos, rd);
      float perp = length(uCamPos + rd * along - Q);
      float radius = 0.0006 + u * sqrt(1.0 - cone * cone) / cone;
      float air = exp(-(perp * perp) / (radius * radius)) * (1.0 - u / (range * 0.7));
      if (t > 0.0 && along > t + 0.002) air = 0.0; // behind the ground seen here
      add += vec3(1.0, 0.9, 0.76) * air * air * haze * strength * 0.16 * (0.2 + 0.8 * uNight);
    }
    add *= volT();
    add *= 1.0 - smoothstep(0.75, 1.0, max(abs(vLocal.x) / vA.z, abs(vLocal.y) / vA.w)); // never a straight edge
    if (dot(add, add) < 1e-7) discard;
    fragColor = vec4(add, 0.0);
    return;
  }

  // ---------------- a fire on the hills, by night ----------------
  // The smoke itself, and the mist, are drawn in 3D by the volume pass (volume.js). This is the small orange glow where
  // a burning field or a cooking fire burns, if that spot is in sight. kind 0: a house's fire · 2: a burning field.
  int kind = int(vC.w + 0.5);
  float fire = vD.x;
  vec2 foot = vec2(0.0, -vA.w);
  if (fire < 0.01 || uNight < 0.05 || !lampSeen(vA.xy + foot, dist)) discard;
  vec2 q = vLocal - foot;
  float r2 = dot(q, q);
  vec3 glow = vec3(1.0, 0.42, 0.1) * (exp(-r2 / 3.0) + 0.22 * exp(-r2 / 40.0)) * fire * uNight * (kind == 2 ? 1.2 : 0.4);
  glow *= alpha * volT() * (1.0 - smoothstep(0.7, 1.0, max(abs(vLocal.x) / vA.z, abs(vLocal.y) / vA.w)));
  if (dot(glow, glow) < 1e-6) discard;
  fragColor = vec4(glow, 0.0);
}
`;
})();
