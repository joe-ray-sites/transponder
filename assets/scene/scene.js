/* Transponder's mark in three.js: the loading screen, and the live mark on Home.
   The book draws itself. Pages lift out of it, and as they rise their lines of text start to shake into
   sound waves. Each "word" strikes the book and sends an arc outward. The last two arcs stop where the
   icon's arcs are. Then one big wave clears the screen and the mark glides to its place on Home.

   Every frame is a pure function of t (seconds), so renderAt(t) can draw any moment. */
import * as THREE from './three.module.min.js';

/* The icon is 100x100, y down. Here it is 2x2, y up. Its arcs are both centred on (50, 50) and reach the
   same angle either side, so they are the first two rings of a wave that can go on for ever. */
const CAM = 9, WIRE = 0.065, ARC = 0.8, R1 = 0.36, R2 = 0.7;
const RINGS = 9, SHEETS = 8, MOTES = 120;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smooth = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
const lerp = (a, b, u) => a + (b - a) * u;

/* ── the loading screen's timetable ── */
const WORDS = [1.45, 1.8, 2.05, 2.5, 2.8, 3.25, 3.5];                     // each strikes the book and sends a wave
const LAND = [4.15, 3.9];                                                // the inner and outer arcs of the icon set off
const RELEASE = 5.55;                                                    // the big wave
export const END = RELEASE + 1.3;

/* One page's edge, u 0 (gutter) to 1 (outside): the icon's own curve, bowed towards the viewer. */
const bez = (a, b, c, d, t) => { const m = 1 - t; return m * m * m * a + 3 * m * m * t * b + 3 * m * t * t * c + t * t * t * d; };
const edge = (u, side, top) => new THREE.Vector3(side * bez(0, 0.2, 0.48, 0.8, u), bez(-0.12, 0.06, 0.12, 0.08, u) - (top ? 0 : 0.6), 0.24 * Math.sin(1.9 * u));

const RAIL = `
  uniform float uT, uVib;
  vec3 shaken(vec3 p){ return p + uVib * vec3(sin(p.y * 15.0 + uT * 57.0), sin(p.x * 12.0 - uT * 49.0) + 0.5 * sin(p.x * 23.0 + uT * 71.0), 0.7 * sin(p.x * 9.0 + uT * 43.0)); }`;
const METAL = `
  varying vec3 vN; varying float vU; uniform float uDraw, uHot, uA;
  void main(){
    if (vU > uDraw) discard;
    vec3 n = normalize(vN), h = normalize(vec3(-0.35, 0.75, 1.6));
    float key = max(0.0, dot(n, normalize(vec3(-0.45, 0.8, 0.65)))), spec = pow(max(0.0, dot(n, h)), 34.0), rim = pow(1.0 - abs(n.z), 2.5);
    float tip = exp(-(uDraw - vU) * 16.0) * step(uDraw, 1.02), hot = clamp(uHot + tip, 0.0, 1.6);
    vec3 c = vec3(0.898, 0.651, 0.227) * (0.42 + 0.72 * key) + vec3(1.0, 0.93, 0.76) * spec * 0.55 + vec3(0.18, 0.5, 0.52) * rim * 0.4;
    gl_FragColor = vec4(c + vec3(1.0, 0.78, 0.4) * hot * 0.55, uA);
  }`;
/* Lines of text that can shake into a waveform. amp is in rows. */
const TEXT = `
  float hash(float n){ return fract(sin(n * 91.7) * 4375.5453); }
  float text(vec2 uv, float seed, float amp, float t){
    float y = (1.0 - uv.y) * 8.4 - 0.7, ink = 0.0;
    for (int k = 0; k < 7; k++) {
      float i = float(k), s = seed * 7.0 + i, end = k == 6 ? 0.55 : 0.84 + 0.08 * hash(s);
      float on = smoothstep(0.1, 0.12, uv.x) * (1.0 - smoothstep(end - 0.02, end, uv.x));
      float gap = smoothstep(0.1, 0.16, fract(uv.x * (6.0 + 3.0 * hash(s + 3.0)) + hash(s + 5.0)));
      float hump = sin(3.1416 * clamp((uv.x - 0.1) / (end - 0.1), 0.0, 1.0));
      float w = sin(uv.x * (34.0 + 26.0 * hash(s + 1.0)) + t * (17.0 + 9.0 * hash(s + 2.0))) * (0.6 + 0.4 * sin(uv.x * 11.0 - t * 7.0 + s));
      float d = abs(y - i - 0.5 - amp * w * hump);
      ink += on * mix(gap, 1.0, smoothstep(0.05, 0.4, amp)) * (1.0 - smoothstep(0.1, 0.24, d));
    }
    return min(ink, 1.0);
  }`;

