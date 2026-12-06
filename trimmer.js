// anything-to-3d — the Trim tab. An ES module, imported by script.js the first
// time "Trim" is opened. It makes what is in the viewer small enough for a
// browser or a phone: a mesh keeps far fewer triangles (trim.js, in a worker),
// a point cloud far fewer points. What is in the viewer stays as it is, the
// "before"; the trimmed version is shown beside it in a viewer of its own, the
// "after", and the two are seen from the same place: turn one, and the other
// turns with it. Before any of it is made, the tab says about how large the
// file will be, and can choose the numbers that fit a size given to it.

import { Viewer } from './viewer.js';
import { MATERIALS } from './surface.js';
import { writeSceneGlb } from './editor.js';
import { trimmedGlb, trimmedObj, estimateParts } from './trim.js';

// the fewest a trim may be asked for
export const LEAST = { mesh: 200, points: 1000 };
// what writeSceneGlb() writes for a point: its place in 12 bytes, its colour in 8
const POINT_BYTES = 20;
// the choices of colours, from the one that keeps the most to the smallest
const COLOURS = [
  { colours: 'texture', textureSize: 2048 },
  { colours: 'texture', textureSize: 1024 },
  { colours: 'vertex', textureSize: 1024 },
];

// A picture of the trimmer ({ size, data: RGBA }) as the bytes of a JPEG file.
async function jpegOf(texture) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = texture.size;
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(texture.data.buffer, texture.data.byteOffset, texture.data.length), texture.size, texture.size), 0, 0);
  const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.9));
  if (!blob) throw new Error('the picture could not be packed');
  return new Uint8Array(await blob.arrayBuffer());
}

// rounded down to two figures, so that what was fitted stays under its budget
function twoFigures(x) {
  if (x < 100) return Math.floor(x);
  const k = Math.pow(10, Math.floor(Math.log10(x)) - 1);
  return Math.floor(x / k) * k;
}

export class Trimmer {
  // viewer: the Viewer showing the scene, the "before"; pane: the element the "after" is drawn in
  constructor(viewer, pane) {
    this.viewer = viewer;
    this.pane = pane;
    this.after = null; // the second Viewer, made when there is something to show in it
    this.source = null; // what there is to trim: see read()
    this.result = null; // what the last trim made: see run()
    this.stop = null; // stops the worker while it is at work
    this.epoch = 0;
    this.edges = false; // the faces of the trimmed mesh drawn as lines
    this.learned = {}; // how far off the estimate was for this source: see learn()
  }

  // ───────────── what there is to trim

  // Looks at what the viewer holds. editor: the Editor, if it holds this scene.
  // The source is, in this order: the mesh the points were converted to in the
  // editor; the object as it arrived, a mesh already (unless its points were
  // edited: then those are what there is); the points.
  // -> { kind: 'mesh' | 'points', from: 'built' | 'solid' | 'sampled' | 'points', count, vertices, cameras } or null.
  // What was made of a source stays while read() finds the same one again, unchanged.
  read(editor) {
    const v = this.viewer;
    let source = null;
    const built = editor ? editor.mesh : null;
    if (built && built.index.length) {
      const group = built.groups[0], made = group ? MATERIALS[group.material] : MATERIALS[0];
      source = {
        kind: 'mesh', from: 'built', key: built, count: built.index.length / 3, vertices: built.position.length / 3, color: true, mr: false,
        take: () => ({
          input: { position: built.position.slice(), index: built.index.slice(), color: built.color.slice(), mr: null },
          material: { name: 'surface:' + made.id, metallic: made.metal, roughness: made.rough, unlit: !group || group.material === 0 },
        }),
      };
    } else if (v.solid && v.model && !(editor && editor.edited)) {
      let count = 0, vertices = 0, mr = false;
      v.solid.traverse((child) => {
        if (!child.isMesh) return;
        const g = child.geometry, position = g.getAttribute('position');
        if (!position) return;
        vertices += position.count;
        count += Math.floor((g.index ? g.index.count : position.count) / 3);
        if (g.getAttribute('_metallic_roughness')) mr = true;
      });
      if (count) {
        source = {
          kind: 'mesh', from: 'solid', key: v.solid, count, vertices, color: true, mr,
          take: () => {
            const solid = v.solidArrays();
            return solid && { input: { position: solid.position, index: solid.index, color: solid.color, mr: solid.mr }, material: solid.material, sampled: solid.sampled };
          },
        };
        if (v.asPoints) v.setAsPoints(false); // the before is the mesh as it is
      }
    }
    if (!source && v.cloud && v.data && v.data.position.length) {
      source = { kind: 'points', from: v.solid ? 'sampled' : 'points', key: v.data.position, stamp: editor ? editor.version : 0, count: v.data.position.length / 3, vertices: 0, cameras: v.cameras.length };
    }
    if (!source || !this.source || source.key !== this.source.key || source.stamp !== this.source.stamp) this.drop();
    else source.color = this.source.color; // (known since the last trim of it)
    this.source = source;
    return source;
  }

