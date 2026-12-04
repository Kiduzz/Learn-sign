// Signing avatar: a simple upper-body figure with two articulated hands,
// arms solved with two-bone IK, and a timeline player that interpolates
// keyframes (hand position, orientation and handshape).

import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import { Hand, getShape, blendShapes, orientation, PALM_CENTER } from './hand.js';
import { REST_R, REST_L, mirrorPose } from './poses.js';

// Fur colours the student can pick (the face mask, muzzle and clothes stay the same)
export const SKIN_TONES = {
  golden: 0xa8672a,
  brown: 0x7a4a26,
  dark: 0x4c3019,
  light: 0xc4904a,
};
const DEFAULT_FUR = 'golden';
const fur = (name) => SKIN_TONES[name] || SKIN_TONES[DEFAULT_FUR];

/** Soft streaky bump texture so surfaces read as short fur. */
let furTexture = null;
function getFurTexture() {
  if (furTexture) return furTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#808080';
  g.fillRect(0, 0, 256, 256);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 2600; i++) {
    const x = rnd() * 256;
    const y = rnd() * 256;
    const l = 4 + rnd() * 7;
    const a = Math.PI / 2 + (rnd() - 0.5) * 0.6;
    const v = Math.round(90 + rnd() * 90);
    g.strokeStyle = `rgba(${v},${v},${v},0.55)`;
    g.lineWidth = 0.8 + rnd() * 0.8;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l);
    g.stroke();
  }
  furTexture = new THREE.CanvasTexture(c);
  furTexture.wrapS = furTexture.wrapT = THREE.RepeatWrapping;
  furTexture.repeat.set(3, 3);
  return furTexture;
}


const SHOULDER_Y = 1.43;
const SHOULDER_X = 0.185;
const UPPER = 0.29;
const FORE = 0.265;

// --------------------------------------------------------------------------
// Timeline helpers
// --------------------------------------------------------------------------
const smooth = (u) => u * u * (3 - 2 * u);

function resolveHand(h) {
  return {
    shape: getShape(h.s),
    pos: new THREE.Vector3(...h.p),
    quat: orientation(h.d, h.n),
    vel: new THREE.Vector3(), // tangent (m/s) at this key, filled in below
  };
}

/**
 * Velocity at each key so the hand flows through keys instead of stopping at
 * every one (time-aware Catmull-Rom). The hand stops where it holds still or
 * turns back (taps), so it never overshoots into the body.
 */
function computeTangents(keys, side) {
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i][side];
    k.vel.set(0, 0, 0);
    const a = keys[i - 1];
    const b = keys[i + 1];
    if (!a || !b) continue;
    const d1 = k.pos.clone().sub(a[side].pos);
    const d2 = b[side].pos.clone().sub(k.pos);
    const l1 = d1.length();
    const l2 = d2.length();
    if (l1 < 1e-4 || l2 < 1e-4 || d1.dot(d2) <= 0) continue;
    const dt1 = Math.max(keys[i].t - a.t, 1e-3);
    const dt2 = Math.max(b.t - keys[i].t, 1e-3);
    k.vel.copy(b[side].pos).sub(a[side].pos).divideScalar(dt1 + dt2);
    const maxV = 2.5 * Math.min(l1 / dt1, l2 / dt2);
    if (k.vel.length() > maxV) k.vel.setLength(maxV);
  }
}

/**
 * Turn a sign definition into a playable timeline:
 *  rest -> keys -> hold -> rest. Each key has resolved R and L hand poses.
 */
export function buildTimeline(keys, { lead = 0.55, tail = 0.6, hold = 0.35 } = {}) {
  const out = [];
  let lastR = REST_R;
  let lastL = REST_L;
  out.push({ t: 0, R: resolveHand(REST_R), L: resolveHand(REST_L) });
  for (const k of keys) {
    let R = k.R === undefined ? lastR : k.R === 'rest' ? REST_R : k.R;
    let L = k.L === undefined ? lastL : k.L === 'rest' ? REST_L : k.L === 'mirror' ? mirrorPose(R) : k.L;
    lastR = R;
    lastL = L;
    out.push({ t: lead + k.t, R: resolveHand(R), L: resolveHand(L), label: k.label, brows: k.brows });
  }
  const end = out[out.length - 1].t;
  const last = out[out.length - 1];
  out.push({ t: end + hold, R: { ...last.R, vel: new THREE.Vector3() }, L: { ...last.L, vel: new THREE.Vector3() }, brows: last.brows });
  out.push({ t: end + hold + tail, R: resolveHand(REST_R), L: resolveHand(REST_L) });
  computeTangents(out, 'R');
  computeTangents(out, 'L');
  return { keys: out, duration: end + hold + tail, signStart: lead, signEnd: end };
}

