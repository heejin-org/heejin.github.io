// anything-to-3d — the 3D viewer. An ES module, imported by script.js the first
// time a result has to be shown; three.js comes from vendor/three (see the
// import map in index.html).
//
// What is shown is one of two things. A scene (what a video-to-3D model makes)
// is a coloured point cloud and, in a .glb, the camera of every frame it was
// made from: nodes "frame_000", "frame_001", ... Those cameras, in order, are
// the motion route - the way the camera went while it filmed. An object (what
// an image-to-3D model makes) is a triangle mesh, shown as it is, lit, with
// its own colours, textures and materials: the `solid`. The editor works on
// points, so a solid is turned into points - sampled from its surface - the
// first time they are asked for.

import * as THREE from 'three';
import { OrbitControls } from './vendor/three/OrbitControls.js';
import { GLTFLoader } from './vendor/three/GLTFLoader.js';
import { MATERIALS, materialOf, estimateNormals, linear16 } from './surface.js';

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

// The per-vertex metallic and roughness of a TRELLIS.2 mesh: the glTF
// application attribute _METALLIC_ROUGHNESS (GLTFLoader lower-cases the name)
// and the PLY properties `metallic`, `roughness`, mapped to the same name.
const MR = '_metallic_roughness';

// A standard material that reads metalness and roughness from that attribute
// instead of using one value for the whole mesh.
function withVertexPbr(material) {
  if (!material.isMeshStandardMaterial) return material;
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec2 ${MR};\nvarying vec2 vVertexMR;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvVertexMR = ${MR};`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vVertexMR;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vVertexMR.x;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = max(vVertexMR.y, 0.04);');
  };
  material.customProgramCacheKey = () => 'vertex-pbr';
  return material;
}

// for a mesh from a file that says nothing about materials (.ply, .obj)
function plainMaterial(geometry) {
  const colored = !!geometry.getAttribute('color');
  const material = new THREE.MeshStandardMaterial({ color: colored ? 0xffffff : 0xc9ccd4, vertexColors: colored, metalness: 0, roughness: 0.6, side: THREE.DoubleSide });
  return geometry.getAttribute(MR) ? withVertexPbr(material) : material;
}

function zUpToYUp(object) {
  object.rotation.x = -Math.PI / 2;
  return object;
}

function disposeSolid(root) {
  root.traverse((child) => {
    if (child.geometry) child.geometry.dispose();
    for (const material of [].concat(child.userData.material || child.material || [])) {
      for (const value of Object.values(material)) if (value && value.isTexture) value.dispose();
      material.dispose();
    }
  });
}

// The pixels of a texture, for reading colours off it; null when it has none to read.
function pixelsOf(texture) {
  const image = texture && texture.image;
  if (!image || !image.width || !image.height) return null;
  try {
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    const w = Math.max(1, Math.round(image.width * scale)), h = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0, w, h);
    return { data: ctx.getImageData(0, 0, w, h).data, w, h, flip: texture.flipY };
  } catch {
    return null;
  }
}

// An object as points: `want` of them, spread evenly over the surface of the
// meshes under `solid`, each with the colour the surface has there (texture,
// vertex colours or the material's own) and the way the surface faces.
// toFile: takes the meshes' world coordinates to the ones the points are kept in.
// skip(mesh): true for a mesh to leave out.
// -> { position, color, material, normal (3 signed bytes per point) }
function samplePoints(solid, toFile, want, skip = () => false) {
  const parts = [];
  solid.updateWorldMatrix(true, true);
  solid.traverse((child) => {
    if (child.isMesh && !skip(child) && child.geometry.getAttribute('position')) parts.push(child);
  });
  const lut = linear16(); // sRGB 8 bit -> linear 16 bit
  const v = new THREE.Vector3();
  let total = 0;
  const meshes = parts.map((part) => {
    const g = part.geometry, pos = g.getAttribute('position');
    const m = new THREE.Matrix4().multiplyMatrices(toFile, part.matrixWorld);
    const p = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) v.fromBufferAttribute(pos, i).applyMatrix4(m).toArray(p, i * 3);
    const index = g.index ? g.index.array : null;
    const tris = Math.floor((index ? index.length : pos.count) / 3);
    const area = new Float32Array(tris);
    for (let t = 0; t < tris; t++) {
      const a = (index ? index[t * 3] : t * 3) * 3, b = (index ? index[t * 3 + 1] : t * 3 + 1) * 3, c = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const wx = p[c] - p[a], wy = p[c + 1] - p[a + 1], wz = p[c + 2] - p[a + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      total += area[t] = Math.sqrt(nx * nx + ny * ny + nz * nz) * 0.5;
    }
    const material = [].concat(part.userData.material || part.material)[0];
    const tint = material && material.color ? material.color : new THREE.Color(1, 1, 1);
    const uv = g.getAttribute('uv');
    return {
      p, index, tris, area, tint,
      white: tint.r === 1 && tint.g === 1 && tint.b === 1,
      col: material && material.vertexColors === false ? null : g.getAttribute('color'),
      uv,
      map: uv && material && material.map ? pixelsOf(material.map) : null,
      made: materialOf(material && material.name) || materialOf(part.name),
    };
  });
  if (!(total > 0)) return null;

  const position = new Float32Array(want * 3), color = new Uint8Array(want * 3), made = new Uint8Array(want), normal = new Int8Array(want * 3);
  let seed = 0x9e3779b9;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const per = want / total;
  let n = 0, owed = random();
  for (const mesh of meshes) {
    const { p, index, col, uv, map, tint, white } = mesh;
    for (let t = 0; t < mesh.tris && n < want; t++) {
      owed += mesh.area[t] * per;
      if (owed < 1) continue;
      const ia = index ? index[t * 3] : t * 3, ib = index ? index[t * 3 + 1] : t * 3 + 1, ic = index ? index[t * 3 + 2] : t * 3 + 2;
      const a = ia * 3, b = ib * 3, c = ic * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const wx = p[c] - p[a], wy = p[c + 1] - p[a + 1], wz = p[c + 2] - p[a + 2];
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx = Math.round((nx / len) * 127);
      ny = Math.round((ny / len) * 127);
      nz = Math.round((nz / len) * 127);
      for (; owed >= 1 && n < want; owed--, n++) {
        let s = random(), r = random();
        if (s + r > 1) {
          s = 1 - s;
          r = 1 - r;
        }
        const q = 1 - s - r, o = n * 3;
        position[o] = p[a] * q + p[b] * s + p[c] * r;
        position[o + 1] = p[a + 1] * q + p[b + 1] * s + p[c + 1] * r;
        position[o + 2] = p[a + 2] * q + p[b + 2] * s + p[c + 2] * r;
        normal[o] = nx;
        normal[o + 1] = ny;
        normal[o + 2] = nz;
        made[n] = mesh.made;
        let R = 1, G = 1, B = 1, plain = !map && !col;
        if (map) {
          const x = uv.getX(ia) * q + uv.getX(ib) * s + uv.getX(ic) * r, y = uv.getY(ia) * q + uv.getY(ib) * s + uv.getY(ic) * r;
          const fy = y - Math.floor(y);
          const px = Math.min(map.w - 1, Math.floor((x - Math.floor(x)) * map.w)), py = Math.min(map.h - 1, Math.floor((map.flip ? 1 - fy : fy) * map.h));
          const k = (py * map.w + px) * 4;
          if (white && !col) {
            color[o] = map.data[k];
            color[o + 1] = map.data[k + 1];
            color[o + 2] = map.data[k + 2];
            continue;
          }
          R = lut[map.data[k]] / 65535;
          G = lut[map.data[k + 1]] / 65535;
          B = lut[map.data[k + 2]] / 65535;
        }
        if (col) {
          R *= col.getX(ia) * q + col.getX(ib) * s + col.getX(ic) * r;
          G *= col.getY(ia) * q + col.getY(ib) * s + col.getY(ic) * r;
          B *= col.getZ(ia) * q + col.getZ(ib) * s + col.getZ(ic) * r;
        }
        if (plain && white) {
          R = 0.6; // no colours of its own: a light grey, as for points
          G = 0.62;
          B = 0.66;
        } else {
          R *= tint.r;
          G *= tint.g;
          B *= tint.b;
        }
        color[o] = toSrgb8(R);
        color[o + 1] = toSrgb8(G);
        color[o + 2] = toSrgb8(B);
      }
    }
  }
  if (n === want) return { position, color, material: made, normal };
  return { position: position.slice(0, n * 3), color: color.slice(0, n * 3), material: made.slice(0, n), normal: normal.slice(0, n * 3) };
}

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
//
// A file of triangles and no points is an object: it comes back whole, as
// `solid` (a THREE.Object3D, y-up), and the three arrays are empty.
export async function parseScene(buffer, format) {
  const none = { position: new Float32Array(0), color: new Uint8Array(0), material: new Uint8Array(0) };
  if (format === 'ply') {
    const { PLYLoader } = await import('./vendor/three/PLYLoader.js');
    const loader = new PLYLoader();
    loader.setCustomPropertyNameMapping({ [MR]: ['metallic', 'roughness'] });
    const geometry = loader.parse(buffer);
    if (geometry.index && geometry.index.count >= 3) {
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, plainMaterial(geometry));
      // a mesh server writes .ply and .obj z-up, as generated; this page's own editor writes y-up
      const own = /^ply[\s\S]{0,200}comment (video|anything)-to-3d/.test(new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(400, buffer.byteLength))));
      return { ...none, cameras: [], solid: own ? mesh : zUpToYUp(mesh) };
    }
    const data = gatherPoints(new THREE.Points(geometry), () => false);
    geometry.dispose();
    return { ...data, cameras: [] };
  }
  if (format === 'obj') {
    const { OBJLoader } = await import('./vendor/three/OBJLoader.js');
    const object = new OBJLoader().parse(new TextDecoder().decode(buffer));
    let faces = false;
    object.traverse((child) => {
      if (!child.isMesh) return;
      faces = true;
      child.material = plainMaterial(child.geometry);
    });
    if (faces) return { ...none, cameras: [], solid: zUpToYUp(object) };
    return { ...gatherPoints(object, () => false), cameras: [] };
  }
  const gltf = await new GLTFLoader().parseAsync(buffer, '');
  const root = gltf.scene || gltf.scenes[0];
  root.updateMatrixWorld(true);
  const cameras = [];
  const at = new THREE.Vector3(), turn = new THREE.Quaternion(), size = new THREE.Vector3();
  root.traverse((child) => {
    if (child.isCamera) {
      // where it stands and how it is turned: a camera has no size, whatever the nodes above it say
      child.matrixWorld.decompose(at, turn, size);
      cameras.push({
        name: child.name || '',
        matrix: new THREE.Matrix4().compose(at, turn, size.set(1, 1, 1)).toArray(),
        yfov: THREE.MathUtils.degToRad(child.isPerspectiveCamera ? child.fov : 50),
        aspect: child.isPerspectiveCamera && child.aspect > 0 ? child.aspect : 16 / 9,
      });
    }
  });
  // the little pyramids the server draws for the cameras are drawn here from the cameras themselves
  // (in a file merged of several, the loader numbers the later ones: cameras_1, ...)
  const isPyramids = (name) => /^cameras(_\d+)?$/.test(name);
  const pyramid = (child) => cameras.length > 0 && (isPyramids(child.name) || (!!child.parent && isPyramids(child.parent.name)));
  let points = 0, faces = 0;
  root.traverse((child) => {
    if (pyramid(child)) return;
    if (child.isPoints) points++;
    else if (child.isMesh) faces++;
  });
  if (faces && !points) {
    const gone = [];
    root.traverse((child) => {
      if (child.isMesh && pyramid(child)) gone.push(child);
      else if (child.isMesh && child.geometry.getAttribute(MR)) withVertexPbr(child.material);
    });
    for (const child of gone) {
      child.removeFromParent();
      child.geometry.dispose();
    }
    return { ...none, cameras, solid: root };
  }
  // Points and meshes in one file - several files merged, say: everything is
  // points then, the meshes sampled over their surfaces (their vertices alone
  // would leave every large triangle empty).
  let data = gatherPoints(root, (child) => pyramid(child) || (faces > 0 && child.isMesh));
  if (faces) {
    let vertices = 0;
    root.traverse((child) => {
      if (child.isMesh && !pyramid(child)) vertices += child.geometry.getAttribute('position').count;
    });
    const more = samplePoints(root, new THREE.Matrix4(), Math.min(600000, Math.max(250000, vertices)), pyramid);
    if (more) {
      const join = (a, b) => {
        const all = new a.constructor(a.length + b.length);
        all.set(a);
        all.set(b, a.length);
        return all;
      };
      data = { position: join(data.position, more.position), color: join(data.color, more.color), material: join(data.material, more.material) };
    }
  }
  disposeSolid(root);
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
    this.solid = null; // an object: the meshes of the file, shown as they are
    this.asPoints = false; // show a solid as the points sampled from it
    this.wire = false;
    this.data = null; // { position, color, material }: the arrays the cloud draws
    this.cameras = []; // the frames' cameras, in the file's coordinates
    this.route = null; // what draws them
    this.routeOn = true;
    this.selected = -1; // the camera the editor holds, drawn in white
    this.insetOn = false; // draw what that camera sees in a corner
    this.mesh = null; // the scene as a triangle mesh, shown in place of the points
    this.edgesOn = false; // the faces of a trimmed mesh drawn as lines
    this.clay = false;
    this.sizeFactor = 1;
    this.pointSize = 0.01; // in the scene's own units, set with the points
    this.radius = 1;
    this.dirty = true;
    this.flight = null;
    this.onFlight = () => {};
    this.onRender = null; // called after every picture drawn: the Trim tab's second pane follows from it
    this.follows = null; // another viewer whose view this one copies: while that one flies, this one is led

    // The browser can take the graphics context away at any time (the graphics
    // process restarting, the driver resetting, the machine waking up). Mostly
    // it hands back an empty one, which three.js fills again; when it does not,
    // a new canvas is made to take the place of the dead one: see makeRenderer().
    this.lost = false;
    this.rescue = 0; // the timer of the next try at a new canvas
    this.rescueTries = 0;
    this.onContext = null; // called with 'lost' when the context went, 'gone' when a new one could not be had either, '' when the picture is back
    this.onCanvas = new Set(); // called with the new canvas when the old one was replaced: the editor listens on it
    const renderer = this.makeRenderer();
    this.renderer = renderer;
    container.prepend(renderer.domElement);
    // and a page that was out of sight may have had its picture dropped without a word
    this.onShown = () => {
      if (!document.hidden) this.dirty = true;
    };
    document.addEventListener('visibilitychange', this.onShown);
    window.addEventListener('pageshow', this.onShown);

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
    this.clayMaterial = new THREE.MeshStandardMaterial({ color: 0xb9bcc6, metalness: 0, roughness: 0.75, side: THREE.DoubleSide });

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
      else if (!(this.follows && this.follows.flight)) this.controls.update();
      if (this.dirty && !this.lost) {
        this.dirty = false;
        this.syncUniforms();
        this.renderer.render(this.scene, this.camera);
        this.drawInset();
        if (this.onRender) this.onRender();
      }
    };
    this.frame = requestAnimationFrame(tick);
  }

  // A renderer on a canvas of its own, watched for the loss of its context.
  // Throws when the browser has no context to give.
  makeRenderer() {
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    if (renderer.getContext().isContextLost()) {
      renderer.dispose();
      throw new Error('no graphics context');
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    const canvas = renderer.domElement;
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault(); // or it would never come back
      if (renderer !== this.renderer) return;
      this.lost = true;
      this.rescueTries = 0;
      this.awaitContext();
      if (this.onContext) this.onContext('lost');
    });
    canvas.addEventListener('webglcontextrestored', () => {
      if (renderer === this.renderer) this.contextBack();
    });
    return renderer;
  }

  // There is something to draw on again, and it is empty: a scene standing
  // still would stay blank, so a picture is drawn.
  contextBack() {
    clearTimeout(this.rescue);
    this.lost = false;
    this.rescueTries = 0;
    this.renewEnvironment();
    this.dirty = true;
    if (this.onContext) this.onContext('');
  }

  // The browser gets a few seconds to give the context back by itself
  // (it mostly does within one), then a new canvas is tried, and tried again.
  awaitContext() {
    clearTimeout(this.rescue);
    this.rescue = setTimeout(() => this.replaceRenderer(), this.rescueTries ? 10000 : 4000);
  }

  // The context did not come back: a new renderer on a new canvas, where the
  // old one stood. Everything the scene holds is still in memory and goes to
  // the graphics card again with the first picture.
  replaceRenderer() {
    if (!this.lost) return;
    let renderer;
    try {
      renderer = this.makeRenderer();
    } catch (e) {
      // after too many losses the browser refuses for a while, or for good
      this.rescueTries++;
      if (this.onContext) this.onContext('gone');
      this.awaitContext();
      return;
    }
    const old = this.renderer;
    this.renderer = renderer;
    renderer.domElement.style.cursor = old.domElement.style.cursor;
    old.domElement.replaceWith(renderer.domElement);
    this.controls.connect(renderer.domElement); // lets go of the old canvas first
    old.dispose();
    this.resize();
    this.contextBack();
    for (const fn of this.onCanvas) fn(renderer.domElement); // after it: they may read the scene off the new one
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
      if (this.solid) disposeSolid(this.solid);
    }
    this.model = null;
    this.cloud = null;
    this.solid = null;
    this.asPoints = false;
    this.data = null;
    this.cameras = [];
    this.dirty = true;
  }

  // buffer: the bytes of the file; format: glb | ply | obj.
  // Returns what the viewer counted: { points, cameras } for a scene,
  // { solid: true, vertices, triangles, cameras } for an object.
  async show(buffer, format) {
    const parsed = await parseScene(buffer, format);
    if (!parsed.solid && !parsed.position.length) throw new Error('The file holds no points and no mesh.');
    this.clear();
    this.cameras = parsed.cameras;

    // Centre it and bring it to a unit-ish size.
    const lo = [0, 0, 0], hi = [0, 0, 0];
    const p = parsed.position, n = p.length / 3;
    if (parsed.solid) {
      const box = new THREE.Box3().setFromObject(parsed.solid);
      if (box.isEmpty()) throw new Error('The file holds an empty mesh.');
      box.min.toArray(lo);
      box.max.toArray(hi);
    } else {
      // A few far-off points must not decide either, so the box is the one holding the middle 96% on each axis.
      const step = Math.max(1, Math.floor(n / 20000));
      for (let a = 0; a < 3; a++) {
        const values = [];
        for (let i = 0; i < n; i += step) values.push(p[i * 3 + a]);
        values.sort((x, y) => x - y);
        lo[a] = values[Math.floor((values.length - 1) * 0.02)];
        hi[a] = values[Math.ceil((values.length - 1) * 0.98)];
      }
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
    this.model = pivot;
    this.scene.add(pivot);

    let counted;
    if (parsed.solid) {
      this.solid = parsed.solid;
      pivot.add(this.solid);
      let vertices = 0, triangles = 0;
      this.solid.traverse((child) => {
        if (!child.isMesh) return;
        child.userData.material = child.material;
        child.frustumCulled = false;
        const position = child.geometry.getAttribute('position');
        vertices += position.count;
        triangles += Math.floor((child.geometry.index ? child.geometry.index.count : position.count) / 3);
      });
      this.scene.environment = this.environment(); // what its materials reflect
      this.scene.environmentIntensity = 0.6;
      this.applySolidMaterials();
      counted = { solid: true, points: 0, vertices, triangles, cameras: this.cameras.length };
    } else {
      this.newCloud({ position: parsed.position, color: parsed.color, material: parsed.material });
      counted = { points: n, cameras: this.cameras.length };
    }
    pivot.updateMatrixWorld(true);

    this.buildRoute();
    this.resetView();
    return counted;
  }

  newCloud(data) {
    this.cloud = new THREE.Points(new THREE.BufferGeometry(), this.material);
    this.cloud.frustumCulled = false;
    this.model.add(this.cloud);
    this.model.updateMatrixWorld(true);
    this.setPoints(data);
    this.showParts();
  }

  // ───────────── an object: a mesh, shown as it is

  // Which of the three is in sight: the editor's mesh, the object as it came, or the points.
  showParts() {
    const solid = !!this.solid && !this.asPoints && !this.mesh;
    if (this.solid) this.solid.visible = solid;
    if (this.cloud) this.cloud.visible = !solid && !this.mesh;
    this.dirty = true;
  }

  // the object's own materials, or the shape alone; with or without its triangles drawn as lines
  applySolidMaterials() {
    if (!this.solid) return;
    this.clayMaterial.wireframe = this.wire;
    this.solid.traverse((child) => {
      if (!child.isMesh) return;
      child.material = this.clay ? this.clayMaterial : child.userData.material;
      for (const material of [].concat(child.material)) material.wireframe = this.wire;
    });
    this.dirty = true;
  }

  // The points of an object, sampled from its surface the first time they are
  // wanted. Returns how many there are (0: there is nothing to make points of).
  needPoints() {
    if (this.cloud) return this.data.position.length / 3;
    if (!this.solid || !this.model) return 0;
    let vertices = 0;
    this.solid.traverse((child) => {
      if (child.isMesh) vertices += child.geometry.getAttribute('position').count;
    });
    this.model.updateMatrixWorld(true);
    const toFile = new THREE.Matrix4().copy(this.model.matrixWorld).invert();
    const data = samplePoints(this.solid, toFile, Math.min(600000, Math.max(250000, vertices)));
    if (!data) return 0;
    keepNormals(data.position, data.normal);
    this.newCloud({ position: data.position, color: data.color, material: data.material });
    return data.position.length / 3;
  }

  // an object shown as its points (the editor works on those) or as the mesh it came as
  setAsPoints(on) {
    if (on && !this.needPoints()) return false;
    this.asPoints = on;
    this.showParts();
    return true;
  }

  setWireframe(on) {
    this.wire = on;
    this.applySolidMaterials();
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

  // The picture all around was drawn on the graphics card and went with its
  // context: drawn again, and given to whatever reflected the old one.
  renewEnvironment() {
    const old = this.env;
    if (!old) return;
    this.env = null;
    const env = this.environment();
    if (this.scene.environment === old) this.scene.environment = env;
    this.scene.traverse((child) => {
      for (const material of [].concat(child.material || [])) {
        if (material.envMap !== old) continue;
        material.envMap = env;
        material.needsUpdate = true;
      }
    });
    old.dispose();
  }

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
    this.showParts();
  }

  hideMesh() {
    if (!this.mesh) return;
    this.mesh.removeFromParent();
    this.mesh.traverse((child) => {
      child.geometry.dispose();
      for (const material of [].concat(child.material)) {
        if (material.map) material.map.dispose();
        material.dispose();
      }
    });
    this.mesh = null;
    this.showParts();
  }

  // ───────────── an object made smaller: the trimmer's mesh

  // The triangles of the object as it arrived, as plain arrays in the file's
  // coordinates, for trim.js: { position, index, color (sRGB bytes, 3 per
  // vertex, or null when it has no colours), mr (metallic and roughness bytes,
  // or null), material: { name, metallic, roughness, unlit }, sampled: its
  // colours were read off a texture }. Null when there is no object.
  solidArrays() {
    if (!this.solid || !this.model) return null;
    const parts = [];
    this.solid.updateWorldMatrix(true, true);
    this.solid.traverse((child) => {
      if (child.isMesh && child.geometry.getAttribute('position')) parts.push(child);
    });
    let vertices = 0, corners = 0;
    for (const part of parts) {
      const count = part.geometry.getAttribute('position').count;
      vertices += count;
      corners += part.geometry.index ? part.geometry.index.count : count;
    }
    if (!corners) return null;
    this.model.updateMatrixWorld(true);
    const toFile = new THREE.Matrix4().copy(this.model.matrixWorld).invert();
    const position = new Float32Array(vertices * 3), index = new Uint32Array(Math.floor(corners / 3) * 3);
    let color = null, mr = null, sampled = false, material = null;
    const lut = linear16();
    const v = new THREE.Vector3();
    let base = 0, at = 0;
    for (const part of parts) {
      const g = part.geometry, pos = g.getAttribute('position'), count = pos.count;
      const m = new THREE.Matrix4().multiplyMatrices(toFile, part.matrixWorld);
      for (let i = 0; i < count; i++) v.fromBufferAttribute(pos, i).applyMatrix4(m).toArray(position, (base + i) * 3);
      const n = Math.floor((g.index ? g.index.count : count) / 3) * 3;
      for (let i = 0; i < n && at < index.length; i++) index[at++] = base + (g.index ? g.index.getX(i) : i);

      const own = [].concat(part.userData.material || part.material)[0];
      if (!material && own) material = { name: own.name || '', metallic: own.metalness ?? 0, roughness: own.roughness ?? 1, unlit: !!own.isMeshBasicMaterial };
      const tint = own && own.color ? own.color : new THREE.Color(1, 1, 1);
      const white = tint.r === 1 && tint.g === 1 && tint.b === 1;
      const col = own && own.vertexColors === false ? null : g.getAttribute('color');
      const uv = g.getAttribute('uv');
      const map = uv && own && own.map ? pixelsOf(own.map) : null;
      if (col || map || !white) {
        if (!color) color = new Uint8Array(vertices * 3).fill(168); // the parts with no colours: a light grey
        if (map) sampled = true;
        for (let i = 0; i < count; i++) {
          let R = 1, G = 1, B = 1;
          if (map) {
            const x = uv.getX(i), y = uv.getY(i), fy = y - Math.floor(y);
            const px = Math.min(map.w - 1, Math.floor((x - Math.floor(x)) * map.w)), py = Math.min(map.h - 1, Math.floor((map.flip ? 1 - fy : fy) * map.h));
            const k = (py * map.w + px) * 4;
            R = lut[map.data[k]] / 65535;
            G = lut[map.data[k + 1]] / 65535;
            B = lut[map.data[k + 2]] / 65535;
          }
          if (col) {
            R *= col.getX(i);
            G *= col.getY(i);
            B *= col.getZ(i);
          }
          const o = (base + i) * 3;
          color[o] = toSrgb8(R * tint.r);
          color[o + 1] = toSrgb8(G * tint.g);
          color[o + 2] = toSrgb8(B * tint.b);
        }
      }
      const pbr = g.getAttribute(MR);
      if (pbr) {
        if (!mr) mr = new Uint8Array(vertices * 2);
        for (let i = 0; i < count; i++) {
          mr[(base + i) * 2] = Math.round(Math.min(1, Math.max(0, pbr.getX(i))) * 255);
          mr[(base + i) * 2 + 1] = Math.round(Math.min(1, Math.max(0, pbr.getY(i))) * 255);
        }
      }
      base += count;
    }
    // (parts without their own metallic and roughness, next to parts with: the material's)
    return { position, index: at === index.length ? index : index.slice(0, at), color, mr: parts.length === 1 ? mr : null, material: material || { name: '', metallic: 0, roughness: 1, unlit: false }, sampled };
  }

  // mesh: what trimMesh() of trim.js returns; material: as solidArrays() gives it. Shown in place of all else.
  showTrimmed(mesh, material) {
    this.hideMesh();
    if (!this.model) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.position, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(mesh.normal, 3));
    g.setIndex(new THREE.BufferAttribute(mesh.index, 1));
    const options = { side: THREE.DoubleSide };
    if (mesh.color) {
      // three.js wants the colours of vertices linear
      const lut = linear16(), linear = new Float32Array(mesh.color.length);
      for (let i = 0; i < linear.length; i++) linear[i] = lut[mesh.color[i]] / 65535;
      g.setAttribute('color', new THREE.BufferAttribute(linear, 3));
      options.vertexColors = true;
    }
    if (mesh.uv && mesh.texture) {
      g.setAttribute('uv', new THREE.BufferAttribute(mesh.uv, 2));
      const map = new THREE.DataTexture(mesh.texture.data, mesh.texture.size, mesh.texture.size, THREE.RGBAFormat);
      map.colorSpace = THREE.SRGBColorSpace;
      map.magFilter = THREE.LinearFilter;
      map.minFilter = THREE.LinearMipmapLinearFilter;
      map.generateMipmaps = true;
      map.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
      map.needsUpdate = true;
      options.map = map;
    }
    if (!mesh.color && !options.map) options.color = 0xc9ccd4;
    let surface;
    if (material && material.unlit) surface = new THREE.MeshBasicMaterial(options);
    else {
      surface = new THREE.MeshStandardMaterial({ ...options, metalness: material ? material.metallic : 0, roughness: material ? material.roughness : 1 });
      if (mesh.mr) {
        g.setAttribute(MR, new THREE.BufferAttribute(mesh.mr, 2, true));
        withVertexPbr(surface);
      }
      this.scene.environment = this.environment();
      this.scene.environmentIntensity = 0.6;
    }
    this.mesh = new THREE.Mesh(g, [surface]);
    g.addGroup(0, mesh.index.length, 0);
    this.mesh.frustumCulled = false;

    // its faces drawn as lines: a quad as a quad, without the diagonal it is cut along
    const pairs = [], seen = new Set();
    const edge = (a, b) => {
      // (the faces with their vertices shared: with a picture, every face is drawn with vertices of its own)
      const key = a < b ? a * 4294967296 + b : b * 4294967296 + a;
      if (seen.has(key)) return;
      seen.add(key);
      pairs.push(a, b);
    };
    const shared = mesh.base;
    for (let f = 0; f < shared.quads.length; f += 4) for (let k = 0; k < 4; k++) edge(shared.quads[f + k], shared.quads[f + ((k + 1) & 3)]);
    for (let f = 0; f < shared.tris.length; f += 3) for (let k = 0; k < 3; k++) edge(shared.tris[f + k], shared.tris[f + ((k + 1) % 3)]);
    const lines = new THREE.BufferGeometry();
    lines.setAttribute('position', new THREE.BufferAttribute(shared.position, 3));
    lines.setIndex(new THREE.BufferAttribute(new Uint32Array(pairs), 1));
    const wire = new THREE.LineSegments(lines, new THREE.LineBasicMaterial({ color: 0x101114, transparent: true, opacity: 0.55 }));
    wire.frustumCulled = false;
    wire.visible = this.edgesOn;
    // the surface a little further from the eye than its lines
    surface.polygonOffset = true;
    surface.polygonOffsetFactor = 1;
    surface.polygonOffsetUnits = 1;
    this.mesh.add(wire);
    this.model.add(this.mesh);
    this.showParts();
  }

  // the faces of the trimmed mesh drawn as lines over it, or not
  setEdges(on) {
    this.edgesOn = on;
    if (this.mesh) for (const child of this.mesh.children) child.visible = on;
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
    const show = this.insetOn && !!camera && !!pose && !this.flight && !!this.model;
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
  // clock: a function saying how far along the route the view is, 0 to 1 - the
  // flight then follows it (a video being played, say) for as long as it is
  // not stopped; without one it runs from the start to the end by itself.
  // Returns false when the scene has no cameras to follow.
  playRoute(clock = null) {
    if (!this.model || this.cameras.length < 2 || !this.curve) return false;
    if (this.flight) {
      this.flight.clock = clock;
      this.flight.last = -1;
      this.flight.start = 0;
      return true;
    }
    const count = this.cameras.length;
    this.flight = {
      start: 0,
      clock,
      last: -1,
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
    const t = flight.clock ? Math.min(1, Math.max(0, flight.clock() || 0)) : Math.min(1, (now - flight.start) / flight.duration);
    const eased = flight.clock ? t : t * t * (3 - 2 * t);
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
    // a clock that stands still (the video is paused) leaves nothing to draw anew
    if (!flight.clock || t !== flight.last) this.dirty = true;
    flight.last = t;
    if (!flight.clock && t >= 1 && now - flight.start > flight.duration + 900) this.stopRoute();
  }

  // ───────────── the view

  // An empty scene standing exactly where another viewer's stands, seen from
  // the same place: what is put into it (showTrimmed(), newCloud()), in the
  // same coordinates, lies on the same pixels. For the before and after of the Trim tab.
  adopt(other) {
    this.clear();
    if (!other.model) return false;
    const pivot = new THREE.Group();
    pivot.scale.copy(other.model.scale);
    pivot.position.copy(other.model.position);
    this.radius = other.radius;
    this.model = pivot;
    this.scene.add(pivot);
    pivot.updateMatrixWorld(true);
    this.copyView(other);
    return true;
  }

  // Looks from where the other viewer looks from. Returns whether anything changed.
  copyView(other) {
    const a = this.camera, b = other.camera, t = this.controls.target, u = other.controls.target;
    const lens = a.fov !== b.fov || a.near !== b.near || a.far !== b.far;
    if (!lens && a.position.distanceToSquared(b.position) < 1e-18 && t.distanceToSquared(u) < 1e-18 && Math.abs(a.quaternion.dot(b.quaternion)) > 1 - 1e-12) return false;
    a.position.copy(b.position);
    a.quaternion.copy(b.quaternion);
    a.up.copy(b.up);
    if (lens) {
      a.fov = b.fov;
      a.near = b.near;
      a.far = b.far;
      a.updateProjectionMatrix();
    }
    t.copy(u);
    this.controls.minDistance = other.controls.minDistance;
    this.controls.maxDistance = other.controls.maxDistance;
    this.dirty = true;
    return true;
  }

  // Looks at the scene from behind and above where the first frame was taken,
  // so the scene and the way through it are both in sight.
  resetView() {
    this.stopRoute();
    // an object is looked at from outside, all of it; a scene from a little way in
    const object = !!this.solid && !this.cameras.length;
    const distance = (this.radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2))) * (object ? 0.95 : 0.82);
    const from = object ? new THREE.Vector3(0.55, 0.38, 0.75) : new THREE.Vector3(0.25, 0.3, 1);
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

  // the shape alone: the points without their colours, darker with distance; an object in plain grey
  setClay(on) {
    this.clay = on;
    this.applySolidMaterials();
    this.dirty = true;
  }

  // factor: 1 = the size that just closes the gaps between points
  setPointSize(factor) {
    this.sizeFactor = factor;
    this.dirty = true;
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    clearTimeout(this.rescue);
    this.lost = false;
    this.onCanvas.clear();
    this.resizer.disconnect();
    document.removeEventListener('visibilitychange', this.onShown);
    window.removeEventListener('pageshow', this.onShown);
    this.clear();
    this.controls.dispose();
    this.material.dispose();
    this.clayMaterial.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