  // forgets the trimmed version: the scene is another one, or was changed
  drop() {
    this.cancel();
    this.epoch++;
    this.result = null;
    this.learned = {};
    if (this.after) this.after.clear();
  }

  // ───────────── how large it would be

  // options: { count, colours: 'vertex' | 'texture', textureSize, tight }
  // -> { count, shape, picture, total (bytes), learned: the numbers were set right by a trim of this source }
  estimate(options) {
    const s = this.source;
    if (!s) return null;
    const count = Math.max(Math.min(LEAST[s.kind], s.count), Math.min(s.count, Math.round(options.count) || 0));
    if (s.kind === 'points') {
      const known = this.learned.points !== undefined;
      const shape = count * POINT_BYTES + (known ? this.learned.points : 1500 + s.cameras * 420);
      return { count, shape, picture: 0, total: shape, learned: known };
    }
    const raw = estimateParts({ before: s.count, triangles: count, colours: options.colours, textureSize: options.textureSize, tight: options.tight, color: s.color, mr: s.mr });
    const pictured = options.colours === 'texture' && s.color;
    const k = this.learned[this.kindOf(options)], p = pictured ? this.learned['picture' + options.textureSize] : undefined;
    const shape = Math.round(raw.shape * (k || 1)), picture = Math.round(raw.picture * (p || 1));
    return { count, shape, picture, total: shape + picture, learned: k !== undefined || p !== undefined };
  }

  kindOf(options) {
    return (options.colours === 'texture' && this.source.color ? 'texture' : 'vertex') + (options.tight ? '-tight' : '');
  }

  // After a trim, the estimate is set right by what came out: the shape and
  // the picture each by how far off they were. Only a trim that came to about
  // the number asked for says anything about the bytes a triangle takes.
  learn(result) {
    const s = this.source;
    if (result.kind === 'points') {
      this.learned.points = result.bytes - result.count * POINT_BYTES;
      return;
    }
    const o = result.options;
    const raw = estimateParts({ before: s.count, triangles: result.count, colours: result.mesh.texture ? 'texture' : 'vertex', textureSize: o.textureSize, tight: o.tight, color: s.color, mr: s.mr });
    const picture = result.picture ? result.picture.length : 0;
    const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
    if (raw.shape > 0) this.learned[(result.mesh.texture ? 'texture' : 'vertex') + (o.tight ? '-tight' : '')] = clamp((result.bytes - picture) / raw.shape, 0.4, 2.5);
    if (picture && raw.picture > 0) this.learned['picture' + result.mesh.texture.size] = clamp(picture / raw.picture, 0.1, 4);
  }