const _d = new THREE.Vector3();
function sampleHand(a, b, u, span, out) {
  // cubic Hermite position
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  out.pos.set(0, 0, 0)
    .addScaledVector(a.pos, h00).addScaledVector(a.vel, h10 * span)
    .addScaledVector(b.pos, h01).addScaledVector(b.vel, h11 * span);
  // rotation and handshape follow the same timing as the position
  _d.subVectors(b.pos, a.pos);
  const dd = _d.lengthSq();
  let e;
  if (dd < 1e-8) e = smooth(u);
  else {
    const s0 = Math.min(3, Math.max(0, (a.vel.dot(_d) * span) / dd));
    const s1 = Math.min(3, Math.max(0, (b.vel.dot(_d) * span) / dd));
    e = h10 * s0 + h01 + h11 * s1;
  }
  e = Math.min(1, Math.max(0, e));
  out.quat.slerpQuaternions(a.quat, b.quat, e);
  out.shape = blendShapes(a.shape, b.shape, e);
  return out;
}

/** Pose of both hands at time t. */
export function sampleTimeline(tl, t, out) {
  const ks = tl.keys;
  let i = 0;
  while (i < ks.length - 2 && ks[i + 1].t <= t) i++;
  const a = ks[i];
  const b = ks[Math.min(i + 1, ks.length - 1)];
  const span = b.t - a.t;
  const u = span > 0 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 1;
  out = out || { R: { pos: new THREE.Vector3(), quat: new THREE.Quaternion() }, L: { pos: new THREE.Vector3(), quat: new THREE.Quaternion() } };
  sampleHand(a.R, b.R, u, span, out.R);
  sampleHand(a.L, b.L, u, span, out.L);
  // label of the most recent labelled key
  let label;
  for (let j = i + (u >= 0.5 ? 1 : 0); j >= 0; j--) if (ks[j] && ks[j].label !== undefined) { label = ks[j].label; break; }
  out.label = label;
  // eyebrows ease between keys too
  out.brows = (a.brows || 0) + ((b.brows || 0) - (a.brows || 0)) * smooth(u);
  return out;
}