export function createStage(canvas, { background = false } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.autoClear = false; renderer.setClearColor(0, 0);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 0.1, 60), mark = new THREE.Group();
  camera.position.z = CAM; scene.add(mark);
  const trash = [], keep = x => { trash.push(x); return x; };
  const uT = { value: 0 }, uVib = { value: 0 }, px = { value: 1 };
  const add = (geo, mat, order) => { const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; m.renderOrder = order; mark.add(m); return m; };
  const shader = o => keep(new THREE.ShaderMaterial({ transparent: true, depthWrite: false, ...o }));

  /* ── the book's outline: tubes with a ball at each corner, drawn from the foot of the spine ── */
  const pos = [], nor = [], along = [], idx = [];
  const put = (geo, u) => {
    const base = pos.length / 3, p = geo.attributes.position, n = geo.attributes.normal, uv = geo.attributes.uv;
    for (let i = 0; i < p.count; i++) { pos.push(p.getX(i), p.getY(i), p.getZ(i)); nor.push(n.getX(i), n.getY(i), n.getZ(i)); along.push(u(uv.getX(i))); }
    for (const i of geo.index.array) idx.push(base + i);
    geo.dispose();
  };
  const tube = (f, a, b) => put(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(Array.from({ length: 21 }, (_, i) => f(i / 20))), 40, WIRE, 12), x => lerp(a, b, x));
  const ball = (p, u) => put(new THREE.SphereGeometry(WIRE, 14, 10).translate(p.x, p.y, p.z), () => u);
  for (const s of [-1, 1]) {
    tube(u => edge(u, s, false), 0, 0.36); ball(edge(1, s, false), 0.36);
    tube(v => edge(1, s, false).lerp(edge(1, s, true), v), 0.36, 0.62); ball(edge(1, s, true), 0.62);
    tube(u => edge(1 - u, s, true), 0.62, 1);
  }
  ball(edge(0, 1, false), 0); ball(edge(0, 1, true), 0.4);
  tube(v => edge(0, 1, false).lerp(edge(0, 1, true), v), 0, 0.4);
  const bookGeo = keep(new THREE.BufferGeometry());
  bookGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); bookGeo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  bookGeo.setAttribute('aU', new THREE.Float32BufferAttribute(along, 1)); bookGeo.setIndex(idx);
  const bookU = { uT, uVib, uDraw: { value: 2 }, uHot: { value: 0 }, uA: { value: 1 } };
  add(bookGeo, shader({
    uniforms: bookU, depthWrite: true, fragmentShader: METAL,
    vertexShader: RAIL + 'attribute float aU; varying vec3 vN; varying float vU; void main(){ vU = aU; vN = normalMatrix * normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(shaken(position), 1.0); }',
  }), 2);

  /* ── waves: one tube bent to any radius, shaking like a plucked string ── */
  const th = [], off = [], ai = [], N = 150, M = 10;
  for (let i = 0; i <= N; i++) for (let j = 0; j <= M; j++) { const a = j / M * 6.28319; th.push(i / N * 2 - 1); off.push(Math.cos(a), 0, Math.sin(a)); }
  for (let i = 0; i < N; i++) for (let j = 0; j < M; j++) { const a = i * (M + 1) + j, b = a + M + 1; ai.push(a, a + 1, b, b, a + 1, b + 1); }
  for (const s of [-1, 1]) {
    const b = new THREE.SphereGeometry(1, 12, 8), base = th.length, p = b.attributes.position;
    for (let i = 0; i < p.count; i++) { th.push(s); off.push(p.getX(i), p.getY(i), p.getZ(i)); }
    for (const i of b.index.array) ai.push(base + i);
    b.dispose();
  }
  const ringGeo = keep(new THREE.BufferGeometry());
  ringGeo.setAttribute('position', new THREE.Float32BufferAttribute(off, 3)); ringGeo.setAttribute('th', new THREE.Float32BufferAttribute(th, 1)); ringGeo.setIndex(ai);
  const rings = Array.from({ length: RINGS }, (_, k) => {
    const u = { uT, uR: { value: 0.3 }, uAmp: { value: 0 }, uW: { value: WIRE }, uK: { value: k * 1.7 }, uDraw: { value: 9 }, uHot: { value: 0 }, uA: { value: 0 } };
    return { u, mesh: add(ringGeo, shader({
      uniforms: u, fragmentShader: METAL,
      vertexShader: `attribute float th; uniform float uT, uR, uAmp, uW, uK; varying vec3 vN; varying float vU;
        void main(){ vU = 0.0; float a = th * ${ARC}, c = cos(1.5708 * th);
          float w = sin(a * 27.0 + uT * 34.0 + uK) * (0.55 + 0.45 * sin(a * 6.0 - uT * 9.0 + uK)) + sin(a * 44.0 - uT * 47.0 + uK * 2.0) * 0.22;
          vec2 r = vec2(sin(a), cos(a)), t = vec2(r.y, -r.x);
          vec3 o = vec3(r * position.x + t * position.y, position.z);
          vN = normalMatrix * o;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(vec3(r * (uR + uAmp * w * c), 0.12) + o * uW, 1.0); }`,
    }), 1) };
  });

  /* ── the pages: two that stay, and the ones that lift off ── */
  const pageGeo = side => {
    const g = keep(new THREE.PlaneGeometry(1, 1, 24, 10)), p = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      const u = uv.getX(i), v = uv.getY(i), a = edge(u, side, false);
      p.setXYZ(i, a.x, a.y + 0.6 * v, a.z); uv.setX(i, side > 0 ? u : 1 - u);          // text always runs left to right
    }
    return g;
  };
  const pages = [pageGeo(-1), pageGeo(1)], inkU = { value: 0 };
  pages.forEach((g, k) => add(g, shader({
    uniforms: { uT, uVib, uInk: inkU }, side: THREE.DoubleSide,
    vertexShader: RAIL + 'varying vec2 vUv; void main(){ vUv = uv; vec3 p = shaken(position); p.z -= 0.03; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }',
    fragmentShader: TEXT + `varying vec2 vUv; uniform float uT, uVib, uInk; void main(){
      float gutter = ${k ? 'vUv.x' : '1.0 - vUv.x'}, ink = text(vUv, ${k + 1}.0, uVib * 16.0, uT);
      vec3 paper = mix(vec3(0.06, 0.2, 0.23), vec3(0.11, 0.36, 0.41), smoothstep(0.0, 0.8, gutter));
      gl_FragColor = vec4(mix(paper, vec3(0.973, 0.945, 0.875), ink * 0.62), uInk * mix(0.8, 1.0, ink)); }`,
  }), 0));
  const sheets = Array.from({ length: SHEETS }, (_, k) => {
    const side = k % 2 ? 1 : -1, u = { uT, uP: { value: 0 } };
    return { u, mesh: add(pages[k % 2], shader({
      uniforms: u, side: THREE.DoubleSide,
      vertexShader: `uniform float uP, uT; varying vec2 vUv; void main(){ vUv = uv; vec3 p = position;
          float g = smoothstep(0.0, 1.0, uP), a = ${side}.0 * -0.95 * sin(uP * 3.1416);
          p.z += 0.2 * sin(p.x * ${side}.0 * 4.5 - uP * 9.0) * smoothstep(0.05, 0.5, uP);     // the paper ripples as it goes
          p.xz = mat2(cos(a), sin(a), -sin(a), cos(a)) * p.xz;
          p.x = (p.x - ${side}.0 * 0.4 * g) * mix(1.0, 1.75, g);                                // moves over the middle, opens out,
          p.y = (p.y + 0.3) * mix(1.0, 1.25, g) - 0.3 - 0.42 * p.x * p.x * g + 2.45 * pow(uP, 1.4);  // and bends to the shape of a wave p.z += 0.05 + 0.75 * sin(uP * 3.1416);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }`,
      fragmentShader: TEXT + `varying vec2 vUv; uniform float uP, uT; void main(){
          float ink = text(vUv, ${k + 3}.0, smoothstep(0.12, 0.7, uP) * 0.95, uT);
          float in_ = smoothstep(0.0, 0.1, uP), paper = in_ * 0.92 * (1.0 - smoothstep(0.12, 0.58, uP)), lines = in_ * (1.0 - smoothstep(0.66, 1.0, uP));
          float a = max(paper, ink * lines);
          vec3 dark = mix(vec3(0.07, 0.2, 0.23), vec3(0.95, 0.7, 0.28), smoothstep(0.1, 0.5, uP));
          gl_FragColor = vec4(mix(vec3(0.969, 0.937, 0.863), dark, ink), a); }`,
    }), 3) };
  });

  /* ── words streaming up the beam ── */
  let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const mp = [], mt = [];
  for (let i = 0; i < MOTES; i++) { const s = rnd() * 2 - 1; mp.push(s, rnd(), rnd()); mt.push(rnd(), 0.45 + rnd() * 0.5, 0.6 + rnd() * 0.9); }
  const mGeo = keep(new THREE.BufferGeometry());
  mGeo.setAttribute('position', new THREE.Float32BufferAttribute(mp, 3)); mGeo.setAttribute('trip', new THREE.Float32BufferAttribute(mt, 3));
  const flow = { value: 0 };
  const motes = new THREE.Points(mGeo, shader({
    blending: THREE.AdditiveBlending, uniforms: { uT, px, flow },
    vertexShader: `attribute vec3 trip; uniform float uT, px, flow; varying float vA; void main(){
        float u = fract(trip.x + uT * trip.y * 0.55), a = position.x * ${ARC}, r = 0.1 + 2.7 * u;
        vec3 from = vec3(position.x * 0.7, -0.55 + 0.5 * position.y, 0.3), to = vec3(sin(a) * r, cos(a) * r, 0.5 * (position.z - 0.5));
        vec3 p = mix(from, to, smoothstep(0.0, 0.35, u)); p.x += 0.03 * sin(uT * 21.0 + trip.x * 40.0) * u;
        vA = flow * smoothstep(0.0, 0.12, u) * (1.0 - smoothstep(0.45, 1.0, u));
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); gl_PointSize = px * 0.085 * trip.z; }`,
    fragmentShader: `varying float vA; void main(){ vec2 q = abs(gl_PointCoord * 2.0 - 1.0); float d = length(max(q - vec2(0.72, 0.0), 0.0));
        float a = (1.0 - smoothstep(0.12, 0.26, d)) * vA; if (a < 0.01) discard; gl_FragColor = vec4(1.0, 0.84, 0.52, a * 0.9); }`,
  }));
  motes.frustumCulled = false; motes.renderOrder = 4; mark.add(motes);

  /* ── light: the beam from the gutter, a glow on every wave, a halo behind the book ── */
  const glowU = { uT, voice: { value: 0 }, halo: { value: 0 }, waves: { value: Array.from({ length: RINGS }, () => new THREE.Vector2()) } };
  const glow = add(keep(new THREE.PlaneGeometry(9, 9)), shader({
    blending: THREE.AdditiveBlending, depthTest: false, uniforms: glowU,
    vertexShader: 'varying vec2 vP; void main(){ vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec2 vP; uniform float uT, voice, halo; uniform vec2 waves[${RINGS}];
      void main(){
        float r = length(vP), a = atan(vP.x, vP.y), fan = 1.0 - smoothstep(${ARC} * 0.45, ${ARC} * 1.2, abs(a));
        float rays = 0.62 + 0.2 * sin(a * 19.0 + uT * 1.3) + 0.18 * sin(a * 33.0 - uT * 2.1);
        vec3 c = vec3(0.95, 0.66, 0.24) * fan * rays * exp(-r * 1.15) * voice * 0.8;
        for (int i = 0; i < ${RINGS}; i++) { float d = (r - waves[i].x) / 0.13; c += vec3(0.95, 0.6, 0.18) * fan * exp(-d * d) * waves[i].y * 0.3; }
        vec2 q = vP - vec2(0.0, -0.4); c += (vec3(0.1, 0.42, 0.46) * 0.5 + vec3(0.5, 0.34, 0.1) * voice * 0.4) * halo * exp(-dot(q, q) * 1.1);
        c *= 1.0 - smoothstep(3.2, 4.4, r);
        float m = max(c.r, max(c.g, c.b)); gl_FragColor = vec4(c / max(m, 0.001), m); }`,          // light only: never hides Home
  }), -1);
  glow.position.z = -0.35;

  /* ── the stage itself. The big wave leaves it clear behind, so Home shows through ── */
  let back = null; const bgU = { c: { value: new THREE.Vector2() }, size: { value: new THREE.Vector2(1, 1) }, dpr: { value: 1 }, R: { value: 0 }, uT };
  if (background) {
    back = new THREE.Scene();
    const m = new THREE.Mesh(keep(new THREE.PlaneGeometry(2, 2)), keep(new THREE.ShaderMaterial({
      depthTest: false, depthWrite: false, blending: THREE.NoBlending, uniforms: bgU,
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform vec2 c, size; uniform float dpr, R, uT;
        void main(){ vec2 p = vec2(gl_FragCoord.x / dpr, size.y - gl_FragCoord.y / dpr) - c; float r = length(p), a = atan(p.x, p.y);
          vec3 col = mix(vec3(0.075, 0.216, 0.243), vec3(0.039, 0.114, 0.133), smoothstep(0.0, 0.62, length(p / vec2(max(size.x, 520.0), size.y))));
          col += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 160.0;
          float keep_ = 1.0, line = 0.0, soft = 0.0;
          if (R > 0.0) {
            float shake = (sin(a * 58.0 + uT * 40.0) * (0.5 + 0.5 * sin(a * 7.0 - uT * 8.0)) + sin(a * 91.0 - uT * 52.0) * 0.3) * min(10.0, R * 0.02), d = r - R - shake;
            keep_ = smoothstep(-1.0, 1.0, d);
            for (int i = 0; i < 4; i++) { float k = float(i), e = abs(d + k * 46.0 + k * shake * 0.6); line += (1.0 - smoothstep(3.6 - k * 0.7, 5.2 - k * 0.7, e)) * (1.0 - k * 0.27) * step(k * 46.0, R); }
            soft = exp(-abs(d) / 60.0) * 0.38 * smoothstep(20.0, 150.0, R);
          }
          float la = min(1.0, line) * smoothstep(60.0, 190.0, R); vec3 amber = vec3(0.949, 0.725, 0.294);
          vec3 o = col * keep_ * (1.0 - la) + amber * la + amber * soft * keep_;
          gl_FragColor = vec4(o, max(keep_, la)); }`,
    })));
    m.frustumCulled = false; back.add(m);
  }

  /* Puts the middle of the icon at (x, y) px, drawn size px wide. */
  let W = 1, H = 1;
  function view(x, y, size) {
    const half = H / size;                                                 // world units above and below the middle
    camera.aspect = W / H; camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(half / CAM));
    camera.setViewOffset(W, H, W / 2 - x, H / 2 - y, W, H);               // the vanishing point sits on the mark
    px.value = size / 2 * renderer.getPixelRatio();
  }
  function resize() {
    W = canvas.clientWidth || innerWidth; H = canvas.clientHeight || innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr); renderer.setSize(W, H, false); bgU.size.value.set(W, H); bgU.dpr.value = dpr;
  }
  function draw(f) {
    uT.value = f.t; uVib.value = f.vib || 0; inkU.value = f.ink; bookU.uDraw.value = f.drawn; bookU.uHot.value = f.hot || 0;
    flow.value = f.flow || 0; glowU.voice.value = f.voice || 0; glowU.halo.value = f.halo;
    rings.forEach((r, i) => {
      const w = f.waves[i], on = !!w && w.a > 0.01;
      r.mesh.visible = on; glowU.waves.value[i].set(on ? w.R : 0, on ? w.a * (w.glow == null ? 1 : w.glow) : 0);
      if (on) { r.u.uR.value = w.R; r.u.uAmp.value = w.amp; r.u.uW.value = w.w; r.u.uA.value = w.a; r.u.uHot.value = w.hot || 0; }
    });
    sheets.forEach((s, i) => { const p = f.sheets[i] || 0; s.mesh.visible = p > 0 && p < 1; s.u.uP.value = p; });
    mark.rotation.set(f.rx || 0, f.ry || 0, 0); mark.scale.setScalar(f.scale || 1);
    renderer.clear(); if (back) renderer.render(back, camera); renderer.render(scene, camera);
  }
  return {
    view, resize, draw, bgU, renderer,
    dispose() { trash.forEach(x => x.dispose()); renderer.dispose(); renderer.forceContextLoss(); },
  };
}