  // The numbers that come to no more than `budget` bytes: as many triangles
  // (or points) as it has room for. A mesh keeps the colours chosen in
  // `options` if a fair number of triangles fit beside them; if not, it goes
  // down to a smaller picture, to colours on the vertices and, last, to fewer bits.
  // -> the options that fit, or null when nothing does
  fit(budget, options) {
    const s = this.source;
    if (!s || !(budget > 0)) return null;
    const least = Math.min(LEAST[s.kind], s.count);
    const most = (o) => {
      if (this.estimate({ ...o, count: least }).total > budget) return 0;
      if (this.estimate({ ...o, count: s.count }).total <= budget) return s.count;
      let lo = least, hi = s.count;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (this.estimate({ ...o, count: mid }).total <= budget) lo = mid;
        else hi = mid;
      }
      return Math.max(least, twoFigures(lo));
    };
    if (s.kind === 'points') {
      const count = most(options);
      return count ? { ...options, count } : null;
    }
    const from = Math.max(0, COLOURS.findIndex((c) => c.colours === options.colours && (c.colours === 'vertex' || c.textureSize === options.textureSize)));
    const fair = Math.min(s.count, 5000); // a picture on fewer triangles than this is a poor trade
    let poor = null;
    for (const tight of options.tight ? [true] : [false, true]) {
      for (const choice of COLOURS.slice(s.color ? from : COLOURS.length - 1)) {
        const o = { ...options, ...choice, tight };
        const count = most(o);
        if (!count) continue;
        if (count >= fair) return { ...o, count };
        if (!poor || count > poor.count) poor = { ...o, count };
      }
    }
    return poor;
  }

  // ───────────── the trim

  // options: { count: how many triangles or points may stay, colours, textureSize, tight }
  // say(text): called as the work goes on. Resolves with { ok, text }: a sentence about
  // what was made (ok) or why nothing was; with undefined when it was stopped.
  async run(options, say = () => {}) {
    const source = this.source, v = this.viewer;
    if (!source) return { text: 'There is nothing in the viewer to trim.' };
    const mesh = source.kind === 'mesh', unit = mesh ? 'triangles' : 'points';
    const target = Math.max(1, Math.round(options.count));
    if (source.count <= target) return { text: `It has ${source.count.toLocaleString()} ${unit} already: that is no more than was asked for.` };
    this.cancel();
    const epoch = ++this.epoch;
    const started = performance.now();
    let made;
    try {
      if (mesh) {
        const taken = source.take();
        if (!taken) return { text: 'There is no mesh here to trim.' };
        const input = taken.input;
        source.color = !!input.color;
        const buffers = [input.position.buffer, input.index.buffer];
        if (input.color) buffers.push(input.color.buffer);
        if (input.mr) buffers.push(input.mr.buffer);
        const result = await this.work({ input, options: { triangles: target, colours: options.colours, textureSize: options.textureSize } }, buffers, say);
        if (epoch !== this.epoch) return undefined;
        let picture = null;
        if (result.texture) {
          say('Packing the picture…');
          picture = await jpegOf(result.texture);
        }
        const notes = [...result.notes];
        if (taken.sampled && !result.texture) notes.push('Its colours were read off its texture at the vertices: as a picture they keep more.');
        made = { kind: 'mesh', mesh: result, material: taken.material, picture, count: result.counts.triangles, vertices: result.counts.vertices, notes };
      } else {
        const data = v.data, cameras = v.cameras.map((camera) => ({ ...camera, matrix: [...camera.matrix] }));
        const { kept, even } = await this.work({ points: { position: data.position, color: data.color }, target }, [], say);
        if (epoch !== this.epoch) return undefined;
        const n = kept.length;
        const thin = { position: new Float32Array(n * 3), color: new Uint8Array(n * 3), material: new Uint8Array(n) };
        for (let i = 0; i < n; i++) {
          const k = kept[i];
          for (let a = 0; a < 3; a++) {
            thin.position[i * 3 + a] = data.position[k * 3 + a];
            thin.color[i * 3 + a] = data.color[k * 3 + a];
          }
          if (data.material) thin.material[i] = data.material[k];
        }
        made = { kind: 'points', data: thin, cameras, count: n, vertices: 0, notes: even ? [] : ['There was no room here to spread that many points evenly: they were picked by chance.'] };
      }
    } catch (e) {
      if (e.message === 'cancelled') return undefined;
      throw e;
    }
    if (epoch !== this.epoch || this.source !== source) return undefined; // something else is in the viewer by now
    Object.assign(made, { asked: target, before: source.count, options: { ...options }, seconds: (performance.now() - started) / 1000, sizes: {} });
    made.guess = this.estimate(options).total; // what was said before it was made
    this.result = made;
    made.bytes = this.size(!!options.tight);
    this.learn(made);
    this.show();
    const picture = mesh && made.mesh.texture ? `, the colours in a picture of ${made.mesh.texture.size} × ${made.mesh.texture.size}` : '';
    return { ok: true, text: `${source.count.toLocaleString()} ${unit} became ${made.count.toLocaleString()}${picture}.` }; // (its notes are in made.notes)
  }

  // one run of the worker
  work(message, transfer, say) {
    return new Promise((resolve, reject) => {
      this.cancel();
      const worker = new Worker(new URL('./trim-worker.js', import.meta.url), { type: 'module' });
      const end = () => {
        worker.terminate();
        if (this.stop === stop) this.stop = null;
      };
      const stop = () => {
        end();
        reject(new Error('cancelled'));
      };
      this.stop = stop;
      worker.onmessage = (e) => {
        const answer = e.data;
        if (answer.type === 'progress') {
          say(answer.text);
        } else if (answer.type === 'done') {
          end();
          resolve(answer.result);
        } else {
          end();
          reject(new Error(answer.message));
        }
      };
      worker.onerror = (e) => {
        end();
        reject(new Error(e.message || 'the trimmer could not start'));
      };
      worker.postMessage(message, transfer);
    });
  }

  get busy() {
    return !!this.stop;
  }

  // stops the trimmer, if it is at work
  cancel() {
    if (this.stop) this.stop();
  }

  // ───────────── the trimmed version as a file

  // format: glb | obj (a mesh only); tight: the .glb of a mesh in fewer bits (see trimmedGlb)
  blob(format = 'glb', tight = false) {
    const r = this.result;
    if (!r) return null;
    if (r.kind === 'points') return new Blob(writeSceneGlb(r.data, r.cameras), { type: 'model/gltf-binary' });
    if (format === 'obj') return new Blob(trimmedObj(r.mesh), { type: 'model/obj' });
    return new Blob(trimmedGlb(r.mesh, { picture: r.picture, material: r.material, tight }), { type: 'model/gltf-binary' });
  }

  // how many bytes its .glb has
  size(tight = false) {
    const r = this.result;
    if (!r) return 0;
    const key = r.kind === 'mesh' && tight ? 'tight' : 'plain';
    if (!r.sizes[key]) r.sizes[key] = this.blob('glb', tight).size;
    return r.sizes[key];
  }

  // ───────────── the after, beside the before

  // Puts the trimmed version into its pane, seen from where the scene is seen from.
  show() {
    const r = this.result, main = this.viewer;
    if (!r) return;
    if (!this.after) this.after = this.makeAfter();
    const after = this.after;
    if (!after.adopt(main)) return;
    if (r.kind === 'mesh') {
      after.edgesOn = this.edges;
      after.showTrimmed(r.mesh, r.material);
    } else {
      after.clay = main.clay;
      after.sizeFactor = main.sizeFactor;
      after.newCloud(r.data);
    }
  }

  // The second viewer. It has no will of its own: it shows what the first one
  // shows, from the same place; taken hold of, it leads the first one instead.
  makeAfter() {
    const main = this.viewer;
    const after = new Viewer(this.pane);
    after.setAutoRotate(false);
    after.follows = main;
    main.onRender = () => {
      if (after.model && !this.pane.hidden) after.copyView(main);
    };
    let spun = false;
    after.controls.addEventListener('start', () => {
      main.stopRoute();
      spun = main.controls.autoRotate;
      main.controls.autoRotate = false; // the two would pull at the view from both sides
    });
    after.controls.addEventListener('end', () => {
      if (spun) main.controls.autoRotate = this.spin ? this.spin() : true;
      spun = false;
    });
    after.controls.addEventListener('change', () => {
      if (!main.flight && after.model && !this.pane.hidden) main.copyView(after);
    });
    return after;
  }

  // the faces of the trimmed mesh drawn as lines over it, or not
  setEdges(on) {
    this.edges = on;
    if (this.after) this.after.setEdges(on);
  }

  dispose() {
    this.cancel();
    this.viewer.onRender = null;
    if (this.after) this.after.dispose();
    this.after = null;
  }
}