// --------------------------------------------------------------------------
// Avatar
// --------------------------------------------------------------------------
export class Avatar {
  constructor(container, { skin = DEFAULT_FUR } = {}) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xeee7da);
    this.root = new THREE.Group();
    this.scene.add(this.root);

    // soft studio lighting: sky/ground fill, a warm key that casts soft shadows, a cool rim
    this.scene.add(new THREE.HemisphereLight(0xf4f7ff, 0x5a6578, 2.1));
    const key = new THREE.DirectionalLight(0xfff3e6, 2.6);
    key.position.set(-1.0, 2.4, 2.6);
    key.target.position.set(0, 1.35, 0);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    Object.assign(key.shadow.camera, { left: -0.5, right: 0.5, top: 0.5, bottom: -0.5, near: 1, far: 6 });
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.015;
    key.shadow.radius = 6;
    this.scene.add(key, key.target);
    const fill = new THREE.DirectionalLight(0xdfe8ff, 0.7);
    fill.position.set(1.6, 1.4, 1.8);
    this.scene.add(fill);
    const rim = new THREE.DirectionalLight(0xc9dcff, 1.1);
    rim.position.set(1.2, 2.0, -1.8);
    this.scene.add(rim);

    this.camera = new THREE.PerspectiveCamera(30, 1, 0.05, 20);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.enablePan = false;
    this.controls.minDistance = 0.6;
    this.controls.maxDistance = 3.5;

    const M = (o) => new THREE.MeshStandardMaterial({ roughness: 0.85, side: THREE.DoubleSide, ...o });
    // golden fur (body, arms and hands share it)
    this.skinMat = new THREE.MeshPhysicalMaterial({
      color: fur(skin), roughness: 0.82, sheen: 0.5, sheenRoughness: 0.5, sheenColor: 0xe0a85a,
      bumpMap: getFurTexture(), bumpScale: 0.35, side: THREE.DoubleSide,
    });
    this.maskMat = M({ color: 0x4b2e1f, roughness: 0.7 });       // dark eye mask
    this.creamMat = M({ color: 0xedd5a6, roughness: 0.75 });     // face and muzzle
    this.vestMat = M({ color: 0x2f4a36, roughness: 0.92 });      // dark green vest
    this.trimMat = M({ color: 0xd9661f, roughness: 0.7 });       // orange trim
    this.wrapMat = M({ color: 0xc9b896, roughness: 0.95 });      // cloth wraps
    this.ropeMat = M({ color: 0xa88a55, roughness: 0.9 });       // rope belt
    this.pantsMat = M({ color: 0x3e2a1d, roughness: 0.95 });     // brown trousers
    this.shirtMat = this.vestMat;
    this.darkMat = M({ color: 0x1a1410, roughness: 0.5 });
    this.whiteMat = M({ color: 0xffffff, roughness: 0.35 });
    this.irisMat = M({ color: 0xc9a227, roughness: 0.35 });
    this.browMat = M({ color: 0xf3e2bd, roughness: 0.8 });

    this._buildBody();
    this.right = new Hand(1, this.skinMat);
    this.left = new Hand(-1, this.skinMat);
    this.root.add(this.right.root, this.left.root);
    this.arms = { R: this._buildArm(-1), L: this._buildArm(1) };
    this.root.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
    });

    this.trail = new THREE.Group();
    this.root.add(this.trail);

    this.timeline = null;
    this.time = 0;
    this.speed = 1;
    this.playing = false;
    this.loop = true;
    this.loopPause = 0.6;
    this.onLabel = null;
    this.onEnd = null;
    this._pose = null;
    this._lastLabel = null;

    this.setView('front');
    this.applyPose(this._restPose());

    this._resize = () => this.resize();
    this._ro = new ResizeObserver(this._resize);
    this._ro.observe(container);
    this.resize();

    this._clock = new THREE.Clock();
    this._loop = () => {
      this._raf = requestAnimationFrame(this._loop);
      const dt = Math.min(this._clock.getDelta(), 0.1);
      this._tick(dt);
      this._idle(this._clock.elapsedTime);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    this._loop();
  }

  _buildBody() {
    const add = (geo, mat, pos, scale, parent = this.root) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(...pos);
      if (scale) m.scale.set(...scale);
      parent.add(m);
      return m;
    };
    const SX = 1.16;
    const SZ = 0.64;
    const profile = [
      [0.0, 0.80], [0.152, 0.80], [0.16, 0.95], [0.163, 1.1], [0.172, 1.24], [0.184, 1.33],
      [0.19, 1.39], [0.178, 1.43], [0.15, 1.465], [0.105, 1.49], [0.062, 1.505], [0.0, 1.51],
    ];
    const radiusAt = (y) => {
      for (let i = 1; i < profile.length; i++) {
        const [r1, y1] = profile[i];
        const [r0, y0] = profile[i - 1];
        if (y <= y1) return r0 + ((r1 - r0) * (y - y0)) / (y1 - y0 || 1);
      }
      return 0;
    };
    // a point on the front of the torso surface
    const front = (x, y, out = 0.006) => {
      const r = radiusAt(y);
      const k = Math.max(0, 1 - (x / (r * SX)) ** 2);
      return new THREE.Vector3(x, y, r * SZ * Math.sqrt(k) + out);
    };

    // torso: green wrap vest over a furry chest
    const lathe = (prof, mat, seg = 64) => add(new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(r, y)), seg), mat, [0, 0, 0], [SX, 1, SZ]);
    this.torso = lathe(profile, this.vestMat);
    // fur showing in the V of the collar
    const chest = add(new THREE.SphereGeometry(0.075, 32, 24), this.skinMat, [0, 1.385, 0.07], [1.0, 1.55, 0.52]);
    chest.rotation.x = -0.12;
    // orange wrap collar: one lapel crosses over the chest to the belt, the other tucks under it
    const tube = (pts, r) => add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 48, r, 10, false), this.trimMat, [0, 0, 0]);
    tube([front(0.062, 1.492, 0.004), front(0.05, 1.43, 0.012), front(0.012, 1.345, 0.014), front(-0.045, 1.22, 0.008), front(-0.08, 1.095, 0.004)], 0.014);
    tube([front(-0.062, 1.492, 0.004), front(-0.05, 1.43, 0.008), front(-0.018, 1.37, 0.006), front(0.002, 1.335, 0.002)], 0.013);
    // armhole trim
    for (const sx of [-1, 1]) {
      const ring = add(new THREE.TorusGeometry(0.06, 0.009, 10, 40), this.trimMat, [sx * 0.168, 1.405, 0]);
      ring.rotation.set(0, Math.PI / 2, 0.15 * sx);
      ring.scale.set(1, 1.25, 0.95);
    }
    // vest hem trim and rope belt
    const hem = add(new THREE.TorusGeometry(0.16, 0.009, 10, 72), this.trimMat, [0, 0.97, 0], [SX * 1.02, SZ * 1.02 / 1, 1]);
    hem.rotation.x = Math.PI / 2;
    hem.scale.set(SX * 1.03, SZ * 1.08, 1);
    // a wide sash with a twisted rope on top
    const sash = add(new THREE.CylinderGeometry(1, 1, 0.042, 72, 1, true), this.ropeMat, [0, 1.055, 0], [radiusAt(1.055) * SX * 1.05, 1, radiusAt(1.055) * SZ * 1.1]);
    sash.material.side = THREE.DoubleSide;
    const rope = add(new THREE.TorusGeometry(radiusAt(1.078), 0.008, 10, 72), this.ropeMat, [0, 1.078, 0]);
    rope.rotation.x = Math.PI / 2;
    rope.scale.set(SX * 1.07, SZ * 1.14, 1);
    const knot = front(0.03, 1.058, 0.016);
    add(new THREE.SphereGeometry(0.022, 20, 16), this.ropeMat, [knot.x, knot.y, knot.z], [1.2, 1, 0.8]);
    for (const dx of [-0.012, 0.014]) {
      const cord = add(new THREE.CylinderGeometry(0.006, 0.006, 0.12, 10), this.ropeMat, [knot.x + dx, knot.y - 0.07, knot.z + 0.004]);
      cord.rotation.z = dx * 3;
      add(new THREE.SphereGeometry(0.012, 14, 10), this.ropeMat, [knot.x + dx * 1.4, knot.y - 0.135, knot.z + 0.004], [1, 1.4, 1]);
    }
    // trousers below the vest
    lathe([[0.0, 0.6], [0.17, 0.6], [0.168, 0.8], [0.162, 0.95], [0.0, 0.95]], this.pantsMat);
    // tail: curls out from the lower back and up beside the body
    const tailPts = [[0, 0.98, -0.095], [0.05, 0.9, -0.17], [0.17, 0.82, -0.22], [0.3, 0.84, -0.2], [0.37, 0.95, -0.14], [0.38, 1.07, -0.08], [0.34, 1.15, -0.05]]
      .map((p) => new THREE.Vector3(...p));
    this.tail = add(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(tailPts), 80, 0.022, 14, false), this.skinMat, [0, 0, 0]);
    add(new THREE.SphereGeometry(0.022, 16, 12), this.skinMat, tailPts[tailPts.length - 1].toArray());

    this.shoulders = [-1, 1].map((sx) => add(new THREE.SphereGeometry(0.058, 32, 24), this.skinMat, [sx * SHOULDER_X, SHOULDER_Y, 0], [1, 0.92, 1]));
    this.neck = add(new THREE.CylinderGeometry(0.048, 0.056, 0.12, 32), this.skinMat, [0, 1.52, -0.004]);

    // ---- head ----
    const head = new THREE.Group();
    head.position.set(0, 1.62, 0);
    this.root.add(head);
    this.head = head;
    const H = (geo, mat, pos, scale) => add(geo, mat, pos, scale, head);
    H(new THREE.SphereGeometry(0.1, 48, 36), this.skinMat, [0, 0.004, -0.004], [0.98, 1.02, 0.95]);
    // cream cheeks and muzzle, dark mask around the eyes with a heart-shaped top
    H(new THREE.SphereGeometry(0.07, 40, 28), this.creamMat, [0, -0.03, 0.05], [1.12, 0.82, 0.68]);
    H(new THREE.SphereGeometry(0.066, 40, 28), this.maskMat, [0, 0.014, 0.064], [1.08, 0.6, 0.52]);
    for (const sx of [-1, 1]) H(new THREE.SphereGeometry(0.03, 24, 18), this.maskMat, [sx * 0.022, 0.04, 0.074], [1, 0.8, 0.6]);
    H(new THREE.SphereGeometry(0.044, 32, 24), this.creamMat, [0, -0.042, 0.076], [1.1, 0.78, 0.6]);
    for (const s of [-1, 1]) {
      const eyeW = H(new THREE.SphereGeometry(0.016, 24, 16), this.whiteMat, [s * 0.031, 0.018, 0.093], [1.15, 0.9, 0.55]);
      const iris = H(new THREE.SphereGeometry(0.0095, 20, 14), this.irisMat, [s * 0.031, 0.018, 0.1]);
      const pupil = H(new THREE.SphereGeometry(0.0052, 16, 12), this.darkMat, [s * 0.031, 0.018, 0.105]);
      (this.eyes ||= []).push(eyeW, iris, pupil);
      // light eyebrows so raised / lowered brows show clearly on the dark mask
      const brow = H(new THREE.CapsuleGeometry(0.0042, 0.024, 6, 12), this.browMat, [s * 0.033, 0.042, 0.096]);
      brow.rotation.z = Math.PI / 2 + s * -0.15;
      (this.brows ||= []).push(brow);
      // big round ears
      const ear = H(new THREE.SphereGeometry(0.034, 24, 18), this.skinMat, [s * 0.1, 0.008, -0.006], [0.42, 1, 1]);
      ear.rotation.y = s * 0.35;
      const inner = H(new THREE.SphereGeometry(0.024, 20, 14), this.maskMat, [s * 0.106, 0.008, 0.0], [0.25, 1, 1]);
      inner.rotation.y = s * 0.35;
      // nostrils
      H(new THREE.SphereGeometry(0.0042, 10, 8), this.darkMat, [s * 0.008, -0.022, 0.101]);
    }
    const mouth = H(new THREE.TorusGeometry(0.022, 0.0032, 8, 24, Math.PI), new THREE.MeshStandardMaterial({ color: 0x5a2420, roughness: 0.6 }), [0, -0.044, 0.1]);
    mouth.rotation.z = Math.PI;
    this.browBaseY = 0.042;
  }

  _buildArm(sx) {
    // bare furry arms (sleeveless vest), round elbow, cloth wraps on the forearm
    const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.047, UPPER - 0.02, 10, 28), this.skinMat);
    const elbow = new THREE.Mesh(new THREE.SphereGeometry(0.042, 28, 20), this.skinMat);
    const fore = new THREE.Mesh(new THREE.CylinderGeometry(0.033, 0.042, 1, 28, 1, true), this.skinMat);
    const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.04, 1, 28, 6, false), this.wrapMat);
    const wrist = new THREE.Mesh(new THREE.SphereGeometry(0.03, 20, 14), this.skinMat);
    this.root.add(upper, elbow, fore, cuff, wrist);
    return { upper, elbow, fore, cuff, wrist, shoulder: new THREE.Vector3(sx * SHOULDER_X, SHOULDER_Y, 0), sx, pole: new THREE.Vector3(sx * 0.45, -1, -0.35) };
  }

  _placeLimb(mesh, a, b, stretch = false) {
    mesh.position.lerpVectors(a, b, 0.5);
    const d = new THREE.Vector3().subVectors(b, a);
    if (stretch) mesh.scale.set(1, d.length(), 1);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
  }

  _solveArm(arm, wrist) {
    const S = arm.shoulder;
    const d = new THREE.Vector3().subVectors(wrist, S);
    const len = Math.min(d.length(), UPPER + FORE - 0.002);
    const u = d.clone().normalize();
    // elbows point down, slightly back and out to the side
    const pole = arm.pole.clone();
    const v = pole.sub(u.clone().multiplyScalar(pole.dot(u))).normalize();
    const cosA = (UPPER * UPPER + len * len - FORE * FORE) / (2 * UPPER * len);
    const A = Math.acos(Math.max(-1, Math.min(1, cosA)));
    const elbow = S.clone().add(u.multiplyScalar(Math.cos(A) * UPPER)).add(v.multiplyScalar(Math.sin(A) * UPPER));
    const w = S.clone().add(d.normalize().multiplyScalar(len));
    this._placeLimb(arm.upper, S, elbow);
    arm.elbow.position.copy(elbow);
    this._placeLimb(arm.fore, elbow, w, true);
    // cloth wrap over the lower forearm, stopping just before the wrist
    this._placeLimb(arm.cuff, elbow.clone().lerp(w, 0.55), elbow.clone().lerp(w, 0.93), true);
    arm.wrist.position.copy(w);
  }

  _restPose() {
    return sampleTimeline(buildTimeline([], { lead: 0, tail: 0, hold: 0 }), 0);
  }

  applyPose(pose) {
    this._pose = pose;
    for (const [side, hand] of [['R', this.right], ['L', this.left]]) {
      const p = pose[side];
      hand.setShape(p.shape);
      hand.root.quaternion.copy(p.quat);
      // place by palm centre
      const off = PALM_CENTER.clone().applyQuaternion(p.quat);
      hand.root.position.copy(p.pos).sub(off);
      this._solveArm(this.arms[side], hand.root.position);
    }
    const lift = (pose.brows || 0) * 0.012;
    if (this.brows) for (const b of this.brows) b.position.y = this.browBaseY + lift;
  }

  // ---------------- playback ----------------
  play(timeline, { autoplay = true, showTrail = this.showTrail, trace } = {}) {
    this.timeline = timeline;
    this.time = 0;
    this.playing = autoplay;
    this._lastLabel = null;
    this._trace = trace;
    this.setTrail(showTrail);
    this.applyPose(sampleTimeline(timeline, 0));
  }

  setTrail(on) {
    this.showTrail = !!on;
    this.trail.clear();
    if (!on || !this.timeline) return;
    const tl = this.timeline;
    const colors = { R: 0xff7a1a, L: 0x13a6c9 };
    for (const side of ['R', 'L']) {
      const pts = [];
      const N = Math.max(40, Math.round((tl.signEnd - tl.signStart) * 60));
      let moved = 0;
      let prev = null;
      for (let i = 0; i <= N; i++) {
        const t = tl.signStart + (i / N) * (tl.signEnd - tl.signStart);
        const pose = sampleTimeline(tl, t);
        const p = this._tracePoint(pose[side], side);
        if (prev) moved += p.distanceTo(prev);
        prev = p;
        pts.push(p);
      }
      if (moved < 0.03) continue; // hand barely moves: no trail
      const curve = new THREE.CatmullRomCurve3(pts);
      const mat = new THREE.MeshBasicMaterial({ color: colors[side], transparent: true, opacity: 0.75, depthTest: true });
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, Math.min(400, N * 2), 0.0045, 8, false), mat);
      this.trail.add(tube);
      const end = pts[pts.length - 1];
      let k = pts.length - 2;
      while (k > 0 && pts[k].distanceTo(end) < 0.015) k--;
      const dir = new THREE.Vector3().subVectors(end, pts[k]).normalize();
      const cone = new THREE.Mesh(new THREE.ConeGeometry(0.014, 0.035, 16), mat);
      cone.position.copy(end);
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
      this.trail.add(cone);
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.009, 12, 10), mat);
      dot.position.copy(pts[0]);
      this.trail.add(dot);
    }
  }

  _tracePoint(handPose, side) {
    // point on the hand whose path is drawn: palm centre or a fingertip
    const local = { index: [0.03, 0.18, 0], pinky: [-0.029, 0.16, 0] }[this._trace] || [0, 0.06, 0.02];
    const v = new THREE.Vector3(side === 'L' ? -local[0] : local[0], local[1], local[2]);
    v.sub(PALM_CENTER).applyQuaternion(handPose.quat).add(handPose.pos);
    return v;
  }

  /** Small, always-on movement so the signer feels alive. */
  _idle(t) {
    const breath = Math.sin(t * 1.5);
    this.torso.scale.y = 1 + breath * 0.004;
    for (const sh of this.shoulders) sh.position.y = SHOULDER_Y + breath * 0.0015;
    this.head.rotation.set(Math.sin(t * 0.63) * 0.018, Math.sin(t * 0.41) * 0.035, Math.sin(t * 0.37) * 0.012);
    // blink every few seconds
    this._nextBlink ??= t + 2.5;
    let lid = 1;
    if (t >= this._nextBlink) {
      const p = (t - this._nextBlink) / 0.16;
      if (p >= 1) this._nextBlink = t + 2.6 + Math.random() * 3;
      else lid = Math.abs(p * 2 - 1);
    }
    if (this.eyes) for (const e of this.eyes) { e.userData.sy ??= e.scale.y; e.scale.y = e.userData.sy * Math.max(0.08, lid); }
  }

  setPlaying(p) { this.playing = p; }
  setSpeed(s) { this.speed = s; }

  seek(t) {
    if (!this.timeline) return;
    this.time = Math.max(0, Math.min(t, this.timeline.duration));
    this._applyAt(this.time);
  }

  _applyAt(t) {
    const pose = sampleTimeline(this.timeline, t, this._scratch);
    this._scratch = pose;
    this.applyPose(pose);
    if (pose.label !== this._lastLabel) {
      this._lastLabel = pose.label;
      this.onLabel && this.onLabel(pose.label);
    }
  }

  _tick(dt) {
    if (!this.timeline || !this.playing) return;
    this.time += dt * this.speed;
    const total = this.timeline.duration + (this.loop ? this.loopPause : 0);
    if (this.time >= total) {
      if (this.loop) this.time = 0;
      else {
        this.time = this.timeline.duration;
        this.playing = false;
        this._applyAt(this.time);
        this.onEnd && this.onEnd();
        return;
      }
    }
    this._applyAt(Math.min(this.time, this.timeline.duration));
    this.onTime && this.onTime(this.time, this.timeline.duration);
  }

  // ---------------- view ----------------
  setView(view) {
    this.view = view;
    this.root.scale.x = view === 'mirror' ? -1 : 1;
    this.head.visible = view !== 'signer';
    this.neck.visible = view !== 'signer';
    const views = {
      front: { pos: [0, 1.44, 1.62], target: [0, 1.37, 0.12] },
      mirror: { pos: [0, 1.44, 1.62], target: [0, 1.37, 0.12] },
      side: { pos: [-1.75, 1.45, 0.75], target: [0, 1.36, 0.15] },
      signer: { pos: [0, 1.7, 0.0], target: [0, 1.3, 0.45] },
      hands: { pos: [0, 1.43, 1.2], target: [0, 1.41, 0.2] },
    };
    const v = views[view] || views.front;
    this.camera.position.set(...v.pos);
    this.controls.target.set(...v.target);
    this.camera.fov = view === 'signer' ? 68 : 30;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  setSkin(name) {
    this.skinMat.color.setHex(fur(name));
  }

  resize() {
    const w = this.container.clientWidth || 300;
    const h = this.container.clientHeight || 300;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    this.renderer.dispose();
  }
}

