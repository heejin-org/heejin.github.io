// video-to-3d — the scene editor. An ES module, imported by script.js the first
// time "Edit" is opened. It takes over the point cloud in the viewer, selects
// parts of it with the pointer, crops, deletes, recolours and cleans it, and
// writes it out as a new .glb with the cameras (the motion route) still in it.

import * as THREE from 'three';

const SEL = '_sel'; // as in viewer.js
const UNDO_STEPS = 12;
const UNDO_BYTES = 600 * 1024 * 1024;
const KEYS = ['position', 'color', 'sel'];

// ───────────────────────────── the points in space
//
// Points have no triangles to say which ones are neighbours, so space is cut
// into cells about as wide as a handful of points: neighbours are the points
// of a cell and of the cells around it.

function buildGrid(position, coarse = 1) {
  const n = position.length / 3;
  // a few far-off points must not decide the size of the cells: they are counted into the outermost ones
  const step = Math.max(1, Math.floor(n / 20000));
  const lo = [0, 0, 0], hi = [0, 0, 0];
  for (let a = 0; a < 3; a++) {
    const values = [];
    for (let i = 0; i < n; i += step) values.push(position[i * 3 + a]);
    values.sort((x, y) => x - y);
    const l = values[Math.floor((values.length - 1) * 0.005)], h = values[Math.ceil((values.length - 1) * 0.995)];
    const pad = (h - l) * 0.05 + 1e-9;
    lo[a] = l - pad;
    hi[a] = h + pad;
  }
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  // the points lie on surfaces: about eight to a cell
  let cell = Math.max(size / 400, size * Math.sqrt(8 / Math.max(n, 1)) * 1.2) * coarse;
  let dims;
  for (;;) {
    dims = [0, 1, 2].map((a) => Math.max(1, Math.ceil((hi[a] - lo[a]) / cell)));
    if (dims[0] * dims[1] * dims[2] <= 8e6) break;
    cell *= 1.3;
  }
  const cells = dims[0] * dims[1] * dims[2];
  const cellOf = new Int32Array(n);
  const start = new Uint32Array(cells + 1);
  for (let i = 0; i < n; i++) {
    const x = Math.min(dims[0] - 1, Math.max(0, Math.floor((position[i * 3] - lo[0]) / cell)));
    const y = Math.min(dims[1] - 1, Math.max(0, Math.floor((position[i * 3 + 1] - lo[1]) / cell)));
    const z = Math.min(dims[2] - 1, Math.max(0, Math.floor((position[i * 3 + 2] - lo[2]) / cell)));
    const c = (z * dims[1] + y) * dims[0] + x;
    cellOf[i] = c;
    start[c + 1]++;
  }
  for (let c = 0; c < cells; c++) start[c + 1] += start[c];
  const fill = start.slice(0, cells);
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[fill[cellOf[i]]++] = i;
  return { dims, cellOf, start, order };
}

// calls fn(cell) for the cell and the 26 around it
function around(grid, c, fn) {
  const [dx, dy, dz] = grid.dims;
  const x = c % dx, y = Math.floor(c / dx) % dy, z = Math.floor(c / (dx * dy));
  for (let oz = -1; oz <= 1; oz++) {
    const zz = z + oz;
    if (zz < 0 || zz >= dz) continue;
    for (let oy = -1; oy <= 1; oy++) {
      const yy = y + oy;
      if (yy < 0 || yy >= dy) continue;
      for (let ox = -1; ox <= 1; ox++) {
        const xx = x + ox;
        if (xx >= 0 && xx < dx) fn((zz * dy + yy) * dx + xx);
      }
    }
  }
}

