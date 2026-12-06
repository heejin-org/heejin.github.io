// anything-to-3d — the trimmer: a mesh of a million triangles made into one a
// browser or a phone can hold. Plain typed-array code; the simplifier is
// handed in. It runs in trim-worker.js, away from the page.
//
// The way through it:
//   weld()         vertices at the same place become one
//   census()       how many of its edges are open, doubled or turned the wrong way
//   collapse()     a mesh that is whole has its edges collapsed, cheapest first,
//                  until the wanted number of triangles is left
//   rebuild()      a mesh with cracks in it has its surface built anew, closed,
//                  and that is collapsed (both are meshoptimizer's work, vendor/meshoptimizer)
//   colourFrom()   the colours of the mesh as it arrived, read back onto the new vertices
//   bakeTexture()  or painted into a picture, a patch for every face
//
// A mesh here is { position: Float32Array (3 per vertex), index: Uint32Array
// (3 per triangle) } and, per vertex, whatever of these it has:
// color (Uint8Array, sRGB, 3), mr (Uint8Array: metallic, roughness, 2).

// ───────────────────────────── vertices at the same place become one

// -> { position, index, from: Uint32Array (for each new vertex, one of the old ones it stands for) }
export function weld(position, index) {
  const n = position.length / 3;
  let size = 1;
  while (size < n * 2) size <<= 1;
  const table = new Int32Array(size).fill(-1);
  const map = new Uint32Array(n);
  const from = new Uint32Array(n);
  const bits = new Int32Array(position.buffer, position.byteOffset, n * 3); // the floats as they are: equal bits, equal place
  let count = 0;
  for (let i = 0; i < n; i++) {
    const x = bits[i * 3], y = bits[i * 3 + 1], z = bits[i * 3 + 2];
    let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (size - 1);
    for (;;) {
      const j = table[h];
      if (j < 0) {
        table[h] = count;
        from[count] = i;
        map[i] = count++;
        break;
      }
      const o = from[j] * 3;
      if (bits[o] === x && bits[o + 1] === y && bits[o + 2] === z) {
        map[i] = j;
        break;
      }
      h = (h + 1) & (size - 1);
    }
  }
  const out = new Float32Array(count * 3);
  for (let j = 0; j < count; j++) {
    const o = from[j] * 3;
    out[j * 3] = position[o];
    out[j * 3 + 1] = position[o + 1];
    out[j * 3 + 2] = position[o + 2];
  }
  // triangles that fell to a line or a point are left out
  const tris = index.length / 3;
  const idx = new Uint32Array(tris * 3);
  let k = 0;
  for (let t = 0; t < tris; t++) {
    const a = map[index[t * 3]], b = map[index[t * 3 + 1]], c = map[index[t * 3 + 2]];
    if (a === b || b === c || c === a) continue;
    idx[k++] = a;
    idx[k++] = b;
    idx[k++] = c;
  }
  return { position: out, index: idx.subarray(0, k), from: from.subarray(0, count) };
}

function triangleArea(p, a, b, c) {
  a *= 3; b *= 3; c *= 3;
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
  return Math.sqrt(x * x + y * y + z * z) * 0.5;
}

// ───────────────────────────── fewer triangles
//
// The work of meshoptimizer (vendor/meshoptimizer), which is handed in as
// `simplifier`. Two ways, by what the mesh is like:
//
// A mesh that is whole - every edge with its two triangles - has its edges
// collapsed, cheapest first, the colours counting too: the vertices that stay
// are vertices it had, and keep what they carried.
//
// A mesh with cracks in it cannot be treated so. What the server makes is often
// such a mesh: the faces of a grid of small cubes, thousands of them missing,
// doubled, back to back or turned the wrong way. Collapsing edges stalls on
// that (an open edge is an outline to be kept) and what comes of it is ragged.
// So its surface is built anew first: meshoptimizer's remesher lays the shape
// into a grid and gives back a closed surface around it, and that is collapsed.

// How the edges of a mesh are: -> { edges, open (one triangle), turned (two, facing against each other), crowded (three or more) }
export function census(index, nv) {
  // every edge twice, once from either end, in a table by its lower end
  const start = new Uint32Array(nv + 1);
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i], b = index[i + 1], c = index[i + 2];
    start[Math.min(a, b) + 1]++;
    start[Math.min(b, c) + 1]++;
    start[Math.min(c, a) + 1]++;
  }
  for (let i = 0; i < nv; i++) start[i + 1] += start[i];
  const fill = start.slice(0, nv), other = new Int32Array(index.length);
  for (let i = 0; i < index.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = index[i + k], b = index[i + ((k + 1) % 3)];
      // the higher end, negative when the edge runs down to the lower one
      if (a < b) other[fill[a]++] = b + 1;
      else other[fill[b]++] = -(a + 1);
    }
  }
  let edges = 0, open = 0, turned = 0, crowded = 0;
  for (let v = 0; v < nv; v++) {
    const from = start[v], to = start[v + 1];
    if (to - from > 1) other.subarray(from, to).sort((x, y) => Math.abs(x) - Math.abs(y) || x - y);
    for (let i = from; i < to; ) {
      const end = Math.abs(other[i]);
      let up = 0, down = 0;
      for (; i < to && Math.abs(other[i]) === end; i++) other[i] > 0 ? up++ : down++;
      edges++;
      if (up + down === 1) open++;
      else if (up + down > 2) crowded++;
      else if (up !== 1) turned++;
    }
  }
  return { edges, open, turned, crowded };
}

