// video-to-3d — the 3D viewer. An ES module, imported by script.js the first
// time a scene has to be shown; three.js comes from vendor/three (see the
// import map in index.html).
//
// A scene is a coloured point cloud and, in a .glb, the camera of every frame
// it was made from: nodes "frame_000", "frame_001", ... Those cameras, in
// order, are the motion route - the way the camera went while it filmed.

import * as THREE from 'three';
import { OrbitControls } from './vendor/three/OrbitControls.js';
import { GLTFLoader } from './vendor/three/GLTFLoader.js';

const SEL = '_sel';

// linear 16 bit -> sRGB 8 bit, the way a point's colour is kept here
let LUT16 = null;
function lut16() {
  if (LUT16) return LUT16;
  LUT16 = new Uint8Array(65536);
  for (let i = 0; i < 65536; i++) {
    const c = i / 65535;
    LUT16[i] = Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055) * 255);
  }
  return LUT16;
}
const toSrgb8 = (linear) => lut16()[Math.round(Math.min(1, Math.max(0, linear)) * 65535)];

// The points of everything under `root` (point clouds, and the vertices of
// meshes), in root's coordinates, with their colours as sRGB bytes.
function gatherPoints(root, skip) {
  const parts = [];
  root.updateMatrixWorld(true);
  root.traverse((child) => {
    if ((child.isPoints || child.isMesh || child.isLine) && !skip(child) && child.geometry.getAttribute('position')) parts.push(child);
  });
  let total = 0;
  for (const part of parts) total += part.geometry.getAttribute('position').count;
  const position = new Float32Array(total * 3);
  const color = new Uint8Array(total * 3);
  const lut = lut16();
  const v = new THREE.Vector3();
  let base = 0;
  for (const part of parts) {
    const g = part.geometry;
    const pos = g.getAttribute('position');
    const col = g.getAttribute('color');
    const count = pos.count;
    const still = part.matrixWorld.equals(new THREE.Matrix4());
    if (still && pos.array instanceof Float32Array && !pos.isInterleavedBufferAttribute && pos.array.length === count * 3) {
      position.set(pos.array, base * 3);
    } else {
      for (let i = 0; i < count; i++) v.fromBufferAttribute(pos, i).applyMatrix4(part.matrixWorld).toArray(position, (base + i) * 3);
    }
    const material = Array.isArray(part.material) ? part.material[0] : part.material;
    const tint = material && material.color ? material.color : new THREE.Color(1, 1, 1);
    const white = tint.r === 1 && tint.g === 1 && tint.b === 1;
    if (col && white && col.normalized && col.array instanceof Uint16Array && !col.isInterleavedBufferAttribute) {
      // the server's own layout: linear, 16 bit, r g b a
      const a = col.array, step = col.itemSize;
      for (let i = 0, o = base * 3; i < count; i++, o += 3) {
        color[o] = lut[a[i * step]];
        color[o + 1] = lut[a[i * step + 1]];
        color[o + 2] = lut[a[i * step + 2]];
      }
    } else if (col) {
      for (let i = 0, o = base * 3; i < count; i++, o += 3) {
        color[o] = toSrgb8(col.getX(i) * tint.r);
        color[o + 1] = toSrgb8(col.getY(i) * tint.g);
        color[o + 2] = toSrgb8(col.getZ(i) * tint.b);
      }
    } else {
      // no colours of its own: the material's, or a light grey
      const plain = white ? [0.6, 0.62, 0.66] : [tint.r, tint.g, tint.b];
      const r = toSrgb8(plain[0]), gg = toSrgb8(plain[1]), b = toSrgb8(plain[2]);
      for (let i = 0, o = base * 3; i < count; i++, o += 3) {
        color[o] = r;
        color[o + 1] = gg;
        color[o + 2] = b;
      }
    }
    base += count;
  }
  return { position, color };
}

