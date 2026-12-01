// anything-to-3d — what the points are made of, and the surface they lie on.
// Plain typed-array code with no dependencies, used by viewer.js and editor.js:
// the surface materials, which points are neighbours, the direction the surface
// faces at every point, and the points turned into a triangle mesh (a 3D asset)
// with its .glb, .ply and .stl files.

// What a surface can be made of. A point keeps the number of its material; 0 is
// the picture's own colour, untouched by any light. metal, rough, glass, coat
// are what the viewer's shader and a .glb's PBR material are given.
export const MATERIALS = [
  { id: 'original', label: 'Original', metal: 0, rough: 1, glass: 0, coat: 0 },
  { id: 'matte', label: 'Matte', metal: 0, rough: 1, glass: 0, coat: 0 },
  { id: 'plastic', label: 'Plastic', metal: 0, rough: 0.36, glass: 0, coat: 0 },
  { id: 'rubber', label: 'Rubber', metal: 0, rough: 0.8, glass: 0, coat: 0 },
  { id: 'ceramic', label: 'Ceramic', metal: 0, rough: 0.12, glass: 0, coat: 1 },
  { id: 'metal', label: 'Metal', metal: 1, rough: 0.34, glass: 0, coat: 0 },
  { id: 'mirror', label: 'Mirror', metal: 1, rough: 0.05, glass: 0, coat: 0 },
  { id: 'glass', label: 'Glass', metal: 0, rough: 0.04, glass: 0.8, coat: 0 },
];

// the number of the material a name in a file stands for ("surface:metal", "points_metal"), or 0
export function materialOf(name) {
  const m = /(?:^surface:|^points_)([a-z]+)/.exec(name || '');
  const at = m ? MATERIALS.findIndex((x) => x.id === m[1]) : -1;
  return at > 0 ? at : 0;
}

// sRGB 8 bit -> linear 16 bit, the way a .glb keeps COLOR_0
export function linear16() {
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 65535);
  }
  return lut;
}

// The box holding all the points but the few far-off ones (the outermost half
// percent on each side), a little padded.
function robustBox(position) {
  const n = position.length / 3;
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
  return { lo, hi, size: Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) };
}

// ───────────────────────────── the points in space
//
// Points have no triangles to say which ones are neighbours, so space is cut
// into cells about as wide as a handful of points: neighbours are the points
// of a cell and of the cells around it.

export function buildGrid(position, coarse = 1) {
  const n = position.length / 3;
  // a few far-off points must not decide the size of the cells: they are counted into the outermost ones
  const { lo, hi, size } = robustBox(position);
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
  return { dims, cellOf, start, order, cell };
}

