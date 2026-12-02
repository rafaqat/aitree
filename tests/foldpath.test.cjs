// Usage: node tests/foldpath.test.cjs
// Oracle for FoldPath.compute on the tree models of TreeMethod.compute.
// Prints one PASS/FAIL line per case and exits 1 on any failure.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = file => path.join(__dirname, '..', 'js', file);
const TreeMethod = require(js('treemethod.js'));
const FoldPath = require(js('foldpath.js'));
const Presets = vm.runInThisContext(fs.readFileSync(js('presets.js'), 'utf8') + '\nPresets;');

// Measured floor, not a goal: 75 of the 80 cases below reach the base today.
const OK_FLOOR = 75;
const SAMPLES = 200;
const MAX_SAMPLE_MOVE = 0.06;
const MUST_REACH = ['single edge', '2-leaf path with an inner node', '3-star', 'symmetric 4-star', 'dog bone'];

const dist = (p, q) => Math.hypot(...p.map((v, i) => v - q[i]));

// The paper as the renderer draws it: a fan of triangles in each face.
function paperOf(model) {
  const V = model.vertices.length, edges = new Map();
  for (const f of model.faces) {
    for (let j = 1; j + 1 < f.length; j++) {
      for (const [a, b] of [[f[0], f[j]], [f[j], f[j + 1]], [f[j + 1], f[0]]]) edges.set(Math.min(a, b) * V + Math.max(a, b), [a, b]);
    }
  }
  const flat = new Float64Array(3 * V), folded = new Float64Array(3 * V);
  const floor = Math.min(...model.foldedCoords.map(c => c[1]));
  model.vertices.forEach(([x, y], i) => { flat[3 * i] = x; flat[3 * i + 2] = y; });
  model.foldedCoords.forEach(([x, h, z], i) => { folded[3 * i] = x; folded[3 * i + 1] = h - floor; folded[3 * i + 2] = z; });
  const list = [...edges.values()];
  const length = (X, [a, b]) => Math.hypot(X[3 * a] - X[3 * b], X[3 * a + 1] - X[3 * b + 1], X[3 * a + 2] - X[3 * b + 2]);
  const rest = list.map(e => length(flat, e));
  const strain = X => list.reduce((worst, e, i) => Math.max(worst, Math.abs(length(X, e) - rest[i]) / rest[i]), 0);
  return { flat, folded, strain };
}

function maxMove(A, B) {
  let worst = 0;
  for (let i = 0; i < A.length; i += 3) worst = Math.max(worst, Math.hypot(A[i] - B[i], A[i + 1] - B[i + 1], A[i + 2] - B[i + 2]));
  return worst;
}

function check(model, result, bound) {
  if (!result.ok) return { fails: typeof result.reason === 'string' && result.reason ? [] : ['ok is false without a reason'] };
  const fails = [], paper = paperOf(model);
  const start = result.at(0), end = result.at(1);
  if (start.length !== paper.flat.length || start.some((v, i) => v !== paper.flat[i])) fails.push('at(0) is not the flat sheet');
  if (end.length !== paper.folded.length || end.some((v, i) => v !== paper.folded[i])) fails.push('at(1) is not the folded base');
  let worst = 0, step = 0, finite = true, previous = null;
  for (let k = 0; k <= SAMPLES; k++) {
    const X = result.at(k / SAMPLES);
    finite = finite && X.every(Number.isFinite);
    worst = Math.max(worst, paper.strain(X));
    if (previous) step = Math.max(step, maxMove(previous, X));
    previous = X;
  }
  if (!finite) fails.push('a sample has a number that is not finite');
  if (!(worst <= bound)) fails.push('worst strain ' + worst.toExponential(2) + ' is above ' + bound);
  if (!(worst <= result.strain + 1e-12)) fails.push('a sample has strain ' + worst.toExponential(3) + ', above the reported ' + result.strain.toExponential(3));
  if (!(step <= MAX_SAMPLE_MOVE)) fails.push('a vertex moves ' + step.toFixed(4) + ' between samples');
  return { fails, worst };
}

// ── Trees ─────────────────────────────────────

const tree = (points, edges) => ({ nodes: points.map(([x, y], id) => ({ id, x, y, r: 13 })), edges });