function nearestPoint(position, x, y, z) {
  let best = -1, bestD = Infinity;
  for (let i = 0, n = position.length / 3; i < n; i++) {
    const dx = position[i * 3] - x, dy = position[i * 3 + 1] - y, dz = position[i * 3 + 2] - z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

// The wand: from `seed` outwards through neighbouring points, as far as their
// colour stays within `tolerance` (0 to 1) of the seed's.
function selectSimilar(data, grid, sel, seed, tolerance, value) {
  const c = data.color;
  const r = c[seed * 3], g = c[seed * 3 + 1], b = c[seed * 3 + 2];
  const limit = (tolerance * 255) ** 2 * 3;
  const seen = new Uint8Array(grid.start.length - 1); // cells already walked
  const queue = [grid.cellOf[seed]];
  seen[queue[0]] = 1;
  sel[seed] = value;
  while (queue.length) {
    const cell = queue.pop();
    around(grid, cell, (other) => {
      if (seen[other]) return;
      let any = false;
      for (let k = grid.start[other]; k < grid.start[other + 1]; k++) {
        const i = grid.order[k];
        const dr = c[i * 3] - r, dg = c[i * 3 + 1] - g, db = c[i * 3 + 2] - b;
        if (dr * dr + dg * dg + db * db <= limit) {
          sel[i] = value;
          any = true;
        }
      }
      seen[other] = 1;
      if (any) queue.push(other); // the colour goes on from here
    });
  }
}

// sRGB 8 bit -> linear 16 bit, the way a .glb keeps COLOR_0
function linear16() {
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 65535);
  }
  return lut;
}

// The scene as a binary glTF 2.0 file, laid out like the server's: the points
// as a POINTS primitive with COLOR_0 and, when there are cameras, each one as
// a small coloured pyramid and as a glTF camera node "frame_000", ...
// Returns the parts of the file, for new Blob(parts, { type: 'model/gltf-binary' }).
export function writeSceneGlb(data, cameras, { generator = 'video-to-3d editor' } = {}) {
  const p = data.position, n = p.length / 3;
  const lut = linear16();
  const colors = new Uint16Array(n * 4);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    colors[i * 4] = lut[data.color[i * 3]];
    colors[i * 4 + 1] = lut[data.color[i * 3 + 1]];
    colors[i * 4 + 2] = lut[data.color[i * 3 + 2]];
    colors[i * 4 + 3] = 65535;
    for (let a = 0; a < 3; a++) {
      const v = p[i * 3 + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  const nc = cameras.length;
  const arrays = [p, colors];
  const json = {
    asset: { version: '2.0', generator },
    extensionsUsed: ['KHR_materials_unlit'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'points' }],
    meshes: [{ name: 'points', primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 }, material: 0, mode: 0 }] }],
    materials: [{ name: 'unlit', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }, extensions: { KHR_materials_unlit: {} }, doubleSided: true }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n, type: 'VEC3', min: min.map(Math.fround), max: max.map(Math.fround) },
      { bufferView: 1, componentType: 5123, normalized: true, count: n, type: 'VEC4' },
    ],
  };
  if (nc) {
    const reach = 0.04 * Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.5, 1e-6);
    const pos = new Float32Array(nc * 15), col = new Uint16Array(nc * 20), idx = new Uint32Array(nc * 12);
    const cmin = [Infinity, Infinity, Infinity], cmax = [-Infinity, -Infinity, -Infinity];
    const v = new THREE.Vector3(), m = new THREE.Matrix4(), colour = new THREE.Color();
    json.cameras = [];
    json.nodes.push({ mesh: 1, name: 'cameras' });
    json.scenes[0].nodes.push(1);
    for (let c = 0; c < nc; c++) {
      const camera = cameras[c];
      m.fromArray(camera.matrix);
      const ty = Math.tan(camera.yfov / 2) * reach, tx = ty * camera.aspect;
      const local = [[0, 0, 0], [-tx, ty, -reach], [tx, ty, -reach], [tx, -ty, -reach], [-tx, -ty, -reach]];
      colour.setHSL(nc > 1 ? (0.8 * c) / (nc - 1) : 0, 1, 0.5); // linear, as COLOR_0 wants it
      for (let k = 0; k < 5; k++) {
        v.set(local[k][0], local[k][1], local[k][2]).applyMatrix4(m).toArray(pos, (c * 5 + k) * 3);
        for (let a = 0; a < 3; a++) {
          cmin[a] = Math.min(cmin[a], pos[(c * 5 + k) * 3 + a]);
          cmax[a] = Math.max(cmax[a], pos[(c * 5 + k) * 3 + a]);
        }
        col.set([Math.round(colour.r * 65535), Math.round(colour.g * 65535), Math.round(colour.b * 65535), 65535], (c * 5 + k) * 4);
      }
      for (let f = 0; f < 4; f++) idx.set([c * 5, c * 5 + 1 + ((f + 1) % 4), c * 5 + 1 + f], (c * 4 + f) * 3);
      json.cameras.push({ type: 'perspective', perspective: { yfov: Math.max(camera.yfov, 1e-3), aspectRatio: camera.aspect, znear: Math.max(reach * 0.05, 1e-6) } });
      json.nodes.push({ name: 'frame_' + String(c).padStart(3, '0'), camera: c, matrix: Array.from(camera.matrix) });
      json.scenes[0].nodes.push(2 + c);
    }
    json.meshes.push({ name: 'cameras', primitives: [{ attributes: { POSITION: 2, COLOR_0: 3 }, indices: 4, material: 0, mode: 4 }] });
    json.accessors.push(
      { bufferView: 2, componentType: 5126, count: nc * 5, type: 'VEC3', min: cmin.map(Math.fround), max: cmax.map(Math.fround) },
      { bufferView: 3, componentType: 5123, normalized: true, count: nc * 5, type: 'VEC4' },
      { bufferView: 4, componentType: 5125, count: nc * 12, type: 'SCALAR' }
    );
    arrays.push(pos, col, idx);
  }
  json.bufferViews = [];
  let length = 0;
  arrays.forEach((a, i) => {
    json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: a.byteLength, target: i === 4 ? 34963 : 34962 });
    length += a.byteLength; // every array is a multiple of 4 bytes long
  });
  json.buffers = [{ byteLength: length }];
  let text = JSON.stringify(json);
  while (text.length % 4) text += ' ';
  const jsonBytes = new TextEncoder().encode(text);
  const header = new Uint32Array([0x46546c67, 2, 12 + 8 + jsonBytes.length + 8 + length, jsonBytes.length, 0x4e4f534a]);
  const binHeader = new Uint32Array([length, 0x004e4942]);
  return [header, jsonBytes, binHeader, ...arrays];
}

