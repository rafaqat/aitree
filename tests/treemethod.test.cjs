// Usage: node tests/treemethod.test.cjs
// Oracle for TreeMethod.compute. Prints one PASS/FAIL line per tree and exits 1 on any failure.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = file => path.join(__dirname, '..', 'js', file);
const TreeMethod = require(js('treemethod.js'));
const Validator = require(js('validator.js'));
const Presets = vm.runInThisContext(fs.readFileSync(js('presets.js'), 'utf8') + '\nPresets;');

const dist = (p, q) => Math.hypot(...p.map((v, i) => v - q[i]));

function treeDistances(tree) {
  const adj = new Map(tree.nodes.map(n => [n.id, []]));
  const at = new Map(tree.nodes.map(n => [n.id, [n.x, n.y]]));
  tree.edges.forEach(([a, b]) => { adj.get(a).push(b); adj.get(b).push(a); });
  const from = new Map();
  for (const src of adj.keys()) {
    const d = new Map([[src, 0]]), stack = [src];
    while (stack.length) {
      const k = stack.pop();
      for (const x of adj.get(k)) if (!d.has(x)) { d.set(x, d.get(k) + dist(at.get(k), at.get(x))); stack.push(x); }
    }
    from.set(src, d);
  }
  return from;
}

function check(drawn, withGeometricValidator) {
  const fails = [];
  const res = TreeMethod.compute(drawn, { debug: true });
  if (!res.ok) return ['1 ok is false: ' + res.reason];

  // The pattern is exact for res.nodes. They may differ from the drawing by less than a pixel.
  const tree = { nodes: res.nodes, edges: drawn.edges };
  const shift = Math.max(...drawn.nodes.map((n, i) => (res.nodes[i].id === n.id ? dist([n.x, n.y], [res.nodes[i].x, res.nodes[i].y]) : Infinity)));
  if (!(shift <= 1e-3) || (!res.snapped && shift !== 0)) fails.push('1 nodes moved by ' + shift + ', snapped is ' + res.snapped);
  const { vertices: V, faces: F, edges: E, assignments: A, foldedCoords: X } = res.model;

  const outside = V.filter(p => p.some(v => v < -1e-9 || v > 1 + 1e-9)).length;
  if (outside) fails.push('2 ' + outside + ' vertices outside the paper');

  let area = 0, badFaces = 0;
  const faceEdges = new Map(), directed = new Set(), used = new Set();
  for (const face of F) {
    let a2 = 0, convex = true;
    face.forEach((v, k) => {
      const p = V[v], q = V[face[(k + 1) % face.length]], r = V[face[(k + 2) % face.length]];
      a2 += p[0] * q[1] - p[1] * q[0];
      if ((q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]) < -1e-9) convex = false;
      const w = face[(k + 1) % face.length], key = Math.min(v, w) + ',' + Math.max(v, w);
      faceEdges.set(key, (faceEdges.get(key) || 0) + 1);
      if (directed.has(v + '>' + w)) convex = false;
      directed.add(v + '>' + w);
      used.add(v);
    });
    if (!(a2 > 0) || !convex) badFaces++;
    area += a2 / 2;
  }
  if (badFaces) fails.push('3 ' + badFaces + ' faces are not convex with positive area and CCW');
  if (Math.abs(area - 1) > 1e-7) fails.push('3 face areas sum to ' + area);
  const onBoundary = (p, q) => [0, 1].some(axis => [0, 1].some(v => Math.abs(p[axis] - v) <= 1e-9 && Math.abs(q[axis] - v) <= 1e-9));
  let badEdges = 0;
  const listed = new Set();
  E.forEach(([a, b], i) => {
    const key = Math.min(a, b) + ',' + Math.max(a, b), count = faceEdges.get(key);
    const boundary = count === 1 && onBoundary(V[a], V[b]);
    if (listed.has(key) || !(count === 2 || boundary) || (A[i] === 'B') !== boundary || !'MVFB'.includes(A[i])) badEdges++;
    listed.add(key);
  });
  if (badEdges || listed.size !== faceEdges.size) fails.push('3 ' + badEdges + ' bad edges, ' + listed.size + ' listed, ' + faceEdges.size + ' on faces');
  if (used.size !== V.length || V.length - E.length + F.length !== 1) fails.push('3 V-E+F = ' + (V.length - E.length + F.length) + ', ' + (V.length - used.size) + ' unused vertices');

  let worst = 0;
  for (const face of F) {
    for (let a = 0; a < face.length; a++) {
      for (let b = a + 1; b < face.length; b++) {
        worst = Math.max(worst, Math.abs(dist(V[face[a]], V[face[b]]) - dist(X[face[a]], X[face[b]])));
      }
    }
  }
  if (!(worst <= 1e-7) || X.length !== V.length) fails.push('4 isometry error ' + worst);

  const exact = Validator.validateModel(res.model);
  if (exact.kawasaki !== 'pass' || exact.maekawa !== 'pass') fails.push('5 validateModel ' + JSON.stringify(exact));

  const D = treeDistances(tree), L = res.leaves;
  let packing = 0;
  for (let i = 0; i < L.length; i++) {
    for (let j = i + 1; j < L.length; j++) {
      const need = res.scale * (D.get(L[i].id).get(L[j].id) + L[i].extension + L[j].extension);
      const have = dist([L[i].x, L[i].y], [L[j].x, L[j].y]);
      const consecutive = j === i + 1 || (i === 0 && j === L.length - 1);
      if (have < need - 1e-9 || (consecutive && Math.abs(have - need) > 1e-9)) packing++;
    }
  }
  const leafCount = tree.nodes.filter(n => tree.edges.filter(e => e.includes(n.id)).length === 1).length;
  if (packing || L.length !== leafCount || L.some(l => !(l.extension >= 0))) fails.push('6 packing: ' + packing + ' bad leaf pairs, ' + L.length + ' of ' + leafCount + ' leaves');

  if (withGeometricValidator) {
    const folds = res.creases.filter(c => c.type !== 'flat');
    const geometric = Validator.validate(folds, [], tree);
    if (geometric.kawasaki !== 'pass' || geometric.maekawa !== 'pass') {
      fails.push('7 Validator.validate ' + JSON.stringify({ kawasaki: geometric.kawasaki, maekawa: geometric.maekawa }));
    }
  }

  // The folded base must cast the stick figure as its shadow: every face is a vertical wall
  // over a line parallel to a drawn tree edge.
  const at = new Map(tree.nodes.map(n => [n.id, [n.x, n.y]]));
  const edgeDirs = tree.edges.map(([a, b]) => { const d = dist(at.get(a), at.get(b)); return [(at.get(b)[0] - at.get(a)[0]) / d, (at.get(b)[1] - at.get(a)[1]) / d]; });
  let notWalls = 0;
  for (const face of F) {
    const plan = face.map(v => [X[v][0], X[v][2]]);
    const far = plan.reduce((best, p) => (dist(p, plan[0]) > dist(best, plan[0]) ? p : best), plan[0]);
    const span = dist(far, plan[0]), dir = [(far[0] - plan[0][0]) / span, (far[1] - plan[0][1]) / span];
    const flat = plan.every(p => Math.abs((p[0] - plan[0][0]) * dir[1] - (p[1] - plan[0][1]) * dir[0]) <= 1e-7);
    const parallel = edgeDirs.some(e => Math.abs(e[0] * dir[1] - e[1] * dir[0]) <= 1e-6);
    if (!(span > 0) || !flat || !parallel) notWalls++;
  }
  if (notWalls) fails.push('8 ' + notWalls + ' faces are not vertical walls over a tree edge');

  return fails;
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
  // At one event two diagonals are 7e-12 from tight but close only when a side of 1e-6 collapses.
  'mirror tree with two almost tight diagonals beside a short side': tree(
    [[150, 20], [150, 106], [77, 143], [223, 143], [39, 146], [39, 133], [261, 146], [261, 133], [44, 57], [256, 57], [150, 143], [85, 108],
      [215, 108], [36, 103], [36, 106], [264, 103], [264, 106], [150, 209], [64, 253], [236, 253], [53, 272], [53, 227], [247, 272], [247, 227]],
    [[0, 1], [1, 2], [1, 3], [2, 4], [2, 5], [3, 6], [3, 7], [1, 8], [1, 9], [1, 10], [10, 11], [10, 12], [11, 13], [11, 14], [12, 15],
      [12, 16], [10, 17], [17, 18], [17, 19], [18, 20], [18, 21], [19, 22], [19, 23]]),
  // The asymmetry makes a triangle that is 2e-5 wide and 0.1 long. A hinge crosses it where it is 3e-9 wide.
  '3-level binary tree with one leaf moved by 0.001 px': tree(
    [[160, 20], [90, 80], [230, 80], [50, 150], [130, 150], [190, 150], [270, 150],
      [30, 230], [70, 230], [110, 230], [150, 230], [170, 230], [210, 230], [250, 230], [290.001, 230]],
    [[0, 1], [0, 2], [1, 3], [1, 4], [2, 5], [2, 6], [3, 7], [3, 8], [4, 9], [4, 10], [5, 11], [5, 12], [6, 13], [6, 14]]),
  // Two events that almost coincide make features as small as the tolerance of the fill.
  'dog bone with one leaf moved by 0.000004 px': tree([[100, 150], [200, 150], [40, 90], [40, 210.000004], [260, 90], [260, 210]], [[0, 1], [0, 2], [0, 3], [1, 4], [1, 5]]),
  'dog bone with one leaf moved by 0.000001 px': tree([[100, 150], [200, 150], [40, 90], [40, 210.000001], [260, 90], [260, 210]], [[0, 1], [0, 2], [0, 3], [1, 4], [1, 5]]),
  '3-level binary tree with one leaf moved by 0.000001 px': tree(
    [[160, 20], [90, 80], [230, 80], [50, 150], [130, 150], [190, 150], [270, 150],
      [30, 230], [70, 230], [110, 230], [150, 230], [170, 230], [210, 230], [250, 230], [290.000001, 230]],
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

    // Half of the drawings grow outward from the parent, half are scattered and cross freely.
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

// ── Run ───────────────────────────────────────

const cases = [];
for (const { key } of Presets.getList()) {
  const preset = Presets.load(key);
  if (preset.tree.nodes.length) cases.push({ name: 'preset ' + key, tree: preset.tree, geometric: true });
}
for (const [name, t] of Object.entries(handMade)) cases.push({ name, tree: t });
for (let seed = 1; seed <= 300; seed++) cases.push({ name: 'random ' + seed, tree: randomTree(seed) });

let failed = 0;
for (const c of cases) {
  const fails = check(c.tree, c.geometric);
  if (fails.length) failed++;
  const leaves = c.tree.nodes.length - new Set(c.tree.edges.flat().filter((id, _, all) => all.indexOf(id) !== all.lastIndexOf(id))).size;
  console.log((fails.length ? 'FAIL ' : 'PASS ') + c.name + '  ::  ' + (fails.length ? fails.join('; ') : c.tree.nodes.length + ' nodes, ' + leaves + ' leaves'));
}

const rejects = [
  ['one node', { nodes: [{ id: 0, x: 0, y: 0 }], edges: [] }],
  ['cycle', tree([[0, 0], [10, 0], [0, 10]], [[0, 1], [1, 2], [2, 0]])],
  ['disconnected', tree([[0, 0], [10, 0], [0, 10], [10, 10]], [[0, 1], [2, 3], [2, 3]])],
  ['zero-length edge', tree([[0, 0], [10, 0], [10, 0]], [[0, 1], [1, 2]])]
];
for (const [name, t] of rejects) {
  const res = TreeMethod.compute(t);
  const ok = res.ok === false && typeof res.reason === 'string' && !res.reason.startsWith('internal');
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + 'rejects ' + name + '  ::  ' + JSON.stringify(res.ok === false ? res.reason : 'ok'));
}

const total = cases.length + rejects.length;
console.log('\n' + (total - failed) + ' passed, ' + failed + ' failed, ' + total + ' total');
process.exit(failed ? 1 : 0);