const handMade = {
  'single edge': tree([[40, 40], [200, 140]], [[0, 1]]),
  '2-leaf path with an inner node': tree([[30, 60], [120, 90], [240, 40]], [[0, 1], [1, 2]]),
  '3-star': tree([[150, 150], [150, 40], [60, 210], [260, 190]], [[0, 1], [0, 2], [0, 3]]),
  'symmetric 4-star': tree([[150, 150], [250, 150], [150, 250], [50, 150], [150, 50]], [[0, 1], [0, 2], [0, 3], [0, 4]]),
  '4-star with lengths 1, 0.05, 1, 0.05': tree([[150, 150], [250, 150], [150, 155], [50, 150], [150, 145]], [[0, 1], [0, 2], [0, 3], [0, 4]]),
  'dog bone': tree([[100, 150], [200, 150], [40, 90], [40, 210], [260, 90], [260, 210]], [[0, 1], [0, 2], [0, 3], [1, 4], [1, 5]]),
  'caterpillar with 5 spine nodes': tree(
    [[40, 150], [100, 150], [160, 150], [220, 150], [280, 150], [10, 100], [10, 200], [100, 90], [160, 215], [220, 80], [310, 100], [310, 200]],
    [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [0, 6], [1, 7], [2, 8], [3, 9], [4, 10], [4, 11]]),
  '3-level binary tree': tree(
    [[160, 20], [90, 80], [230, 80], [50, 150], [130, 150], [190, 150], [270, 150],
      [30, 230], [70, 230], [110, 230], [150, 230], [170, 230], [210, 230], [250, 230], [290, 230]],
    [[0, 1], [0, 2], [1, 3], [1, 4], [2, 5], [2, 6], [3, 7], [3, 8], [4, 9], [4, 10], [5, 11], [5, 12], [6, 13], [6, 14]]),
  'drawing with crossing edges': tree([[100, 100], [200, 100], [220, 220], [80, 220], [150, 20], [20, 150]], [[0, 1], [0, 2], [1, 3], [0, 4], [3, 5]]),
  'mirror tree with two almost tight diagonals beside a short side': tree(
    [[150, 20], [150, 106], [77, 143], [223, 143], [39, 146], [39, 133], [261, 146], [261, 133], [44, 57], [256, 57], [150, 143], [85, 108],
      [215, 108], [36, 103], [36, 106], [264, 103], [264, 106], [150, 209], [64, 253], [236, 253], [53, 272], [53, 227], [247, 272], [247, 227]],
    [[0, 1], [1, 2], [1, 3], [2, 4], [2, 5], [3, 6], [3, 7], [1, 8], [1, 9], [1, 10], [10, 11], [10, 12], [11, 13], [11, 14], [12, 15],
      [12, 16], [10, 17], [17, 18], [17, 19], [18, 20], [18, 21], [19, 22], [19, 23]]),
  '3-level binary tree with one leaf moved by 0.001 px': tree(
    [[160, 20], [90, 80], [230, 80], [50, 150], [130, 150], [190, 150], [270, 150],
      [30, 230], [70, 230], [110, 230], [150, 230], [170, 230], [210, 230], [250, 230], [290.001, 230]],
    [[0, 1], [0, 2], [1, 3], [1, 4], [2, 5], [2, 6], [3, 7], [3, 8], [4, 9], [4, 10], [5, 11], [5, 12], [6, 13], [6, 14]])
};

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomTree(seed) {
  const rnd = mulberry32(seed);
  for (;;) {
    const count = 4 + Math.floor(rnd() * 14), edges = [], degree = new Array(count).fill(0);
    for (let k = 1; k < count; k++) {
      const p = Math.floor(rnd() * k);
      edges.push([p, k]);
      degree[p]++;
      degree[k]++;
    }
    const leaves = degree.filter(d => d === 1).length;
    if (leaves < 3 || leaves > 10) continue;

    const radial = rnd() < 0.5, points = [[150, 150]];
    for (let k = 1; k < count; k++) {
      for (;;) {
        const angle = rnd() * 2 * Math.PI, reach = 20 + rnd() * 100, from = points[edges[k - 1][0]];
        const p = radial ? [from[0] + reach * Math.cos(angle), from[1] + reach * Math.sin(angle)] : [rnd() * 300, rnd() * 300];
        if (points.every(q => dist(p, q) > 5)) { points.push(p); break; }
      }
    }
    return tree(points, edges);
  }
}

