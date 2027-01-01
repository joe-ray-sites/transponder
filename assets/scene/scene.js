/* Dogear's mark in three.js: the loading screen, and the live mark on Home.
   A book opens and a golden retriever rises out of it. He barks, and every bark sends a wave out of his mouth; pages
   lift off the book into the barking and shake into sound. The last two waves stay. Then he takes a breath, and one
   huge bark clears the screen to Home, where the mark glides to its place.

   The dog is two pictures Gemini made, mouth open (dog-open) and shut (dog-closed), on a surface pushed into his
   shape by dog-shape.png (red: depth, green: his ear, blue: the scarf's end). His glasses and the book are real
   geometry. Every frame is a pure function of t (seconds), so renderAt(t) can draw any moment. */
import * as THREE from './three.module.min.js';

/* The mark is 2x2, y up. Its two arcs are the first rings of a wave from the mouth. */
const CAM = 9, WIRE = 0.02, ARC = 0.5, R1 = 0.47, R2 = 0.69, AIM = 10 * Math.PI / 180;
/* Where a point of the dog's picture (0 to 1, y down) sits, and how deep his shape goes. */
const SIZE = 1.68, DEEP = 0.62, PX = u => (u - 0.36) * SIZE - 0.24, PY = v => (0.93 - v) * SIZE - 0.62, PZ = d => (d - 0.62) * DEEP;
const LIFT = 0.16, TILT = 0.5, BOOK = new THREE.Vector3(-0.05, -0.74, 0), WIDE = 0.86, LONG = 0.47;      // the book lies tilted towards us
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

/* How high the open page stands, u 0 (gutter) to 1 (outside). */
const rise = u => 0.03 + 0.12 * (1 - Math.exp(-9 * u)) * (1 - 0.5 * u * u);

/* uFold shuts the book about its gutter; uVib shakes. */
const RAIL = `
  uniform float uT, uVib, uFold;
  vec3 shaken(vec3 p){ return p + uVib * vec3(sin(p.y * 15.0 + uT * 57.0), sin(p.x * 12.0 - uT * 49.0) + 0.5 * sin(p.x * 23.0 + uT * 71.0), 0.7 * sin(p.x * 9.0 + uT * 43.0)); }
  vec3 folded(vec3 p, float side){ float a = side * uFold * 1.5, c = cos(a), s = sin(a); return vec3(p.x * c - p.y * s, p.x * s + p.y * c, p.z); }`;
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
/* A printed page whose lines can shake into a waveform. amp is in rows. */
const TEXT = `
  float hash(float n){ return fract(sin(n * 91.7) * 4375.5453); }
  float print(vec2 uv, float seed, float amp, float t){
    float y = (1.0 - uv.y) * 15.0 - 1.5, ink = 0.0;
    for (int k = -1; k < 2; k++) {
      float i = floor(y) + float(k); if (i < 0.0 || i > 11.0) continue;
      float s = seed * 7.0 + i, end = i > 10.5 ? 0.55 : 0.885, start = i < 0.5 ? 0.19 : 0.115;
      float on = smoothstep(start, start + 0.01, uv.x) * (1.0 - smoothstep(end - 0.01, end, uv.x));
      float word = uv.x * 17.0 + 0.55 * sin(uv.x * 23.0 + s * 5.0) + hash(s + 3.0) * 9.0, gap = smoothstep(0.0, 0.09, abs(fract(word) - 0.5) - 0.07);
      float n = hash(floor(uv.x * 70.0) + s * 3.0); gap *= 0.7 + 0.3 * n;                   // letters, dark and light
      float hump = sin(3.1416 * clamp((uv.x - 0.1) / (end - 0.1), 0.0, 1.0));
      float w = sin(uv.x * (34.0 + 26.0 * hash(s + 1.0)) + t * (17.0 + 9.0 * hash(s + 2.0))) * (0.6 + 0.4 * sin(uv.x * 11.0 - t * 7.0 + s));
      float d = abs(y - i - 0.5 - amp * w * hump);
      ink += on * gap * (1.0 - smoothstep(0.05 + 0.05 * n, 0.17 + 0.06 * n, d));
    }
    return min(ink, 1.0);
  }`;