// calls fn(cell) for the cell and the 26 around it
export function around(grid, c, fn) {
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

// ───────────────────────────── which way the surface faces
//
// At every point, the direction in which its neighbours are spread the least:
// the normal of the plane that fits them best. Which of the two sides is the
// front is not known and not needed - whoever shades a point turns the normal
// towards the eye. Returns 3 signed bytes per point (the unit vector x 127).

export function estimateNormals(position, grid = buildGrid(position)) {
  const n = position.length / 3;
  const out = new Int8Array(n * 3);
  const { start, order } = grid;
  const cells = start.length - 1;
  const reach2 = (grid.cell * 1.5) ** 2;
  const near = []; // the ranges of `order` holding the neighbours of a cell
  const SAMPLES = 72;
  for (let c = 0; c < cells; c++) {
    if (start[c + 1] === start[c]) continue;
    near.length = 0;
    let total = 0;
    around(grid, c, (other) => {
      if (start[other + 1] > start[other]) {
        near.push(start[other], start[other + 1]);
        total += start[other + 1] - start[other];
      }
    });
    const stride = Math.max(1, Math.ceil(total / SAMPLES));
    for (let k = start[c]; k < start[c + 1]; k++) {
      const i = order[k];
      const px = position[i * 3], py = position[i * 3 + 1], pz = position[i * 3 + 2];
      let w = 0, mx = 0, my = 0, mz = 0, xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
      for (let r = 0; r < near.length; r += 2) {
        for (let q = near[r] + (k % stride); q < near[r + 1]; q += stride) {
          const j = order[q];
          const x = position[j * 3] - px, y = position[j * 3 + 1] - py, z = position[j * 3 + 2] - pz;
          const d2 = x * x + y * y + z * z;
          if (d2 >= reach2) continue;
          const g = 1 - d2 / reach2;
          w += g;
          mx += g * x; my += g * y; mz += g * z;
          xx += g * x * x; xy += g * x * y; xz += g * x * z;
          yy += g * y * y; yz += g * y * z; zz += g * z * z;
        }
      }
      if (w > 0) {
        mx /= w; my /= w; mz /= w;
        leastSpread(xx / w - mx * mx, xy / w - mx * my, xz / w - mx * mz, yy / w - my * my, yz / w - my * mz, zz / w - mz * mz, out, i * 3);
      } else out[i * 3 + 2] = 127;
    }
  }
  return out;
}

// The eigenvector of the smallest eigenvalue of a symmetric 3x3 matrix, written
// as 3 signed bytes at out[o].
function leastSpread(a00, a01, a02, a11, a12, a22, out, o) {
  const q = (a00 + a11 + a22) / 3;
  const b00 = a00 - q, b11 = a11 - q, b22 = a22 - q;
  const p2 = b00 * b00 + b11 * b11 + b22 * b22 + 2 * (a01 * a01 + a02 * a02 + a12 * a12);
  let x = 0, y = 0, z = 1;
  if (p2 > 1e-30) {
    const p = Math.sqrt(p2 / 6);
    const det = b00 * (b11 * b22 - a12 * a12) - a01 * (a01 * b22 - a12 * a02) + a02 * (a01 * a12 - b11 * a02);
    const r = Math.min(1, Math.max(-1, det / (2 * p * p * p)));
    const least = q + 2 * p * Math.cos(Math.acos(r) / 3 + (2 * Math.PI) / 3);
    // the rows of (A - least) all lie across the eigenvector: it is the cross product of two of them, the longest one found
    const r0x = a00 - least, r0y = a01, r0z = a02;
    const r1x = a01, r1y = a11 - least, r1z = a12;
    const r2x = a02, r2y = a12, r2z = a22 - least;
    let best = 0;
    const tryCross = (ax, ay, az, bx, by, bz) => {
      const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
      const l = cx * cx + cy * cy + cz * cz;
      if (l > best) {
        best = l;
        x = cx; y = cy; z = cz;
      }
    };
    tryCross(r0x, r0y, r0z, r1x, r1y, r1z);
    tryCross(r0x, r0y, r0z, r2x, r2y, r2z);
    tryCross(r1x, r1y, r1z, r2x, r2y, r2z);
    if (best > 0) {
      const l = Math.sqrt(best);
      x /= l; y /= l; z /= l;
    } else {
      x = 0; y = 0; z = 1;
    }
  }
  out[o] = Math.round(x * 127);
  out[o + 1] = Math.round(y * 127);
  out[o + 2] = Math.round(z * 127);
}

// ───────────────────────────── points -> a triangle mesh
//
// The points are poured into a grid of small cubes: every corner counts the
// points around it, the counts are blurred a little so neighbouring points run
// together, and the surface is drawn where the count falls below `iso` - a thin
// closed skin around everything the points cover (surface nets: one vertex in
// every cube the skin passes through, one quad across every cube edge it cuts).
//
// detail: 1 = cubes as small as the points allow; less = larger cubes, fewer
// triangles, fewer holes where the points are thin. loose: pieces holding less
// than this share of the surface are dropped (0 keeps them all).
// -> { position, normal (Float32, 3 per vertex), color (Uint8 sRGB, 3 per vertex),
//      index (Uint32), groups: [{ material, start, count }] (ranges of index), voxel }

class Grow {
  constructor(Type, size) {
    this.a = new Type(size);
    this.n = 0;
  }
  room(more) {
    if (this.n + more <= this.a.length) return;
    const b = new this.a.constructor(Math.max(this.a.length * 2, this.n + more));
    b.set(this.a.subarray(0, this.n));
    this.a = b;
  }
}

export function meshFromPoints(data, { detail = 0.75, iso = 0.3, loose = 0.002 } = {}) {
  const p = data.position, n = p.length / 3;
  const colors = data.color, materials = data.material;
  const { lo, hi, size } = robustBox(p);
  let res = Math.max(40, Math.round(Math.min(288, Math.sqrt(n) / 2.4) * detail));
  let h, dx, dy, dz;
  for (;;) {
    h = size / res;
    dx = Math.ceil((hi[0] - lo[0]) / h) + 6;
    dy = Math.ceil((hi[1] - lo[1]) / h) + 6;
    dz = Math.ceil((hi[2] - lo[2]) / h) + 6;
    if (dx * dy * dz <= 24e6) break;
    res = Math.floor(res * 0.9);
  }
  const ox = lo[0] - 3 * h, oy = lo[1] - 3 * h, oz = lo[2] - 3 * h;
  const sy = dx, sz = dx * dy, total = dx * dy * dz;
  let a = new Float32Array(total);
  const owner = new Int32Array(total); // a point near each corner (its number + 1): where the colour comes from

  for (let i = 0; i < n; i++) {
    const gx = (p[i * 3] - ox) / h, gy = (p[i * 3 + 1] - oy) / h, gz = (p[i * 3 + 2] - oz) / h;
    if (!(gx >= 2 && gy >= 2 && gz >= 2 && gx < dx - 3 && gy < dy - 3 && gz < dz - 3)) continue;
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz);
    const fx = gx - x, fy = gy - y, fz = gz - z;
    const m = x + y * sy + z * sz;
    a[m] += (1 - fx) * (1 - fy) * (1 - fz);
    a[m + 1] += fx * (1 - fy) * (1 - fz);
    a[m + sy] += (1 - fx) * fy * (1 - fz);
    a[m + sy + 1] += fx * fy * (1 - fz);
    a[m + sz] += (1 - fx) * (1 - fy) * fz;
    a[m + sz + 1] += fx * (1 - fy) * fz;
    a[m + sz + sy] += (1 - fx) * fy * fz;
    a[m + sz + sy + 1] += fx * fy * fz;
    owner[m + (fx >= 0.5 ? 1 : 0) + (fy >= 0.5 ? sy : 0) + (fz >= 0.5 ? sz : 0)] = i + 1;
  }
  // blurred along each axis in turn; the three cubes of padding on every side stay empty, so rows may run on into the next
  let b = new Float32Array(total);
  for (let i = 1; i < total - 1; i++) b[i] = (a[i - 1] + 2 * a[i] + a[i + 1]) * 0.25;
  for (let i = sy; i < total - sy; i++) a[i] = (b[i - sy] + 2 * b[i] + b[i + sy]) * 0.25;
  b.fill(0);
  for (let i = sz; i < total - sz; i++) b[i] = (a[i - sz] + 2 * a[i] + a[i + sz]) * 0.25;
  const f = b;
  const ids = new Int32Array(a.buffer); // the vertex in each cube (its number + 1)
  ids.fill(0);
  a = null;

  // one vertex in every cube the surface passes through
  const off = [0, 1, sy, sy + 1, sz, sz + 1, sz + sy, sz + sy + 1];
  const edges = [];
  for (let c = 0; c < 8; c++) for (const bit of [1, 2, 4]) if (!(c & bit)) edges.push(c, c | bit);
  const pos = new Grow(Float32Array, 3 * 65536), nor = new Grow(Float32Array, 3 * 65536), col = new Grow(Uint8Array, 3 * 65536);
  const mat = new Grow(Uint8Array, 65536), cubes = new Grow(Int32Array, 65536), masks = new Grow(Uint8Array, 65536);
  const v = new Float32Array(8);
  let count = 0;
  for (let z = 0; z < dz - 1; z++) {
    for (let y = 0; y < dy - 1; y++) {
      let m = y * sy + z * sz;
      for (let x = 0; x < dx - 1; x++, m++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          v[c] = f[m + off[c]];
          if (v[c] > iso) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let ex = 0, ey = 0, ez = 0, cuts = 0;
        for (let e = 0; e < 24; e += 2) {
          const c0 = edges[e], c1 = edges[e + 1];
          if (((mask >> c0) & 1) === ((mask >> c1) & 1)) continue;
          const t = (iso - v[c0]) / (v[c1] - v[c0]);
          ex += (c0 & 1) + (c1 & 1 ? 1 : 0 - (c0 & 1)) * t;
          ey += ((c0 >> 1) & 1) + (((c1 >> 1) & 1) - ((c0 >> 1) & 1)) * t;
          ez += ((c0 >> 2) & 1) + (((c1 >> 2) & 1) - ((c0 >> 2) & 1)) * t;
          cuts++;
        }
        for (const g of [pos, nor, col]) g.room(3);
        for (const g of [mat, cubes, masks]) g.room(1);
        pos.a[count * 3] = ox + (x + ex / cuts) * h;
        pos.a[count * 3 + 1] = oy + (y + ey / cuts) * h;
        pos.a[count * 3 + 2] = oz + (z + ez / cuts) * h;
        // outwards: towards fewer points
        let nx = v[0] + v[2] + v[4] + v[6] - v[1] - v[3] - v[5] - v[7];
        let ny = v[0] + v[1] + v[4] + v[5] - v[2] - v[3] - v[6] - v[7];
        let nz = v[0] + v[1] + v[2] + v[3] - v[4] - v[5] - v[6] - v[7];
        const l = Math.hypot(nx, ny, nz) || 1;
        nor.a[count * 3] = nx / l;
        nor.a[count * 3 + 1] = ny / l;
        nor.a[count * 3 + 2] = nz / l;
        // the colour of the points at the cube's corners, or of those a little further off
        let r = 0, g = 0, bl = 0, found = 0, material = 0;
        for (let c = 0; c < 8; c++) {
          const o = owner[m + off[c]];
          if (!o) continue;
          r += colors[o * 3 - 3]; g += colors[o * 3 - 2]; bl += colors[o * 3 - 1];
          if (!found && materials) material = materials[o - 1];
          found++;
        }
        for (let wide = 1; !found && wide <= 2; wide++) {
          for (let cz = -wide; cz <= wide + 1; cz++) for (let cy = -wide; cy <= wide + 1; cy++) for (let cx = -wide; cx <= wide + 1; cx++) {
            const at = m + cx + cy * sy + cz * sz;
            const o = at >= 0 && at < total ? owner[at] : 0;
            if (!o) continue;
            r += colors[o * 3 - 3]; g += colors[o * 3 - 2]; bl += colors[o * 3 - 1];
            if (!found && materials) material = materials[o - 1];
            found++;
          }
        }
        if (found) {
          col.a[count * 3] = r / found; col.a[count * 3 + 1] = g / found; col.a[count * 3 + 2] = bl / found;
        } else col.a[count * 3] = col.a[count * 3 + 1] = col.a[count * 3 + 2] = 150;
        mat.a[count] = material;
        cubes.a[count] = m;
        masks.a[count] = mask;
        pos.n = nor.n = col.n = ++count * 3;
        mat.n = cubes.n = masks.n = count;
        ids[m] = count;
      }
    }
  }

  // one quad across every cube edge the surface cuts, joining the four cubes around that edge
  const quads = new Grow(Uint32Array, 4 * 65536);
  const strides = [1, sy, sz];
  for (let k = 0; k < count; k++) {
    const m = cubes.a[k], mask = masks.a[k];
    const xyz = [m % dx, Math.floor(m / dx) % dy, Math.floor(m / sz)];
    for (let i = 0; i < 3; i++) {
      if ((mask & 1) === ((mask >> (1 << i)) & 1)) continue;
      const iu = (i + 1) % 3, iv = (i + 2) % 3;
      if (xyz[iu] === 0 || xyz[iv] === 0) continue;
      const du = strides[iu], dv = strides[iv];
      const q0 = ids[m] - 1, q1 = ids[m - du] - 1, q2 = ids[m - du - dv] - 1, q3 = ids[m - dv] - 1;
      if (q1 < 0 || q2 < 0 || q3 < 0) continue;
      quads.room(4);
      if (mask & 1) quads.a.set([q0, q1, q2, q3], quads.n);
      else quads.a.set([q0, q3, q2, q1], quads.n);
      quads.n += 4;
    }
  }
  let nq = quads.n / 4;
  const quad = quads.a;

  // the pieces of the surface, to leave out the crumbs
  const keepQuad = new Uint8Array(nq).fill(1);
  if (loose > 0 && nq) {
    const parent = new Int32Array(count);
    for (let i = 0; i < count; i++) parent[i] = i;
    const find = (i) => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    for (let k = 0; k < nq; k++) {
      const r0 = find(quad[k * 4]);
      for (let c = 1; c < 4; c++) {
        const r = find(quad[k * 4 + c]);
        if (r !== r0) parent[r] = r0;
      }
    }
    const sizes = new Int32Array(count);
    for (let k = 0; k < nq; k++) sizes[find(quad[k * 4])]++;
    let largest = 0;
    for (let i = 0; i < count; i++) if (sizes[i] > largest) largest = sizes[i];
    const least = Math.min(largest, Math.max(6, nq * loose));
    for (let k = 0; k < nq; k++) if (sizes[find(quad[k * 4])] < least) keepQuad[k] = 0;
  }

  // the vertices still in use, renumbered
  const renumber = new Int32Array(count).fill(-1);
  let kept = 0;
  for (let k = 0; k < nq; k++) {
    if (!keepQuad[k]) continue;
    for (let c = 0; c < 4; c++) if (renumber[quad[k * 4 + c]] < 0) renumber[quad[k * 4 + c]] = kept++;
  }
  const position = new Float32Array(kept * 3), normal = new Float32Array(kept * 3), color = new Uint8Array(kept * 3), material = new Uint8Array(kept);
  for (let i = 0; i < count; i++) {
    const t = renumber[i];
    if (t < 0) continue;
    for (let c = 0; c < 3; c++) {
      position[t * 3 + c] = pos.a[i * 3 + c];
      normal[t * 3 + c] = nor.a[i * 3 + c];
      color[t * 3 + c] = col.a[i * 3 + c];
    }
    material[t] = mat.a[i];
  }

  // two triangles a quad, sorted by what they are made of
  const per = new Uint32Array(MATERIALS.length);
  for (let k = 0; k < nq; k++) if (keepQuad[k]) per[mat.a[quad[k * 4]]] += 6;
  const groups = [];
  const at = new Uint32Array(MATERIALS.length);
  let sum = 0;
  for (let m = 0; m < MATERIALS.length; m++) {
    at[m] = sum;
    if (per[m]) groups.push({ material: m, start: sum, count: per[m] });
    sum += per[m];
  }
  const index = new Uint32Array(sum);
  for (let k = 0; k < nq; k++) {
    if (!keepQuad[k]) continue;
    const m = mat.a[quad[k * 4]];
    const q0 = renumber[quad[k * 4]], q1 = renumber[quad[k * 4 + 1]], q2 = renumber[quad[k * 4 + 2]], q3 = renumber[quad[k * 4 + 3]];
    index.set([q0, q1, q2, q0, q2, q3], at[m]);
    at[m] += 6;
  }
  return { position, normal, color, index, groups, voxel: h };
}