// A tree with 18 to 33 nodes. Its mesh has several hundred vertices.
function largeTree(seed) {
  const rnd = mulberry32(seed), count = 18 + Math.floor(rnd() * 16), edges = [], points = [[150, 150]];
  for (let k = 1; k < count; k++) edges.push([Math.floor(rnd() * k), k]);
  for (let k = 1; k < count; k++) {
    for (;;) {
      const angle = rnd() * 2 * Math.PI, reach = 20 + rnd() * 100, from = points[edges[k - 1][0]];
      const p = [from[0] + reach * Math.cos(angle), from[1] + reach * Math.sin(angle)];
      if (points.every(q => dist(p, q) > 5)) { points.push(p); break; }
    }
  }
  return tree(points, edges);
}

// ── Run ───────────────────────────────────────

let failed = 0, total = 0;
function report(ok, name, detail) {
  total++;
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + '  ::  ' + detail);
}

{
  let worst = 0;
  const rnd = mulberry32(7), X = new Float64Array(12), grad = new Float64Array(12), h = 1e-6;
  for (let trial = 0; trial < 100; trial++) {
    for (let i = 0; i < 12; i++) X[i] = 2 * rnd() - 1;
    FoldPath.foldAngle(X, 0, 1, 2, 3, grad);
    for (let i = 0; i < 12; i++) {
      const keep = X[i];
      X[i] = keep + h; const up = FoldPath.foldAngle(X, 0, 1, 2, 3);
      X[i] = keep - h; const down = FoldPath.foldAngle(X, 0, 1, 2, 3);
      X[i] = keep;
      const slope = (up - down - 2 * Math.PI * Math.round((up - down) / (2 * Math.PI))) / (2 * h);
      worst = Math.max(worst, Math.abs(slope - grad[i]) / (1 + Math.abs(slope)));
    }
  }
  report(worst < 1e-6, 'fold angle gradient agrees with central differences', 'worst relative error ' + worst.toExponential(1) + ' over 100 random hinges');
}

{
  const model = TreeMethod.compute(largeTree(4)).model, job = FoldPath.start(model);
  const stopped = job.result !== null && !job.result.ok && /too large/.test(job.result.reason);
  report(stopped, 'a mesh that is too large for the work limit stops before the first step',
    'V ' + model.vertices.length + ', ' + (job.result ? job.result.reason : 'the job did not stop'));
}

const cases = [];
for (const { key } of Presets.getList()) {
  const preset = Presets.load(key);
  if (preset.tree.nodes.length) cases.push({ name: 'preset ' + key, tree: preset.tree, bound: 0.02, mustReach: true });
}
for (const [name, t] of Object.entries(handMade)) cases.push({ name, tree: t, bound: FoldPath.MAX_STRAIN, mustReach: MUST_REACH.includes(name) });
for (let seed = 1; seed <= 60; seed++) cases.push({ name: 'random ' + seed, tree: randomTree(seed), bound: FoldPath.MAX_STRAIN, mustReach: false });
// The softer settings reach this base only with an edge that stretches by 9.7%.
cases.push({ name: 'random 199', tree: randomTree(199), bound: FoldPath.MAX_STRAIN, mustReach: false });

let reached = 0;
for (const c of cases) {
  const model = TreeMethod.compute(c.tree).model, t0 = performance.now();
  const result = FoldPath.compute(model), ms = performance.now() - t0;
  const { fails, worst } = check(model, result, c.bound);
  if (c.mustReach && !result.ok) fails.push('must reach the base: ' + result.reason);
  if (result.ok && !fails.length) reached++;
  const facts = 'V ' + model.vertices.length + ', ' + (result.ok
    ? 'attempt ' + result.attempt + ', ' + result.frames.length + ' frames, worst strain ' + worst.toExponential(2)
    : 'not ok: ' + result.reason) + ', ' + Math.round(ms) + ' ms';
  report(!fails.length, c.name, fails.length ? fails.join('; ') + ' (' + facts + ')' : facts);
}
report(reached >= OK_FLOOR, 'at least ' + OK_FLOOR + ' cases reach the base', reached + ' of ' + cases.length + ' reach it');

console.log('\n' + (total - failed) + ' passed, ' + failed + ' failed, ' + total + ' total');
process.exit(failed ? 1 : 0);