// ───────────────────────────── the editor

export class Editor {
  // viewer: the Viewer showing the scene; onChange(state) is called whenever
  // the counts, the selection or the undo history change.
  constructor(viewer, onChange) {
    this.viewer = viewer;
    this.onChange = onChange || (() => {});
    this.canvas = viewer.renderer.domElement;
    this.stage = viewer.container;
    this.tool = 'orbit';
    this.brushSize = 24; // radius, CSS pixels
    this.tolerance = 0.2; // the wand's
    this.visibleOnly = true; // the box takes only what faces the camera
    this.cloud = null;
    this.data = null;
    this.grid = null;
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false; // edited since the scene was opened
    this.pickTarget = null;
    this.pickStale = true;
    this.stroke = null;

    this.ring = document.createElement('div');
    this.ring.className = 'ed-ring';
    this.ring.hidden = true;
    this.box = document.createElement('div');
    this.box.className = 'ed-box';
    this.box.hidden = true;
    this.stage.append(this.ring, this.box);

    this.orbitButtons = { ...viewer.controls.mouseButtons };
    this.orbitTouches = { ...viewer.controls.touches };
    this.onCamera = () => (this.pickStale = true);
    viewer.controls.addEventListener('change', this.onCamera);
    this.handlers = {
      pointerdown: (e) => this.pointerDown(e),
      pointermove: (e) => this.pointerMove(e),
      pointerup: (e) => this.pointerUp(e),
      pointercancel: (e) => this.pointerUp(e),
      pointerleave: () => (this.ring.hidden = true),
    };
    for (const [type, fn] of Object.entries(this.handlers)) this.canvas.addEventListener(type, fn);
  }

  // ───────────── the scene

  // Takes over the scene the viewer is showing.
  open() {
    const viewer = this.viewer;
    if (!viewer.cloud || !viewer.data) return false;
    if (viewer.cloud === this.cloud) return true;
    this.cloud = viewer.cloud;
    this.data = { position: viewer.data.position, color: viewer.data.color };
    this.sel = new Uint8Array(this.data.position.length / 3);
    this.selected = 0;
    this.grid = null;
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false;
    this.rebuild();
    return true;
  }

  // Is the editor's cloud still the one in the viewer?
  get active() {
    return !!this.cloud && this.viewer.cloud === this.cloud;
  }

  get count() {
    return this.data.position.length / 3;
  }

  // new buffers for the GPU, after points were removed
  rebuild() {
    this.grid = null;
    this.viewer.setPoints(this.data, this.sel);
    this.changed();
  }

  // the arrays were changed in place
  refresh(...names) {
    const g = this.cloud.geometry;
    for (const name of names) g.getAttribute(name).needsUpdate = true;
    this.changed();
  }

  changed() {
    this.pickStale = true;
    this.viewer.dirty = true;
    this.report();
  }

