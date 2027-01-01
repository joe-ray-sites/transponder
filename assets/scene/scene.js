/* Dogear's mark in three.js: the loading screen, and the live mark on Home.
   A book opens and a dog pops up out of it. He barks, and every bark sends a wave out of his mouth; pages lift
   off the book into the barking and shake into sound. The last two waves stop where the icon's are. Then he takes
   a breath, and one huge bark clears the screen to Home, where the mark glides to its place.

   He is built from the icon itself (the #tp-mark drawing in index.html), so the icon is drawn in one place only.
   Every frame is a pure function of t (seconds), so renderAt(t) can draw any moment. */
import * as THREE from './three.module.min.js';

/* The icon is 100x100, y down. Here it is 2x2, y up. Its two arcs are the first rings of a wave from the mouth. */
const CAM = 9, WIRE = 0.054, ARC = 0.541, R1 = 0.5, R2 = 0.73, AIM = 20 * Math.PI / 180;
const RINGS = 8, SHEETS = 6, MOTES = 90;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const smooth = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
const lerp = (a, b, u) => a + (b - a) * u;
/* Past the mark and back, like something on a spring. */
const spring = (s, k = 7, w = 11) => s <= 0 ? 0 : 1 - Math.exp(-k * s) * Math.cos(w * s);

/* ── the loading screen's timetable ── */
const BARKS = [1.6, 2.15, 2.7, 3.3];                                     // the first three light "Pages, read aloud"
const LAST = 3.95;                                                       // the bark whose two waves stay
const RELEASE = 5.55;                                                    // the huge one
export const END = RELEASE + 1.3;

/* One page's edge, u 0 (gutter) to 1 (outside): the icon's own curve, bowed towards the viewer. */
const bez = (a, b, c, d, t) => { const m = 1 - t; return m * m * m * a + 3 * m * m * t * b + 3 * m * t * t * c + t * t * t * d; };
const TALL = 0.37, edge = (u, side) => new THREE.Vector3(side * bez(0, 0.2, 0.48, 0.81, u), bez(-0.5, -0.36, -0.32, -0.35, u) - TALL, 0.34 + 0.2 * Math.sin(1.9 * u));
const coverEdge = (u, side) => new THREE.Vector3(side * bez(0, 0.24, 0.54, 0.9, u), bez(-0.58, -0.43, -0.39, -0.43, u) - 0.38, 0.27 + 0.2 * Math.sin(1.9 * u));

/* uFold shuts the book about its gutter; uVib shakes. */
const RAIL = `
  uniform float uT, uVib, uFold;
  vec3 shaken(vec3 p){ return p + uVib * vec3(sin(p.y * 15.0 + uT * 57.0), sin(p.x * 12.0 - uT * 49.0) + 0.5 * sin(p.x * 23.0 + uT * 71.0), 0.7 * sin(p.x * 9.0 + uT * 43.0)); }
  vec3 folded(vec3 p){ float a = uFold * 1.45; return vec3(p.x * cos(a), p.y, p.z + abs(p.x) * sin(a)); }`;
const METAL = `
  varying vec3 vN; varying float vU; uniform float uDraw, uHot, uA;
  void main(){
    if (vU > uDraw) discard;
    vec3 n = normalize(vN), h = normalize(vec3(-0.35, 0.75, 1.6));
    float key = max(0.0, dot(n, normalize(vec3(-0.45, 0.8, 0.65)))), spec = pow(max(0.0, dot(n, h)), 34.0), rim = pow(1.0 - abs(n.z), 2.5);
    float tip = exp(-(uDraw - vU) * 16.0) * step(uDraw, 1.02), hot = clamp(uHot + tip, 0.0, 1.6);
    vec3 c = vec3(0.949, 0.725, 0.294) * (0.6 + 0.72 * key) + vec3(1.0, 0.93, 0.76) * spec * 0.55 + vec3(0.18, 0.5, 0.52) * rim * 0.4;
    gl_FragColor = vec4(c + vec3(1.0, 0.78, 0.4) * hot * 0.55, uA);
  }`;
