// anything-to-3d — the trimmer at work, away from the page: a module worker.
// It is sent { input, options } (see trimMesh() in trim.js) for a mesh, or
// { points: { position, color }, target } for a point cloud, and answers with
// { type: 'progress', text, share } as it goes, and then { type: 'done', result }
// or { type: 'error', message }. For points the result is { kept: the numbers
// of the points that stay, in their order, even: whether they are spread evenly }.

import { trimMesh } from './trim.js';

// meshoptimizer's simplifier and remesher (vendor/meshoptimizer), WebAssembly inside its module
let simplifier = null;
async function getSimplifier() {
  if (!simplifier) {
    const { MeshoptSimplifier } = await import('./vendor/meshoptimizer/meshopt_simplifier.js');
    await MeshoptSimplifier.ready;
    simplifier = MeshoptSimplifier;
  }
  return simplifier;
}

// Which `target` of the points stay. meshoptimizer picks them spread evenly
// over the scene, and keeps points of different colours apart; where it has
// no room for that many points, every one has the same chance to stay.
async function thinPoints({ position, color }, target, say) {
  const n = position.length / 3;
  target = Math.max(1, Math.min(n, Math.round(target)));
  say('Choosing the points to keep…', 0.1);
  try {
    const tool = await getSimplifier();
    let colours = null;
    if (color && color.length === n * 3) {
      colours = new Float32Array(n * 3);
      for (let i = 0; i < colours.length; i++) colours[i] = color[i] / 255;
    }
    const kept = colours ? tool.simplifyPoints(position, 3, target, colours, 3, 1e-2) : tool.simplifyPoints(position, 3, target);
    if (kept.length) {
      // it stops at the grid that comes to no more than was asked for, often a fifth short of it: the rest by chance
      const all = new Uint32Array(target);
      all.set(kept);
      const taken = new Uint8Array(n);
      for (let i = 0; i < kept.length; i++) taken[kept[i]] = 1;
      pick(n, target, taken, all, kept.length);
      return { kept: all.sort(), even: true };
    }
  } catch (err) {
    console.warn(err);
  }
  const kept = new Uint32Array(target);
  pick(n, target, new Uint8Array(n), kept, 0);
  return { kept, even: false };
}

// Fills `kept` from `at` up with points that are not taken yet, each with the
// same chance, in their order (selection sampling).
function pick(n, target, taken, kept, at) {
  let free = n - at, seed = 0x9e3779b9;
  for (let i = 0; i < n && at < target; i++) {
    if (taken[i]) continue;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    if ((seed / 4294967296) * free < target - at) kept[at++] = i;
    free--;
  }
}

self.onmessage = async (e) => {
  const { input, options, points, target } = e.data;
  const say = (text, share) => self.postMessage({ type: 'progress', text, share });
  try {
    if (points) {
      const result = await thinPoints(points, target, say);
      self.postMessage({ type: 'done', result }, [result.kept.buffer]);
      return;
    }
    const tools = { say, simplifier: await getSimplifier() };
    const result = await trimMesh(input, options, tools);
    const buffers = new Set();
    const collect = (value) => {
      if (ArrayBuffer.isView(value)) buffers.add(value.buffer);
      else if (value && typeof value === 'object' && !Array.isArray(value)) Object.values(value).forEach(collect);
    };
    collect(result);
    self.postMessage({ type: 'done', result }, [...buffers]);
  } catch (err) {
    console.error(err);
    self.postMessage({ type: 'error', message: err instanceof RangeError ? 'Not enough memory for that here.' : err.message || String(err) });
  }
};