// the vertices a list of triangles uses, and nothing else -> { position, index, from }
function compact(position, index) {
  const to = new Int32Array(position.length / 3).fill(-1), from = [];
  const out = new Uint32Array(index.length);
  for (let i = 0; i < index.length; i++) {
    const v = index[i];
    if (to[v] < 0) {
      to[v] = from.length;
      from.push(v);
    }
    out[i] = to[v];
  }
  const p = new Float32Array(from.length * 3);
  for (let i = 0; i < from.length; i++) {
    p[i * 3] = position[from[i] * 3];
    p[i * 3 + 1] = position[from[i] * 3 + 1];
    p[i * 3 + 2] = position[from[i] * 3 + 2];
  }
  return { position: p, index: out, from: Uint32Array.from(from) };
}

// how many of the faces lie along the grid of cubes they were cut from (0..1)
function blockiness(position, index) {
  let along = 0, all = 0;
  const step = 3 * Math.max(1, Math.floor(index.length / 3 / 40000));
  for (let f = 0; f + 2 < index.length; f += step) {
    const a = index[f] * 3, b = index[f + 1] * 3, c = index[f + 2] * 3;
    const ux = position[b] - position[a], uy = position[b + 1] - position[a + 1], uz = position[b + 2] - position[a + 2];
    const vx = position[c] - position[a], vy = position[c + 1] - position[a + 1], vz = position[c + 2] - position[a + 2];
    const x = Math.abs(uy * vz - uz * vy), y = Math.abs(uz * vx - ux * vz), z = Math.abs(ux * vy - uy * vx);
    const l = Math.hypot(x, y, z);
    if (!l) continue;
    all++;
    if (Math.max(x, y, z) > l * 0.98) along++;
  }
  return all ? along / all : 0;
}

const NO_ATTRIBUTES = new Float32Array(0);

// The surface of a mesh built anew, closed, and brought down to `target` triangles.
// -> { position, index, grid (how fine the remesher's grid was), fewer (true when the grid gave no more than that) }
export function rebuild(simplifier, position, index, target, say = () => {}) {
  const smooth = blockiness(position, index) > 0.8; // the steps of a surface made of cube faces are not its shape
  // fine enough for what is wanted: the triangles the remesher gives grow with the square of its grid
  let grid = Math.max(64, Math.min(256, Math.round(1.15 * Math.sqrt(target))));
  let best = null;
  for (let tries = 0; tries < 4; tries++) {
    say(0.1 + 0.1 * tries);
    const corners = simplifier.remesh(index, position, 3, grid, smooth ? ['Solve', 'Smooth'] : ['Solve']);
    if (corners.length < 36) break;
    const shared = simplifier.generatePositionRemap(corners, 3);
    // Where the shape is not closed (a hole as wide as a cell of the grid), the remesher gets inside it
    // and gives its walls two sides, back to back: edges with four triangles. A coarser grid closes the hole.
    const edges = census(shared, corners.length / 3);
    const leak = edges.crowded / Math.max(1, edges.edges);
    if (!best || leak < best.leak) best = { corners, shared, leak, grid };
    if (leak < 0.03 || grid <= 96) break;
    grid = Math.max(96, Math.round(grid * 0.75));
  }
  if (!best) throw new Error('the surface could not be rebuilt');
  say(0.6);
  const { corners, shared } = best;
  const all = shared.length / 3, want = Math.min(all, target);
  let count = simplifier.simplifyWithUpdate(shared, corners, 3, NO_ATTRIBUTES, 0, [], null, want * 3, 1, ['Sparse', 'PreserveFolds'])[0];
  let left = shared.subarray(0, count);
  // (it follows the surface, and where that is tangled it can stop short: the rest is merged by place alone)
  if (count > want * 3 * 1.1) left = simplifier.simplifySloppy(left, corners, 3, null, want * 3, 1)[0];
  const made = compact(corners, left);
  return { position: made.position, index: made.index, grid: best.grid, fewer: all < target * 0.9 };
}

// The edges of a whole mesh collapsed until `target` triangles are left; `colour` (Uint8Array, 3 per vertex) counts by `weight`.
// -> { position, index, from (the vertex of the mesh each new one was) }, or null when it stops well short of that
export function collapse(simplifier, position, index, target, colour, weight) {
  let left;
  if (colour && weight) {
    const c = new Float32Array(colour.length);
    for (let i = 0; i < c.length; i++) c[i] = colour[i] / 255;
    left = simplifier.simplifyWithAttributes(index, position, 3, c, 3, [weight, weight, weight], null, target * 3, 1, [])[0];
  } else left = simplifier.simplify(index, position, 3, target * 3, 1, [])[0];
  if (left.length > target * 3 * 1.1 || left.length < 12) return null;
  return compact(position, left);
}

// ───────────────────────────── which way the new surface faces

// index: 3 per triangle, or 4 per quad when `corners` is 4. -> Float32Array, a unit vector per vertex
export function vertexNormals(position, index, corners = 3) {
  const n = new Float32Array(position.length);
  for (let f = 0; f < index.length; f += corners) {
    // the normal of a quad is that of its two diagonals; of a triangle, of two sides
    const a = index[f] * 3, b = index[f + 1] * 3, c = index[f + 2] * 3, d = index[f + corners - 1] * 3;
    const ux = position[c] - position[a], uy = position[c + 1] - position[a + 1], uz = position[c + 2] - position[a + 2];
    const vx = position[d] - position[b], vy = position[d + 1] - position[b + 1], vz = position[d + 2] - position[b + 2];
    let x, y, z;
    if (corners === 4) {
      x = uy * vz - uz * vy; y = uz * vx - ux * vz; z = ux * vy - uy * vx;
    } else {
      const wx = position[b] - position[a], wy = position[b + 1] - position[a + 1], wz = position[b + 2] - position[a + 2];
      x = wy * uz - wz * uy; y = wz * ux - wx * uz; z = wx * uy - wy * ux;
    }
    for (let k = 0; k < corners; k++) {
      const v = index[f + k] * 3;
      n[v] += x; n[v + 1] += y; n[v + 2] += z;
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]);
    if (l > 0) {
      n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
    } else n[i + 1] = 1;
  }
  return n;
}

