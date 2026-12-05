// anything-to-3d — the editor. An ES module, imported by script.js the first
// time "Edit" is opened. It takes over the point cloud in the viewer (an object
// that came as a mesh is turned into points for it, sampled from its surface), selects
// parts of it with the pointer, crops, deletes, recolours and cleans it, says
// moves, turns and resizes the selected part, says
// what its surfaces are made of, moves, adds and removes the cameras of the
// motion route, turns the points into a triangle mesh, trims a mesh down to a
// size a browser or a phone can hold (trim.js, in a worker), and writes the
// scene out as a new .glb with the cameras (the motion route) still in it.

import * as THREE from 'three';
import { knownNormals, keepNormals } from './viewer.js';
import { MATERIALS, buildGrid, around, linear16, gltfMaterial, packGlb, meshFromPoints, meshGlb, meshPly, meshStl } from './surface.js';
import { trimmedGlb, trimmedObj, estimateGlb } from './trim.js';

const SEL = '_sel'; // as in viewer.js
const MAT = '_mat';
const UNDO_STEPS = 12;
const UNDO_BYTES = 600 * 1024 * 1024;
const KEYS = ['position', 'color', 'material', 'sel'];
const GRAB = 14; // how near the pointer has to be to a camera to take hold of it, CSS pixels

const cloneCameras = (cameras) => cameras.map((c) => ({ ...c, matrix: Array.from(c.matrix) }));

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

// The object tool: from `seed` outwards through neighbouring points, as far
// as there are any - all of what hangs together, whatever its colours.
// Returns how many points that is.
function selectIsland(grid, sel, seed, value) {
  const seen = new Uint8Array(grid.start.length - 1);
  const stack = [grid.cellOf[seed]];
  seen[stack[0]] = 1;
  let count = 0;
  while (stack.length) {
    const cell = stack.pop();
    for (let k = grid.start[cell]; k < grid.start[cell + 1]; k++) sel[grid.order[k]] = value;
    count += grid.start[cell + 1] - grid.start[cell];
    around(grid, cell, (other) => {
      if (seen[other] || grid.start[other + 1] === grid.start[other]) return;
      seen[other] = 1;
      stack.push(other);
    });
  }
  return count;
}

// A picture of the trimmer ({ size, data: RGBA }) as the bytes of a JPEG file.
async function jpegOf(texture) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = texture.size;
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(texture.data.buffer, texture.data.byteOffset, texture.data.length), texture.size, texture.size), 0, 0);
  const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.9));
  if (!blob) throw new Error('the picture could not be packed');
  return new Uint8Array(await blob.arrayBuffer());
}