/* The dog: flat colour seen straight on, so he matches the icon, and soft shading where he curves away. */
const TOY = `
  varying vec3 vN; uniform vec3 uC; uniform float uHot;
  void main(){
    vec3 n = normalize(vN); float key = max(0.0, dot(n, normalize(vec3(-0.45, 0.8, 0.65)))), rim = pow(1.0 - abs(n.z), 2.5);
    float spec = pow(max(0.0, dot(n, normalize(vec3(-0.35, 0.75, 1.6)))), 40.0);
    gl_FragColor = vec4(uC * (0.58 + 0.72 * key) + vec3(1.0, 0.95, 0.85) * max(0.0, spec - 0.03) * 0.16 + vec3(0.2, 0.5, 0.52) * rim * 0.16 + uC * uHot * 0.12, 1.0);
  }`;
/* Lines of text that can shake into a waveform. amp is in rows. */
const TEXT = `
  float hash(float n){ return fract(sin(n * 91.7) * 4375.5453); }
  float text(vec2 uv, float seed, float amp, float t){
    float y = (1.0 - uv.y) * 5.0 - 0.5, ink = 0.0;
    for (int k = 0; k < 4; k++) {
      float i = float(k), s = seed * 7.0 + i, end = k == 3 ? 0.6 : 0.86 + 0.06 * hash(s);
      float on = smoothstep(0.12, 0.14, uv.x) * (1.0 - smoothstep(end - 0.02, end, uv.x));
      float hump = sin(3.1416 * clamp((uv.x - 0.1) / (end - 0.1), 0.0, 1.0));
      float w = sin(uv.x * (34.0 + 26.0 * hash(s + 1.0)) + t * (17.0 + 9.0 * hash(s + 2.0))) * (0.6 + 0.4 * sin(uv.x * 11.0 - t * 7.0 + s));
      float d = abs(y - i - 0.5 - amp * w * hump);
      ink += on * (1.0 - smoothstep(0.11, 0.2, d));
    }
    return min(ink, 1.0);
  }`;

/* ── the icon's drawing, read back: absolute M, L, C, V and Z are all it uses ── */
const X = x => (x - 50) / 50, Y = y => (50 - y) / 50;
function outline(d, at) {
  const s = new THREE.Shape(), ox = at ? at.x : 0, oy = at ? at.y : 0; let x = 0, y = 0;
  for (const [, c, rest] of d.matchAll(/([MLCVZ])([^MLCVZ]*)/g)) {
    const n = (rest.match(/-?[\d.]+/g) || []).map(Number), step = c === 'C' ? 6 : c === 'V' ? 1 : 2;
    for (let i = 0; i + step <= n.length; i += step) {
      const a = c === 'V' ? [x, n[i]] : n.slice(i, i + step), q = a.map((v, k) => k % 2 ? Y(v) - oy : X(v) - ox);
      if (c === 'M') s.moveTo(...q); else if (c === 'C') s.bezierCurveTo(...q); else s.lineTo(...q);
      [x, y] = a.slice(-2);
    }
  }
  return s;
}
/* Smooths a shape's shading across its curves, but not over its edges. */
function soften(g) {
  const p = g.attributes.position, n = g.attributes.normal, at = new Map(), key = i => Math.round(p.getX(i) * 2e3) + ',' + Math.round(p.getY(i) * 2e3) + ',' + Math.round(p.getZ(i) * 2e3), N = i => [n.getX(i), n.getY(i), n.getZ(i)];
  for (let i = 0; i < p.count; i++) { const k = key(i); if (!at.has(k)) at.set(k, []); at.get(k).push(N(i)); }
  const out = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const a = N(i), v = [0, 0, 0];
    for (const b of at.get(key(i))) if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] > 0.5) { v[0] += b[0]; v[1] += b[1]; v[2] += b[2]; }
    const l = Math.hypot(...v) || 1; out.set([v[0] / l, v[1] / l, v[2] / l], i * 3);
  }
  g.setAttribute('normal', new THREE.BufferAttribute(out, 3)); return g;
}
/* Where each piece of the drawing sits: who carries it, how far forward, how thick, how rounded. */
const PARTS = {
  lens2: ['head', -0.12, 0.05, 0.012], glass2: ['head', -0.06, 0.02, 0.004], eye2: ['eyes', -0.035, 0.02, 0.006],
  mouth: ['head', -0.02, 0.03, 0.002], tongue: ['jaw', 0.03, 0.05, 0.02], jaw: ['jaw', -0.02, 0.13, 0.04], head: ['head', -0.06, 0.22, 0.05],
  nose: ['head', 0.02, 0.2, 0.05], arm: ['head', 0.21], lens: ['head', 0.17, 0.07, 0.014], glass: ['head', 0.25, 0.02, 0.004], eye: ['eyes', 0.275, 0.02, 0.008],
  ear: ['ear', 0.18, 0.05, 0.015], fold: ['ear', 0.24, 0.02, 0.006], lines: ['ear', 0.25],
  band: ['dog', -0.1, 0.34, 0.05], band2: ['dog', -0.106, 0.352, 0.05], tail: ['tail', 0.5, 0.05, 0.018], tail2: ['tail', 0.497, 0.056, 0.018],
};