// ───────────────────────────── the mesh as a file
// Each returns the parts of the file, for new Blob(parts).

function bounds(position) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < position.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = position[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  return { min: min.map(Math.fround), max: max.map(Math.fround) };
}

// what a .glb says about a material
export function gltfMaterial(m, forPoints) {
  const material = MATERIALS[m];
  if (m === 0) {
    return { name: forPoints ? 'unlit' : 'surface:original', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }, extensions: { KHR_materials_unlit: {} }, doubleSided: true };
  }
  const out = { name: 'surface:' + material.id, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: material.metal, roughnessFactor: material.rough }, doubleSided: true };
  const extensions = {};
  if (material.glass) extensions.KHR_materials_transmission = { transmissionFactor: material.glass };
  if (material.coat) extensions.KHR_materials_clearcoat = { clearcoatFactor: material.coat, clearcoatRoughnessFactor: 0.06 };
  if (Object.keys(extensions).length) out.extensions = extensions;
  return out;
}

// puts a glTF's JSON and its arrays (each a multiple of 4 bytes long) together as a .glb
export function packGlb(json, arrays, isIndex = () => false) {
  json.bufferViews = [];
  let length = 0;
  arrays.forEach((a, i) => {
    json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: a.byteLength, target: isIndex(i) ? 34963 : 34962 });
    length += a.byteLength;
  });
  json.buffers = [{ byteLength: length }];
  const used = new Set();
  for (const m of json.materials || []) for (const name of Object.keys(m.extensions || {})) used.add(name);
  if (used.size) json.extensionsUsed = [...used];
  let text = JSON.stringify(json);
  while (text.length % 4) text += ' ';
  const jsonBytes = new TextEncoder().encode(text);
  const header = new Uint32Array([0x46546c67, 2, 12 + 8 + jsonBytes.length + 8 + length, jsonBytes.length, 0x4e4f534a]);
  const binHeader = new Uint32Array([length, 0x004e4942]);
  return [header, jsonBytes, binHeader, ...arrays];
}