// ───────────────────────────── the colours of the mesh as it arrived
//
// The vertices of the mesh as it arrived, in a grid of cells, to be asked what
// colour the surface has at any place near it. They are many and close
// together: the colour at a place is that of the vertices next to it.
export class Source {
  // position, normal (Float32Array, or null), attrs: [{ data, size }] (per vertex)
  constructor(position, normal, attrs) {
    this.position = position;
    this.normal = normal;
    this.attrs = attrs;
    const n = position.length / 3;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < position.length; i++) {
      const a = i % 3, v = position[i];
      if (v < lo[a]) lo[a] = v;
      if (v > hi[a]) hi[a] = v;
    }
    const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9);
    // the vertices lie on a surface: about two to a cell
    let cell = Math.max(size / 512, size * Math.sqrt(2 / Math.max(n, 1)));
    let dims;
    for (;;) {
      dims = [0, 1, 2].map((a) => Math.max(1, Math.ceil((hi[a] - lo[a]) / cell) + 1));
      if (dims[0] * dims[1] * dims[2] <= 48e6) break;
      cell *= 1.25;
    }
    const cells = dims[0] * dims[1] * dims[2];
    const cellOf = new Int32Array(n);
    const start = new Uint32Array(cells + 1);
    for (let i = 0; i < n; i++) {
      const x = Math.floor((position[i * 3] - lo[0]) / cell), y = Math.floor((position[i * 3 + 1] - lo[1]) / cell), z = Math.floor((position[i * 3 + 2] - lo[2]) / cell);
      const c = (z * dims[1] + y) * dims[0] + x;
      cellOf[i] = c;
      start[c + 1]++;
    }
    for (let c = 0; c < cells; c++) start[c + 1] += start[c];
    const fill = start.slice(0, cells);
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[fill[cellOf[i]]++] = i;
    Object.assign(this, { lo, cell, dims, start, order });
    this.found = new Int32Array(8);
    this.weight = new Float64Array(8);
  }

  // The vertices nearest to x y z, at most `most` of them (up to 8), on a
  // surface facing the way nx ny nz does when that is given. Fills this.found
  // and this.weight, returns how many. `reach`: how far to look, in cells.
  near(x, y, z, nx, ny, nz, most = 4, reach = 3) {
    const { lo, cell, dims, start, order, position, normal, found, weight } = this;
    const cx = Math.floor((x - lo[0]) / cell), cy = Math.floor((y - lo[1]) / cell), cz = Math.floor((z - lo[2]) / cell);
    const facing = normal !== null && (nx !== 0 || ny !== 0 || nz !== 0);
    let count = 0, worst = Infinity;
    for (let r = 0; r <= reach; r++) {
      // the shell of cells r away; what was found nearer than the shell can be is settled
      if (count === most && worst <= ((r - 1) * cell) ** 2) break;
      const z0 = Math.max(0, cz - r), z1 = Math.min(dims[2] - 1, cz + r);
      const y0 = Math.max(0, cy - r), y1 = Math.min(dims[1] - 1, cy + r);
      const x0 = Math.max(0, cx - r), x1 = Math.min(dims[0] - 1, cx + r);
      for (let zz = z0; zz <= z1; zz++) {
        const rz = Math.abs(zz - cz) === r;
        for (let yy = y0; yy <= y1; yy++) {
          const ry = rz || Math.abs(yy - cy) === r;
          for (let xx = x0; xx <= x1; xx++) {
            if (!ry && Math.abs(xx - cx) !== r) continue; // inside the shell: seen already
            const c = (zz * dims[1] + yy) * dims[0] + xx;
            for (let k = start[c]; k < start[c + 1]; k++) {
              const i = order[k];
              const dx = position[i * 3] - x, dy = position[i * 3 + 1] - y, dz = position[i * 3 + 2] - z;
              let d = dx * dx + dy * dy + dz * dz;
              // the other side of a thin wall is near too, and is not meant
              if (facing && normal[i * 3] * nx + normal[i * 3 + 1] * ny + normal[i * 3 + 2] * nz < 0) d = d * 9 + cell * cell;
              if (count === most && d >= worst) continue;
              let at = count < most ? count++ : most - 1;
              while (at > 0 && weight[at - 1] > d) {
                weight[at] = weight[at - 1];
                found[at] = found[at - 1];
                at--;
              }
              weight[at] = d;
              found[at] = i;
              worst = count === most ? weight[most - 1] : Infinity;
            }
          }
        }
      }
    }
    return count;
  }

  // What the attributes are at x y z: those of the nearest vertices, the nearer the more.
  // out: an array per attribute, written at `o` (times the attribute's size).
  read(x, y, z, nx, ny, nz, out, o, most = 4) {
    const count = this.near(x, y, z, nx, ny, nz, most);
    if (!count) return false;
    const { found, weight, attrs } = this;
    const soft = weight[0] * 0.25 + this.cell * this.cell * 1e-4;
    let sum = 0;
    for (let k = 0; k < count; k++) sum += weight[k] = 1 / (weight[k] + soft) ** 2;
    for (let a = 0; a < attrs.length; a++) {
      const { data, size } = attrs[a], to = out[a];
      for (let c = 0; c < size; c++) {
        let v = 0;
        for (let k = 0; k < count; k++) v += data[found[k] * size + c] * weight[k];
        to[o * size + c] = v / sum;
      }
    }
    return true;
  }
}