// --------------------------------------------------------------------------
// Small single-hand renderer used for letter cards and the practice target.
// --------------------------------------------------------------------------
export class HandSnapshot {
  constructor(size = 220, skin = DEFAULT_FUR) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setSize(size, size, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.scene = new THREE.Scene();
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x6b7a90, 2.2));
    const dl = new THREE.DirectionalLight(0xffffff, 2.0);
    dl.position.set(1, 2, 3);
    this.scene.add(dl);
    this.mat = new THREE.MeshPhysicalMaterial({ color: fur(skin), roughness: 0.82, sheen: 0.5, sheenRoughness: 0.5, sheenColor: 0xe0a85a });
    this.hand = new Hand(1, this.mat);
    this.scene.add(this.hand.root);
    this.camera = new THREE.PerspectiveCamera(30, 1, 0.01, 10);
  }

  setSkin(name) { this.mat.color.setHex(fur(name)); }

  /** Render a handshape with the given finger direction / palm direction. */
  render(shapeName, dir = [0, 1, 0], palm = [0, 0, 1]) {
    const h = this.hand;
    h.setShape(getShape(shapeName));
    h.root.quaternion.copy(orientation(dir, palm));
    h.root.position.set(0, 0, 0);
    // centre the camera on the hand's bounding box
    h.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(h.root);
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length();
    const camDir = new THREE.Vector3(0.28, 0.12, 1).normalize();
    this.camera.position.copy(c).add(camDir.multiplyScalar(size * 2.1));
    this.camera.lookAt(c);
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }
}