/* A wave struck `age` seconds ago, starting at radius `from`. */
function ripple(age, from, speed = 1.5) {
  if (age <= 0 || age > 2) return null;
  return { R: from + age * speed, a: smooth(0, 0.14, age) * (1 - smooth(0.9, 2, age)), amp: 0.075 * smooth(0.15, 1, from + age * speed) * (1 - 0.3 * age), w: WIRE * (1 - 0.4 * age), hot: 0.8 * Math.exp(-5 * age) };
}
const struck = (t, times) => times.reduce((v, at) => v + (t > at ? Math.exp(-5.5 * (t - at)) * Math.min(1, (t - at) * 40) : 0), 0);

/* ── The loading screen ── from() and to() give { x, y, size } in px. to() may return null: then the mark just fades. */
export function createSplash(canvas, { from, to }) {
  const stage = createStage(canvas, { background: true });
  let target = null;
  function renderAt(t) {
    const a = from(), after = t - RELEASE, voice = Math.min(1.25, struck(t, WORDS) + 0.7 * struck(t, LAND));
    const pull = smooth(RELEASE - 0.38, RELEASE - 0.04, t) * (1 - smooth(0, 0.2, after)), go = target ? smooth(0.12, 1.12, after) : 0;
    stage.view(lerp(a.x, target ? target.x : 0, go), lerp(a.y, target ? target.y : 0, go), lerp(a.size, target ? target.size : 0, go));
    stage.bgU.c.value.set(a.x, a.y);
    stage.bgU.R.value = after > 0 ? 24 + Math.pow(after / 0.95, 1.7) * Math.hypot(innerWidth, innerHeight) * 1.1 : 0;
    const waves = LAND.map((at, i) => {                                      // the two that stay: out, a little past, and settle
      const s = t - at, end = i ? R2 : R1; if (s <= 0) return null;
      const u = 1 - Math.exp(-6.5 * s) * Math.cos(9 * s);
      return { R: (0.1 + (end - 0.1) * u) * (1 - 0.1 * pull), a: smooth(0, 0.12, s), amp: 0.055 * Math.exp(-2.6 * s) * (i ? 1.2 : 0.8) + 0.02 * pull, w: WIRE, hot: Math.exp(-3 * s) + 0.5 * pull, glow: Math.exp(-2 * s) + pull };
    }).concat(WORDS.map(at => ripple(t - at, 0.16)));
    const square = 1 - smooth(3.7, 5.1, t);                                  // seen at an angle, then squares up into the icon
    stage.draw({
      t, waves, voice: Math.min(1, 0.55 * smooth(1.1, 1.9, t) * (1 - smooth(3.7, 4.6, t)) + voice * 0.5) + pull * 0.6,
      vib: 0.013 * voice + 0.012 * pull, drawn: 1.25 * smooth(0.15, 1.35, t) + (t > 1.5 ? 1 : 0), hot: 0.45 * Math.min(1, voice) + 0.6 * pull,
      ink: smooth(0.95, 1.5, t), halo: smooth(0.2, 1.2, t) * (1 - smooth(0, 0.5, after)), flow: smooth(1.3, 1.9, t) * (1 - smooth(3.6, 4.6, t)),
      sheets: Array.from({ length: SHEETS }, (_, k) => clamp((t - 1.4 - k * 0.29) / 1.5)),
      rx: -0.42 * square, ry: 0.34 * square * Math.cos(t * 0.9), scale: 1 + 0.02 * voice - 0.08 * pull,
    });
  }
  stage.resize(); renderAt(2.6); renderAt(0);                                  // compile every shader now, not mid-flight
  let raf = 0, t = 0;
  return {
    renderAt: x => { target = x > RELEASE ? target || to() : null; renderAt(x); }, resize: stage.resize, WORDS, RELEASE,
    skip() { t = Math.max(t, RELEASE - 0.4); },
    /* Plays once. A stalled main thread pauses the clock instead of skipping ahead. */
    play({ onWord, onRelease, onEnd }) {
      let last = 0, said = 0, let_go = false; addEventListener('resize', stage.resize);
      const frame = now => {
        if (last) t += Math.min((now - last) / 1000, 0.1);
        last = now;
        while (said < WORDS.length && t >= WORDS[said]) onWord(said++);
        if (!let_go && t >= RELEASE) { let_go = true; target = to(); onRelease(); }
        renderAt(t);
        if (t < END) raf = requestAnimationFrame(frame); else onEnd();
      };
      raf = requestAnimationFrame(frame);
    },
    dispose() { cancelAnimationFrame(raf); removeEventListener('resize', stage.resize); stage.dispose(); },
  };
}