// What the attributes are around x y z: of all the source's vertices within
// `radius`, the nearer the more - what a vertex or a texel that stands for a
// whole stretch of the surface has to show. Falls back on the nearest ones.
Source.prototype.readWide = function (x, y, z, nx, ny, nz, radius, out, o) {
  const { lo, cell, dims, start, order, position, normal, attrs } = this;
  if (!(radius > cell * 0.75)) return this.read(x, y, z, nx, ny, nz, out, o);
  const r = Math.min(radius, cell * 12), r2 = r * r;
  const facing = normal !== null && (nx !== 0 || ny !== 0 || nz !== 0);
  const x0 = Math.max(0, Math.floor((x - r - lo[0]) / cell)), x1 = Math.min(dims[0] - 1, Math.floor((x + r - lo[0]) / cell));
  const y0 = Math.max(0, Math.floor((y - r - lo[1]) / cell)), y1 = Math.min(dims[1] - 1, Math.floor((y + r - lo[1]) / cell));
  const z0 = Math.max(0, Math.floor((z - r - lo[2]) / cell)), z1 = Math.min(dims[2] - 1, Math.floor((z + r - lo[2]) / cell));
  const sums = this.sums || (this.sums = attrs.map((a) => new Float64Array(a.size)));
  for (const s of sums) s.fill(0);
  let total = 0;
  for (let zz = z0; zz <= z1; zz++) {
    for (let yy = y0; yy <= y1; yy++) {
      const row = (zz * dims[1] + yy) * dims[0];
      for (let k = start[row + x0], e = start[row + x1 + 1]; k < e; k++) {
        const i = order[k];
        const dx = position[i * 3] - x, dy = position[i * 3 + 1] - y, dz = position[i * 3 + 2] - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d >= r2) continue;
        if (facing && normal[i * 3] * nx + normal[i * 3 + 1] * ny + normal[i * 3 + 2] * nz < 0) continue;
        const w = (1 - d / r2) ** 2;
        total += w;
        for (let a = 0; a < attrs.length; a++) {
          const { data, size } = attrs[a], s = sums[a];
          for (let c = 0; c < size; c++) s[c] += data[i * size + c] * w;
        }
      }
    }
  }
  if (!(total > 0)) return this.read(x, y, z, nx, ny, nz, out, o);
  for (let a = 0; a < attrs.length; a++) {
    const size = attrs[a].size;
    for (let c = 0; c < size; c++) out[a][o * size + c] = sums[a][c] / total;
  }
  return true;
};

// how far the surface of the source is from x y z, about: the distance to its nearest vertex
Source.prototype.distance = function (x, y, z) {
  return this.near(x, y, z, 0, 0, 0, 1, 6) ? Math.sqrt(this.weight[0]) : Infinity;
};

// The attributes of `source` at every vertex of a new mesh; radius: how far
// around each vertex they are gathered from (one number, or one per vertex).
// -> an array per attribute, of the kind the source has
export function colourFrom(source, position, normal, radius = 0) {
  const n = position.length / 3;
  const out = source.attrs.map((a) => new a.data.constructor(n * a.size));
  const wide = out.map((a, i) => (a instanceof Float32Array ? a : new Float32Array(n * source.attrs[i].size)));
  for (let i = 0; i < n; i++) {
    source.readWide(position[i * 3], position[i * 3 + 1], position[i * 3 + 2], normal ? normal[i * 3] : 0, normal ? normal[i * 3 + 1] : 0, normal ? normal[i * 3 + 2] : 0, typeof radius === 'number' ? radius : radius[i], wide, i);
  }
  out.forEach((a, i) => {
    if (a !== wide[i]) for (let k = 0; k < a.length; k++) a[k] = Math.round(wide[i][k]);
  });
  return out;
}