/* ── the dog ── */
const DOG_V = RAIL + `
  uniform sampler2D uShape; uniform mat4 uHead; uniform float uFlap, uSway, uRise; uniform vec3 uCut; varying vec2 vUv; varying float vUp;
  void main(){
    vUv = uv; vec3 m = texture2D(uShape, uv).rgb;
    vec3 p = vec3((uv.x - 0.36) * ${SIZE} - 0.24, (0.93 - uv.y) * ${SIZE} - 0.62, (m.r - 0.62) * ${DEEP});
    float e = m.g * smoothstep(0.2, 0.5, uv.y), a = -0.3 * uFlap * e, c = cos(a), s = sin(a);           // the ear swings from its root
    vec2 root = vec2(${PX(0.345).toFixed(3)}, ${PY(0.22).toFixed(3)}), q = p.xy - root; p.xy = root + vec2(q.x * c - q.y * s, q.x * s + q.y * c); p.z += 0.12 * abs(uFlap) * e;
    float line = 0.5 + 0.2 * smoothstep(0.2, 0.42, uv.x), h = max(m.g, 1.0 - smoothstep(line - 0.1, line + 0.05, uv.y));
    p = mix(p, (uHead * vec4(p, 1.0)).xyz, h);                                                         // the head turns, the scarf stays
    float t = m.b * smoothstep(0.66, 1.0, uv.y); p.x += uSway * t; p.z += 0.3 * abs(uSway) * t;
    p.y += uRise; vUp = dot(p, vec3(0.0, uCut.xy)) - uCut.z;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(shaken(p), 1.0);
  }`;
/* Any moment of a bark from the two pictures: round the corner of his mouth, the jaw is turned to where it should be in
   each of them, and one gives way to the other. Angles are in degrees, clockwise from straight right. */
const DOG_F = `
  uniform sampler2D uOpen, uShut; uniform float uJaw, uHot, uPass; uniform vec4 uLens; varying vec2 vUv; varying float vUp;
  float span(float x, float a, float b, float c, float d){ return c + (x - a) / (b - a) * (d - c); }
  void main(){
    if (vUp < 0.0) discard;
    const vec2 hinge = vec2(0.5, 0.455); vec2 d = vUv - hinge, a = vUv, b = vUv; float r = length(d), f = degrees(atan(d.y, d.x)), k = smoothstep(0.3, 0.7, uJaw);
    float low = mix(-5.0, 16.0, uJaw), chin = mix(26.0, 45.0, uJaw);
    if (f > -10.0 && f < 105.0) {
      vec2 g;
      if (f < low) { g = vec2(span(f, -10.0, low, -10.0, 16.0), span(f, -10.0, low, -10.0, -5.0)); k = smoothstep(0.0, 0.12, uJaw); }
      else if (f < chin) g = vec2(span(f, low, chin, 16.0, 45.0), span(f, low, chin, -5.0, 26.0));
      else g = vec2(span(f, chin, 105.0, 45.0, 105.0), span(f, chin, 105.0, 26.0, 105.0));
      g = radians(g); a = hinge + r * vec2(cos(g.x), sin(g.x)); b = hinge + r * vec2(cos(g.y), sin(g.y));
    }
    vec4 A = texture2D(uOpen, a), B = texture2D(uShut, b), c = mix(B, A, k); c.rgb = mix(B.rgb * B.a, A.rgb * A.a, k) / max(c.a, 0.01);
    if (uPass < 0.5 ? c.a < 0.6 : (c.a >= 0.6 || c.a < 0.02)) discard;                 // solid first, then the wisps of fur over what is behind
    float ring = (length((vUv - uLens.xy - vec2(0.004, 0.01)) / uLens.zw) - 1.0) * 9.0;
    c.rgb *= 1.0 - 0.3 * exp(-ring * ring);                                            // the glasses' shadow on his fur
    c.rgb *= mix(0.45, 1.0, smoothstep(0.0, 0.2, vUp));                                // and his own, down in the book
    c.rgb = c.rgb * (1.0 + 0.12 * uHot) + vec3(0.9, 0.55, 0.2) * uHot * 0.1 * smoothstep(0.5, 0.8, vUv.x);
    gl_FragColor = vec4(c.rgb, uPass < 0.5 ? 1.0 : c.a / 0.6);
  }`;
