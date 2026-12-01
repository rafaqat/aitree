// Usage: node tests/fold-engine.test.cjs
// A rigid fold keeps every triangle edge at its flat length. Stretch means the mesh does not follow the fold line.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'folder.js'), 'utf8');
const FoldEngine = vm.runInNewContext(src + '\nFoldEngine;');
const SEGS = 48;

function gridIndices(segs) {
  const n = segs + 1, out = [];
  for (let iy = 0; iy < segs; iy++) {
    for (let ix = 0; ix < segs; ix++) {
      const a = ix + n * iy, b = ix + n * (iy + 1), c = ix + 1 + n * (iy + 1), d = ix + 1 + n * iy;
      out.push(a, b, d, b, c, d);
    }
  }
  return out;
}

function stretch(steps) {
  const mesh = FoldEngine.createPaperMesh(SEGS, steps.map(s => s.line));
  const folded = FoldEngine.computeFoldState(mesh, steps, 1);
  const idx = mesh.indices || gridIndices(SEGS);
  const flat = mesh.vertices;
  const len = (p, q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
  let max = 0, bad = 0;
  for (let t = 0; t < idx.length; t += 3) {
    let worst = 0;
    for (let e = 0; e < 3; e++) {
      const i = idx[t + e], j = idx[t + (e + 1) % 3];
      worst = Math.max(worst, Math.abs(len(folded[i], folded[j]) - len(flat[i], flat[j])));
    }
    if (worst > 1e-9) bad++;
    max = Math.max(max, worst);
  }
  return { max: +max.toExponential(2), stretchedTriangles: bad, triangles: idx.length / 3 };
}

const step = (x1, y1, x2, y2, type) => ({ line: { x1, y1, x2, y2 }, type: type || 'valley', foldAngle: Math.PI });
let failed = 0;
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + '  ::  ' + JSON.stringify(detail));
}

let r = stretch([step(0.13, 0, 1, 0.71)]);
check('one diagonal valley fold is rigid', r.stretchedTriangles === 0, r);
r = stretch([step(0, 0.83, 0.77, 0, 'mountain')]);
check('one anti-diagonal mountain fold is rigid', r.stretchedTriangles === 0, r);
r = stretch([step(0, 0, 1, 1)]);
check('the corner-to-corner diagonal fold is rigid', r.stretchedTriangles === 0, r);
r = stretch([step(0.5, 0, 0.5, 1)]);
check('a fold on a grid column is rigid', r.stretchedTriangles === 0, r);
r = stretch([step(0.13, 0, 1, 0.71), step(0.2, 1, 0.9, 0)]);
check('two crossing folds stretch at most the cells at the crossing', r.stretchedTriangles <= 4 && r.max < 0.01, r);

console.log('\n' + (failed ? failed + ' failed' : 'all passed'));
process.exit(failed ? 1 : 0);