// buffer: the bytes of the file; format: glb | ply.
// -> { position: Float32Array, color: Uint8Array (sRGB, 3 per point),
//      cameras: [{ matrix: number[16] (column-major, camera-to-world), yfov (radians), aspect }] }
export async function parseScene(buffer, format) {
  if (format === 'ply') {
    const { PLYLoader } = await import('./vendor/three/PLYLoader.js');
    const geometry = new PLYLoader().parse(buffer);
    const data = gatherPoints(new THREE.Points(geometry), () => false);
    geometry.dispose();
    return { ...data, cameras: [] };
  }
  const gltf = await new GLTFLoader().parseAsync(buffer, '');
  const root = gltf.scene || gltf.scenes[0];
  root.updateMatrixWorld(true);
  const cameras = [];
  root.traverse((child) => {
    if (child.isCamera) {
      cameras.push({
        name: child.name || '',
        matrix: child.matrixWorld.toArray(),
        yfov: THREE.MathUtils.degToRad(child.isPerspectiveCamera ? child.fov : 50),
        aspect: child.isPerspectiveCamera && child.aspect > 0 ? child.aspect : 16 / 9,
      });
    }
  });
  // the little pyramids the server draws for the cameras are drawn here from the cameras themselves
  const data = gatherPoints(root, (child) => cameras.length > 0 && (child.name === 'cameras' || (child.parent && child.parent.name === 'cameras')));
  root.traverse((child) => {
    if (child.geometry) child.geometry.dispose();
    for (const material of [].concat(child.material || [])) material.dispose();
  });
  return { ...data, cameras };
}

// The cloud's material: round points of a size given in the scene's own
// units, the picture's colours as they are, the selection drawn over them.
function cloudMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uSize: { value: 0.01 }, // the width of a point, in the scene's units
      uScale: { value: 500 }, // pixels per unit at distance 1
      uMinPx: { value: 1.6 },
      uMaxPx: { value: 16 }, // a point is one pixel of a frame: right in front of the lens it is still a dot, not a disc
      uClay: { value: 0 }, // 1 = the shape alone, shaded by distance
      uNear: { value: 0 },
      uFar: { value: 1 },
      uPick: { value: 0 }, // 1 = write where the point is instead of its colour
    },
    vertexShader: `
      attribute vec3 color;
      attribute float ${SEL};
      uniform float uSize, uScale, uMinPx, uMaxPx, uClay, uNear, uFar, uPick;
      varying vec3 vColor;
      varying vec3 vAt;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        float depth = max(-mv.z, 1e-6);
        gl_PointSize = clamp(uSize * uScale / depth, uMinPx, uMaxPx);
        float shade = 1.0 - clamp((depth - uNear) / max(uFar - uNear, 1e-6), 0.0, 1.0);
        vec3 c = mix(color, vec3(0.16 + 0.78 * shade * shade), uClay);
        vColor = mix(c, vec3(1.0, 0.42, 0.08), ${SEL} * 0.72);
        vAt = position;
      }`,
    fragmentShader: `
      uniform float uPick;
      varying vec3 vColor;
      varying vec3 vAt;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        if (dot(d, d) > 0.25) discard;
        gl_FragColor = uPick > 0.5 ? vec4(vAt, 1.0) : vec4(vColor, 1.0);
      }`,
  });
}

const routeColor = (t) => new THREE.Color().setHSL(0.8 * t, 0.95, 0.56);