// binary glTF 2.0: one mesh, a primitive for every material, the colours on the vertices
export function meshGlb(mesh, { generator = 'anything-to-3d editor', name = 'asset' } = {}) {
  const count = mesh.position.length / 3;
  const lut = linear16();
  const colors = new Uint16Array(count * 4);
  for (let i = 0; i < count; i++) {
    colors[i * 4] = lut[mesh.color[i * 3]];
    colors[i * 4 + 1] = lut[mesh.color[i * 3 + 1]];
    colors[i * 4 + 2] = lut[mesh.color[i * 3 + 2]];
    colors[i * 4 + 3] = 65535;
  }
  const json = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{ name, primitives: [] }],
    materials: [],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: 'VEC3', ...bounds(mesh.position) },
      { bufferView: 1, componentType: 5126, count, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, normalized: true, count, type: 'VEC4' },
    ],
  };
  for (const group of mesh.groups) {
    json.accessors.push({ bufferView: 3, byteOffset: group.start * 4, componentType: 5125, count: group.count, type: 'SCALAR' });
    json.meshes[0].primitives.push({ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, indices: json.accessors.length - 1, material: json.materials.length, mode: 4 });
    json.materials.push(gltfMaterial(group.material, false));
  }
  return packGlb(json, [mesh.position, mesh.normal, colors, mesh.index], (i) => i === 3);
}