// ───────────────────────────── the colours as a picture
//
// Every face is given a square patch of a picture (a triangle half of one), the
// larger faces larger patches, and every texel of a patch is painted with the
// colour the mesh as it arrived has at that place. So a mesh of a few thousand
// faces shows the colours of a million vertices. The patches are squares with
// sides that are powers of two, laid out along a Z-shaped path: that packs them
// with no gaps and without any search.
//
// mesh: { position, normal, quads, tris } with the vertices shared.
// -> { position, normal, uv, index, from (the shared vertex each new one was),
//      quads, tris (the faces again, in the new numbering), texture: { size, data (RGBA) } }
export function bakeTexture(mesh, source, size, progress = () => {}) {
  const { position, normal, quads, tris } = mesh;
  const nq = quads.length / 4, nt = tris.length / 3, nf = nq + nt;
  // how long the side of each face's patch should be, in the mesh's own units
  const side = new Float32Array(nf);
  const corner = (f, k) => (f < nq ? quads[f * 4 + k] : tris[(f - nq) * 3 + k]);
  for (let f = 0; f < nf; f++) {
    const a = corner(f, 0), b = corner(f, 1), c = corner(f, 2);
    let area = triangleArea(position, a, b, c);
    if (f < nq) area += triangleArea(position, a, c, corner(f, 3));
    side[f] = Math.sqrt(f < nq ? area : area * 2);
  }
  // texels per unit: as many as fit the picture
  const cellOf = (s, density) => {
    const want = s * density;
    let c = 4;
    while (c < 128 && c < want * 0.75) c *= 2;
    return c;
  };
  let lo = 0, hi = 1;
  const room = size * size;
  const used = (density) => {
    let sum = 0;
    for (let f = 0; f < nf; f++) sum += cellOf(side[f], density) ** 2;
    return sum;
  };
  if (used(0) > room) throw new Error('Too many faces for a picture of this size: a larger picture, or fewer faces, or the colours on the vertices.');
  let top = 0;
  for (let f = 0; f < nf; f++) if (side[f] > top) top = side[f];
  hi = 256 / Math.max(top, 1e-12);
  while (used(hi) <= room && hi < 1e12) hi *= 4;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (used(mid) <= room) lo = mid;
    else hi = mid;
  }
  const density = lo;
  const cells = new Uint8Array(nf);
  const order = new Uint32Array(nf);
  for (let f = 0; f < nf; f++) {
    cells[f] = cellOf(side[f], density);
    order[f] = f;
  }
  order.sort((p, q) => cells[q] - cells[p]);

  const corners = nq * 4 + nt * 3;
  const out = {
    position: new Float32Array(corners * 3),
    normal: new Float32Array(corners * 3),
    uv: new Float32Array(corners * 2),
    from: new Uint32Array(corners),
    index: new Uint32Array(nq * 6 + nt * 3),
    quads: new Uint32Array(nq * 4),
    tris: new Uint32Array(nt * 3),
    texture: { size, data: new Uint8Array(size * size * 4) },
  };
  const data = out.texture.data;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = data[i + 1] = data[i + 2] = 128;
    data[i + 3] = 255;
  }
  const colour = source.attrs[0];
  const one = [new Float32Array(colour.size)];
  const only = { attrs: [colour] }; // the colour alone is painted
  const paint = Object.create(source);
  paint.attrs = only.attrs;
  paint.sums = null;
  let at = 0, cell = 0, vertex = 0, ix = 0;
  const P = new Float64Array(12), N = new Float64Array(12);
  for (let n = 0; n < nf; n++) {
    const f = order[n], S = cells[f];
    if (S !== cell) {
      if (cell) at *= (cell / S) ** 2; // the path goes on in smaller steps
      cell = S;
    }
    // where on the Z-shaped path this patch lies
    let x = 0, y = 0;
    for (let bit = 0, m = at; m; bit++, m = Math.floor(m / 4)) {
      x |= (m & 1) << bit;
      y |= ((m >> 1) & 1) << bit;
    }
    at++;
    x *= S;
    y *= S;
    const quad = f < nq, count = quad ? 4 : 3;
    for (let k = 0; k < count; k++) {
      const v = corner(f, k) * 3;
      for (let c = 0; c < 3; c++) {
        P[k * 3 + c] = position[v + c];
        N[k * 3 + c] = normal[v + c];
      }
    }
    // a texel stands for this much of the surface
    const radius = (side[f] / (S - 1)) * 0.6;
    for (let j = 0; j < S; j++) {
      const t = j / (S - 1);
      for (let i = 0; i < S; i++) {
        const s = i / (S - 1);
        let w0, w1, w2, w3 = 0;
        if (quad) {
          w0 = (1 - s) * (1 - t); w1 = s * (1 - t); w2 = s * t; w3 = (1 - s) * t;
        } else {
          // beyond the long side the triangle is folded back onto itself
          const u = s + t > 1 ? 1 - t : s, v = s + t > 1 ? 1 - s : t;
          w0 = 1 - u - v; w1 = u; w2 = v;
        }
        const px = P[0] * w0 + P[3] * w1 + P[6] * w2 + P[9] * w3, py = P[1] * w0 + P[4] * w1 + P[7] * w2 + P[10] * w3, pz = P[2] * w0 + P[5] * w1 + P[8] * w2 + P[11] * w3;
        const nx = N[0] * w0 + N[3] * w1 + N[6] * w2 + N[9] * w3, ny = N[1] * w0 + N[4] * w1 + N[7] * w2 + N[10] * w3, nz = N[2] * w0 + N[5] * w1 + N[8] * w2 + N[11] * w3;
        paint.readWide(px, py, pz, nx, ny, nz, radius, one, 0);
        const o = ((y + j) * size + x + i) * 4;
        data[o] = one[0][0] + 0.5;
        data[o + 1] = one[0][1] + 0.5;
        data[o + 2] = one[0][2] + 0.5;
      }
    }
    // the corners of the patch are the middles of its outermost texels: nothing of the patch next to it is ever read
    const u0 = (x + 0.5) / size, v0 = (y + 0.5) / size, u1 = (x + S - 0.5) / size, v1 = (y + S - 0.5) / size;
    const uvs = quad ? [u0, v0, u1, v0, u1, v1, u0, v1] : [u0, v0, u1, v0, u0, v1];
    for (let k = 0; k < count; k++) {
      const v = corner(f, k);
      out.from[vertex + k] = v;
      for (let c = 0; c < 3; c++) {
        out.position[(vertex + k) * 3 + c] = position[v * 3 + c];
        out.normal[(vertex + k) * 3 + c] = normal[v * 3 + c];
      }
      out.uv[(vertex + k) * 2] = uvs[k * 2];
      out.uv[(vertex + k) * 2 + 1] = uvs[k * 2 + 1];
    }
    if (quad) {
      out.quads.set([vertex, vertex + 1, vertex + 2, vertex + 3], f * 4);
      out.index.set([vertex, vertex + 1, vertex + 2, vertex, vertex + 2, vertex + 3], ix);
      ix += 6;
    } else {
      out.tris.set([vertex, vertex + 1, vertex + 2], (f - nq) * 3);
      out.index.set([vertex, vertex + 1, vertex + 2], ix);
      ix += 3;
    }
    vertex += count;
    if ((n & 255) === 0) progress(n / nf);
  }
  out.texels = density;
  return out;
}