  report() {
    this.onChange({
      points: this.count,
      selected: this.selected,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      dirty: this.dirty,
    });
  }

  neighbours() {
    if (!this.grid) this.grid = buildGrid(this.data.position);
    return this.grid;
  }

  // ───────────── undo

  // Remembers the arrays an operation is about to change. `copy` is for the
  // ones it changes in place; the others it replaces, so they are kept as they are.
  remember(keys, copy) {
    const entry = { bytes: 0 };
    for (const key of keys) {
      const array = key === 'sel' ? this.sel : this.data[key];
      entry[key] = copy ? array.slice() : array;
      entry.bytes += array.byteLength;
    }
    this.undoStack.push(entry);
    this.redoStack = [];
    let bytes = 0;
    for (const e of this.undoStack) bytes += e.bytes;
    while (this.undoStack.length > UNDO_STEPS || (bytes > UNDO_BYTES && this.undoStack.length > 1)) bytes -= this.undoStack.shift().bytes;
    this.dirty = true;
  }

  // an operation that turned out to change nothing
  forget() {
    this.undoStack.pop();
    this.report();
  }

  swapState(from, to) {
    const entry = from.pop();
    if (!entry) return;
    const back = { bytes: entry.bytes };
    for (const key of KEYS) {
      if (!entry[key]) continue;
      if (key === 'sel') {
        back.sel = this.sel;
        this.sel = entry.sel;
      } else {
        back[key] = this.data[key];
        this.data[key] = entry[key];
      }
    }
    to.push(back);
    this.dirty = true;
    this.countSelected();
    this.rebuild();
  }

  undo() {
    this.swapState(this.undoStack, this.redoStack);
  }

  redo() {
    this.swapState(this.redoStack, this.undoStack);
  }

  // ───────────── selection

  // what an operation works on: the selection, or everything when there is none
  get scope() {
    return this.selected ? this.sel : null;
  }

  countSelected() {
    let count = 0;
    for (let i = 0; i < this.sel.length; i++) count += this.sel[i] ? 1 : 0;
    this.selected = count;
  }

  selectionChanged() {
    this.countSelected();
    this.cloud.geometry.getAttribute(SEL).needsUpdate = true;
    this.viewer.dirty = true;
    this.report();
  }

  selectAll() {
    this.sel.fill(255);
    this.selectionChanged();
  }

  selectNone() {
    this.sel.fill(0);
    this.selectionChanged();
  }

  invertSelection() {
    for (let i = 0; i < this.sel.length; i++) this.sel[i] = this.sel[i] ? 0 : 255;
    this.selectionChanged();
  }

  // widens the selection to the points next to it
  growSelection() {
    const grid = this.neighbours(), sel = this.sel;
    const marked = new Uint8Array(grid.start.length - 1);
    for (let i = 0; i < sel.length; i++) if (sel[i]) marked[grid.cellOf[i]] = 1;
    const wider = marked.slice();
    for (let c = 0; c < marked.length; c++) if (marked[c]) around(grid, c, (other) => (wider[other] = 1));
    for (let i = 0; i < sel.length; i++) if (wider[grid.cellOf[i]]) sel[i] = 255;
    this.selectionChanged();
  }

