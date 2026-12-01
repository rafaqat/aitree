/**
 * folder.js — High-performance rigid-hinge origami engine
 *
 * Implements panel buckling, spring overshoot, and Virtual UV tracking.
 */
const FoldEngine = (() => {
  const EPS = 0.001;

  function sideOfLine(px, pz, x1, z1, x2, z2) {
    return (x2 - x1) * (pz - z1) - (z2 - z1) * (px - x1);
  }

  function reflectAcrossLine(px, pz, x1, z1, x2, z2) {
    const dx = x2 - x1, dz = z2 - z1;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-12) return { x: px, z: pz };
    const t = ((px - x1) * dx + (pz - z1) * dz) / len2;
    return {
      x: 2 * (x1 + t * dx) - px,
      z: 2 * (z1 + t * dz) - pz
    };
  }

  function rotateAroundAxis(p, pivot, axis, angle) {
    const c = Math.cos(angle), s = Math.sin(angle);
    const rx = p.x - pivot.x, ry = p.y - pivot.y, rz = p.z - pivot.z;
    const dot = axis.x * rx + axis.y * ry + axis.z * rz;
    const cx = axis.y * rz - axis.z * ry;
    const cy = axis.z * rx - axis.x * rz;
    const cz = axis.x * ry - axis.y * rx;
    return {
      x: pivot.x + rx * c + cx * s + axis.x * dot * (1 - c),
      y: pivot.y + ry * c + cy * s + axis.y * dot * (1 - c),
      z: pivot.z + rz * c + cz * s + axis.z * dot * (1 - c)
    };
  }

  /**
   * Grid mesh for the unit square. With fold lines, vertices next to each line move onto it
   * and cell diagonals turn to follow it, so no triangle lies across a fold.
   * foldLines must be the step lines in step order: each line is given in the coordinates
   * of the paper as folded by the steps before it.
   */
  function createPaperMesh(subdivisions, foldLines) {
    const n = subdivisions + 1;
    const lines = foldLines || [];
    const vertices = [];
    for (let row = 0; row < n; row++) {
      for (let col = 0; col < n; col++) {
        vertices.push({ x: col / subdivisions, y: 0, z: row / subdivisions });
      }
    }
    const { sides, axes } = snapToFoldLines(vertices, subdivisions, lines);
    return {
      vertices, subdivisions, axes,
      foldLines: lines.map(l => ({ ...l })),
      indices: buildIndices(subdivisions, sides)
    };
  }

  /**
   * Moves grid vertices onto the fold lines. Returns, for each line, the side of each vertex
   * (-1, 0 on the line, 1) at the time of that fold, and the two vertices on the line that are
   * farthest apart. The fold axis runs through those two: a line end point can be off the
   * folded paper, or on a layer that an earlier step moved.
   */
  function snapToFoldLines(vertices, subdivisions, lines) {
    const n = subdivisions + 1;
    const cell = 1 / subdivisions;
    // Just over half a cell: a grid edge is then never left with one end on each side.
    const reach = cell * 0.5001;
    const count = vertices.length;
    const uv = vertices.map(v => ({ x: v.x, z: v.z }));
    // lin maps a paper displacement to a displacement in the folded (uv) coordinates.
    const lin = vertices.map(() => [1, 0, 0, 1]);
    // lock: null = free, {x,z} = may slide along this paper direction, 'fixed' = may not move.
    const lock = new Array(count).fill(null);
    for (let row = 0; row < n; row++) {
      for (let col = 0; col < n; col++) {
        const onX = col === 0 || col === n - 1, onZ = row === 0 || row === n - 1;
        if (onX && onZ) lock[row * n + col] = 'fixed';
        else if (onX) lock[row * n + col] = { x: 0, z: 1 };
        else if (onZ) lock[row * n + col] = { x: 1, z: 0 };
      }
    }

    const sides = [], axes = [];
    for (const line of lines) {
      const side = new Int8Array(count);
      sides.push(side);
      axes.push(null);
      const dx = line.x2 - line.x1, dz = line.y2 - line.y1;
      const len = Math.hypot(dx, dz);
      if (len < 1e-6) continue;
      const ex = dx / len, ez = dz / len, nx = -ez, nz = ex;

      for (let i = 0; i < count; i++) {
        const d = (uv[i].x - line.x1) * nx + (uv[i].z - line.y1) * nz;
        if (Math.abs(d) >= reach || lock[i] === 'fixed') continue;
        const m = lin[i];
        let mx, mz;
        if (lock[i] === null) {
          mx = -d * nx; mz = -d * nz;
          lock[i] = { x: m[0] * ex + m[2] * ez, z: m[1] * ex + m[3] * ez };
        } else {
          const gx = m[0] * lock[i].x + m[1] * lock[i].z, gz = m[2] * lock[i].x + m[3] * lock[i].z;
          const along = gx * nx + gz * nz;
          if (Math.abs(along) < 1e-6) continue;
          const slide = -d / along;
          if (Math.abs(slide) > cell * 0.75) continue;
          mx = slide * gx; mz = slide * gz;
          lock[i] = 'fixed';
        }
        uv[i].x += mx; uv[i].z += mz;
        // lin is orthogonal, so its transpose takes the uv move back to the paper.
        vertices[i].x += m[0] * mx + m[2] * mz;
        vertices[i].z += m[1] * mx + m[3] * mz;
      }

      let first = -1, last = -1, lo = Infinity, hi = -Infinity;
      for (let i = 0; i < count; i++) {
        const s = sideOfLine(uv[i].x, uv[i].z, line.x1, line.y1, line.x2, line.y2);
        side[i] = s < -EPS ? -1 : s > EPS ? 1 : 0;
        if (side[i] === 0) {
          const along = (uv[i].x - line.x1) * ex + (uv[i].z - line.y1) * ez;
          if (along < lo) { lo = along; first = i; }
          if (along > hi) { hi = along; last = i; }
        }
        if (side[i] !== -1) continue;
        uv[i] = reflectAcrossLine(uv[i].x, uv[i].z, line.x1, line.y1, line.x2, line.y2);
        const m = lin[i];
        const a = 1 - 2 * nx * nx, b = -2 * nx * nz, c = 1 - 2 * nz * nz;
        lin[i] = [a * m[0] + b * m[2], a * m[1] + b * m[3], b * m[0] + c * m[2], b * m[1] + c * m[3]];
      }
      if (hi - lo > cell) axes[axes.length - 1] = [first, last];
    }
    return { sides, axes };
  }

  /** Two triangles per cell. The diagonal turns when that keeps both triangles on one side of every fold. */
  function buildIndices(subdivisions, sides) {
    const n = subdivisions + 1;
    const indices = [];
    const crossesFold = (i, j, k) => sides.some(s =>
      Math.min(s[i], s[j], s[k]) < 0 && Math.max(s[i], s[j], s[k]) > 0);
    for (let iy = 0; iy < subdivisions; iy++) {
      for (let ix = 0; ix < subdivisions; ix++) {
        const a = ix + n * iy, b = ix + n * (iy + 1), c = ix + 1 + n * (iy + 1), d = ix + 1 + n * iy;
        const turn = (crossesFold(a, b, d) || crossesFold(b, c, d)) &&
          !crossesFold(a, b, c) && !crossesFold(a, c, d);
        if (turn) indices.push(a, b, c, a, c, d);
        else indices.push(a, b, d, b, c, d);
      }
    }
    return indices;
  }

  function sameLine(a, b) {
    return !!a && a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2;
  }

  function sampleMeshPoint(verts3D, subdivisions, ux, uz) {
    const segs = subdivisions || 1;
    const n = segs + 1;
    const fx = Math.max(0, Math.min(1, ux)) * segs;
    const fz = Math.max(0, Math.min(1, uz)) * segs;
    let col = Math.floor(fx);
    let row = Math.floor(fz);
    col = Math.min(col, segs - 1);
    row = Math.min(row, segs - 1);
    const tx = fx - col, tz = fz - row;
    const i00 = row * n + col, i10 = row * n + col + 1;
    const i01 = (row + 1) * n + col, i11 = (row + 1) * n + col + 1;
    return {
      x: (1-tx)*(1-tz)*verts3D[i00].x + tx*(1-tz)*verts3D[i10].x + (1-tx)*tz*verts3D[i01].x + tx*tz*verts3D[i11].x,
      y: (1-tx)*(1-tz)*verts3D[i00].y + tx*(1-tz)*verts3D[i10].y + (1-tx)*tz*verts3D[i01].y + tx*tz*verts3D[i11].y,
      z: (1-tx)*(1-tz)*verts3D[i00].z + tx*(1-tz)*verts3D[i10].z + (1-tx)*tz*verts3D[i01].z + tx*tz*verts3D[i11].z
    };
  }

  function applyFoldStep(verts3D, virtualUVs, baseMesh, step, progress, stepIndex) {
    const line = step.line;
    const maxAngle = step.foldAngle || Math.PI;
    const sign = step.type === 'mountain' ? -1 : 1;

    // Spring Overshoot
    let displayAngle = maxAngle * progress;
    if (progress > 0.7 && progress < 1.0) {
      const p = (progress - 0.7) / 0.3;
      const overshoot = Math.sin(p * Math.PI) * 0.05;
      displayAngle = maxAngle * (progress + overshoot);
    }
    const angle = sign * displayAngle;
    const subdivisions = baseMesh.subdivisions;

    const axis2 = baseMesh.foldLines && sameLine(baseMesh.foldLines[stepIndex], line) ? baseMesh.axes[stepIndex] : null;
    const pivot = axis2 ? verts3D[axis2[0]] : sampleMeshPoint(verts3D, subdivisions, line.x1, line.y1);
    const lineEnd = axis2 ? verts3D[axis2[1]] : sampleMeshPoint(verts3D, subdivisions, line.x2, line.y2);
    const dx = lineEnd.x - pivot.x, dy = lineEnd.y - pivot.y, dz = lineEnd.z - pivot.z;
    const len = Math.sqrt(dx*dx + dy*dy + dz*dz);
    if (len < 1e-8) return { verts: verts3D, moved: new Uint8Array(verts3D.length) };

    const axis = { x: dx/len, y: dy/len, z: dz/len };
    const lineLen = Math.hypot(line.x2 - line.x1, line.y2 - line.y1) || 1;
    const result = new Array(verts3D.length);
    const moved = new Uint8Array(verts3D.length);
    const bucklingIntensity = Math.sin(progress * Math.PI) * 0.05;

    for (let i = 0; i < verts3D.length; i++) {
      const uv = virtualUVs[i];
      const side = sideOfLine(uv.x, uv.z, line.x1, line.y1, line.x2, line.y2);

      if (side < -EPS) {
        let rotated = rotateAroundAxis(verts3D[i], pivot, axis, angle);
        if (bucklingIntensity > 0) {
          const dist = Math.abs(side) / lineLen;
          const bow = Math.sin(Math.min(1, dist * 3.0) * Math.PI) * bucklingIntensity;
          rotated.y += bow * sign;
        }
        result[i] = rotated;
        moved[i] = 1;
      } else {
        result[i] = { ...verts3D[i] };
      }
    }
    return { verts: result, moved };
  }

  function computeFoldState(baseMesh, steps, globalProgress) {
    const flatVerts = baseMesh.vertices;
    let verts = flatVerts.map(v => ({ x: v.x, y: 0, z: v.z }));
    let virtualUVs = flatVerts.map(v => ({ x: v.x, z: v.z }));
    const count = steps.length;

    for (let si = 0; si < count; si++) {
      const start = si / count, end = (si + 1) / count;
      if (globalProgress <= start) break;
      const raw = Math.min(1, (globalProgress - start) / (end - start));
      const progress = raw < 0.5 ? 2*raw*raw : 1 - Math.pow(-2*raw + 2, 2)/2;
      const result = applyFoldStep(verts, virtualUVs, baseMesh, steps[si], progress, si);
      verts = result.verts;
      if (raw >= 1.0) {
        const line = steps[si].line;
        for (let i = 0; i < virtualUVs.length; i++) {
          if (result.moved[i]) {
            virtualUVs[i] = reflectAcrossLine(virtualUVs[i].x, virtualUVs[i].z, line.x1, line.y1, line.x2, line.y2);
          }
        }
      }
    }
    return verts;
  }

  return { createPaperMesh, computeFoldState, activeStepIndex: (steps, t) => {
    if (!steps.length || t <= 0) return -1;
    return Math.min(Math.ceil(Math.min(1, t) * steps.length) - 1, steps.length - 1);
  }};
})();
