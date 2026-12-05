// anything-to-3d — the trimmer at work, away from the page: a module worker.
// It is sent { input, options } (see trimMesh() in trim.js) and answers with
// { type: 'progress', text, share } as it goes, and then { type: 'done', result }
// or { type: 'error', message }.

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

self.onmessage = async (e) => {
  const { input, options } = e.data;
  const say = (text, share) => self.postMessage({ type: 'progress', text, share });
  try {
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