/* ── The live mark on Home ── starts as the plain icon, then reads aloud a phrase at a time. */
const PHRASE = 7.5, SAID = [1.1, 1.45, 1.7, 2.3, 2.6, 3.2, 3.5, 4.1];
export function createHero(canvas, { at, still }) {
  const stage = createStage(canvas), lean = { x: 0, y: 0, tx: 0, ty: 0 };
  let pokes = [], t = still ? 2.95 : 0, raf = 0, last = 0, seen = false, begun = false;
  function renderAt(t) {
    const n = Math.floor(t / PHRASE), times = [n - 1, n].filter(k => k >= 0).flatMap(k => SAID.map(s => k * PHRASE + s)).concat(pokes).filter(x => x < t && t - x < 2.4);
    const said = t - n * PHRASE, voice = Math.min(1.2, struck(t, times)), later = struck(t, times.map(x => x + 0.16)), ease = smooth(0, 3, t);
    const waves = [{ R: R1, a: 1, amp: 0.026 * voice, w: WIRE, hot: 0.35 * voice, glow: 0.7 * voice }, { R: R2, a: 1, amp: 0.034 * Math.min(1.2, later), w: WIRE, hot: 0.35 * later, glow: 0.7 * later }]
      .concat(times.slice(-(RINGS - 2)).map(x => ripple(t - x - 0.3, R2 + 0.06, 1.05)));
    const speaking = smooth(0.9, 1.5, said) * (1 - smooth(4.1, 5, said));
    stage.draw({
      t, waves, voice: 0.45 * speaking + 0.4 * voice, vib: 0.008 * voice, drawn: 9, hot: 0.22 * voice, ink: 1, halo: ease, flow: speaking * 0.9,
      sheets: Array.from({ length: SHEETS }, (_, k) => k < 6 ? clamp((said - 1.05 - k * 0.52) / 1.7) : 0),
      rx: ease * (-0.16 + 0.05 * Math.sin(t * 0.6)) + lean.y, ry: ease * 0.26 * Math.sin(t * 0.42) + lean.x, scale: 1 + 0.012 * voice,
    });
  }
  const fit = () => { if (!canvas.clientWidth) return; stage.resize(); const a = at(); stage.view(a.x, a.y, a.size); renderAt(t); };
  const frame = now => {
    raf = requestAnimationFrame(frame);
    if (last) { const d = Math.min((now - last) / 1000, 0.1); t += d; lean.x += (lean.tx - lean.x) * Math.min(1, d * 5); lean.y += (lean.ty - lean.y) * Math.min(1, d * 5); }
    last = now; renderAt(t);
  };
  const run = () => {                                                          // draw only while someone can see it
    const on = begun && seen && !document.hidden && !still;
    if (on && !raf) { last = 0; raf = requestAnimationFrame(frame); }
    if (!on && raf) { cancelAnimationFrame(raf); raf = 0; }
  };
  fit();
  return {
    renderAt: x => { fit(); renderAt(x); }, fit,
    start() {
      begun = true; fit();
      new ResizeObserver(fit).observe(canvas);
      new IntersectionObserver(e => { seen = e[e.length - 1].isIntersecting; run(); }).observe(canvas);
      document.addEventListener('visibilitychange', run);
    },
    poke() { pokes = pokes.filter(x => t - x < 3).slice(-3).concat(t); },        // a tap on the book sends a wave
    tilt(x, y) { lean.tx = x * 0.35; lean.ty = y * 0.2; },
  };
}