export class Viewer {
  constructor(container) {
    this.container = container;
    this.model = null; // the group holding the cloud, scaled and centred for the view
    this.cloud = null; // THREE.Points
    this.data = null; // { position, color }: the arrays the cloud draws
    this.cameras = []; // the frames' cameras, in the file's coordinates
    this.route = null; // what draws them
    this.routeOn = true;
    this.clay = false;
    this.sizeFactor = 1;
    this.pointSize = 0.01; // in the scene's own units, set with the points
    this.radius = 1;
    this.dirty = true;
    this.flight = null;
    this.onFlight = () => {};

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer = renderer;
    container.prepend(renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 0.9;
    this.controls.addEventListener('change', () => (this.dirty = true));
    // taking hold of the scene ends a flight along the route
    this.controls.addEventListener('start', () => this.stopRoute());

    this.material = cloudMaterial();

    this.resizer = new ResizeObserver(() => this.resize());
    this.resizer.observe(container);
    this.resize();

    // draws only when something moved: a million points are not redrawn 60 times a second for nothing
    const tick = (now) => {
      this.frame = requestAnimationFrame(tick);
      if (this.flight) this.fly(now);
      else this.controls.update();
      if (this.dirty) {
        this.dirty = false;
        this.syncUniforms();
        renderer.render(this.scene, this.camera);
      }
    };
    this.frame = requestAnimationFrame(tick);
  }

  resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  syncUniforms() {
    const u = this.material.uniforms;
    const scale = this.model ? this.model.scale.x : 1;
    const height = this.renderer.domElement.height || 1;
    u.uScale.value = (height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)))) * scale;
    u.uSize.value = this.pointSize * this.sizeFactor;
    u.uMinPx.value = 1.6 * this.renderer.getPixelRatio() * Math.min(1.6, Math.max(0.7, this.sizeFactor));
    u.uMaxPx.value = 9 * this.renderer.getPixelRatio() * Math.max(1, this.sizeFactor);
    u.uClay.value = this.clay ? 1 : 0;
    const distance = this.camera.position.distanceTo(this.controls.target);
    u.uNear.value = Math.max(0, distance - this.radius * 1.1);
    u.uFar.value = distance + this.radius * 1.1;
  }

  clear() {
    this.stopRoute();
    this.clearRoute();
    if (this.model) {
      this.scene.remove(this.model);
      if (this.cloud) this.cloud.geometry.dispose();
    }
    this.model = null;
    this.cloud = null;
    this.data = null;
    this.cameras = [];
    this.dirty = true;
  }

  // buffer: the bytes of the scene file; format: glb | ply.
  // Returns { points, cameras } as the viewer counted them.
  async show(buffer, format) {
    const parsed = await parseScene(buffer, format);
    if (!parsed.position.length) throw new Error('The file holds no points.');
    this.clear();
    this.cameras = parsed.cameras;

    // Centre it and bring it to a unit-ish size. A few far-off points must not
    // decide either, so the box is the one holding the middle 96% on each axis.
    const p = parsed.position, n = p.length / 3;
    const step = Math.max(1, Math.floor(n / 20000));
    const lo = [0, 0, 0], hi = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      const values = [];
      for (let i = 0; i < n; i += step) values.push(p[i * 3 + a]);
      values.sort((x, y) => x - y);
      lo[a] = values[Math.floor((values.length - 1) * 0.02)];
      hi[a] = values[Math.ceil((values.length - 1) * 0.98)];
    }
    for (const camera of this.cameras) {
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], camera.matrix[12 + a]);
        hi[a] = Math.max(hi[a], camera.matrix[12 + a]);
      }
    }
    const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9);
    const scale = 2 / size;
    const pivot = new THREE.Group();
    pivot.scale.setScalar(scale);
    pivot.position.set(-(lo[0] + hi[0]) * 0.5 * scale, -(lo[1] + hi[1]) * 0.5 * scale, -(lo[2] + hi[2]) * 0.5 * scale);
    this.radius = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * scale * 0.5;

    this.cloud = new THREE.Points(new THREE.BufferGeometry(), this.material);
    this.cloud.frustumCulled = false;
    pivot.add(this.cloud);
    this.model = pivot;
    this.scene.add(pivot);
    pivot.updateMatrixWorld(true);
    this.setPoints({ position: parsed.position, color: parsed.color });

    this.buildRoute();
    this.resetView();
    return { points: n, cameras: this.cameras.length };
  }

  // The arrays the cloud draws; `sel` (one byte per point) is the editor's selection.
  setPoints(data, sel) {
    const n = data.position.length / 3;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(data.position, 3));
    g.setAttribute('color', new THREE.BufferAttribute(data.color, 3, true));
    g.setAttribute(SEL, new THREE.BufferAttribute(sel || new Uint8Array(n), 1, true));
    this.cloud.geometry.dispose();
    this.cloud.geometry = g;
    this.data = data;
    // wide enough to close the gaps between neighbours, for a scene about 2 units across
    this.pointSize = Math.min(0.03, Math.max(0.003, 3.2 / Math.sqrt(Math.max(n, 1)))) / this.model.scale.x;
    this.dirty = true;
  }

  // ───────────── the motion route

  // where a camera of the file stands in the view
  place(camera) {
    const m = new THREE.Matrix4().fromArray(camera.matrix);
    const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), s = new THREE.Vector3();
    m.decompose(position, quaternion, s);
    position.applyMatrix4(this.model.matrixWorld);
    return { position, quaternion };
  }

  clearRoute() {
    if (!this.route) return;
    this.scene.remove(this.route);
    this.route.traverse((child) => {
      if (child.geometry) child.geometry.dispose();
      if (child.material) child.material.dispose();
    });
    this.route = null;
  }

  // The route drawn: a line from the first camera to the last, red running
  // through the rainbow to violet, and each frame's camera as a small pyramid
  // open towards what it saw.
  buildRoute() {
    this.clearRoute();
    const count = this.cameras.length;
    if (!count) return;
    const group = new THREE.Group();
    const poses = this.cameras.map((camera) => this.place(camera));
    this.poses = poses;
    const at = (i) => (count > 1 ? i / (count - 1) : 0);

    // how far apart the cameras are decides how large they are drawn
    let travelled = 0;
    for (let i = 1; i < count; i++) travelled += poses[i].position.distanceTo(poses[i - 1].position);
    const reach = Math.min(0.16, Math.max(0.07, count > 1 ? (travelled / (count - 1)) * 0.55 : 0.12));

    this.curve = null;
    if (count > 1 && travelled > 1e-6) {
      this.curve = new THREE.CatmullRomCurve3(poses.map((pose) => pose.position), false, 'centripetal');
      const segments = Math.min(1200, count * 12);
      const tube = new THREE.TubeGeometry(this.curve, segments, Math.max(0.006, reach * 0.07), 6, false);
      const uv = tube.getAttribute('uv');
      const colors = new Float32Array(uv.count * 3);
      for (let i = 0; i < uv.count; i++) routeColor(uv.getX(i)).toArray(colors, i * 3);
      tube.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      group.add(new THREE.Mesh(tube, new THREE.MeshBasicMaterial({ vertexColors: true })));
      // and faintly through whatever stands in front of it
      const ghost = new THREE.Mesh(tube.clone(), new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.22, depthTest: false, depthWrite: false }));
      ghost.renderOrder = 2;
      group.add(ghost);
    }

    const lines = new Float32Array(count * 16 * 3);
    const lineColors = new Float32Array(count * 16 * 3);
    const corner = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      const camera = this.cameras[i], pose = poses[i];
      const ty = Math.tan(camera.yfov / 2) * reach, tx = ty * camera.aspect;
      const points = [[0, 0, 0], [-tx, ty, -reach], [tx, ty, -reach], [tx, -ty, -reach], [-tx, -ty, -reach]].map((c) =>
        corner.set(c[0], c[1], c[2]).applyQuaternion(pose.quaternion).add(pose.position).clone()
      );
      const pairs = [0, 1, 0, 2, 0, 3, 0, 4, 1, 2, 2, 3, 3, 4, 4, 1];
      const colour = routeColor(at(i));
      for (let k = 0; k < 16; k++) {
        points[pairs[k]].toArray(lines, (i * 16 + k) * 3);
        colour.toArray(lineColors, (i * 16 + k) * 3);
      }
    }
    const frusta = new THREE.BufferGeometry();
    frusta.setAttribute('position', new THREE.BufferAttribute(lines, 3));
    frusta.setAttribute('color', new THREE.BufferAttribute(lineColors, 3));
    group.add(new THREE.LineSegments(frusta, new THREE.LineBasicMaterial({ vertexColors: true })));

    // where it starts and where it ends
    const ends = count > 1 ? [0, count - 1] : [0];
    for (const i of ends) {
      const ball = new THREE.Mesh(new THREE.SphereGeometry(reach * (i === 0 ? 0.2 : 0.14), 16, 12), new THREE.MeshBasicMaterial({ color: routeColor(at(i)) }));
      ball.position.copy(poses[i].position);
      group.add(ball);
    }

    group.visible = this.routeOn;
    this.route = group;
    this.scene.add(group);
    this.dirty = true;
  }

  setRoute(on) {
    this.routeOn = on;
    if (this.route) this.route.visible = on && !this.flight;
    this.dirty = true;
  }

  // Flies the view along the route, seeing what each frame's camera saw.
  // Returns false when the scene has no cameras to follow.
  playRoute() {
    if (!this.model || this.cameras.length < 2 || !this.curve) return false;
    if (this.flight) return true;
    const count = this.cameras.length;
    this.flight = {
      start: 0,
      duration: Math.min(24, Math.max(4, count * 0.45)) * 1000,
      saved: {
        position: this.camera.position.clone(),
        quaternion: this.camera.quaternion.clone(),
        fov: this.camera.fov,
        near: this.camera.near,
        target: this.controls.target.clone(),
      },
    };
    if (this.route) this.route.visible = false; // it would hang in front of the lens
    this.camera.near = Math.min(this.camera.near, 0.002);
    this.onFlight(true);
    this.dirty = true;
    return true;
  }

  stopRoute() {
    if (!this.flight) return;
    const { saved } = this.flight;
    this.flight = null;
    this.camera.position.copy(saved.position);
    this.camera.quaternion.copy(saved.quaternion);
    this.camera.fov = saved.fov;
    this.camera.near = saved.near;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(saved.target);
    this.controls.update();
    if (this.route) this.route.visible = this.routeOn;
    this.onFlight(false);
    this.dirty = true;
  }

  fly(now) {
    const flight = this.flight;
    if (!flight.start) flight.start = now;
    const count = this.cameras.length;
    const t = Math.min(1, (now - flight.start) / flight.duration);
    const eased = t * t * (3 - 2 * t);
    const u = eased * (count - 1);
    const i = Math.min(count - 2, Math.floor(u)), f = u - i;
    this.camera.position.copy(this.curve.getPoint(eased));
    this.camera.quaternion.slerpQuaternions(this.poses[i].quaternion, this.poses[i + 1].quaternion, f);
    // the frame's own field of view, as far as the shape of this view allows: the whole frame stays in sight
    const a = this.cameras[i], b = this.cameras[i + 1];
    const yfov = a.yfov + (b.yfov - a.yfov) * f, aspect = a.aspect + (b.aspect - a.aspect) * f;
    const fitted = this.camera.aspect >= aspect ? yfov : 2 * Math.atan((Math.tan(yfov / 2) * aspect) / this.camera.aspect);
    this.camera.fov = THREE.MathUtils.radToDeg(Math.min(fitted, 2.6));
    this.camera.updateProjectionMatrix();
    this.dirty = true;
    if (t >= 1 && now - flight.start > flight.duration + 900) this.stopRoute();
  }

  // ───────────── the view

  // Looks at the scene from behind and above where the first frame was taken,
  // so the scene and the way through it are both in sight.
  resetView() {
    this.stopRoute();
    const distance = (this.radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 0.82;
    const from = new THREE.Vector3(0.25, 0.3, 1);
    if (this.cameras.length && this.model) {
      const first = this.place(this.cameras[0]);
      const back = new THREE.Vector3(0, 0, 1).applyQuaternion(first.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(first.quaternion);
      from.copy(back).addScaledVector(up, 0.38).addScaledVector(new THREE.Vector3().crossVectors(up, back), 0.3);
    }
    this.camera.position.copy(from.normalize().multiplyScalar(distance));
    this.camera.near = distance / 200;
    this.camera.far = distance * 40;
    this.camera.updateProjectionMatrix();
    this.controls.target.set(0, 0, 0);
    this.controls.minDistance = distance * 0.02;
    this.controls.maxDistance = distance * 8;
    this.controls.update();
    this.dirty = true;
  }

  setAutoRotate(on) {
    this.controls.autoRotate = on;
  }

  // the shape alone: the points without the picture's colours, darker with distance
  setClay(on) {
    this.clay = on;
    this.dirty = true;
  }

  // factor: 1 = the size that just closes the gaps between points
  setPointSize(factor) {
    this.sizeFactor = factor;
    this.dirty = true;
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resizer.disconnect();
    this.clear();
    this.controls.dispose();
    this.material.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