// the way to split a quad into two triangles that folds it the least
function splitQuads(position, quads, tris) {
  const index = new Uint32Array((quads.length / 4) * 6 + tris.length);
  const d = (a, b) => (position[a * 3] - position[b * 3]) ** 2 + (position[a * 3 + 1] - position[b * 3 + 1]) ** 2 + (position[a * 3 + 2] - position[b * 3 + 2]) ** 2;
  let k = 0;
  for (let f = 0; f < quads.length; f += 4) {
    const a = quads[f], b = quads[f + 1], c = quads[f + 2], e = quads[f + 3];
    if (d(a, c) <= d(b, e)) {
      index[k++] = a; index[k++] = b; index[k++] = c; index[k++] = a; index[k++] = c; index[k++] = e;
    } else {
      index[k++] = a; index[k++] = b; index[k++] = e; index[k++] = b; index[k++] = c; index[k++] = e;
    }
  }
  index.set(tris, k);
  return index;
}

// ───────────────────────────── all of it, one after the other

// (a mesh counts as whole when no more than this share of its edges is open, turned or crowded)
const WHOLE = 0.002;
//
// input: { position, index, color (Uint8Array sRGB, 3 per vertex) or null, mr (Uint8Array, 2) or null }
// options: { triangles: how many the result may have, colours: 'vertex' | 'texture', textureSize }
// tools: { simplifier (meshoptimizer's MeshoptSimplifier, ready), say(text, share) }
// -> { shape, position, normal, index, color, uv, mr, texture, quads, tris (faces, for the lines and the .obj),
//      base: { position, color, quads, tris } (the faces with their vertices shared), notes: [], counts }
export async function trimMesh(input, options, tools = {}) {
  const say = tools.say || (() => {});
  const simplifier = tools.simplifier;
  if (!simplifier) throw new Error('The trimmer could not load its simplifier.');
  const notes = [];
  const budget = Math.max(200, Math.round(options.triangles));
  const textured = options.colours === 'texture' && !!input.color;

  say('Looking at the mesh…', 0.02);
  const welded = weld(input.position, input.index);
  if (welded.index.length < 12) throw new Error('There are too few triangles here to trim.');
  const position = welded.position, nv = position.length / 3;
  // what the mesh carries, at the vertices as they are now
  const carried = [];
  for (const [name, size] of [['color', 3], ['mr', 2]]) {
    if (!input[name]) continue;
    const data = new Uint8Array(nv * size), all = input[name];
    for (let i = 0; i < nv; i++) {
      const o = welded.from[i] * size;
      for (let c = 0; c < size; c++) data[i * size + c] = all[o + c];
    }
    carried.push({ name, data, size });
  }
  const colour = carried.length && carried[0].name === 'color' ? carried[0].data : null;
  const had = welded.index.length / 3;
  const edges = census(welded.index, nv);
  const flawed = edges.open + edges.turned + edges.crowded;
  const whole = flawed <= edges.edges * WHOLE;
  // the mesh as it arrived, to read colours from
  let source = null;
  const getSource = () => source || (source = new Source(position, vertexNormals(position, welded.index), carried));

  let rebuilt = false;
  const anew = (target, text, from, to) => {
    const made = rebuild(simplifier, position, welded.index, target, (share) => say(text, from + (to - from) * share));
    if (!rebuilt) {
      rebuilt = true;
      notes.push(
        whole
          ? 'Its edges could not be collapsed that far: its surface was built anew before trimming.'
          : `The mesh is not whole: ${flawed.toLocaleString()} of its ${edges.edges.toLocaleString()} edges are open, doubled or turned the wrong way. Its surface was built anew, closed, before trimming.`
      );
    }
    return made;
  };

  let base = null; // { position, quads, tris } with shared vertices
  let colours = null; // an array per carried attribute, at base's vertices
  const shape = 'triangles';
  {
    const target = Math.min(had, budget);
    if (whole) {
      say('Collapsing edges…', 0.1);
      const done = collapse(simplifier, position, welded.index, target, colour, textured ? 0.1 : 0.5);
      if (done) {
        base = { position: done.position, quads: new Uint32Array(0), tris: done.index };
        // the vertices that stayed keep what they carried
        colours = carried.map((a) => {
          const data = new Uint8Array(done.from.length * a.size);
          for (let i = 0; i < done.from.length; i++) for (let c = 0; c < a.size; c++) data[i * a.size + c] = a.data[done.from[i] * a.size + c];
          return data;
        });
      }
    }
    if (!base) {
      const done = anew(target, 'Building the surface anew…', 0.05, 0.6);
      base = { position: done.position, quads: new Uint32Array(0), tris: done.index };
      if (done.fewer) notes.push(`Built anew, the surface has ${(done.index.length / 3).toLocaleString()} triangles: there is no finer one to be had of this mesh.`);
    }
  }

  say(textured ? 'Painting the picture…' : 'Reading the colours…', 0.62);
  const smooth = vertexNormals(base.position, splitQuads(base.position, base.quads, base.tris));
  const count = base.position.length / 3;
  if (!colours && carried.length) {
    // each vertex stands for the surface half-way to its neighbours
    const reach = new Float32Array(count), around = new Uint32Array(count);
    const edge = (a, b) => {
      const l = Math.hypot(base.position[a * 3] - base.position[b * 3], base.position[a * 3 + 1] - base.position[b * 3 + 1], base.position[a * 3 + 2] - base.position[b * 3 + 2]);
      reach[a] += l; reach[b] += l;
      around[a]++; around[b]++;
    };
    for (let f = 0; f < base.quads.length; f += 4) for (let k = 0; k < 4; k++) edge(base.quads[f + k], base.quads[f + ((k + 1) & 3)]);
    for (let f = 0; f < base.tris.length; f += 3) for (let k = 0; k < 3; k++) edge(base.tris[f + k], base.tris[f + ((k + 1) % 3)]);
    for (let i = 0; i < count; i++) reach[i] = around[i] ? (reach[i] / around[i]) * 0.5 : 0;
    colours = colourFrom(getSource(), base.position, smooth, reach);
  }
  const named = {};
  carried.forEach((a, i) => (named[a.name] = colours[i]));
  base.color = named.color || null;

  const result = { shape, base, notes, color: null, uv: null, texture: null, mr: null };
  let baked = null;
  if (textured) {
    try {
      baked = bakeTexture({ position: base.position, normal: smooth, quads: base.quads, tris: base.tris }, getSource(), options.textureSize || 1024, (share) => say('Painting the picture…', 0.62 + 0.36 * share));
    } catch (e) {
      notes.push(e.message.replace(/:.*/, '') + ': the colours were put on the vertices instead.');
    }
  }
  if (baked) {
    Object.assign(result, { position: baked.position, normal: baked.normal, uv: baked.uv, index: baked.index, quads: baked.quads, tris: baked.tris, texture: baked.texture });
    if (named.mr) {
      result.mr = new Uint8Array(baked.from.length * 2);
      for (let i = 0; i < baked.from.length; i++) {
        result.mr[i * 2] = named.mr[baked.from[i] * 2];
        result.mr[i * 2 + 1] = named.mr[baked.from[i] * 2 + 1];
      }
    }
  } else {
    Object.assign(result, { position: base.position, normal: smooth, index: splitQuads(base.position, base.quads, base.tris), quads: base.quads, tris: base.tris, color: named.color || null, mr: named.mr || null });
  }
  result.counts = { quads: base.quads.length / 4, triangles: base.tris.length / 3, drawn: result.index.length / 3, vertices: result.position.length / 3, before: input.index.length / 3 };
  say('Done.', 1);
  return result;
}

