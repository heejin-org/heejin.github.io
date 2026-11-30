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
import { MATERIALS, materialOf, estimateNormals } from './surface.js';

const SEL = '_sel';
const MAT = '_mat'; // what each point is made of: a number into MATERIALS

// Which way the surface faces at each point, worked out once for an array of
// positions and kept for as long as that array lives.
const NORMALS = new WeakMap();
export function normalsOf(position) {
  let normals = NORMALS.get(position);
  if (!normals) NORMALS.set(position, (normals = estimateNormals(position)));
  return normals;
}
export const knownNormals = (position) => NORMALS.get(position) || null;
export const keepNormals = (position, normals) => NORMALS.set(position, normals);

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
  const made = new Uint8Array(total);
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
    // a scene saved by the editor says what its parts are made of
    const surface = materialOf(material && material.name) || materialOf(part.name);
    if (surface) made.fill(surface, base, base + count);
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
  return { position, color, material: made };
}

// buffer: the bytes of the file; format: glb | ply.
// -> { position: Float32Array, color: Uint8Array (sRGB, 3 per point),
//      material: Uint8Array (a number into MATERIALS per point),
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
// A point made of something (plastic, metal, glass, ...) is lit instead: by a
// lamp beside the eye and by a plain sky, on the surface its neighbours form.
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
      uMat: { value: MATERIALS.map((m) => new THREE.Vector4(m.metal, m.rough, m.glass, m.coat)) },
    },
    vertexShader: `
      attribute vec3 color;
      attribute float ${SEL};
      attribute float ${MAT};
      uniform float uSize, uScale, uMinPx, uMaxPx, uClay, uNear, uFar, uPick;
      uniform vec4 uMat[${MATERIALS.length}];
      varying vec3 vColor;
      varying vec3 vAt;
      varying float vAlpha;
      // what is seen in direction d (up is up on the screen): floor, sky and a bright window; r blurs it
      vec3 env(vec3 d, float r) {
        vec3 sky = mix(vec3(0.5, 0.58, 0.72), vec3(1.2, 1.22, 1.25), smoothstep(0.0, 0.9, d.y));
        vec3 ground = mix(vec3(0.24, 0.22, 0.2), vec3(0.03, 0.03, 0.04), smoothstep(0.0, 0.8, -d.y));
        float w = mix(0.04, 0.7, r);
        vec3 c = mix(ground, sky, smoothstep(-w, w, d.y));
        float window = smoothstep(0.45, 0.6, d.y) * (1.0 - smoothstep(0.82, 0.92, d.y)) * (1.0 - smoothstep(0.25, 0.4, abs(d.x + 0.2)));
        c += vec3(1.5) * window * (1.0 - r) * (1.0 - r);
        return mix(c, vec3(0.56), r * r * 0.6);
      }
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        float depth = max(-mv.z, 1e-6);
        gl_PointSize = clamp(uSize * uScale / depth, uMinPx, uMaxPx);
        float shade = 1.0 - clamp((depth - uNear) / max(uFar - uNear, 1e-6), 0.0, 1.0);
        vec3 c = color;
        vAlpha = 1.0;
        int made = int(${MAT} + 0.5);
        if (made > 0 && uClay < 0.5 && dot(normal, normal) > 0.0) {
          vec4 k = uMat[made]; // metal, rough, glass, coat
          vec3 N = normalize(normalMatrix * normal);
          vec3 V = normalize(-mv.xyz);
          if (dot(N, V) < 0.0) N = -N; // the side that is looked at
          vec3 L = normalize(vec3(0.4, 0.75, 0.55));
          vec3 base = pow(color, vec3(2.2));
          float nl = max(dot(N, L), 0.0), nv = max(dot(N, V), 0.0);
          float a = max(k.y * k.y, 0.02);
          float shine = 2.0 / (a * a) - 2.0;
          float glint = min(pow(max(dot(N, normalize(L + V)), 0.0), shine) * (shine + 8.0) / 25.0, 5.0) * nl;
          vec3 f0 = mix(vec3(0.04 + 0.05 * k.w), base, k.x);
          float grazing = pow(1.0 - nv, 5.0);
          vec3 F = f0 + (max(vec3(1.0 - k.y), f0) - f0) * grazing;
          vec3 mirrored = env(reflect(-V, N), k.y);
          vec3 lit = base * (1.0 - k.x) * (env(N, 1.0) * 0.8 + nl * 0.85) + F * (mirrored + glint);
          // glass: little of its own colour, the reflections, and the scene behind showing through
          lit = mix(lit, base * 0.35 + F * (mirrored + glint) * 1.6, k.z);
          vAlpha = mix(1.0, clamp(0.22 + grazing * 0.7 + glint * 0.4, 0.0, 1.0), k.z);
          c = pow(clamp(lit, 0.0, 1.0), vec3(1.0 / 2.2));
        }
        c = mix(c, vec3(0.16 + 0.78 * shade * shade), uClay);
        vColor = mix(c, vec3(1.0, 0.42, 0.08), ${SEL} * 0.72);
        vAt = position;
      }`,
    fragmentShader: `
      uniform float uPick;
      varying vec3 vColor;
      varying vec3 vAt;
      varying float vAlpha;
      void main() {
        vec2 d = gl_PointCoord - 0.5;
        if (dot(d, d) > 0.25) discard;
        if (uPick > 0.5) {
          gl_FragColor = vec4(vAt, 1.0);
          return;
        }
        // see-through, as a sieve: of the pixels of such a point only some are drawn
        if (vAlpha < 0.999 && fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453) > vAlpha) discard;
        gl_FragColor = vec4(vColor, 1.0);
      }`,
  });
}