export function createStage(canvas, { background = false } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.autoClear = false; renderer.setClearColor(0, 0);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 0.1, 60), mark = new THREE.Group();
  camera.position.z = CAM; scene.add(mark);
  const trash = [], keep = x => { trash.push(x); return x; };
  const uT = { value: 0 }, uVib = { value: 0 }, uFold = { value: 0 }, uHot = { value: 0 }, none = { value: 0 }, px = { value: 1 };
  const add = (geo, mat, order, to = mark) => { const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; m.renderOrder = order; to.add(m); return m; };
  const shader = o => keep(new THREE.ShaderMaterial({ transparent: true, depthWrite: false, ...o }));

  /* ── the dog and the book, cut out of the icon ── */
  const art = document.querySelector('#tp-mark > g'), spot = k => { const [x, y] = art.dataset[k].split(' ').map(Number); return new THREE.Vector3(X(x), Y(y), 0); };
  const MOUTH = spot('mouth'), joint = {}, hang = (k, at, to) => { const g = joint[k] = new THREE.Group(); g.at = at; g.position.copy(at); if (to) g.position.sub(to.at); (to || mark).add(g); return g; };
  hang('book', new THREE.Vector3(0, -0.68, 0)); hang('dog', new THREE.Vector3(-0.32, -0.62, 0));
  hang('head', spot('neck'), joint.dog); hang('jaw', spot('jaw'), joint.head); hang('ear', spot('ear'), joint.head); hang('eyes', new THREE.Vector3(0, 0, 0), joint.head); hang('tail', new THREE.Vector3(X(19), Y(68), 0), joint.dog);
  const paint = {}, toy = (c, still) => paint[c + still] || (paint[c + still] = shader({
    transparent: false, depthWrite: true, fragmentShader: TOY, side: THREE.DoubleSide, uniforms: { uT, uVib, uFold: still ? uFold : none, uHot, uC: { value: new THREE.Vector3(...[1, 3, 5].map(i => parseInt(c.substr(i, 2), 16) / 255)) } },
    vertexShader: RAIL + 'varying vec3 vN; void main(){ vN = normalMatrix * normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(shaken(folded(position)), 1.0); }',
  }));
  for (const el of art.querySelectorAll('[data-p]')) {
    const spec = PARTS[el.dataset.p]; if (!spec) continue;                 // arcs, cover, pages and print are drawn below
    const [who, z, deep, round] = spec, home = joint[who], line = el.getAttribute('fill') === 'none', shape = outline(el.getAttribute('d'), home.at);
    let g;
    if (line) g = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(shape.getPoints(1).map(p => new THREE.Vector3(p.x, p.y, 0))), 8, el.getAttribute('stroke-width') / 100, 8);
    else g = soften(new THREE.ExtrudeGeometry(shape, { depth: Math.max(0.001, deep - 2 * round), bevelEnabled: true, bevelThickness: round, bevelSize: round, bevelOffset: -round, bevelSegments: 4, curveSegments: 14 }).translate(0, 0, round));
    add(keep(g.translate(0, 0, z)), toy(el.getAttribute(line ? 'stroke' : 'fill'), who === 'book'), 0, home);
  }

  /* ── everything that comes out of the mouth is made pointing up, then turned to where he barks ── */
  const beam = new THREE.Group(); beam.position.set(MOUTH.x, MOUTH.y, 0.1); beam.rotation.z = AIM - Math.PI / 2; mark.add(beam);

  /* waves: one tube bent to any radius, shaking like a plucked string */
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
          gl_Position = projectionMatrix * modelViewMatrix * vec4(vec3(r * (uR + uAmp * w * c), 0.02) + o * uW, 1.0); }`,
    }), 1, beam) };
  });

  /* ── the pages: two that stay, and the ones that lift off ── */
  const leaf = (side, along, tall) => {
    const g = keep(new THREE.PlaneGeometry(1, 1, 24, 10)), p = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      const u = uv.getX(i), v = uv.getY(i), a = along(u, side);
      p.setXYZ(i, a.x, a.y + tall * v, a.z); uv.setX(i, side > 0 ? u : 1 - u);          // text always runs left to right
    }
    return g;
  };
  const pages = [leaf(-1, edge, TALL), leaf(1, edge, TALL)];
  for (const side of [-1, 1]) add(leaf(side, coverEdge, 0.38).translate(0, 0.68, 0), toy(art.querySelector('[data-p="cover"]').getAttribute('fill'), true), 0, joint.book);
  pages.forEach((g, k) => add(g.clone().translate(0, 0.68, 0), shader({
    uniforms: { uT, uVib, uFold }, side: THREE.DoubleSide, transparent: false, depthWrite: true,
    vertexShader: RAIL + 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(shaken(folded(position)), 1.0); }',
    fragmentShader: TEXT + `varying vec2 vUv; uniform float uT, uVib; void main(){
      float gutter = ${k ? 'vUv.x' : '1.0 - vUv.x'}, ink = text(vUv, ${k + 1}.0, uVib * 22.0, uT);
      vec3 paper = vec3(0.973, 0.945, 0.875) * mix(0.8, 1.0, smoothstep(0.0, 0.16, gutter));
      gl_FragColor = vec4(mix(paper, vec3(0.616, 0.69, 0.675), ink), 1.0); }`,
  }), 0, joint.book));
  const sheets = Array.from({ length: SHEETS }, (_, k) => {
    const u = { uT, uP: { value: 0 } };
    return { u, mesh: add(pages[1], shader({
      uniforms: u, side: THREE.DoubleSide,
      vertexShader: `uniform float uP, uT; varying vec2 vUv; void main(){ vUv = uv;
          vec2 from = vec2(0.42, -0.52), mouth = vec2(${(MOUTH.x + 0.5 * Math.cos(AIM)).toFixed(3)}, ${(MOUTH.y + 0.5 * Math.sin(AIM)).toFixed(3)}), far = mouth + 1.9 * vec2(${Math.cos(AIM).toFixed(3)}, ${Math.sin(AIM).toFixed(3)});
          vec3 p = position - vec3(from, 0.0);
          p.z += 0.14 * sin(p.x * 5.0 - uP * 11.0) * smoothstep(0.05, 0.4, uP);               // the paper ripples as it goes
          float g = smoothstep(0.0, 0.55, uP), a = mix(0.0, ${AIM.toFixed(3)}, g) + ${(k % 2 ? 0.1 : -0.08).toFixed(2)} * g;
          p.xy = mat2(cos(a), sin(a), -sin(a), cos(a)) * (p.xy * mix(1.0, 1.35, uP));            // turned the way he barks
          vec2 c = mix(mix(from, vec2(from.x + 0.35, from.y + 0.35), uP), mix(mouth, far, uP), smoothstep(0.05, 0.75, uP));
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p.xy + c, p.z + 0.05 + 0.45 * sin(uP * 3.1416), 1.0); }`,
      fragmentShader: TEXT + `varying vec2 vUv; uniform float uP, uT; void main(){
          float ink = text(vUv, ${k + 3}.0, smoothstep(0.2, 0.65, uP) * 0.9, uT);
          float in_ = smoothstep(0.0, 0.06, uP), paper = in_ * 0.96 * (1.0 - smoothstep(0.24, 0.6, uP)), lines = in_ * (1.0 - smoothstep(0.66, 1.0, uP));
          float a = max(paper, ink * lines);
          vec3 dark = mix(vec3(0.616, 0.69, 0.675), vec3(0.97, 0.74, 0.3), smoothstep(0.2, 0.5, uP));
          gl_FragColor = vec4(mix(vec3(0.973, 0.945, 0.875), dark, ink), a); }`,
    }), 3) };
  });

  /* ── bits of words flying out with the bark ── */
  let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const mp = [], mt = [];
  for (let i = 0; i < MOTES; i++) { const s = rnd() * 2 - 1; mp.push(s, rnd(), rnd()); mt.push(rnd(), 0.45 + rnd() * 0.5, 0.6 + rnd() * 0.9); }
  const mGeo = keep(new THREE.BufferGeometry());
  mGeo.setAttribute('position', new THREE.Float32BufferAttribute(mp, 3)); mGeo.setAttribute('trip', new THREE.Float32BufferAttribute(mt, 3));
  const flow = { value: 0 };
  const motes = new THREE.Points(mGeo, shader({
    blending: THREE.AdditiveBlending, uniforms: { uT, px, flow },
    vertexShader: `attribute vec3 trip; uniform float uT, px, flow; varying float vA; void main(){
        float u = fract(trip.x + uT * trip.y * 0.7), a = position.x * ${ARC} * 1.15, r = 0.22 + 2.5 * u;
        vec3 p = vec3(sin(a) * r, cos(a) * r, 0.5 * (position.z - 0.5)); p.x += 0.03 * sin(uT * 21.0 + trip.x * 40.0) * u;
        vA = flow * smoothstep(0.0, 0.12, u) * (1.0 - smoothstep(0.45, 1.0, u));
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); gl_PointSize = px * 0.075 * trip.z; }`,
    fragmentShader: `varying float vA; void main(){ vec2 q = abs(gl_PointCoord * 2.0 - 1.0); float d = length(max(q - vec2(0.72, 0.0), 0.0));
        float a = (1.0 - smoothstep(0.12, 0.26, d)) * vA; if (a < 0.01) discard; gl_FragColor = vec4(1.0, 0.84, 0.52, a * 0.9); }`,
  }));
  motes.frustumCulled = false; motes.renderOrder = 4; beam.add(motes);

  /* ── light, all of it behind him: the bark, a glow on every wave, a halo ── */
  const mid = new THREE.Vector2(-MOUTH.x, -0.1 - MOUTH.y).rotateAround(new THREE.Vector2(), Math.PI / 2 - AIM);
  const glowU = { uT, voice: { value: 0 }, halo: { value: 0 }, waves: { value: Array.from({ length: RINGS }, () => new THREE.Vector2()) } };
  const glow = add(keep(new THREE.PlaneGeometry(9, 9)), shader({
    blending: THREE.AdditiveBlending, uniforms: glowU,
    vertexShader: 'varying vec2 vP; void main(){ vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec2 vP; uniform float uT, voice, halo; uniform vec2 waves[${RINGS}];
      void main(){
        float r = length(vP), a = atan(vP.x, vP.y), fan = 1.0 - smoothstep(${ARC} * 0.55, ${ARC} * 1.45, abs(a));
        float rays = 0.62 + 0.2 * sin(a * 19.0 + uT * 1.3) + 0.18 * sin(a * 33.0 - uT * 2.1);
        vec3 c = vec3(0.95, 0.66, 0.24) * fan * rays * exp(-r * 1.15) * voice * 0.8;
        for (int i = 0; i < ${RINGS}; i++) { float d = (r - waves[i].x) / 0.13; c += vec3(0.95, 0.6, 0.18) * fan * exp(-d * d) * waves[i].y * 0.3; }
        vec2 q = vP - vec2(${mid.x.toFixed(3)}, ${mid.y.toFixed(3)}); c += vec3(0.1, 0.42, 0.46) * 0.62 * halo * exp(-dot(q, q) * 1.0);
        c *= 1.0 - smoothstep(3.2, 4.4, r);
        float m = max(c.r, max(c.g, c.b)); gl_FragColor = vec4(c / max(m, 0.001), m); }`,          // light only: never hides Home
  }), -1, beam);
  glow.position.z = -0.55;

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
  /* jaw: 0 shut, 1 as in the icon, more for a big one. kick: the head thrown back. */
  function draw(f) {
    const jaw = f.jaw, kick = f.kick || 0, flap = f.flap || 0, J = joint;
    uT.value = f.t; uVib.value = f.vib || 0; uHot.value = f.hot || 0; flow.value = f.flow || 0; glowU.voice.value = f.voice || 0; glowU.halo.value = f.halo;
    J.book.visible = f.book > 0.01; uFold.value = 1 - f.open; J.book.scale.setScalar(Math.max(0.01, f.book));
    J.dog.visible = f.pop > 0.01; J.dog.scale.set(2 - clamp(f.pop, 0.4, 1.4), Math.max(0.01, f.pop), 1).multiplyScalar(1); if (f.pop < 0.4) J.dog.scale.x = 1.6 * smooth(0, 0.4, f.pop);
    J.head.rotation.z = 0.13 * kick + (f.nod || 0); J.head.position.x = J.head.at.x - J.dog.at.x - 0.03 * kick;
    J.jaw.rotation.z = lerp(0.5, 0, jaw); J.ear.rotation.z = -0.34 * flap; J.ear.rotation.y = -0.25 * Math.abs(flap);
    J.tail.rotation.z = (f.sway || 0) + 0.12 * flap; J.eyes.position.set(-J.head.at.x + (f.lookX || 0) * 0.03, -J.head.at.y + (f.lookY || 0) * 0.03, 0);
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
    view, resize, draw, bgU, renderer, MOUTH,
    dispose() { trash.forEach(x => x.dispose()); renderer.dispose(); renderer.forceContextLoss(); },
  };
}