// ───────────────────────────── how large it will be
//
// About how many bytes the .glb of a trim will have, before any of it is made:
// what trimmedGlb() writes for the vertices and faces such a trim comes to.
// before: the triangles of the mesh as it is; color, mr: whether it carries them.
export function estimateGlb(options) {
  const { shape, picture } = estimateParts(options);
  return shape + picture;
}

// The same in its two parts: { shape: the vertices and faces, picture: the texture }, in bytes.
export function estimateParts({ before, triangles, colours = 'vertex', textureSize = 1024, tight = false, color = true, mr = false }) {
  const faces = Math.min(before, Math.max(200, triangles));
  let vertices = faces / 2; // a closed surface has half as many vertices as triangles
  const picture = colours === 'texture' && color;
  if (picture) vertices = faces * 3; // every face has a patch of the picture, and so vertices of its own
  let each = tight ? 8 + 4 : 12 + 12;
  if (picture) each += tight ? 4 : 8;
  else if (color) each += 8;
  if (mr) each += 4;
  // a JPEG of flat patches of colour: about this much a pixel, by the pictures the trimmer has made
  const image = picture ? textureSize * textureSize * 0.135 : 0;
  return { shape: Math.round(vertices * each + faces * 3 * (vertices <= 65535 ? 2 : 4) + 2000), picture: Math.round(image) };
}

// ───────────────────────────── the trimmed mesh as a file

const linear16 = (() => {
  let lut = null;
  return () => {
    if (lut) return lut;
    lut = new Uint16Array(256);
    for (let i = 0; i < 256; i++) {
      const c = i / 255;
      lut[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 65535);
    }
    return lut;
  };
})();