// The route is not drawn right in front of the eye: a view that stands on it
// (through one of its cameras, or where a camera was just placed) would see
// little else.
function clearOfEye(material) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\n  if (1.0 / gl_FragCoord.w < 0.18) discard;');
  };
  return material;
}

const routeColor = (t) => new THREE.Color().setHSL(0.8 * t, 0.95, 0.56);

export class Viewer {
  constructor(container) {
    this.container = container;
    this.model = null; // the group holding the cloud, scaled and centred for the view
    this.cloud = null; // THREE.Points
    this.data = null; // { position, color, material }: the arrays the cloud draws
    this.cameras = []; // the frames' cameras, in the file's coordinates
    this.route = null; // what draws them
    this.routeOn = true;
    this.selected = -1; // the camera the editor holds, drawn in white
    this.insetOn = false; // draw what that camera sees in a corner
    this.mesh = null; // the scene as a triangle mesh, shown in place of the points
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

    // for the mesh: a lamp that goes with the eye
    this.lamp = new THREE.DirectionalLight(0xffffff, 1.5);
    this.lamp.position.set(0.5, 1, 0.8);
    this.lamp.target.position.set(0, 0, -1);
    this.camera.add(this.lamp, this.lamp.target);
    this.scene.add(this.camera);
    this.eye = new THREE.PerspectiveCamera(); // the selected camera, for the picture in the corner
    this.inset = document.createElement('div');
    this.inset.className = 'cam-inset';
    this.inset.hidden = true;
    container.append(this.inset);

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
        this.drawInset();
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
    this.hideMesh();
    this.selected = -1;
    this.inset.hidden = true;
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
    this.setPoints({ position: parsed.position, color: parsed.color, material: parsed.material });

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
    if (!data.material) data.material = new Uint8Array(n);
    g.setAttribute(MAT, new THREE.BufferAttribute(data.material, 1));
    this.cloud.geometry.dispose();
    this.cloud.geometry = g;
    this.data = data;
    if (data.material.some((m) => m !== 0)) this.needNormals();
    // wide enough to close the gaps between neighbours, for a scene about 2 units across
    this.pointSize = Math.min(0.03, Math.max(0.003, 3.2 / Math.sqrt(Math.max(n, 1)))) / this.model.scale.x;
    this.dirty = true;
  }

  // A point that is made of something is lit, and for that the direction its
  // surface faces has to be known: worked out the first time it is needed.
  needNormals() {
    const g = this.cloud.geometry;
    if (g.getAttribute('normal')) return;
    g.setAttribute('normal', new THREE.BufferAttribute(normalsOf(this.data.position), 3, true));
    this.dirty = true;
  }

  // ───────────── the scene as a mesh

