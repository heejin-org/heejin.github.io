// anything-to-3d — several .glb files as one. An ES module, imported by
// script.js the first time files are merged.
//
// The files are joined as files, not as what the viewer makes of them: every
// mesh, texture, material, camera and animation of each goes into the new one
// untouched, with the numbers that point from one to another moved along.
// Each file's scene hangs under a node of its own, named after the file, and
// that node is what places it: beside the others, or where its own
// coordinates put it.

import * as THREE from 'three';

const GLTF = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const GAP = 0.2; // between neighbours in a row, where each is 1 across at its widest

function readGlb(buffer, name) {
  const bad = (why) => new Error(`${name} ${why}`);
  const view = new DataView(buffer);
  if (buffer.byteLength < 20 || view.getUint32(0, true) !== GLTF) throw bad('is not a binary glTF file.');
  if (view.getUint32(4, true) !== 2) throw bad('is glTF 1.0, which cannot be merged.');
  const end = Math.min(view.getUint32(8, true), buffer.byteLength);
  let json = null, bin = null;
  for (let at = 12; at + 8 <= end; ) {
    const length = view.getUint32(at, true), type = view.getUint32(at + 4, true);
    at += 8;
    if (at + length > end) throw bad('is cut short.');
    if (type === JSON_CHUNK && !json) {
      try {
        json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, at, length)));
      } catch {
        throw bad('could not be read.');
      }
    } else if (type === BIN_CHUNK && !bin) bin = new Uint8Array(buffer, at, length);
    at += length;
  }
  if (!json || typeof json !== 'object') throw bad('could not be read.');
  return { json, bin };
}

// the nodes a file's scene starts from
function rootsOf(json) {
  const nodes = json.nodes || [];
  const scene = (json.scenes || [])[json.scene || 0];
  if (scene) return (scene.nodes || []).filter((i) => nodes[i]);
  const child = new Set(nodes.flatMap((node) => node.children || []));
  return nodes.map((_, i) => i).filter((i) => !child.has(i));
}

function localMatrix(node) {
  const m = new THREE.Matrix4();
  if (node.matrix) return m.fromArray(node.matrix);
  const t = node.translation || [0, 0, 0], r = node.rotation || [0, 0, 0, 1], s = node.scale || [1, 1, 1];
  return m.compose(new THREE.Vector3(...t), new THREE.Quaternion(...r), new THREE.Vector3(...s));
}

// The box a file's scene takes up: { lo, hi }, or null when nothing in it has
// a place. A few far-off points of a cloud must not decide, so for a file
// with points the box is the one holding the middle 96% on each axis.
function boundsOf({ json, bin }) {
  const nodes = json.nodes || [], meshes = json.meshes || [], accessors = json.accessors || [], views = json.bufferViews || [];
  const axes = [[], [], []];
  const v = new THREE.Vector3();
  let cloud = false;
  const add = (x, y, z, m) => {
    v.set(x, y, z).applyMatrix4(m);
    if (!isFinite(v.x) || !isFinite(v.y) || !isFinite(v.z)) return;
    axes[0].push(v.x);
    axes[1].push(v.y);
    axes[2].push(v.z);
  };
  const seen = new Set();
  const visit = (i, parent) => {
    const node = nodes[i];
    if (!node || seen.has(i)) return;
    seen.add(i);
    const m = new THREE.Matrix4().multiplyMatrices(parent, localMatrix(node));
    if (node.camera !== undefined) add(0, 0, 0, m);
    const mesh = meshes[node.mesh];
    for (const primitive of (mesh && mesh.primitives) || []) {
      const accessor = accessors[primitive.attributes && primitive.attributes.POSITION];
      if (!accessor) continue;
      if (primitive.mode === 0) cloud = true;
      const bv = views[accessor.bufferView];
      const packed = (primitive.extensions && primitive.extensions.KHR_draco_mesh_compression) || (bv && bv.extensions);
      const plain = bin && bv && !packed && !accessor.sparse && accessor.componentType === 5126 && accessor.type === 'VEC3' && bv.buffer === 0 && (json.buffers || [])[0] && json.buffers[0].uri === undefined;
      const stride = plain ? bv.byteStride || 12 : 0, from = plain ? (bv.byteOffset || 0) + (accessor.byteOffset || 0) : 0;
      if (plain && accessor.count > 0 && from + (accessor.count - 1) * stride + 12 <= bin.byteLength) {
        const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
        const step = Math.max(1, Math.floor(accessor.count / 20000));
        for (let k = 0; k < accessor.count; k += step) {
          const o = from + k * stride;
          add(data.getFloat32(o, true), data.getFloat32(o + 4, true), data.getFloat32(o + 8, true), m);
        }
      } else if (accessor.min && accessor.max) {
        const lo = accessor.min, hi = accessor.max;
        for (let c = 0; c < 8; c++) add(c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2], m);
      }
    }
    for (const child of node.children || []) visit(child, m);
  };
  for (const root of rootsOf(json)) visit(root, new THREE.Matrix4());
  const n = axes[0].length;
  if (!n) return null;
  const trim = cloud && n >= 200 ? 0.02 : 0;
  const lo = [], hi = [];
  for (let a = 0; a < 3; a++) {
    const values = Float64Array.from(axes[a]).sort();
    lo[a] = values[Math.floor((n - 1) * trim)];
    hi[a] = values[Math.ceil((n - 1) * (1 - trim))];
  }
  return { lo, hi };
}

