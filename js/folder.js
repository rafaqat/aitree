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

  function createPaperMesh(subdivisions) {
    const n = subdivisions + 1;
    const vertices = [];
    for (let row = 0; row < n; row++) {
      for (let col = 0; col < n; col++) {
        vertices.push({ x: col / subdivisions, y: 0, z: row / subdivisions });
      }
    }
    return { vertices, subdivisions };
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

  function applyFoldStep(verts3D, virtualUVs, baseMesh, step, progress) {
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

    const pivot = sampleMeshPoint(verts3D, subdivisions, line.x1, line.y1);
    const lineEnd = sampleMeshPoint(verts3D, subdivisions, line.x2, line.y2);
    const dx = lineEnd.x - pivot.x, dy = lineEnd.y - pivot.y, dz = lineEnd.z - pivot.z;
    const len = Math.sqrt(dx*dx + dy*dy + dz*dz);
    if (len < 1e-8) return { verts: verts3D, moved: new Uint8Array(verts3D.length) };

    const axis = { x: dx/len, y: dy/len, z: dz/len };
    const result = new Array(verts3D.length);
    const moved = new Uint8Array(verts3D.length);
    const bucklingIntensity = Math.sin(progress * Math.PI) * 0.05;

    for (let i = 0; i < verts3D.length; i++) {
      const uv = virtualUVs[i];
      const side = sideOfLine(uv.x, uv.z, line.x1, line.y1, line.x2, line.y2);

      if (side < -EPS) {
        let rotated = rotateAroundAxis(verts3D[i], pivot, axis, angle);
        if (bucklingIntensity > 0) {
          const dist = Math.abs(side) / len;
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
      const result = applyFoldStep(verts, virtualUVs, baseMesh, steps[si], progress);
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