// binary .ply: vertices with normals and colours, triangles
export function meshPly(mesh) {
  const count = mesh.position.length / 3, faces = mesh.index.length / 3;
  const header =
    `ply\nformat binary_little_endian 1.0\ncomment anything-to-3d editor\nelement vertex ${count}\n` +
    'property float x\nproperty float y\nproperty float z\nproperty float nx\nproperty float ny\nproperty float nz\n' +
    `property uchar red\nproperty uchar green\nproperty uchar blue\nelement face ${faces}\nproperty list uchar int vertex_indices\nend_header\n`;
  const vertices = new DataView(new ArrayBuffer(count * 27));
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < 3; c++) {
      vertices.setFloat32(i * 27 + c * 4, mesh.position[i * 3 + c], true);
      vertices.setFloat32(i * 27 + 12 + c * 4, mesh.normal[i * 3 + c], true);
      vertices.setUint8(i * 27 + 24 + c, mesh.color[i * 3 + c]);
    }
  }
  const tris = new DataView(new ArrayBuffer(faces * 13));
  for (let k = 0; k < faces; k++) {
    tris.setUint8(k * 13, 3);
    for (let c = 0; c < 3; c++) tris.setInt32(k * 13 + 1 + c * 4, mesh.index[k * 3 + c], true);
  }
  return [header, vertices.buffer, tris.buffer];
}

// binary .stl: the shape alone, for a slicer
export function meshStl(mesh) {
  const faces = mesh.index.length / 3, p = mesh.position;
  const out = new DataView(new ArrayBuffer(84 + faces * 50));
  out.setUint32(80, faces, true);
  for (let k = 0; k < faces; k++) {
    const a = mesh.index[k * 3] * 3, b = mesh.index[k * 3 + 1] * 3, c = mesh.index[k * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    const o = 84 + k * 50;
    out.setFloat32(o, nx / l, true);
    out.setFloat32(o + 4, ny / l, true);
    out.setFloat32(o + 8, nz / l, true);
    for (let c2 = 0; c2 < 3; c2++) {
      const at = [a, b, c][c2];
      for (let d = 0; d < 3; d++) out.setFloat32(o + 12 + c2 * 12 + d * 4, p[at + d], true);
    }
  }
  return [out.buffer];
}