  environment() {
    if (this.env) return this.env;
    // the sky the cloud's shader describes, as a picture all around
    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(10, 48, 24),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        vertexShader: 'varying vec3 vD; void main() { vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: `
          varying vec3 vD;
          void main() {
            vec3 d = normalize(vD);
            vec3 sky = mix(vec3(0.5, 0.58, 0.72), vec3(1.2, 1.22, 1.25), smoothstep(0.0, 0.9, d.y));
            vec3 ground = mix(vec3(0.24, 0.22, 0.2), vec3(0.03, 0.03, 0.04), smoothstep(0.0, 0.8, -d.y));
            vec3 c = mix(ground, sky, smoothstep(-0.04, 0.04, d.y));
            c += vec3(4.0) * smoothstep(0.45, 0.6, d.y) * (1.0 - smoothstep(0.82, 0.92, d.y)) * (1.0 - smoothstep(0.25, 0.4, abs(d.x + 0.2)));
            gl_FragColor = vec4(c, 1.0);
          }`,
      })
    );
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.env = pmrem.fromScene(new THREE.Scene().add(sky), 0.02).texture;
    pmrem.dispose();
    sky.geometry.dispose();
    sky.material.dispose();
    return this.env;
  }

  // mesh: what meshFromPoints() of surface.js returns. Shown in place of the points.
  showMesh(mesh) {
    this.hideMesh();
    if (!this.model) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.position, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(mesh.normal, 3));
    // three.js wants the colours of vertices linear
    const linear = new Float32Array(mesh.color.length);
    for (let i = 0; i < linear.length; i++) {
      const c = mesh.color[i] / 255;
      linear[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
    g.setAttribute('color', new THREE.BufferAttribute(linear, 3));
    g.setIndex(new THREE.BufferAttribute(mesh.index, 1));
    const materials = mesh.groups.map((group, k) => {
      g.addGroup(group.start, group.count, k);
      const m = MATERIALS[group.material];
      if (group.material === 0) return new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
      return new THREE.MeshPhysicalMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
        metalness: m.metal,
        roughness: m.rough,
        clearcoat: m.coat,
        clearcoatRoughness: 0.06,
        transparent: m.glass > 0,
        opacity: m.glass > 0 ? 1 - m.glass * 0.7 : 1,
        envMap: this.environment(),
        envMapIntensity: 1,
      });
    });
    this.mesh = new THREE.Mesh(g, materials);
    this.mesh.frustumCulled = false;
    this.model.add(this.mesh);
    this.cloud.visible = false;
    this.dirty = true;
  }

  hideMesh() {
    if (!this.mesh) return;
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    for (const material of this.mesh.material) material.dispose();
    this.mesh = null;
    if (this.cloud) this.cloud.visible = true;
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
    this.poses = [];
    this.curve = null;
    if (this.selected >= count) this.selected = -1;
    if (!count) {
      this.dirty = true;
      return;
    }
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
      group.add(new THREE.Mesh(tube, clearOfEye(new THREE.MeshBasicMaterial({ vertexColors: true }))));
      // and faintly through whatever stands in front of it
      const ghost = new THREE.Mesh(tube.clone(), clearOfEye(new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.22, depthTest: false, depthWrite: false })));
      ghost.renderOrder = 2;
      group.add(ghost);
    }

    const lines = new Float32Array(count * 16 * 3);
    const lineColors = new Float32Array(count * 16 * 3);
    const corner = new THREE.Vector3();
    for (let i = 0; i < count; i++) {
      const camera = this.cameras[i], pose = poses[i];
      // the camera the editor holds: larger, and white
      const held = i === this.selected;
      const far = held ? reach * 1.7 : reach;
      const ty = Math.tan(camera.yfov / 2) * far, tx = ty * camera.aspect;
      const points = [[0, 0, 0], [-tx, ty, -far], [tx, ty, -far], [tx, -ty, -far], [-tx, -ty, -far]].map((c) =>
        corner.set(c[0], c[1], c[2]).applyQuaternion(pose.quaternion).add(pose.position).clone()
      );
      const pairs = [0, 1, 0, 2, 0, 3, 0, 4, 1, 2, 2, 3, 3, 4, 4, 1];
      const colour = held ? new THREE.Color(1, 1, 1) : routeColor(at(i));
      for (let k = 0; k < 16; k++) {
        points[pairs[k]].toArray(lines, (i * 16 + k) * 3);
        colour.toArray(lineColors, (i * 16 + k) * 3);
      }
    }
    const frusta = new THREE.BufferGeometry();
    frusta.setAttribute('position', new THREE.BufferAttribute(lines, 3));
    frusta.setAttribute('color', new THREE.BufferAttribute(lineColors, 3));
    group.add(new THREE.LineSegments(frusta, clearOfEye(new THREE.LineBasicMaterial({ vertexColors: true }))));

    // where it starts and where it ends
    const ends = count > 1 ? [0, count - 1] : [0];
    for (const i of ends) {
      const ball = new THREE.Mesh(new THREE.SphereGeometry(reach * (i === 0 ? 0.2 : 0.14), 16, 12), clearOfEye(new THREE.MeshBasicMaterial({ color: routeColor(at(i)) })));
      ball.position.copy(poses[i].position);
      group.add(ball);
    }
    if (poses[this.selected]) {
      const ball = new THREE.Mesh(new THREE.SphereGeometry(reach * 0.17, 16, 12), clearOfEye(new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false })));
      ball.renderOrder = 3;
      ball.position.copy(poses[this.selected].position);
      group.add(ball);
    }
    this.reach = reach;

    group.visible = this.routeOn && !this.flight;
    this.route = group;
    this.scene.add(group);
    this.dirty = true;
  }

  // The view as it is now, as a camera of the file: for a route that is drawn by hand.
  viewCamera() {
    this.camera.updateMatrixWorld();
    const m = new THREE.Matrix4().copy(this.model.matrixWorld).invert().multiply(this.camera.matrixWorld);
    const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3();
    m.decompose(position, quaternion, scale);
    m.compose(position, quaternion, scale.set(1, 1, 1));
    const like = this.cameras[this.selected] || this.cameras[0];
    return { name: '', matrix: m.toArray(), yfov: THREE.MathUtils.degToRad(this.camera.fov), aspect: like ? like.aspect : Math.max(1, this.camera.aspect) };
  }

  // Puts the eye where camera i of the route stands, looking the way it looks.
  // (The view stays upright: a camera that is rolled is looked through level.)
  lookThrough(i) {
    const camera = this.cameras[i];
    if (!camera || !this.model) return;
    this.stopRoute();
    const pose = this.place(camera);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(pose.quaternion);
    // turn about what it looks at: the middle of the scene, as far as that lies ahead
    const ahead = Math.max(this.radius * 0.35, -pose.position.dot(forward));
    this.camera.position.copy(pose.position);
    this.controls.target.copy(pose.position).addScaledVector(forward, ahead);
    this.camera.near = Math.min(this.camera.near, 0.002);
    this.camera.fov = Math.min(100, Math.max(20, THREE.MathUtils.radToDeg(camera.yfov)));
    this.camera.updateProjectionMatrix();
    const least = this.controls.minDistance;
    this.controls.minDistance = Math.min(least, ahead * 0.5);
    this.controls.update();
    this.dirty = true;
  }

  // What the selected camera sees, small, in the lower left corner of the view.
  drawInset() {
    const camera = this.cameras[this.selected], pose = this.poses && this.poses[this.selected];
    const show = this.insetOn && !!camera && !!pose && !this.flight && !!this.cloud;
    if (this.inset.hidden === show) this.inset.hidden = !show;
    if (!show) return;
    const renderer = this.renderer;
    const cssW = this.container.clientWidth || 1, cssH = this.container.clientHeight || 1;
    let w = Math.min(300, cssW * 0.36), h = w / camera.aspect;
    if (h > cssH * 0.42) {
      h = cssH * 0.42;
      w = h * camera.aspect;
    }
    w = Math.round(w);
    h = Math.round(h);
    const margin = 10;
    Object.assign(this.inset.style, { width: w + 'px', height: h + 'px' });
    this.inset.dataset.label = `camera ${this.selected + 1}`;
    const eye = this.eye;
    eye.position.copy(pose.position);
    eye.quaternion.copy(pose.quaternion);
    eye.fov = THREE.MathUtils.radToDeg(camera.yfov);
    eye.aspect = w / h;
    eye.near = Math.min(this.camera.near, 0.002);
    eye.far = this.camera.far;
    eye.updateProjectionMatrix();
    eye.updateMatrixWorld();
    const u = this.material.uniforms;
    const full = this.renderer.domElement.height || 1, small = h * renderer.getPixelRatio();
    u.uScale.value = (small / (2 * Math.tan(camera.yfov / 2))) * this.model.scale.x;
    u.uMinPx.value *= Math.max(0.6, small / full);
    u.uMaxPx.value *= Math.max(0.6, small / full);
    const clear = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha();
    const routeShown = this.route && this.route.visible;
    if (this.route) this.route.visible = false;
    renderer.setScissorTest(true);
    renderer.setScissor(margin, margin, w, h);
    renderer.setViewport(margin, margin, w, h);
    renderer.setClearColor(0x14151a, 1);
    renderer.render(this.scene, eye);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, cssW, cssH);
    renderer.setClearColor(clear, alpha);
    if (this.route) this.route.visible = routeShown;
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