// Binary glTF 2.0. mesh: what trimMesh() returns; picture: the bytes of its
// texture as a JPEG or PNG file (Uint8Array) with `mime`, when it has one.
// material: { name, metallic, roughness, unlit }. tight: positions in 16 bits,
// normals in 8 (KHR_mesh_quantization) - smaller, and not read by every program.
// Returns the parts of the file, for new Blob(parts).
export function trimmedGlb(mesh, { picture = null, mime = 'image/jpeg', material = {}, tight = false, name = 'asset', generator = 'anything-to-3d editor' } = {}) {
  const count = mesh.position.length / 3;
  const views = [], accessors = [], chunks = [];
  let length = 0;
  const view = (array, target, stride) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    const v = { buffer: 0, byteOffset: length, byteLength: bytes.byteLength };
    if (target) v.target = target;
    if (stride) v.byteStride = stride;
    chunks.push(bytes);
    length += bytes.byteLength;
    const pad = (4 - (length % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      length += pad;
    }
    return views.push(v) - 1;
  };
  const accessor = (a) => accessors.push(a) - 1;
  const attributes = {};
  const node = { mesh: 0, name };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.position.length; i++) {
    const v = mesh.position[i], a = i % 3;
    if (v < min[a]) min[a] = v;
    if (v > max[a]) max[a] = v;
  }
  if (tight) {
    // each axis from -32767 to 32767, and the node says how large and where that is
    const mid = min.map((v, a) => (v + max[a]) / 2), half = min.map((v, a) => Math.max((max[a] - v) / 2, 1e-12));
    const p = new Int16Array(count * 4), n = new Int8Array(count * 4);
    const lo = [32767, 32767, 32767], hi = [-32767, -32767, -32767];
    for (let i = 0; i < count; i++) {
      for (let a = 0; a < 3; a++) {
        const q = Math.max(-32767, Math.min(32767, Math.round(((mesh.position[i * 3 + a] - mid[a]) / half[a]) * 32767)));
        p[i * 4 + a] = q;
        if (q < lo[a]) lo[a] = q;
        if (q > hi[a]) hi[a] = q;
        n[i * 4 + a] = Math.round(mesh.normal[i * 3 + a] * 127);
      }
    }
    attributes.POSITION = accessor({ bufferView: view(p, 34962, 8), componentType: 5122, normalized: true, count, type: 'VEC3', min: lo, max: hi }); // as stored: glTF gives the bounds of normalized numbers before they are scaled
    attributes.NORMAL = accessor({ bufferView: view(n, 34962, 4), componentType: 5120, normalized: true, count, type: 'VEC3' });
    node.translation = mid;
    node.scale = half;
  } else {
    attributes.POSITION = accessor({ bufferView: view(mesh.position, 34962), componentType: 5126, count, type: 'VEC3', min: min.map(Math.fround), max: max.map(Math.fround) });
    attributes.NORMAL = accessor({ bufferView: view(mesh.normal, 34962), componentType: 5126, count, type: 'VEC3' });
  }
  if (mesh.uv) {
    if (tight) {
      const uv = new Uint16Array(count * 2);
      for (let i = 0; i < uv.length; i++) uv[i] = Math.round(Math.min(1, Math.max(0, mesh.uv[i])) * 65535);
      attributes.TEXCOORD_0 = accessor({ bufferView: view(uv, 34962), componentType: 5123, normalized: true, count, type: 'VEC2' });
    } else attributes.TEXCOORD_0 = accessor({ bufferView: view(mesh.uv, 34962), componentType: 5126, count, type: 'VEC2' });
  }
  if (mesh.color) {
    // COLOR_0 is linear; in 8 bits the dark tones would band
    const lut = linear16(), c = new Uint16Array(count * 4);
    for (let i = 0; i < count; i++) {
      c[i * 4] = lut[mesh.color[i * 3]];
      c[i * 4 + 1] = lut[mesh.color[i * 3 + 1]];
      c[i * 4 + 2] = lut[mesh.color[i * 3 + 2]];
      c[i * 4 + 3] = 65535;
    }
    attributes.COLOR_0 = accessor({ bufferView: view(c, 34962), componentType: 5123, normalized: true, count, type: 'VEC4' });
  }
  if (mesh.mr) {
    const mr = new Uint16Array(count * 2);
    for (let i = 0; i < mr.length; i++) mr[i] = mesh.mr[i] * 257;
    attributes._METALLIC_ROUGHNESS = accessor({ bufferView: view(mr, 34962), componentType: 5123, normalized: true, count, type: 'VEC2' });
  }
  const small = count <= 65535;
  const indices = accessor({ bufferView: view(small ? new Uint16Array(mesh.index) : mesh.index, 34963), componentType: small ? 5123 : 5125, count: mesh.index.length, type: 'SCALAR' });
  const pbr = { baseColorFactor: [1, 1, 1, 1], metallicFactor: material.metallic ?? 0, roughnessFactor: material.roughness ?? 1 };
  const json = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [node],
    meshes: [{ name, primitives: [{ attributes, indices, material: 0, mode: 4 }] }],
    materials: [{ name: material.name || 'material', pbrMetallicRoughness: pbr, doubleSided: true }],
    accessors,
    bufferViews: views,
  };
  const used = [], required = [];
  if (material.unlit) {
    json.materials[0].extensions = { KHR_materials_unlit: {} };
    used.push('KHR_materials_unlit');
  }
  if (tight) {
    used.push('KHR_mesh_quantization');
    required.push('KHR_mesh_quantization');
  }
  if (picture && mesh.uv) {
    pbr.baseColorTexture = { index: 0 };
    json.images = [{ bufferView: view(picture, 0), mimeType: mime }];
    json.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }];
    json.textures = [{ sampler: 0, source: 0 }];
  }
  if (used.length) json.extensionsUsed = used;
  if (required.length) json.extensionsRequired = required;
  json.buffers = [{ byteLength: length }];
  let text = JSON.stringify(json);
  while (text.length % 4) text += ' ';
  const jsonBytes = new TextEncoder().encode(text);
  const header = new Uint32Array([0x46546c67, 2, 12 + 8 + jsonBytes.length + 8 + length, jsonBytes.length, 0x4e4f534a]);
  return [header, jsonBytes, new Uint32Array([length, 0x004e4942]), ...chunks];
}

// Wavefront .obj: the quads as quads, for a program to model on with; the colours on the vertices, where it has them so
export function trimmedObj(mesh) {
  const { position, color, quads, tris } = mesh.base;
  const lines = ['# anything-to-3d editor'];
  const r = (v) => String(Math.round(v * 1e6) / 1e6);
  for (let i = 0; i < position.length; i += 3) {
    let line = `v ${r(position[i])} ${r(position[i + 1])} ${r(position[i + 2])}`;
    if (color) line += ` ${r(color[i] / 255)} ${r(color[i + 1] / 255)} ${r(color[i + 2] / 255)}`;
    lines.push(line);
  }
  for (let f = 0; f < quads.length; f += 4) lines.push(`f ${quads[f] + 1} ${quads[f + 1] + 1} ${quads[f + 2] + 1} ${quads[f + 3] + 1}`);
  for (let f = 0; f < tris.length; f += 3) lines.push(`f ${tris[f] + 1} ${tris[f + 1] + 1} ${tris[f + 2] + 1}`);
  return [lines.join('\n') + '\n'];
}