const PICTURES = {}; let coming;
/* The dog's pictures. createSplash and createHero need them, so wait for this first. */
export const ready = () => coming || (coming = Promise.all(['dog-open.webp', 'dog-closed.webp', 'dog-shape.png'].map(async n => { const i = new Image(); i.src = new URL(n, import.meta.url); await i.decode(); PICTURES[n] = i; })));

export function createStage(canvas, { background = false } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.autoClear = false; renderer.setClearColor(0, 0);
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 1, 0.1, 60), mark = new THREE.Group();
  camera.position.z = CAM; scene.add(mark);
  const trash = [], keep = x => { trash.push(x); return x; };
  const uT = { value: 0 }, uVib = { value: 0 }, uFold = { value: 0 }, uHot = { value: 0 }, none2 = { value: 0 }, px = { value: 1 };
  const add = (geo, mat, order, to = mark) => { const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; m.renderOrder = order; to.add(m); return m; };
  const shader = o => keep(new THREE.ShaderMaterial({ transparent: true, depthWrite: false, ...o }));

  const picture = n => { const t = keep(new THREE.Texture(PICTURES[n])); t.flipY = false; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.anisotropy = 4; t.needsUpdate = true; return t; };
  const MOUTH = new THREE.Vector3(PX(0.62), PY(0.48), 0), cut = new THREE.Vector3(Math.cos(TILT), Math.sin(TILT), 0); cut.z = (BOOK.y + 0.09) * cut.x;

  /* ── the dog ── */
  const dog = { uT, uVib, uHot, uShape: { value: picture('dog-shape.png') }, uOpen: { value: picture('dog-open.webp') }, uShut: { value: picture('dog-closed.webp') }, uHead: { value: new THREE.Matrix4() }, uFlap: { value: 0 }, uSway: { value: 0 }, uRise: { value: 0 }, uJaw: { value: 0 }, uCut: { value: cut }, uLens: { value: new THREE.Vector4(0.592, 0.303, 0.05, 0.056) } };
  dog.uShape.value.generateMipmaps = false; dog.uShape.value.minFilter = THREE.LinearFilter;
  const skin = keep(new THREE.PlaneGeometry(1, 1, 150, 150)); { const uv = skin.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i)); }
  const fur = [0, 1].map(k => add(skin, shader({ uniforms: { ...dog, uPass: { value: k } }, vertexShader: DOG_V, fragmentShader: DOG_F, side: THREE.DoubleSide, transparent: !!k, depthWrite: !k }), k ? 0.5 : 0));

  /* ── his glasses: wire, glass and one arm, resting on his nose and moving with his head ── */
  const glasses = new THREE.Group(), frame = new THREE.Group(), neck = new THREE.Vector3(PX(0.4), PY(0.68), -0.05); glasses.matrixAutoUpdate = false; mark.add(glasses); glasses.add(frame);
  const LENS = 0.092, APART = 0.118;
  frame.position.set(PX(0.667), PY(0.279), 0.222); frame.rotation.set(-0.12, 0.62, 0.1, 'YXZ');
  const wire = shader({
    transparent: false, depthWrite: true, uniforms: { uCut: dog.uCut, uRise: dog.uRise },
    vertexShader: 'varying vec3 vN; varying float vUp; uniform vec3 uCut; void main(){ vN = normalMatrix * normal; vec4 p = modelMatrix * vec4(position, 1.0); vUp = dot(p.xyz, vec3(0.0, uCut.xy)) - uCut.z; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec3 vN; varying float vUp; void main(){ if (vUp < 0.0) discard; vec3 n = normalize(vN); float up = n.y * 0.5 + 0.5;
      float a = pow(max(0.0, dot(n, normalize(vec3(-0.5, 0.7, 0.75)))), 18.0), b = pow(max(0.0, dot(n, normalize(vec3(0.75, 0.15, 0.5)))), 12.0);
      gl_FragColor = vec4(vec3(0.045, 0.045, 0.05) + vec3(0.1, 0.095, 0.09) * up * up + vec3(1.0, 0.93, 0.82) * a * 0.75 + vec3(0.25, 0.5, 0.52) * b * 0.5, 1.0); }`,
  });
  const glass = shader({
    side: THREE.DoubleSide, uniforms: { uCut: dog.uCut },
    vertexShader: 'varying vec2 vP; varying vec3 vN; varying float vUp; uniform vec3 uCut; void main(){ vP = uv * 2.0 - 1.0; vN = normalMatrix * normal; vec4 p = modelMatrix * vec4(position, 1.0); vUp = dot(p.xyz, vec3(0.0, uCut.xy)) - uCut.z; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec2 vP; varying vec3 vN; varying float vUp; void main(){ if (vUp < 0.0) discard; vec3 n = normalize(vN); float s = vP.x * 0.8 + vP.y * 0.6 + n.x * 1.6 - 0.75;
      float streak = smoothstep(-0.14, -0.06, s) * (1.0 - smoothstep(0.1, 0.16, s)) + 0.6 * smoothstep(0.24, 0.27, s) * (1.0 - smoothstep(0.31, 0.35, s)), edge = smoothstep(0.7, 1.0, length(vP));
      gl_FragColor = vec4(vec3(0.93, 0.98, 1.0), 0.05 + 0.17 * streak * (0.5 + 0.5 * vP.y) + 0.12 * edge); }`,
  });
  const tube = (pts, r, to, n = 40) => add(keep(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), n, r, 10)), wire, 0, to);
  for (const s of [-1, 1]) {
    const at = new THREE.Vector3(s * APART, -0.02, -0.012); add(keep(new THREE.TorusGeometry(LENS, 0.0075, 12, 64).translate(at.x, at.y, at.z)), wire, 0, frame);
    add(keep(new THREE.CircleGeometry(LENS, 40).translate(at.x, at.y, at.z)), glass, 0.7, frame);
  }
  tube([[-0.03, 0.006, -0.01], [-0.017, 0.027, 0.012], [0, 0.033, 0.018], [0.017, 0.027, 0.012], [0.03, 0.006, -0.01]].map(p => new THREE.Vector3(...p)), 0.0075, frame);
  frame.updateMatrix(); const pin = new THREE.Vector3(-APART - LENS, 0.005, -0.012).applyMatrix4(frame.matrix);
  tube([pin, new THREE.Vector3(pin.x - 0.03, pin.y + 0.006, pin.z - 0.004), new THREE.Vector3(PX(0.45), PY(0.317), PZ(0.76) + 0.06), new THREE.Vector3(PX(0.355), PY(0.335), PZ(0.7))], 0.0075, glasses);
  add(keep(new THREE.SphereGeometry(0.0125, 12, 10).translate(pin.x, pin.y, pin.z)), wire, 0, glasses);

  /* ── the book ── */
  const book = new THREE.Group(); book.position.copy(BOOK); book.rotation.x = TILT; mark.add(book);
  const LIGHT = 'vec3 lit(vec3 c, vec3 n){ float key = max(0.0, dot(n, normalize(vec3(-0.45, 0.8, 0.65)))), rim = pow(1.0 - abs(n.z), 3.0); return c * (0.4 + 0.68 * key) + vec3(0.1, 0.3, 0.32) * rim * 0.16; }';
  const bound = (frag, side, more) => shader({
    transparent: false, depthWrite: true, side: THREE.DoubleSide, uniforms: { uT, uVib, uFold, uHot, uDog: none2, uSide: { value: side }, ...more },
    vertexShader: RAIL + 'uniform float uSide; varying vec2 vUv; varying vec3 vN, vP; void main(){ vUv = uv; vP = position; vN = normalMatrix * folded(normal, uSide); gl_Position = projectionMatrix * modelViewMatrix * vec4(shaken(folded(position, uSide)), 1.0); }',
    fragmentShader: LIGHT + 'varying vec2 vUv; varying vec3 vN, vP; uniform float uT, uVib, uHot, uDog; ' + frag,
  });
  const grid = (nx, ny, at) => { const g = keep(new THREE.PlaneGeometry(1, 1, nx, ny)), p = g.attributes.position, uv = g.attributes.uv; for (let i = 0; i < p.count; i++) p.setXYZ(i, ...at(uv.getX(i), uv.getY(i), uv, i)); g.computeVertexNormals(); return g; };
  for (const side of [-1, 1]) {
    const out = u => Math.pow(u, 1.5);                                                    // more of the surface where the page curls
    add(grid(30, 1, (u, v, uv, i) => { const w = out(u); uv.setX(i, side > 0 ? w : 1 - w); return [side * w * WIDE, rise(w), LONG - 2 * LONG * v]; }), bound(TEXT + `void main(){ vec3 n = normalize(vN); if (n.y < 0.0) n = -n;
        float u = ${side > 0 ? 'vUv.x' : '1.0 - vUv.x'}, ink = print(vUv, ${side + 3}.0, uVib * 30.0, uT); vec2 d = (vP.xz - vec2(-0.2, 0.0)) / vec2(0.72, 0.34);
        vec3 c = mix(vec3(0.975, 0.94, 0.865), vec3(0.27, 0.24, 0.21), ink * 0.62) * mix(0.5, 1.0, smoothstep(0.0, 0.13, u)) * (1.0 - 0.5 * uDog * exp(-dot(d, d) * 1.1));
        gl_FragColor = vec4(lit(c * 1.06, n) + vec3(1.0, 0.7, 0.3) * uHot * 0.07, 1.0); }`, side), 0, book);
    const EDGE = 'void main(){ vec3 n = normalize(vN); if (n.z < 0.0) n = -n; float s = 0.5 + 0.5 * sin(vUv.y * 75.0 + sin(vUv.x * 9.0) * 0.8); gl_FragColor = vec4(lit(vec3(0.9, 0.84, 0.73) * (0.72 + 0.28 * s), normalize(n + vec3(0.0, 0.7, 0.2))), 1.0); }';
    add(grid(30, 1, (u, v) => { const w = out(u); return [side * w * WIDE, rise(w) * v, LONG]; }), bound(EDGE, side), 0, book);
    add(grid(1, 1, (u, v) => [side * WIDE, rise(1) * v, LONG - 2 * LONG * u]), bound(EDGE, side), 0, book);
    const b = keep(new THREE.BoxGeometry(WIDE + 0.05, 0.036, 2 * LONG + 0.08, 1, 1, 1).translate(side * (WIDE + 0.05) / 2, -0.018, 0));
    add(b, bound('float h(vec2 p){ return fract(sin(dot(p, vec2(12.9, 78.2))) * 43758.5); } void main(){ vec3 n = normalize(vN); gl_FragColor = vec4(lit(vec3(0.13, 0.42, 0.46) * (0.9 + 0.2 * h(floor(vP.xz * 90.0 + vP.y * 90.0))), n) * 1.1, 1.0); }', side), 0, book);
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
          gl_Position = projectionMatrix * modelViewMatrix * vec4(vec3(r * (uR + uAmp * w * c), 0.02) + o * uW * mix(0.15, 1.0, pow(max(c, 0.0), 0.35)), 1.0); }`,
    }), 1, beam) };
  });

  /* ── the pages that lift off the right-hand side ── */
  const loose = keep(new THREE.PlaneGeometry(1, 1, 24, 12)), FROM = [BOOK.x + 0.5 * WIDE, BOOK.y + 0.14], LIPS = [PX(0.8), PY(0.47)];
  const sheets = Array.from({ length: SHEETS }, (_, k) => {
    const u = { uT, uP: { value: 0 } };
    return { u, mesh: add(loose, shader({
      uniforms: u, side: THREE.DoubleSide,
      vertexShader: `uniform float uP, uT; varying vec2 vUv; varying vec3 vN; void main(){ vUv = uv;
          float g = smoothstep(0.0, 0.5, uP), lie = mix(${(TILT - 1.5708).toFixed(3)}, -0.1, g), a = (${AIM.toFixed(3)} + ${(k % 2 ? 0.16 : -0.1).toFixed(2)}) * g, turn = ${(k % 2 ? 0.5 : -0.35).toFixed(2)} * g * (1.0 - 0.6 * uP);
          vec3 p = vec3(position.x * ${(WIDE * 0.9).toFixed(3)}, position.y * ${(LONG * 1.9).toFixed(3)}, 0.0) * mix(1.0, 0.8, g);
          float bend = p.x * 5.0 - uP * 11.0; p.z += (0.1 * sin(bend) + 0.09 * p.x * p.x * 4.0) * smoothstep(0.02, 0.4, uP);          // the paper ripples as it goes
          vec3 n = normalize(vec3(-0.5 * cos(bend) * smoothstep(0.02, 0.4, uP), 0.0, 1.0));
          float c = cos(lie), s = sin(lie); p.yz = vec2(p.y * c - p.z * s, p.y * s + p.z * c); n.yz = vec2(n.y * c - n.z * s, n.y * s + n.z * c);
          c = cos(turn); s = sin(turn); p.xz = vec2(p.x * c + p.z * s, -p.x * s + p.z * c); n.xz = vec2(n.x * c + n.z * s, -n.x * s + n.z * c);
          c = cos(a); s = sin(a); p.xy = vec2(p.x * c - p.y * s, p.x * s + p.y * c); vN = normalMatrix * n;
          vec2 from = vec2(${FROM.map(x => x.toFixed(3))}), lips = vec2(${LIPS.map(x => x.toFixed(3))}) + vec2(0.3, 0.05), far = lips + 1.7 * vec2(${Math.cos(AIM).toFixed(3)}, ${Math.sin(AIM).toFixed(3)});
          vec2 at = mix(mix(from, from + vec2(0.45, 0.35), uP), mix(lips, far, uP), smoothstep(0.05, 0.75, uP));
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p + vec3(at, 0.06 + 0.4 * sin(uP * 3.1416)), 1.0); }`,
      fragmentShader: TEXT + `varying vec2 vUv; varying vec3 vN; uniform float uP, uT; void main(){
          float ink = print(vUv, ${k + 5}.0, smoothstep(0.2, 0.65, uP) * 1.6, uT), key = abs(dot(normalize(vN), normalize(vec3(-0.45, 0.8, 0.65))));
          float in_ = smoothstep(0.0, 0.06, uP), paper = in_ * 0.97 * (1.0 - smoothstep(0.24, 0.6, uP)), lines = in_ * (1.0 - smoothstep(0.66, 1.0, uP)), gold = smoothstep(0.2, 0.5, uP);
          float a = max(paper, ink * lines * mix(0.6, 1.0, gold)); vec3 sheet = vec3(0.985, 0.95, 0.88) * (0.62 + 0.45 * key);
          gl_FragColor = vec4(mix(sheet, mix(vec3(0.3, 0.27, 0.24), vec3(0.97, 0.74, 0.3), gold), ink * mix(0.62, 1.0, gold)), a); }`,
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
    camera.setViewOffset(W, H, W / 2 - x, H / 2 - y + LIFT * size / 2, W, H);               // the vanishing point sits on the mark
    px.value = size / 2 * renderer.getPixelRatio();
  }
  function resize() {
    W = canvas.clientWidth || innerWidth; H = canvas.clientHeight || innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr); renderer.setSize(W, H, false); bgU.size.value.set(W, H); bgU.dpr.value = dpr;
  }
  const turn = new THREE.Matrix4(), angle = new THREE.Euler(), back0 = new THREE.Matrix4().makeTranslation(-neck.x, -neck.y, -neck.z);
  /* jaw: 0 shut, 1 wide open, more for a big one. kick: the head thrown back. nod, look, tip: down, sideways, over. */
  function draw(f) {
    const jaw = f.jaw, kick = f.kick || 0, flap = f.flap || 0;
    uT.value = f.t; uVib.value = f.vib || 0; uHot.value = f.hot || 0; flow.value = f.flow || 0; glowU.voice.value = f.voice || 0; glowU.halo.value = f.halo;
    book.visible = f.book > 0.01; uFold.value = 1 - f.open; book.scale.setScalar(Math.max(0.01, f.book));
    none2.value = smooth(0.3, 1, f.pop); dog.uJaw.value = jaw; dog.uFlap.value = flap; dog.uSway.value = (f.sway || 0) + 0.05 * flap; dog.uRise.value = -1.35 * (1 - f.pop);
    fur.forEach(m => { m.visible = f.pop > 0.01; }); glasses.visible = f.pop > 0.01;
    turn.makeRotationFromEuler(angle.set(f.nod || 0, f.look || 0, 0.1 * kick + (f.tip || 0), 'YXZ')); dog.uHead.value.makeTranslation(neck.x - 0.02 * kick, neck.y, neck.z).multiply(turn).multiply(back0);
    glasses.matrix.makeTranslation(0, dog.uRise.value, 0).multiply(dog.uHead.value); glasses.matrixWorldNeedsUpdate = true;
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
    view, resize, draw, bgU, renderer, MOUTH: { x: MOUTH.x, y: MOUTH.y + LIFT },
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
    const jaw = Math.min(1.2, (t > LAST ? held * (1 - 0.8 * breath) : barking(t, BARKS)) + 0.3 * big), glance = smooth(1.12, 1.25, t) * (1 - smooth(1.4, 1.55, t));
    const square = 1 - smooth(3.9, 5.1, t);                                  // seen at an angle, then squares up into the icon
    stage.draw({
      t, waves, jaw, voice: Math.min(1, voice) * 0.8 + breath * 0.5, vib: 0.006 * voice + 0.006 * breath, hot: 0.5 * Math.min(1, voice) + big,
      kick: (t > LAST ? Math.exp(-3 * (t - LAST)) * held : barking(t, BARKS)) - 0.9 * breath + 1.5 * big, flap: flapping(t, all) + 0.9 * Math.exp(-5 * Math.max(0, t - 1.1)) * smooth(1, 1.1, t) * Math.cos(12 * (t - 1.1)),
      book: spring(t - 0.1, 7, 9), open: smooth(0.3, 0.95, t), pop: spring(t - 0.8, 6, 7.5), sway: 0.02 * Math.sin(t * 4) * square,
nod: 0.16 * glance, tip: -0.14 * glance, look: -0.1 * glance,                // a glance at the book first
      halo: smooth(0.2, 1.2, t) * (1 - smooth(0, 0.5, after)), flow: smooth(1.6, 1.9, t) * (1 - smooth(4, 4.8, t)),
      sheets: Array.from({ length: SHEETS }, (_, k) => clamp((t - 1.5 - k * 0.42) / 1.5)),
      rx: 0.06 * square, ry: square * (-0.2 + 0.26 * Math.sin(t * 0.9)), scale: 1 + 0.02 * voice - 0.05 * breath + 0.05 * big,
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
    const speaking = smooth(1.4, 1.7, said) * (1 - smooth(3.6, 4.6, said)), pant = smooth(4.2, 4.6, said) * (1 - smooth(7, 7.5, said)) * (0.9 + 0.1 * Math.sin(t * 11));      // he pants a little, then shuts it
    stage.draw({
      t, waves, jaw: Math.max(lerp(1, pant, smooth(0.5, 1, t)), 1.1 * bark), kick: 0.8 * bark, flap: flapping(t, times), voice: 0.3 * speaking + 0.45 * voice, vib: 0.004 * voice, hot: 0.3 * voice, halo: ease, flow: speaking * 0.8,
      book: 1, open: 1, pop: 1 + 0.006 * Math.sin(t * 2.4) * ease, nod: 0.03 * Math.sin(t * 1.1) * ease + lean.y * 0.8, look: 0.05 * Math.sin(t * 0.7) * ease + lean.x * 0.7, tip: 0.02 * Math.sin(t * 0.9) * ease, sway: 0.016 * Math.sin(t * 1.7) * ease,
      sheets: Array.from({ length: SHEETS }, (_, k) => k < 4 ? clamp((said - 1.45 - k * 0.5) / 1.7) : 0),
      rx: ease * (-0.06 + 0.03 * Math.sin(t * 0.6)) + lean.y, ry: ease * 0.16 * Math.sin(t * 0.42) + lean.x, scale: 1 + 0.012 * voice,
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