// files: [{ name, buffer: ArrayBuffer }], two or more .glb files.
// row: each file brought to the same size and set beside the one before it,
// along x. Without it every file stays where its own coordinates put it -
// right for the pieces of one scene, cut apart earlier.
// Returns the parts of the merged file, for new Blob(parts, { type: 'model/gltf-binary' }).
export function mergeGlbs(files, { row = true, generator = 'anything-to-3d merge' } = {}) {
  const sources = files.map((file) => ({ name: file.name, ...readGlb(file.buffer, file.name) }));
  const out = { asset: { version: '2.0', generator }, scene: 0, scenes: [{ name: 'merged', nodes: [] }] };
  const list = (key) => out[key] || (out[key] = []);
  const used = new Set(), required = new Set(), lights = [];
  const bins = [];
  const hasBin = sources.some((s) => s.bin && s.bin.byteLength);
  const buffers = hasBin ? [{ byteLength: 0 }] : [];
  let binLength = 0, cursor = 0;

  for (const source of sources) {
    const json = source.json;
    const box = row ? boundsOf(source) : null;
    const roots = rootsOf(json);

    const base = {};
    for (const key of ['accessors', 'animations', 'bufferViews', 'cameras', 'images', 'materials', 'meshes', 'nodes', 'samplers', 'skins', 'textures']) base[key] = (out[key] || []).length;
    const move = (holder, key, kind) => {
      if (holder && Number.isInteger(holder[key])) holder[key] += base[kind];
    };
    const moveAll = (array, kind) => (array ? array.map((i) => i + base[kind]) : array);
    const moveValues = (object, kind) => {
      for (const key of Object.keys(object || {})) move(object, key, kind);
    };

    // the bytes: every file's own go one after another into the one binary chunk
    const binBase = binLength;
    const own = json.buffers || [];
    const bufferAt = own.map((buffer) => {
      if (buffer.uri === undefined) return 0;
      return buffers.push(buffer) - 1;
    });
    if (source.bin && source.bin.byteLength) {
      bins.push(source.bin);
      binLength += source.bin.byteLength;
      const pad = (4 - (binLength % 4)) % 4;
      if (pad) bins.push(new Uint8Array(pad));
      binLength += pad;
    }
    for (const bv of json.bufferViews || []) {
      if ((own[bv.buffer] || {}).uri === undefined) bv.byteOffset = (bv.byteOffset || 0) + binBase;
      bv.buffer = bufferAt[bv.buffer] || 0;
      const packed = bv.extensions && bv.extensions.EXT_meshopt_compression;
      if (packed) {
        if ((own[packed.buffer] || {}).uri === undefined) packed.byteOffset = (packed.byteOffset || 0) + binBase;
        packed.buffer = bufferAt[packed.buffer] || 0;
      }
      list('bufferViews').push(bv);
    }
    for (const accessor of json.accessors || []) {
      move(accessor, 'bufferView', 'bufferViews');
      if (accessor.sparse) {
        move(accessor.sparse.indices, 'bufferView', 'bufferViews');
        move(accessor.sparse.values, 'bufferView', 'bufferViews');
      }
      list('accessors').push(accessor);
    }
    for (const image of json.images || []) {
      move(image, 'bufferView', 'bufferViews');
      list('images').push(image);
    }
    for (const sampler of json.samplers || []) list('samplers').push(sampler);
    for (const texture of json.textures || []) {
      move(texture, 'sampler', 'samplers');
      move(texture, 'source', 'images');
      for (const ext of Object.values(texture.extensions || {})) move(ext, 'source', 'images');
      list('textures').push(texture);
    }
    // wherever a material names a texture - in itself or in an extension - it does so as { index }
    const textured = (value, top) => {
      if (!value || typeof value !== 'object') return;
      if (!top && !Array.isArray(value)) move(value, 'index', 'textures');
      for (const [key, inner] of Object.entries(value)) if (key !== 'extras') textured(inner, false);
    };
    for (const material of json.materials || []) {
      textured(material, true);
      list('materials').push(material);
    }
    for (const mesh of json.meshes || []) {
      for (const primitive of mesh.primitives || []) {
        moveValues(primitive.attributes, 'accessors');
        move(primitive, 'indices', 'accessors');
        move(primitive, 'material', 'materials');
        for (const target of primitive.targets || []) moveValues(target, 'accessors');
        const ext = primitive.extensions || {};
        move(ext.KHR_draco_mesh_compression, 'bufferView', 'bufferViews');
        delete ext.KHR_materials_variants; // the variants of one file mean nothing to the others
      }
      list('meshes').push(mesh);
    }
    for (const camera of json.cameras || []) list('cameras').push(camera);
    for (const skin of json.skins || []) {
      move(skin, 'inverseBindMatrices', 'accessors');
      move(skin, 'skeleton', 'nodes');
      skin.joints = moveAll(skin.joints, 'nodes');
      list('skins').push(skin);
    }
    for (const animation of json.animations || []) {
      for (const sampler of animation.samplers || []) {
        move(sampler, 'input', 'accessors');
        move(sampler, 'output', 'accessors');
      }
      for (const channel of animation.channels || []) move(channel.target, 'node', 'nodes');
      list('animations').push(animation);
    }
    const fileLights = (json.extensions && json.extensions.KHR_lights_punctual && json.extensions.KHR_lights_punctual.lights) || [];
    for (const node of json.nodes || []) {
      if (node.children) node.children = moveAll(node.children, 'nodes');
      move(node, 'mesh', 'meshes');
      move(node, 'camera', 'cameras');
      move(node, 'skin', 'skins');
      const ext = node.extensions || {};
      if (ext.KHR_lights_punctual && Number.isInteger(ext.KHR_lights_punctual.light)) ext.KHR_lights_punctual.light += lights.length;
      if (ext.EXT_mesh_gpu_instancing) moveValues(ext.EXT_mesh_gpu_instancing.attributes, 'accessors');
      list('nodes').push(node);
    }
    lights.push(...fileLights);
    for (const name of json.extensionsUsed || []) used.add(name);
    for (const name of json.extensionsRequired || []) required.add(name);

    // the node the file hangs under
    const stem = source.name.replace(/\.[^.]+$/, '') || 'part';
    const holder = { name: /^cameras/i.test(stem) ? 'part_' + stem : stem }; // "cameras" is what the viewer calls the route's pyramids
    if (roots.length) holder.children = moveAll(roots, 'nodes');
    if (box) {
      const size = Math.max(box.hi[0] - box.lo[0], box.hi[1] - box.lo[1], box.hi[2] - box.lo[2]);
      const s = size > 1e-9 ? 1 / size : 1;
      const width = (box.hi[0] - box.lo[0]) * s;
      const mid = box.lo.map((lo, a) => (lo + box.hi[a]) * 0.5 * s);
      holder.translation = [cursor + width / 2 - mid[0], -mid[1], -mid[2]];
      holder.scale = [s, s, s];
      cursor += width + GAP;
    }
    out.scenes[0].nodes.push(list('nodes').push(holder) - 1);
  }

  if (hasBin) buffers[0].byteLength = binLength;
  if (buffers.length) out.buffers = buffers;
  used.delete('KHR_materials_variants');
  if (lights.length) out.extensions = { KHR_lights_punctual: { lights } };
  if (used.size) out.extensionsUsed = [...used];
  if (required.size) out.extensionsRequired = [...required];

  let text = new TextEncoder().encode(JSON.stringify(out));
  const pad = (4 - (text.length % 4)) % 4;
  if (pad) {
    const padded = new Uint8Array(text.length + pad).fill(0x20);
    padded.set(text);
    text = padded;
  }
  const total = 12 + 8 + text.length + (hasBin ? 8 + binLength : 0);
  if (total > 0xffffffff) throw new Error('Together the files are over 4 GB, more than one .glb can hold.');
  const head = new DataView(new ArrayBuffer(20));
  head.setUint32(0, GLTF, true);
  head.setUint32(4, 2, true);
  head.setUint32(8, total, true);
  head.setUint32(12, text.length, true);
  head.setUint32(16, JSON_CHUNK, true);
  const parts = [head.buffer, text];
  if (hasBin) {
    const binHead = new DataView(new ArrayBuffer(8));
    binHead.setUint32(0, binLength, true);
    binHead.setUint32(4, BIN_CHUNK, true);
    parts.push(binHead.buffer, ...bins);
  }
  return parts;
}