  setTool(tool) {
    this.tool = tool;
    const controls = this.viewer.controls;
    if (tool === 'orbit') {
      controls.mouseButtons = { ...this.orbitButtons };
      controls.touches = { ...this.orbitTouches };
    } else {
      // the left button and one finger select; the right button and two fingers turn the scene
      controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
      controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_ROTATE };
    }
    this.stage.classList.toggle('selecting', tool !== 'orbit');
    this.ring.hidden = true;
    this.box.hidden = true;
  }

  // ───────────── picking

  // The point under every pixel, read back once per camera position.
  pickBuffer() {
    const viewer = this.viewer;
    const { renderer, scene, camera } = viewer;
    const cssW = this.canvas.clientWidth || 1, cssH = this.canvas.clientHeight || 1;
    const w = Math.max(1, Math.min(1024, Math.round(cssW)));
    const h = Math.max(1, Math.round((w * cssH) / cssW));
    if (!this.pickTarget || this.pickTarget.width !== w || this.pickTarget.height !== h) {
      if (this.pickTarget) this.pickTarget.dispose();
      this.pickTarget = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      this.pickPixels = new Float32Array(w * h * 4);
      this.pickStale = true;
    }
    if (this.pickStale) {
      const clear = renderer.getClearColor(new THREE.Color());
      const alpha = renderer.getClearAlpha();
      const uniforms = viewer.material.uniforms;
      const route = viewer.route;
      const routeShown = route && route.visible;
      viewer.syncUniforms();
      // the target is smaller than the canvas: the points keep the share of the picture they have on screen
      uniforms.uScale.value *= h / (renderer.domElement.height || 1);
      uniforms.uMinPx.value *= h / (renderer.domElement.height || 1);
      uniforms.uMaxPx.value *= h / (renderer.domElement.height || 1);
      uniforms.uPick.value = 1;
      if (route) route.visible = false;
      renderer.setRenderTarget(this.pickTarget);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(this.pickTarget, 0, 0, w, h, this.pickPixels);
      renderer.setRenderTarget(null);
      renderer.setClearColor(clear, alpha);
      uniforms.uPick.value = 0;
      if (route) route.visible = routeShown;
      this.pickStale = false;
      viewer.dirty = true;
    }
    return { pixels: this.pickPixels, w, h, cssW, cssH };
  }

  // The point of the scene under a place on the canvas (CSS pixels), in the
  // cloud's coordinates, or null where there is none.
  pick(x, y) {
    const { pixels, w, h, cssW, cssH } = this.pickBuffer();
    const px = Math.floor((x / cssW) * w), py = Math.floor((1 - y / cssH) * h);
    if (px < 0 || py < 0 || px >= w || py >= h) return null;
    const o = (py * w + px) * 4;
    return pixels[o + 3] ? new THREE.Vector3(pixels[o], pixels[o + 1], pixels[o + 2]) : null;
  }

  // how long one CSS pixel is at `point`, in the cloud's units
  pixelSize(point) {
    const { camera } = this.viewer;
    const depth = -point.clone().applyMatrix4(this.cloud.matrixWorld).applyMatrix4(camera.matrixWorldInverse).z;
    const world = (2 * depth * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / (this.canvas.clientHeight || 1);
    return world / this.viewer.model.scale.x;
  }

  local(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  // ───────────── the pointer

  pointerDown(e) {
    if (this.tool === 'orbit' || !this.active || e.button !== 0 || this.stroke) return;
    if (e.pointerType === 'touch' && !e.isPrimary) return;
    const at = this.local(e);
    const value = e.shiftKey ? 0 : 255; // Shift takes away
    this.viewer.stopRoute();
    this.viewer.controls.autoRotate = false;
    this.viewer.camera.updateMatrixWorld();
    this.cloud.updateMatrixWorld();
    if (this.tool === 'wand') {
      const point = this.pick(at.x, at.y);
      if (!point) return;
      const seed = nearestPoint(this.data.position, point.x, point.y, point.z);
      if (seed < 0) return;
      selectSimilar(this.data, this.neighbours(), this.sel, seed, this.tolerance, value);
      this.selectionChanged();
      return;
    }
    this.stroke = { id: e.pointerId, start: at, last: at, value };
    this.canvas.setPointerCapture(e.pointerId);
    if (this.tool === 'brush') this.dab(at, at);
    e.preventDefault();
  }

  pointerMove(e) {
    const at = this.local(e);
    if (this.tool === 'brush' && this.active) {
      const s = this.ring.style;
      s.width = s.height = this.brushSize * 2 + 'px';
      s.left = at.x - this.brushSize + 'px';
      s.top = at.y - this.brushSize + 'px';
      this.ring.hidden = false;
    }
    const stroke = this.stroke;
    if (!stroke || stroke.id !== e.pointerId) return;
    if (this.tool === 'brush') {
      this.dab(stroke.last, at);
      stroke.last = at;
    } else if (this.tool === 'box') {
      const s = this.box.style;
      s.left = Math.min(stroke.start.x, at.x) + 'px';
      s.top = Math.min(stroke.start.y, at.y) + 'px';
      s.width = Math.abs(at.x - stroke.start.x) + 'px';
      s.height = Math.abs(at.y - stroke.start.y) + 'px';
      this.box.hidden = false;
      stroke.last = at;
    }
  }

  pointerUp(e) {
    const stroke = this.stroke;
    if (!stroke || stroke.id !== e.pointerId) return;
    this.stroke = null;
    this.box.hidden = true;
    if (this.tool === 'box' && e.type === 'pointerup') this.selectBox(stroke.start, stroke.last, stroke.value);
  }

  // The brush: every point within the brush's radius of the one under the
  // pointer, along the way from one pointer position to the next.
  dab(from, to) {
    const steps = Math.max(1, Math.min(12, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (this.brushSize * 0.5))));
    const p = this.data.position, sel = this.sel, n = sel.length;
    let any = false;
    for (let s = 1; s <= steps; s++) {
      const point = this.pick(from.x + ((to.x - from.x) * s) / steps, from.y + ((to.y - from.y) * s) / steps);
      if (!point) continue;
      const r2 = (this.brushSize * this.pixelSize(point)) ** 2;
      const { x, y, z } = point;
      for (let i = 0; i < n; i++) {
        const dx = p[i * 3] - x, dy = p[i * 3 + 1] - y, dz = p[i * 3 + 2] - z;
        if (dx * dx + dy * dy + dz * dz <= r2) sel[i] = this.stroke.value;
      }
      any = true;
    }
    if (any) this.selectionChanged();
  }

  // The box: every point drawn inside the rectangle and, unless what lies
  // behind is wanted too, being the one that is visible there.
  selectBox(a, b, value) {
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    if (x1 - x0 < 3 && y1 - y0 < 3) return; // a click, not a box
    const { pixels, w, h, cssW, cssH } = this.pickBuffer();
    const { camera } = this.viewer;
    const e = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(this.cloud.matrixWorld).elements;
    // the length of one pixel of the pick buffer at distance 1, in the cloud's units
    const unit = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / h / this.viewer.model.scale.x;
    const p = this.data.position, sel = this.sel, n = sel.length;
    for (let i = 0; i < n; i++) {
      const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
      const cw = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (cw <= 0) continue;
      const sx = ((e[0] * x + e[4] * y + e[8] * z + e[12]) / cw + 1) / 2;
      const sy = (1 - (e[1] * x + e[5] * y + e[9] * z + e[13]) / cw) / 2;
      if (sx * cssW < x0 || sx * cssW > x1 || sy * cssH < y0 || sy * cssH > y1) continue;
      if (this.visibleOnly) {
        // visible: the point drawn at its pixel, or right next to it, is this one or one beside it
        const px = Math.floor(sx * w), py = Math.floor((1 - sy) * h);
        const reach = (6 * unit * cw) ** 2;
        let seen = false;
        for (let oy = -1; oy <= 1 && !seen; oy++) {
          for (let ox = -1; ox <= 1 && !seen; ox++) {
            const qx = px + ox, qy = py + oy;
            if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
            const o = (qy * w + qx) * 4;
            if (!pixels[o + 3]) continue;
            seen = (pixels[o] - x) ** 2 + (pixels[o + 1] - y) ** 2 + (pixels[o + 2] - z) ** 2 <= reach;
          }
        }
        if (!seen) continue;
      }
      sel[i] = value;
    }
    this.selectionChanged();
  }

  // ───────────── operations. Each returns a sentence about what it did.

  // Keeps the points keep(i) says to, and the selection with them. Returns how many went.
  keepPoints(keep) {
    const p = this.data.position, c = this.data.color, old = this.sel, n = old.length;
    let kept = 0;
    for (let i = 0; i < n; i++) kept += keep(i) ? 1 : 0;
    if (kept === n || kept === 0) return n - kept;
    const position = new Float32Array(kept * 3), color = new Uint8Array(kept * 3), sel = new Uint8Array(kept);
    for (let i = 0, o = 0; i < n; i++) {
      if (!keep(i)) continue;
      position[o * 3] = p[i * 3];
      position[o * 3 + 1] = p[i * 3 + 1];
      position[o * 3 + 2] = p[i * 3 + 2];
      color[o * 3] = c[i * 3];
      color[o * 3 + 1] = c[i * 3 + 1];
      color[o * 3 + 2] = c[i * 3 + 2];
      sel[o++] = old[i];
    }
    this.data = { position, color };
    this.sel = sel;
    return n - kept;
  }

  crop() {
    if (!this.selected) return 'Select the part to keep first.';
    this.remember(KEYS, false);
    const sel = this.sel;
    const removed = this.keepPoints((i) => sel[i] !== 0);
    this.sel = new Uint8Array(this.count);
    this.selected = 0;
    this.rebuild();
    return `Cropped to the selection: ${removed.toLocaleString()} points removed.`;
  }

  remove() {
    if (!this.selected) return 'Select the part to delete first.';
    if (this.selected === this.count) return 'That would delete the whole scene.';
    this.remember(KEYS, false);
    const sel = this.sel;
    const removed = this.keepPoints((i) => sel[i] === 0);
    this.selected = 0;
    this.rebuild();
    return `Deleted ${removed.toLocaleString()} points.`;
  }

  // hex: a CSS colour, #rrggbb
  paint(hex) {
    const value = parseInt(hex.slice(1), 16);
    const r = (value >> 16) & 255, g = (value >> 8) & 255, b = value & 255;
    this.remember(['color'], true);
    const c = this.data.color, scope = this.scope;
    for (let i = 0, n = this.count; i < n; i++) {
      if (scope && !scope[i]) continue;
      c[i * 3] = r;
      c[i * 3 + 1] = g;
      c[i * 3 + 2] = b;
    }
    this.refresh('color');
    return this.selected ? 'Coloured the selection.' : 'Coloured the whole scene.';
  }

  // amount: -1 to 1; makes the picture's colours lighter or darker
  brighten(amount) {
    this.remember(['color'], true);
    const c = this.data.color, scope = this.scope;
    const gain = 1 + amount;
    for (let i = 0, n = this.count; i < n; i++) {
      if (scope && !scope[i]) continue;
      for (let a = 0; a < 3; a++) c[i * 3 + a] = Math.min(255, Math.round(c[i * 3 + a] * gain + (amount > 0 ? 255 * amount * 0.25 : 0)));
    }
    this.refresh('color');
    return amount > 0 ? 'Lightened.' : 'Darkened.';
  }

  // Removes the points that float alone: the scene is taken as islands of
  // points that touch, and the islands holding less than `share` of all the
  // points go. The far, thinly covered parts of a scene are islands as large
  // as any, so they stay.
  removeStray(share) {
    const n = this.count, scope = this.scope;
    const grid = buildGrid(this.data.position, 3); // wide cells: the points of one surface touch across them
    const cells = grid.start.length - 1;
    const island = new Int32Array(cells).fill(-1);
    const sizes = [];
    const stack = [];
    for (let c = 0; c < cells; c++) {
      if (island[c] >= 0 || grid.start[c + 1] === grid.start[c]) continue;
      const id = sizes.length;
      let size = 0;
      island[c] = id;
      stack.push(c);
      while (stack.length) {
        const cell = stack.pop();
        size += grid.start[cell + 1] - grid.start[cell];
        around(grid, cell, (other) => {
          if (island[other] < 0 && grid.start[other + 1] > grid.start[other]) {
            island[other] = id;
            stack.push(other);
          }
        });
      }
      sizes.push(size);
    }
    const least = Math.max(3, n * share);
    const cellOf = grid.cellOf;
    const stray = (i) => sizes[island[cellOf[i]]] < least && (!scope || scope[i] !== 0);
    let count = 0;
    for (let i = 0; i < n; i++) count += stray(i) ? 1 : 0;
    if (!count) return 'No stray points found.';
    if (count === n) return 'That would remove every point.';
    this.remember(KEYS, false);
    this.keepPoints((i) => !stray(i));
    this.countSelected();
    this.rebuild();
    return `Removed ${count.toLocaleString()} stray points.`;
  }

  // Keeps every other point, picked evenly: half the file, the same scene.
  thin() {
    const scope = this.scope, n = this.count;
    if (n < 2000) return 'Too few points left to thin out.';
    this.remember(KEYS, false);
    const removed = this.keepPoints((i) => (scope && !scope[i]) || (Math.imul(i, 2654435761) >>> 16) & 1);
    this.countSelected();
    this.rebuild();
    return `Thinned out: ${removed.toLocaleString()} points removed.`;
  }

  // ───────────── saving

  // The edited scene as a .glb file, the cameras still in it.
  exportBlob() {
    return new Blob(writeSceneGlb(this.data, this.viewer.cameras), { type: 'model/gltf-binary' });
  }

  dispose() {
    for (const [type, fn] of Object.entries(this.handlers)) this.canvas.removeEventListener(type, fn);
    this.viewer.controls.removeEventListener('change', this.onCamera);
    this.setTool('orbit');
    this.ring.remove();
    this.box.remove();
    if (this.pickTarget) this.pickTarget.dispose();
  }
}