/* A wave struck `age` seconds ago, starting at radius `from`. */
function ripple(age, from, speed = 1.5) {
  if (age <= 0 || age > 2) return null;
  return { R: from + age * speed, a: smooth(0, 0.14, age) * (1 - smooth(0.9, 2, age)), amp: 0.075 * smooth(0.15, 1, from + age * speed) * (1 - 0.3 * age), w: WIRE * (1 - 0.4 * age), hot: 0.8 * Math.exp(-5 * age) };
}
const struck = (t, times) => times.reduce((v, at) => v + (t > at ? Math.exp(-5.5 * (t - at)) * Math.min(1, (t - at) * 40) : 0), 0);

/* One bark: the mouth flies open, holds, and shuts. */
const woof = s => smooth(0, 0.07, s) * (1 - smooth(0.16, 0.36, s));
const barking = (t, times) => times.reduce((v, at) => Math.max(v, woof(t - at)), 0);
const flapping = (t, times) => times.reduce((v, at) => { const s = t - at; return v + (s > 0 && s < 1.4 ? Math.exp(-4 * s) * Math.sin(15 * s) : 0); }, 0);

/* ── The loading screen ── from() and to() give { x, y, size } in px. to() may return null: then the mark just fades. */
export function createSplash(canvas, { from, to }) {
  const stage = createStage(canvas, { background: true }), all = BARKS.concat(LAST, RELEASE);
  let target = null;
  function renderAt(t) {
    const a = from(), after = t - RELEASE, voice = Math.min(1.25, struck(t, BARKS) + 1.1 * struck(t, [LAST]));
    const breath = smooth(RELEASE - 0.5, RELEASE - 0.06, t) * (1 - smooth(0, 0.07, after)), go = target ? smooth(0.12, 1.12, after) : 0;
    stage.view(lerp(a.x, target ? target.x : 0, go), lerp(a.y, target ? target.y : 0, go), lerp(a.size, target ? target.size : 0, go));
    stage.bgU.c.value.set(a.x + stage.MOUTH.x * a.size / 2, a.y - stage.MOUTH.y * a.size / 2);
    stage.bgU.R.value = after > 0 ? 24 + Math.pow(after / 0.95, 1.7) * Math.hypot(innerWidth, innerHeight) * 1.1 : 0;
    const waves = [LAST + 0.1, LAST].map((at, i) => {                        // the two that stay: out, a little past, and settle
      const s = t - at, end = i ? R2 : R1; if (s <= 0) return null;
      return { R: (0.2 + (end - 0.2) * spring(s, 6.5, 9)) * (1 - 0.12 * breath), a: smooth(0, 0.12, s), amp: 0.05 * Math.exp(-2.6 * s) + 0.014 * breath, w: WIRE, hot: Math.exp(-3 * s) + 0.5 * breath, glow: Math.exp(-2 * s) + breath };
    }).concat(BARKS.map(at => ripple(t - at, 0.26)));
    const held = smooth(LAST, LAST + 0.07, t), big = Math.exp(-3 * Math.max(0, after)) * smooth(0, 0.06, after);
    const jaw = (t > LAST ? held * (1 - 0.8 * breath) : Math.max(0.12 * smooth(1, 1.3, t), barking(t, BARKS))) + 0.45 * big;
    const square = 1 - smooth(3.9, 5.1, t);                                  // seen at an angle, then squares up into the icon
    stage.draw({
      t, waves, jaw, voice: Math.min(1, voice) * 0.8 + breath * 0.5, vib: 0.006 * voice + 0.006 * breath, hot: 0.5 * Math.min(1, voice) + big,
      kick: (t > LAST ? Math.exp(-3 * (t - LAST)) * held : barking(t, BARKS)) - 0.9 * breath + 1.5 * big, flap: flapping(t, all) + 0.9 * Math.exp(-5 * Math.max(0, t - 1.1)) * smooth(1, 1.1, t) * Math.cos(12 * (t - 1.1)),
      book: spring(t - 0.1, 7, 9), open: smooth(0.3, 0.95, t), pop: spring(t - 0.85, 6.5, 13), sway: 0.05 * Math.sin(t * 5) * square,
      lookX: -1.2 * (smooth(1.15, 1.25, t) - smooth(1.42, 1.52, t)), lookY: -1.4 * (smooth(1.15, 1.25, t) - smooth(1.42, 1.52, t)),       // a glance at the book first
      halo: smooth(0.2, 1.2, t) * (1 - smooth(0, 0.5, after)), flow: smooth(1.6, 1.9, t) * (1 - smooth(4, 4.8, t)),
      sheets: Array.from({ length: SHEETS }, (_, k) => clamp((t - 1.5 - k * 0.42) / 1.5)),
      rx: -0.16 * square, ry: square * (-0.22 + 0.3 * Math.sin(t * 0.9)), scale: 1 + 0.02 * voice - 0.05 * breath + 0.05 * big,
    });
  }
  stage.resize(); renderAt(2.6); renderAt(0);                                  // compile every shader now, not mid-flight
  let raf = 0, t = 0;
  return {
    renderAt: x => { target = x > RELEASE ? target || to() : null; renderAt(x); }, resize: stage.resize, BARKS, RELEASE,
    skip() { t = Math.max(t, RELEASE - 0.5); },
    /* Plays once. A stalled main thread pauses the clock instead of skipping ahead. */
    play({ onWord, onRelease, onEnd }) {
      let last = 0, said = 0, let_go = false; addEventListener('resize', stage.resize);
      const frame = now => {
        if (last) t += Math.min((now - last) / 1000, 0.1);
        last = now;
        while (said < BARKS.length && t >= BARKS[said]) onWord(said++);
        if (!let_go && t >= RELEASE) { let_go = true; target = to(); onRelease(); }
        renderAt(t);
        if (t < END) raf = requestAnimationFrame(frame); else onEnd();
      };
      raf = requestAnimationFrame(frame);
    },
    dispose() { cancelAnimationFrame(raf); removeEventListener('resize', stage.resize); stage.dispose(); },
  };
}