// The scene as a binary glTF 2.0 file, laid out like the server's: the points
// as a POINTS primitive with COLOR_0 and, when there are cameras, each one as
// a small coloured pyramid and as a glTF camera node "frame_000", ...
// Points that are made of something go into a mesh of their own, "points_metal"
// with the material "surface:metal", which is how the viewer knows them again.
// Returns the parts of the file, for new Blob(parts, { type: 'model/gltf-binary' }).
export function writeSceneGlb(data, cameras, { generator = 'anything-to-3d editor' } = {}) {
  const p = data.position, n = p.length / 3, made = data.material;
  const lut = linear16();
  const counts = new Uint32Array(MATERIALS.length);
  if (made) for (let i = 0; i < n; i++) counts[made[i]]++;
  else counts[0] = n;
  const arrays = [];
  const json = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ nodes: [] }],
    nodes: [],
    meshes: [],
    materials: [gltfMaterial(0, true)],
    accessors: [],
  };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let m = 0; m < MATERIALS.length; m++) {
    const count = counts[m];
    if (!count) continue;
    const position = count === n ? p : new Float32Array(count * 3);
    const colors = new Uint16Array(count * 4);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0, o = 0; i < n; i++) {
      if (count !== n && made[i] !== m) continue;
      colors[o * 4] = lut[data.color[i * 3]];
      colors[o * 4 + 1] = lut[data.color[i * 3 + 1]];
      colors[o * 4 + 2] = lut[data.color[i * 3 + 2]];
      colors[o * 4 + 3] = 65535;
      for (let a = 0; a < 3; a++) {
        const v = p[i * 3 + a];
        if (count !== n) position[o * 3 + a] = v;
        if (v < lo[a]) lo[a] = v;
        if (v > hi[a]) hi[a] = v;
      }
      o++;
    }
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], lo[a]);
      max[a] = Math.max(max[a], hi[a]);
    }
    const name = m === 0 ? 'points' : 'points_' + MATERIALS[m].id;
    let material = 0;
    if (m > 0) material = json.materials.push(gltfMaterial(m, true)) - 1;
    json.accessors.push(
      { bufferView: arrays.length, componentType: 5126, count, type: 'VEC3', min: lo.map(Math.fround), max: hi.map(Math.fround) },
      { bufferView: arrays.length + 1, componentType: 5123, normalized: true, count, type: 'VEC4' }
    );
    arrays.push(position, colors);
    json.meshes.push({ name, primitives: [{ attributes: { POSITION: json.accessors.length - 2, COLOR_0: json.accessors.length - 1 }, material, mode: 0 }] });
    json.scenes[0].nodes.push(json.nodes.push({ mesh: json.meshes.length - 1, name }) - 1);
  }
  const nc = cameras.length;
  let indexView = -1;
  if (nc) {
    const reach = 0.04 * Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.5, 1e-6);
    const pos = new Float32Array(nc * 15), col = new Uint16Array(nc * 20), idx = new Uint32Array(nc * 12);
    const cmin = [Infinity, Infinity, Infinity], cmax = [-Infinity, -Infinity, -Infinity];
    const v = new THREE.Vector3(), m = new THREE.Matrix4(), colour = new THREE.Color();
    json.cameras = [];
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
    }
    const first = json.accessors.length;
    json.accessors.push(
      { bufferView: arrays.length, componentType: 5126, count: nc * 5, type: 'VEC3', min: cmin.map(Math.fround), max: cmax.map(Math.fround) },
      { bufferView: arrays.length + 1, componentType: 5123, normalized: true, count: nc * 5, type: 'VEC4' },
      { bufferView: arrays.length + 2, componentType: 5125, count: nc * 12, type: 'SCALAR' }
    );
    indexView = arrays.length + 2;
    arrays.push(pos, col, idx);
    json.meshes.push({ name: 'cameras', primitives: [{ attributes: { POSITION: first, COLOR_0: first + 1 }, indices: first + 2, material: 0, mode: 4 }] });
    json.scenes[0].nodes.push(json.nodes.push({ mesh: json.meshes.length - 1, name: 'cameras' }) - 1);
    for (let c = 0; c < nc; c++) {
      json.scenes[0].nodes.push(json.nodes.push({ name: 'frame_' + String(c).padStart(3, '0'), camera: c, matrix: Array.from(cameras[c].matrix) }) - 1);
    }
  }
  return packGlb(json, arrays, (i) => i === indexView);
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
    this.mesh = null; // the scene as triangles, once it was asked for
    this.trimmed = null; // a mesh made smaller: { mesh, material, picture }
    this.trimWorker = null; // stops the trimmer while it is at work
    this.angles = null; // the camera as it was when the angle sliders stood at zero
    this.angleEpoch = 0; // counts up whenever those sliders have to go back to zero
    this.adjusting = false;
    this.moving = null; // the selection while it is being moved: see beginMove()
    this.say = () => {}; // a line for the status, from where the pointer is at work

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
      wheel: (e) => this.wheel(e),
    };
    // before the viewer's own handlers: taking hold of a camera must not turn the scene too
    for (const [type, fn] of Object.entries(this.handlers)) this.canvas.addEventListener(type, fn, true);
  }

  // ───────────── the scene

  // Takes over the scene the viewer is showing.
  open() {
    const viewer = this.viewer;
    // an object that came as a mesh is edited as points
    if (viewer.solid && !viewer.setAsPoints(true)) return false;
    if (!viewer.cloud || !viewer.data) return false;
    if (viewer.cloud === this.cloud) return true;
    this.cloud = viewer.cloud;
    this.data = { position: viewer.data.position, color: viewer.data.color, material: viewer.data.material };
    this.sel = new Uint8Array(this.data.position.length / 3);
    this.cancelTrim(); // a mesh of the scene before this one may still be at the trimmer's
    this.mesh = null;
    this.trimmed = null;
    this.edited = false;
    this.moving = null;
    this.dropAngles();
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
    // the mesh was made of the points as they were
    if (this.mesh || this.trimmed) {
      this.mesh = null;
      this.trimmed = null;
      this.viewer.hideMesh();
    }
    this.report();
  }

  report() {
    const camera = this.cameras[this.viewer.selected];
    this.onChange({
      points: this.count,
      selected: this.selected,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      dirty: this.dirty,
      cameras: this.cameras.length,
      camera: camera ? this.viewer.selected : -1,
      fov: camera ? THREE.MathUtils.radToDeg(camera.yfov) : 0,
      angleEpoch: this.angleEpoch,
      mesh: this.mesh ? { vertices: this.mesh.position.length / 3, triangles: this.mesh.index.length / 3 } : null,
      trimmed: this.trimmed ? this.trimmed.mesh.counts : null,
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
      if (key === 'cameras') {
        entry.cameras = cloneCameras(this.cameras);
        entry.camera = this.viewer.selected;
        continue;
      }
      const array = key === 'sel' ? this.sel : this.data[key];
      if (key !== 'sel') this.edited = true; // the points are no longer those of the object as it arrived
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
    this.endMove();
    const entry = from.pop();
    if (!entry) return;
    const back = { bytes: entry.bytes };
    let points = false;
    if (entry.cameras) {
      back.cameras = this.viewer.cameras;
      back.camera = this.viewer.selected;
      this.viewer.cameras = entry.cameras;
      this.viewer.selected = entry.camera;
      this.dropAngles();
      this.viewer.buildRoute();
    }
    for (const key of KEYS) {
      if (!entry[key]) continue;
      points = true;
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
    if (points) {
      this.countSelected();
      this.rebuild();
    } else this.report();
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
    controls.enabled = true;
    this.canvas.style.cursor = '';
    // with the camera tool a drag still turns the scene, unless it starts on a camera
    if (tool === 'orbit' || tool === 'camera') {
      controls.mouseButtons = { ...this.orbitButtons };
      controls.touches = { ...this.orbitTouches };
    } else {
      // the left button and one finger select; the right button and two fingers turn the scene
      controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
      controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_ROTATE };
    }
    this.endMove();
    const placing = tool === 'move' || tool === 'turn';
    if (placing) this.canvas.style.cursor = tool === 'move' ? 'move' : 'grab';
    this.stage.classList.toggle('selecting', tool !== 'orbit' && tool !== 'camera' && !placing);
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
      const mesh = viewer.mesh;
      if (mesh) {
        mesh.visible = false;
        viewer.cloud.visible = true;
      }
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
      if (mesh) {
        mesh.visible = true;
        viewer.cloud.visible = false;
      }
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
    if (this.tool === 'camera') {
      const hit = this.cameraAt(at);
      if (hit < 0) return; // the viewer turns the scene
      this.viewer.stopRoute();
      this.viewer.controls.enabled = false;
      this.viewer.controls.autoRotate = false;
      this.selectCamera(hit);
      this.stroke = { id: e.pointerId, start: at, last: at, camera: hit, moved: false };
      this.canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (this.mesh || this.trimmed) return; // the points are not in sight
    if (this.tool === 'move' || this.tool === 'turn') {
      if (!this.selected) {
        this.say('Select the part to move first, with Brush, Box or Wand.');
        return;
      }
      this.viewer.stopRoute();
      this.viewer.controls.autoRotate = false;
      // Shift is the other of the two
      this.stroke = { id: e.pointerId, start: at, last: at, place: (this.tool === 'turn') !== e.shiftKey ? 'turn' : 'move', moved: false };
      this.canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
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
    if (this.tool === 'object') {
      // a click selects the object under it; a drag moves what is selected (Shift: turns it)
      this.stroke = { id: e.pointerId, start: at, last: at, value, object: true, place: e.shiftKey ? 'turn' : 'move', moved: false };
      this.canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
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
    if (this.tool === 'camera' && !stroke && this.active) this.canvas.style.cursor = this.cameraAt(at) >= 0 ? 'move' : '';
    if (!stroke || stroke.id !== e.pointerId) return;
    if (stroke.place) {
      if (!stroke.moved && Math.hypot(at.x - stroke.start.x, at.y - stroke.start.y) < 3) return;
      // dragging with nothing selected takes the object under the pointer along
      if (!stroke.moved && stroke.object && !this.selected) this.selectObject(stroke.start, 255);
      if (!stroke.moved && !this.beginMove()) return;
      stroke.moved = true;
      this.dragSelection(stroke, at);
    } else if (stroke.camera !== undefined) {
      if (!stroke.moved && Math.hypot(at.x - stroke.start.x, at.y - stroke.start.y) < 3) return;
      if (!stroke.moved) this.remember(['cameras']);
      stroke.moved = true;
      this.dragCamera(stroke.camera, at);
    } else if (this.tool === 'brush') {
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
    if (stroke.place) {
      if (stroke.moved) {
        this.endMove();
        this.say(`${stroke.place === 'turn' ? 'Turned' : 'Moved'} ${this.selected.toLocaleString()} points. Undo puts them back.`);
      } else if (stroke.object && e.type === 'pointerup') this.selectObject(stroke.start, stroke.value);
      return;
    }
    if (stroke.camera !== undefined) {
      this.viewer.controls.enabled = true;
      if (stroke.moved) this.dropAngles();
      this.report();
      return;
    }
    if (this.tool === 'box' && e.type === 'pointerup') this.selectBox(stroke.start, stroke.last, stroke.value);
  }

  // The object tool's click: all that hangs together with the point under `at`.
  selectObject(at, value) {
    const point = this.pick(at.x, at.y);
    const seed = point ? nearestPoint(this.data.position, point.x, point.y, point.z) : -1;
    if (seed < 0) return;
    const count = selectIsland(this.neighbours(), this.sel, seed, value);
    this.selectionChanged();
    this.say(
      value ? `Selected an object of ${count.toLocaleString()} points${count === this.count ? ': everything here hangs together' : ''}. Drag moves it, Shift-drag turns it, Shift and the wheel resize it. Click another to add it.`
        : `Took away an object of ${count.toLocaleString()} points.`
    );
  }

  // Shift and the wheel: the selected part larger or smaller, whatever the
  // tool. The turns of one go at the wheel are one step for Undo.
  wheel(e) {
    if (!e.shiftKey || this.tool === 'orbit' || !this.active || !this.selected || this.mesh || this.trimmed || this.stroke) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // the view does not zoom meanwhile
    if (!this.moving || !this.moving.wheel) {
      if (!this.beginMove()) return;
      this.moving.wheel = 1;
    }
    const delta = (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 33 : 1); // some browsers turn Shift and the wheel into a sideways scroll
    const factor = (this.moving.wheel = Math.min(20, Math.max(0.05, this.moving.wheel * Math.exp(-delta * 0.0012))));
    this.resizeSelection(factor);
    this.say(`${Math.round(factor * 100)}% of its size.`);
    clearTimeout(this.wheelTimer);
    this.wheelTimer = setTimeout(() => {
      if (!this.moving || !this.moving.wheel) return;
      this.endMove();
      this.say(`Resized ${this.selected.toLocaleString()} points to ${Math.round(factor * 100)}%. Undo puts them back.`);
    }, 450);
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

  // ───────────── placing the selection: moved, turned, made larger or smaller

  // Takes hold of the selected points as they are now. Until endMove(), every
  // placeSelection() starts from here again, so a drag never adds up its own
  // rounding. False when there is nothing to take hold of.
  beginMove() {
    this.endMove();
    if (!this.selected || this.mesh || this.trimmed) return false;
    const p = this.data.position, sel = this.sel, n = this.selected;
    const facing = knownNormals(p);
    this.remember(['position'], true);
    // the way the surface faces is turned along with the points: Undo needs it as it was
    if (facing) keepNormals(this.undoStack[this.undoStack.length - 1].position, facing.slice());
    const index = new Uint32Array(n), base = new Float32Array(n * 3), normals = facing ? new Int8Array(n * 3) : null;
    let x = 0, y = 0, z = 0;
    for (let i = 0, o = 0; i < sel.length; i++) {
      if (!sel[i]) continue;
      index[o] = i;
      x += base[o * 3] = p[i * 3];
      y += base[o * 3 + 1] = p[i * 3 + 1];
      z += base[o * 3 + 2] = p[i * 3 + 2];
      if (facing) normals.set(facing.subarray(i * 3, i * 3 + 3), o * 3);
      o++;
    }
    this.moving = { index, base, normals, facing, centre: new THREE.Vector3(x / n, y / n, z / n) };
    return true;
  }

  // matrix: where the points taken hold of go, in the cloud's coordinates (a move, a turn, one scale for all axes)
  placeSelection(matrix) {
    const { index, base, normals, facing } = this.moving;
    const p = this.data.position, e = matrix.elements, n = index.length;
    const s = Math.hypot(e[0], e[1], e[2]) || 1;
    for (let o = 0; o < n; o++) {
      const i = index[o] * 3, b = o * 3;
      const x = base[b], y = base[b + 1], z = base[b + 2];
      p[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
      p[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      p[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
      if (normals) {
        const nx = normals[b], ny = normals[b + 1], nz = normals[b + 2];
        facing[i] = Math.round((e[0] * nx + e[4] * ny + e[8] * nz) / s);
        facing[i + 1] = Math.round((e[1] * nx + e[5] * ny + e[9] * nz) / s);
        facing[i + 2] = Math.round((e[2] * nx + e[6] * ny + e[10] * nz) / s);
      }
    }
    const g = this.cloud.geometry;
    g.getAttribute('position').needsUpdate = true;
    if (normals && g.getAttribute('normal')) g.getAttribute('normal').needsUpdate = true;
    this.pickStale = true;
    this.viewer.dirty = true;
  }

  endMove() {
    if (!this.moving) return;
    this.moving = null;
    this.grid = null;
    this.changed();
  }

  // The drag of the Move and Turn tools. Moving goes across the picture, at
  // the depth the part is at; turning is about the part's own middle, the way
  // the pointer pushes it. Looking from another side reaches the other directions.
  dragSelection(stroke, at) {
    const { camera } = this.viewer;
    const toWorld = this.cloud.matrixWorld;
    const middle = this.moving.centre.clone().applyMatrix4(toWorld);
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0), up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    const dx = at.x - stroke.start.x, dy = at.y - stroke.start.y;
    const world = new THREE.Matrix4();
    if (stroke.place === 'turn') {
      const q = new THREE.Quaternion().setFromAxisAngle(up, dx * 0.008).multiply(new THREE.Quaternion().setFromAxisAngle(right, dy * 0.008));
      world.makeTranslation(middle.x, middle.y, middle.z).multiply(new THREE.Matrix4().makeRotationFromQuaternion(q)).multiply(new THREE.Matrix4().makeTranslation(-middle.x, -middle.y, -middle.z));
    } else {
      let depth = -middle.clone().applyMatrix4(camera.matrixWorldInverse).z;
      if (!(depth > 1e-6)) depth = camera.position.distanceTo(this.viewer.controls.target);
      const pixel = (2 * depth * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / (this.canvas.clientHeight || 1);
      const by = right.multiplyScalar(dx * pixel).addScaledVector(up, -dy * pixel);
      world.makeTranslation(by.x, by.y, by.z);
    }
    this.placeSelection(new THREE.Matrix4().copy(toWorld).invert().multiply(world).multiply(toWorld));
  }

  // factor: how many times its size the selection becomes, about its own
  // middle. Called over and over while a slider moves; endMove() settles it.
  resizeSelection(factor) {
    if (!this.moving && !this.beginMove()) return false;
    const c = this.moving.centre;
    this.placeSelection(new THREE.Matrix4().makeTranslation(c.x, c.y, c.z).multiply(new THREE.Matrix4().makeScale(factor, factor, factor)).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z)));
    return true;
  }

  // ───────────── operations. Each returns a sentence about what it did.

  // Keeps the points keep(i) says to, and the selection with them. Returns how many went.
  keepPoints(keep) {
    const p = this.data.position, c = this.data.color, made = this.data.material, old = this.sel, n = old.length;
    let kept = 0;
    for (let i = 0; i < n; i++) kept += keep(i) ? 1 : 0;
    if (kept === n || kept === 0) return n - kept;
    const position = new Float32Array(kept * 3), color = new Uint8Array(kept * 3), material = new Uint8Array(kept), sel = new Uint8Array(kept);
    // the surface the remaining points lie on is still the one that was worked out with their neighbours
    const facing = knownNormals(p), normals = facing ? new Int8Array(kept * 3) : null;
    for (let i = 0, o = 0; i < n; i++) {
      if (!keep(i)) continue;
      material[o] = made[i];
      if (facing) {
        normals[o * 3] = facing[i * 3];
        normals[o * 3 + 1] = facing[i * 3 + 1];
        normals[o * 3 + 2] = facing[i * 3 + 2];
      }
      position[o * 3] = p[i * 3];
      position[o * 3 + 1] = p[i * 3 + 1];
      position[o * 3 + 2] = p[i * 3 + 2];
      color[o * 3] = c[i * 3];
      color[o * 3 + 1] = c[i * 3 + 1];
      color[o * 3 + 2] = c[i * 3 + 2];
      sel[o++] = old[i];
    }
    this.data = { position, color, material };
    if (normals) keepNormals(position, normals);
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
    if (this.selected === this.count) return 'That would delete everything.';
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
    return this.selected ? 'Coloured the selection.' : 'Coloured all of it.';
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

  // ───────────── what the surface is made of

  // m: a number into MATERIALS; 0 gives the points back their own colours, with no light on them
  applyMaterial(m) {
    const material = MATERIALS[m];
    if (!material) return 'No such material.';
    this.remember(['material'], true);
    const made = this.data.material, scope = this.scope;
    for (let i = 0, n = this.count; i < n; i++) if (!scope || scope[i]) made[i] = m;
    if (m) this.viewer.needNormals();
    this.refresh(MAT);
    const what = this.selected ? 'The selection' : 'All of it';
    return m ? `${what} is now ${material.label.toLowerCase()}.` : `${what} has its own colours again, unlit.`;
  }

  // ───────────── the motion route and its cameras

  get cameras() {
    return this.viewer.cameras;
  }

  // the angle sliders start over from the camera as it now stands
  dropAngles() {
    this.angles = null;
    this.adjusting = false;
    this.angleEpoch++;
  }

  // the cameras were changed: drawn anew, with camera `select` held
  routeChanged(select = this.viewer.selected) {
    this.viewer.selected = Math.min(select, this.cameras.length - 1);
    this.viewer.buildRoute();
    this.dirty = true;
    this.report();
  }

  selectCamera(i) {
    if (i === this.viewer.selected) return;
    this.viewer.selected = i >= 0 && i < this.cameras.length ? i : -1;
    this.dropAngles();
    this.viewer.buildRoute();
    this.report();
  }

  // to the next camera along the route (step 1) or the one before (-1)
  stepCamera(step) {
    const n = this.cameras.length;
    if (!n) return 'The route has no cameras. Add one: it takes the place the view is seen from.';
    const now = this.viewer.selected;
    this.selectCamera(now < 0 ? (step > 0 ? 0 : n - 1) : (now + step + n) % n);
    return `Camera ${this.viewer.selected + 1} of ${n}.`;
  }

  // the camera whose place is drawn under a spot on the canvas (CSS pixels), or -1
  cameraAt(at) {
    const viewer = this.viewer, poses = viewer.poses || [];
    if (!viewer.route || !viewer.route.visible) return -1;
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    const v = new THREE.Vector3();
    let best = -1, bestD = GRAB;
    viewer.camera.updateMatrixWorld();
    for (let i = 0; i < poses.length; i++) {
      v.copy(poses[i].position).project(viewer.camera);
      if (v.z < -1 || v.z > 1) continue;
      const d = Math.hypot(((v.x + 1) / 2) * w - at.x, ((1 - v.y) / 2) * h - at.y);
      // of two as near, the one that is held
      if (d < bestD || (d < GRAB && i === viewer.selected)) {
        best = i;
        bestD = i === viewer.selected ? -1 : d;
      }
    }
    return best;
  }

  // Moves a camera to where the pointer is, at the distance from the eye it already has.
  dragCamera(i, at) {
    const viewer = this.viewer, camera = this.cameras[i];
    const w = this.canvas.clientWidth || 1, h = this.canvas.clientHeight || 1;
    const v = new THREE.Vector3(camera.matrix[12], camera.matrix[13], camera.matrix[14]).applyMatrix4(viewer.model.matrixWorld).project(viewer.camera);
    v.set((at.x / w) * 2 - 1, 1 - (at.y / h) * 2, v.z).unproject(viewer.camera).applyMatrix4(new THREE.Matrix4().copy(viewer.model.matrixWorld).invert());
    camera.matrix[12] = v.x;
    camera.matrix[13] = v.y;
    camera.matrix[14] = v.z;
    this.routeChanged();
  }

  // A new camera where the view is seen from, after the one that is held (or at the end).
  addCamera() {
    if (this.viewer.flight) this.viewer.stopRoute();
    this.remember(['cameras']);
    const at = this.viewer.selected >= 0 ? this.viewer.selected + 1 : this.cameras.length;
    this.cameras.splice(at, 0, this.viewer.viewCamera());
    this.dropAngles();
    this.routeChanged(at);
    const n = this.cameras.length;
    return n === 1 ? 'Camera 1 placed. Move the view to the next place and add another: two make a route.' : `Camera ${at + 1} of ${n} placed where the view is.`;
  }

  deleteCamera() {
    const i = this.viewer.selected;
    if (i < 0) return 'Pick a camera first: click one in the scene, or step through them.';
    this.remember(['cameras']);
    this.cameras.splice(i, 1);
    this.dropAngles();
    this.routeChanged(Math.min(i, this.cameras.length - 1));
    return `Camera deleted: ${this.cameras.length} left.`;
  }

  // the held camera goes to where the view is seen from, and looks where the view looks
  cameraFromView() {
    const camera = this.cameras[this.viewer.selected];
    if (!camera) return 'Pick a camera first.';
    this.remember(['cameras']);
    camera.matrix = this.viewer.viewCamera().matrix;
    this.dropAngles();
    this.routeChanged();
    return `Camera ${this.viewer.selected + 1} now stands where the view is.`;
  }

  lookThrough() {
    if (this.viewer.selected < 0) return 'Pick a camera first.';
    this.viewer.controls.autoRotate = false;
    this.viewer.lookThrough(this.viewer.selected);
    return `Looking through camera ${this.viewer.selected + 1}. Turn the view, then "Set from view" to keep the new angle.`;
  }

  // The angle sliders. pan, tilt, roll: degrees from where the camera pointed
  // when the sliders stood at zero; fov: its field of view, degrees.
  adjustCamera({ pan = 0, tilt = 0, roll = 0, fov }) {
    const i = this.viewer.selected, camera = this.cameras[i];
    if (!camera) return;
    if (!this.adjusting) {
      this.remember(['cameras']);
      this.adjusting = true;
    }
    const m = new THREE.Matrix4().fromArray(camera.matrix);
    const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3();
    m.decompose(position, quaternion, scale);
    if (!this.angles) this.angles = { quaternion: quaternion.clone() };
    const rad = THREE.MathUtils.degToRad;
    // to the right, upwards, clockwise - as seen through the camera
    quaternion.copy(this.angles.quaternion).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(rad(tilt), rad(-pan), rad(-roll), 'YXZ')));
    camera.matrix = m.compose(position, quaternion, scale.set(1, 1, 1)).toArray();
    if (fov) camera.yfov = rad(Math.min(150, Math.max(5, fov)));
    this.viewer.buildRoute();
    this.dirty = true;
  }

  // a slider was let go: the next move of one is a new step to undo
  endAdjust() {
    this.adjusting = false;
    this.report();
  }

  removeRoute() {
    if (!this.cameras.length) return 'There is no route to remove.';
    this.remember(['cameras']);
    this.viewer.cameras = [];
    this.dropAngles();
    this.routeChanged(-1);
    return 'Route removed.';
  }

  reverseRoute() {
    if (this.cameras.length < 2) return 'A route needs two cameras.';
    this.remember(['cameras']);
    const held = this.viewer.selected;
    this.cameras.reverse();
    this.dropAngles();
    this.routeChanged(held < 0 ? -1 : this.cameras.length - 1 - held);
    return 'The route now runs the other way.';
  }

  // Evens out the shake: every camera but the first and last moves and turns halfway to the middle of its two neighbours.
  smoothRoute() {
    const n = this.cameras.length;
    if (n < 3) return 'A route needs three cameras to be smoothed.';
    this.remember(['cameras']);
    const one = new THREE.Vector3(1, 1, 1), s = new THREE.Vector3();
    const poses = this.cameras.map((camera) => {
      const position = new THREE.Vector3(), quaternion = new THREE.Quaternion();
      new THREE.Matrix4().fromArray(camera.matrix).decompose(position, quaternion, s);
      return { position, quaternion };
    });
    for (let i = 1; i < n - 1; i++) {
      const position = poses[i - 1].position.clone().add(poses[i + 1].position).multiplyScalar(0.25).addScaledVector(poses[i].position, 0.5);
      const quaternion = poses[i].quaternion.clone().slerp(poses[i - 1].quaternion.clone().slerp(poses[i + 1].quaternion, 0.5), 0.5);
      this.cameras[i].matrix = new THREE.Matrix4().compose(position, quaternion, one).toArray();
    }
    this.dropAngles();
    this.routeChanged();
    return 'Route smoothed. Press again for more.';
  }

  // A new route: a full circle about the point the view turns on, at the
  // distance and height the view is seen from, every camera looking at that point.
  circleRoute(count = 24) {
    const viewer = this.viewer;
    if (viewer.flight) viewer.stopRoute();
    this.remember(['cameras']);
    const target = viewer.controls.target.clone();
    const offset = viewer.camera.position.clone().sub(target);
    const like = this.cameras[0];
    const yfov = like ? like.yfov : THREE.MathUtils.degToRad(viewer.camera.fov), aspect = like ? like.aspect : 16 / 9;
    const toFile = new THREE.Matrix4().copy(viewer.model.matrixWorld).invert();
    const eye = new THREE.Object3D(), up = viewer.camera.up;
    const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3();
    const cameras = [];
    for (let k = 0; k < count; k++) {
      eye.position.copy(offset).applyAxisAngle(up, (k / count) * Math.PI * 2).add(target);
      eye.up.copy(up);
      eye.lookAt(target); // an Object3D looks along +z: turned about, it is a camera
      eye.rotateY(Math.PI);
      eye.updateMatrix();
      new THREE.Matrix4().multiplyMatrices(toFile, eye.matrix).decompose(position, quaternion, scale);
      cameras.push({ name: '', matrix: new THREE.Matrix4().compose(position, quaternion, scale.set(1, 1, 1)).toArray(), yfov, aspect });
    }
    cameras.push({ ...cameras[0], matrix: cameras[0].matrix.slice() }); // and round to where it began
    viewer.cameras = cameras;
    this.dropAngles();
    this.routeChanged(-1);
    // the view stood on the circle: a step back and up, and all of it is in sight
    viewer.controls.autoRotate = false;
    viewer.camera.position.copy(target).addScaledVector(offset, 1.45).addScaledVector(up, offset.length() * 0.55);
    viewer.controls.update();
    viewer.dirty = true;
    return `A new route: a circle of ${count} cameras about what the view looks at. Play route flies it.`;
  }

  // ───────────── the scene as a 3D asset: a triangle mesh

  // detail: 0.5 coarse, 1 as fine as the points allow
  buildMesh(detail) {
    const mesh = meshFromPoints(this.data, { detail });
    if (!mesh.index.length) return 'The points are too few or too far apart to make a surface of.';
    this.trimmed = null;
    this.mesh = mesh;
    this.viewer.showMesh(mesh);
    this.pickStale = true;
    this.report();
    return `A mesh of ${(mesh.index.length / 3).toLocaleString()} triangles on ${(mesh.position.length / 3).toLocaleString()} vertices. Download it below, or go back to the points.`;
  }

  dropMesh() {
    this.mesh = null;
    this.trimmed = null;
    this.viewer.hideMesh();
    this.pickStale = true;
    this.report();
  }

  // ───────────── a mesh made smaller: the trimmer

  // What there is to trim: the mesh the points were converted to, if one is in
  // sight; or else the object as it arrived, a mesh already. A sentence when there is neither.
  trimSource() {
    const built = this.mesh;
    if (built) {
      const group = built.groups[0], made = group ? MATERIALS[group.material] : MATERIALS[0];
      return {
        input: { position: built.position.slice(), index: built.index.slice(), color: built.color.slice(), mr: null },
        material: { name: 'surface:' + made.id, metallic: made.metal, roughness: made.rough, unlit: !group || group.material === 0 },
        what: 'the mesh made of the points',
      };
    }
    if (this.viewer.solid && this.edited) return 'The points were edited: convert them to a mesh first (3D asset, above), and that mesh is trimmed.';
    const solid = this.viewer.solidArrays();
    if (!solid) return 'Trim works on a mesh. Convert the points to one first (3D asset, above).';
    return { input: { position: solid.position, index: solid.index, color: solid.color, mr: solid.mr }, material: solid.material, what: 'the mesh as it arrived', sampled: solid.sampled };
  }

  // About how large the .glb of a trim with these options would be, in bytes, before it is made;
  // 0 when there is nothing here to trim. options: as for trim(), and tight.
  trimEstimate(options) {
    let before = 0, mr = false;
    if (this.mesh) before = this.mesh.index.length / 3;
    else if (this.viewer.solid && !this.edited) {
      this.viewer.solid.traverse((child) => {
        if (!child.isMesh) return;
        const g = child.geometry;
        before += Math.floor((g.index ? g.index.count : g.getAttribute('position').count) / 3);
        if (g.getAttribute('_metallic_roughness')) mr = true;
      });
    }
    return before ? estimateGlb({ ...options, before, mr }) : 0;
  }

  // options: { triangles, colours: 'vertex' | 'texture', textureSize }
  // say(text): called as the work goes on. Resolves with a sentence about what was made.
  async trim(options, say = () => {}) {
    const source = this.trimSource();
    if (typeof source === 'string') return source;
    const { material, what, sampled } = source;
    const before = source.input.index.length / 3;
    if (before <= options.triangles) return `It has ${before.toLocaleString()} triangles already: that is no more than was asked for.`;
    const epoch = (this.trimEpoch = (this.trimEpoch || 0) + 1);
    let result;
    try {
      result = await this.runTrim(source.input, options, say);
    } catch (e) {
      if (e.message === 'cancelled') return undefined;
      throw e;
    }
    if (epoch !== this.trimEpoch || !this.active) return undefined; // something else is in the viewer by now
    let picture = null;
    if (result.texture) {
      say('Packing the picture…');
      picture = await jpegOf(result.texture);
    }
    this.trimmed = { mesh: result, material, picture };
    this.viewer.showTrimmed(result, material);
    this.pickStale = true;
    this.report();
    const c = result.counts;
    const made = `${c.triangles.toLocaleString()} triangles`;
    const notes = [...result.notes];
    if (sampled && !result.texture) notes.push('Its colours were read off its texture at the vertices: as a picture they keep more.');
    return `Trimmed ${what}: ${before.toLocaleString()} triangles became ${made}${result.texture ? `, the colours in a picture of ${result.texture.size} × ${result.texture.size}` : ''}. ${notes.join(' ')}`.trim();
  }

  // one run of the worker
  runTrim(input, options, say) {
    return new Promise((resolve, reject) => {
      this.cancelTrim();
      const worker = new Worker(new URL('./trim-worker.js', import.meta.url), { type: 'module' });
      const end = () => {
        worker.terminate();
        if (this.trimWorker === stop) this.trimWorker = null;
      };
      const stop = () => {
        end();
        reject(new Error('cancelled'));
      };
      this.trimWorker = stop;
      worker.onmessage = (e) => {
        const message = e.data;
        if (message.type === 'progress') {
          say(message.text);
        } else if (message.type === 'done') {
          end();
          resolve(message.result);
        } else {
          end();
          reject(new Error(message.message));
        }
      };
      worker.onerror = (e) => {
        end();
        reject(new Error(e.message || 'the trimmer could not start'));
      };
      const buffers = [input.position.buffer, input.index.buffer];
      if (input.color) buffers.push(input.color.buffer);
      if (input.mr) buffers.push(input.mr.buffer);
      worker.postMessage({ input, options }, buffers);
    });
  }

  // stops the trimmer, if it is at work
  cancelTrim() {
    if (this.trimWorker) this.trimWorker();
  }

  // the trimmed mesh as a file. format: glb | obj; tight: the .glb in fewer bits (see trimmedGlb)
  trimBlob(format, tight = false) {
    if (!this.trimmed) return null;
    const { mesh, material, picture } = this.trimmed;
    if (format === 'obj') return new Blob(trimmedObj(mesh), { type: 'model/obj' });
    return new Blob(trimmedGlb(mesh, { picture, material, tight }), { type: 'model/gltf-binary' });
  }

  // format: glb | ply | stl
  meshBlob(format) {
    if (!this.mesh) return null;
    if (format === 'ply') return new Blob(meshPly(this.mesh), { type: 'application/octet-stream' });
    if (format === 'stl') return new Blob(meshStl(this.mesh), { type: 'model/stl' });
    return new Blob(meshGlb(this.mesh), { type: 'model/gltf-binary' });
  }

  // ───────────── saving

  // The edited scene as a .glb file, the cameras still in it.
  exportBlob() {
    return new Blob(writeSceneGlb(this.data, this.viewer.cameras), { type: 'model/gltf-binary' });
  }

  dispose() {
    for (const [type, fn] of Object.entries(this.handlers)) this.canvas.removeEventListener(type, fn, true);
    this.viewer.controls.removeEventListener('change', this.onCamera);
    this.setTool('orbit');
    this.cancelTrim();
    this.ring.remove();
    this.box.remove();
    if (this.pickTarget) this.pickTarget.dispose();
  }
}