/* ── The live mark on Home ── starts as the plain icon, then barks a few times, and has a rest. */
const PHRASE = 8, SAID = [1.5, 1.95, 2.9, 3.35];
export function createHero(canvas, { at, still }) {
  const stage = createStage(canvas), lean = { x: 0, y: 0, tx: 0, ty: 0 };
  let pokes = [], t = 0, raf = 0, last = 0, seen = false, begun = false;
  function renderAt(t) {
    const n = Math.floor(t / PHRASE), times = [n - 1, n].filter(k => k >= 0).flatMap(k => SAID.map(s => k * PHRASE + s)).concat(pokes).filter(x => x <= t && t - x < 2.4).sort((a, b) => a - b);
    const said = t - n * PHRASE, voice = Math.min(1.2, struck(t, times)), later = struck(t, times.map(x => x + 0.16)), ease = smooth(0, 3, t), bark = barking(t, times);
    const waves = [{ R: R1, a: 1, amp: 0.022 * voice, w: WIRE, hot: 0.35 * voice, glow: 0.7 * voice }, { R: R2, a: 1, amp: 0.028 * Math.min(1.2, later), w: WIRE, hot: 0.35 * later, glow: 0.7 * later }]
      .concat(times.slice(-(RINGS - 2)).map(x => ripple(t - x - 0.3, R2 + 0.06, 1.05)));
    const speaking = smooth(1.4, 1.7, said) * (1 - smooth(3.6, 4.6, said)), pant = 0.34 + 0.05 * Math.sin(t * 9) * smooth(4.4, 5, said) * (1 - smooth(7, 7.6, said));
    stage.draw({
      t, waves, jaw: Math.max(lerp(1, pant, smooth(0.5, 1, t)), 1.1 * bark), kick: 0.8 * bark, flap: flapping(t, times), voice: 0.3 * speaking + 0.45 * voice, vib: 0.004 * voice, hot: 0.3 * voice, halo: ease, flow: speaking * 0.8,
      book: 1, open: 1, pop: 1 + 0.012 * Math.sin(t * 2.4) * ease, nod: 0.03 * Math.sin(t * 1.1) * ease, sway: 0.05 * Math.sin(t * 1.7) * ease,
      lookX: lean.x * 3.4, lookY: -lean.y * 6, sheets: Array.from({ length: SHEETS }, (_, k) => k < 4 ? clamp((said - 1.45 - k * 0.5) / 1.7) : 0),
      rx: ease * (-0.06 + 0.03 * Math.sin(t * 0.6)) + lean.y, ry: ease * 0.2 * Math.sin(t * 0.42) + lean.x, scale: 1 + 0.012 * voice,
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
    poke() { pokes = pokes.filter(x => t - x < 3).slice(-3).concat(t); },        // a tap makes him bark
    tilt(x, y) { lean.tx = x * 0.35; lean.ty = y * 0.2; },
  };
}
