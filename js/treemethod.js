/**
 * treemethod.js — Lang's tree method: stick figure → crease pattern + folded base
 *
 * Every point of the paper maps to a pair (tree point, height). Each face of the
 * crease pattern stands as a vertical wall over one tree edge, and the map is an
 * isometry on each face.
 *
 * Pipeline:
 *   1. Metric tree with a rotation system; the leaves in CCW order are the corners.
 *   2. Corner polygon Q: cyclic, every side as long as the tree path between its
 *      two leaves, every diagonal at least as long. Leaf edges grow until that holds.
 *   3. Universal molecule: inset Q, split it where a diagonal becomes tight.
 *   4. Faces from the swept sides, cut at the tree nodes (hinges).
 *   5. Mountain/valley assignment of the flat-folded state.
 */
const TreeMethod = (() => {
  // Paper units. Numerical noise is near 1e-13 and real features are far larger,
  // so one tolerance decides every "same point" and "on the line" question.
  // A tree with two events that almost coincide has features near EPS. The fill
  // then fails or gives a pattern that does not fold flat: see SNAP_GRID.
  const EPS = 1e-9;
  const ROOMY_GAP = 1e-3;
  const SIBLING_SNAP = 0.05;
  const DISPLAY_GAP = 0.004;

  // When the drawn tree gives no valid pattern, each node coordinate is rounded to
  // 1/SNAP_GRID of the drawing unit. A tree that is almost symmetric becomes exactly
  // symmetric, and its events coincide.
  const SNAP_GRID = 1000;
  const Check = typeof Validator !== 'undefined' ? Validator : require('./validator.js');

  const RIDGE = { kind: 'ridge' }, TOP = { kind: 'top' }, BOTTOM = { kind: 'bottom' }, PAPER = { kind: 'paper' };

  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  const norm = a => Math.hypot(a[0], a[1]);
  const along = (p, dir, d) => [p[0] + dir[0] * d, p[1] + dir[1] * d];
  const unit = a => { const l = norm(a); return [a[0] / l, a[1] / l]; };

  function fail(message) {
    const error = new Error(message);
    error.treeMethod = true;
    throw error;
  }

  // ── Tree ──────────────────────────────────────

  function parseTree(tree) {
    const nodes = tree && tree.nodes, edges = tree && tree.edges;
    if (!Array.isArray(nodes) || nodes.length < 2) return { reason: 'a tree needs at least 2 nodes' };
    if (!Array.isArray(edges) || edges.length !== nodes.length - 1) return { reason: 'the graph is not a tree' };

    const index = new Map(nodes.map((node, i) => [node.id, i]));
    const pos = nodes.map(node => [node.x, node.y]);
    if (index.size !== nodes.length || pos.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) {
      return { reason: 'the graph is not a tree' };
    }

    const nbrs = nodes.map(() => []);
    const lengths = [];
    for (const edge of edges) {
      const a = index.get(edge[0]), b = index.get(edge[1]);
      if (a === undefined || b === undefined || a === b) return { reason: 'the graph is not a tree' };
      nbrs[a].push(b);
      nbrs[b].push(a);
      lengths.push(norm(sub(pos[a], pos[b])));
    }
    const seen = new Set([0]), stack = [0];
    while (stack.length) {
      for (const x of nbrs[stack.pop()]) if (!seen.has(x)) { seen.add(x); stack.push(x); }
    }
    if (seen.size !== nodes.length) return { reason: 'the graph is not a tree' };
    // An edge this short next to the longest one is below the tolerances of the fill.
    if (Math.min(...lengths) <= Math.max(...lengths) * 1e-6) return { reason: 'the tree has a zero-length edge' };

    return { ids: nodes.map(node => node.id), pos, nbrs };
  }

  /** Rotation system, root, DFS order. None of it depends on edge lengths. */
  function topology(pos, nbrs) {
    const n = pos.length;
    const adj = nbrs.map((list, k) => {
      const angle = x => Math.atan2(pos[x][1] - pos[k][1], pos[x][0] - pos[k][0]);
      return list.slice().sort((a, b) => angle(a) - angle(b) || a - b);
    });

    let root = 0;
    for (let k = 1; k < n; k++) if (adj[k].length > adj[root].length) root = k;

    const parent = new Array(n).fill(-1), rank = adj.map(() => new Map()), leaves = [];
    const visit = k => {
      const around = adj[k];
      if (around.length === 1) leaves.push(k);
      const start = parent[k] < 0 ? 0 : around.indexOf(parent[k]) + 1;
      for (let i = 0; i < around.length; i++) {
        const child = around[(start + i) % around.length];
        if (child === parent[k]) continue;
        rank[k].set(child, rank[k].size);
        parent[child] = k;
        visit(child);
      }
    };
    visit(root);

    const next = adj.map(() => new Array(n).fill(-1));
    for (let target = 0; target < n; target++) {
      const stack = [target];
      while (stack.length) {
        const k = stack.pop();
        for (const x of adj[k]) if (x !== target && next[x][target] < 0) { next[x][target] = k; stack.push(x); }
      }
    }
    return { adj, root, parent, rank, leaves, next };
  }

  /**
   * Distances and tree points for one plan embedding of the tree.
   * A tree point is { u, v, t }: on edge (u, v) at distance t from u.
   */
  function metric(topo, pos) {
    const { adj, next } = topo, n = pos.length;
    const D = adj.map(() => new Array(n).fill(0));
    for (let src = 0; src < n; src++) {
      const stack = [[src, -1]];
      while (stack.length) {
        const [k, from] = stack.pop();
        for (const x of adj[k]) {
          if (x === from) continue;
          D[src][x] = D[src][k] + norm(sub(pos[x], pos[k]));
          stack.push([x, k]);
        }
      }
    }

    const atNode = k => ({ u: k, v: adj[k][0], t: 0 });
    const ends = tau => [[tau.u, tau.t], [tau.v, D[tau.u][tau.v] - tau.t]];

    /** Path a → b: its length and every node on it with the distance from a. */
    function route(a, b) {
      const sameEdge = (a.u === b.u && a.v === b.v) || (a.u === b.v && a.v === b.u);
      if (sameEdge) {
        const tb = a.u === b.u ? b.t : D[a.u][a.v] - b.t;
        return { total: Math.abs(tb - a.t), nodes: [], sign: tb >= a.t ? 1 : -1 };
      }
      let best = null;
      for (const [exit, d1] of ends(a)) {
        for (const [entry, d2] of ends(b)) {
          const total = d1 + D[exit][entry] + d2;
          if (!best || total < best.total) best = { total, exit, d1, entry };
        }
      }
      const nodes = [];
      for (let k = best.exit, d = best.d1; ; ) {
        nodes.push({ node: k, d });
        if (k === best.entry) break;
        const step = next[k][best.entry];
        d += D[k][step];
        k = step;
      }
      return { total: best.total, nodes };
    }

    const dist = (a, b) => route(a, b).total;

    /** The tree point at distance d from a on the path to b. */
    function pointAt(a, b, d) {
      const r = route(a, b);
      d = Math.max(0, Math.min(r.total, d));
      if (!r.nodes.length) return { u: a.u, v: a.v, t: a.t + r.sign * d };
      const first = r.nodes[0], last = r.nodes[r.nodes.length - 1];
      if (d <= first.d) return { u: a.u, v: a.v, t: first.node === a.u ? a.t - d : a.t + d };
      for (let i = 0; i + 1 < r.nodes.length; i++) {
        if (d <= r.nodes[i + 1].d) return { u: r.nodes[i].node, v: r.nodes[i + 1].node, t: d - r.nodes[i].d };
      }
      const rest = d - last.d;
      return { u: b.u, v: b.v, t: last.node === b.u ? rest : D[b.u][b.v] - rest };
    }

    /** Nodes strictly inside the path a → b. */
    function pathNodes(a, b) {
      const r = route(a, b);
      return r.nodes.filter(x => x.d > EPS && x.d < r.total - EPS);
    }

    function embed(tau) {
      const f = tau.t / D[tau.u][tau.v];
      return [pos[tau.u][0] + (pos[tau.v][0] - pos[tau.u][0]) * f, pos[tau.u][1] + (pos[tau.v][1] - pos[tau.u][1]) * f];
    }

    /** The neighbor of node k on the path to tau. tau is not at k. */
    function toward(k, tau) {
      if (k === tau.u) return tau.v;
      if (k === tau.v) return tau.u;
      return D[k][tau.u] < D[k][tau.v] ? next[k][tau.u] : next[k][tau.v];
    }

    return { D, pos, atNode, dist, pointAt, pathNodes, embed, toward };
  }

  // ── Corner polygon Q ──────────────────────────

  /** Convex polygon inscribed in a circle with the given consecutive side lengths, CCW. */
  function cyclicPolygon(L) {
    const n = L.length;
    let longest = 0;
    for (let i = 1; i < n; i++) if (L[i] > L[longest]) longest = i;
    const half = (R, i) => Math.asin(Math.min(1, L[i] / (2 * R)));
    const others = R => { let s = 0; for (let i = 0; i < n; i++) if (i !== longest) s += half(R, i); return s; };

    let lo = L[longest] / 2, hi = lo;
    // Positive while R is too small. When the centre is outside the polygon the
    // longest side subtends what the other sides subtend together.
    const excess = others(lo) >= Math.PI / 2
      ? R => others(R) + half(R, longest) - Math.PI
      : R => half(R, longest) - others(R);
    while (excess(hi) > 0) hi *= 2;
    for (let i = 0; i < 200 && hi > lo; i++) {
      const mid = (lo + hi) / 2;
      if (mid === lo || mid === hi) break;
      if (excess(mid) > 0) lo = mid; else hi = mid;
    }

    const R = hi, pts = [];
    let phi = 0, used = 0;
    for (let i = 0; i < n; i++) if (i !== longest) used += 2 * half(R, i);
    for (let i = 0; i < n; i++) {
      pts.push([R * Math.cos(phi), R * Math.sin(phi)]);
      phi += i === longest ? 2 * Math.PI - used : 2 * half(R, i);
    }
    return pts;
  }

  /**
   * Smallest axis-aligned square around the polygon over all rotations.
   * The width of a convex polygon has its local minima where a side is flush, so the
   * best square has a flush side or equal width and height. Equal width and height
   * also puts a corner on all four paper edges, which leaves no thin strip of paper
   * between Q and an edge.
   */
  function fitPaper(pts) {
    const box = angle => {
      const c = Math.cos(angle), s = Math.sin(angle);
      const turned = pts.map(p => [p[0] * c + p[1] * s, p[1] * c - p[0] * s]);
      const xs = turned.map(p => p[0]), ys = turned.map(p => p[1]);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
      return { turned, w: maxX - minX, h: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
    };
    const slack = angle => { const b = box(angle); return b.w - b.h; };

    const angles = [];
    pts.forEach((p, i) => { const d = sub(pts[(i + 1) % pts.length], p); angles.push(Math.atan2(d[1], d[0])); });
    const STEP = Math.PI / 180;
    for (let k = 0; k < 90; k++) {
      let lo = k * STEP, hi = lo + STEP;
      const rising = slack(hi) > 0;
      if ((slack(lo) > 0) === rising) continue;
      for (let i = 0; i < 60; i++) {
        const mid = (lo + hi) / 2;
        if ((slack(mid) > 0) === rising) hi = mid; else lo = mid;
      }
      angles.push(hi);
    }

    let best = null;
    for (const angle of angles) {
      const b = box(angle), W = Math.max(b.w, b.h);
      if (!best || W < best.W * (1 - 1e-12)) best = { W, b };
    }
    const { W, b } = best;
    return { W, corners: b.turned.map(p => [(p[0] - b.cx) / W + 0.5, (p[1] - b.cy) / W + 0.5]) };
  }

  /**
   * Leaf extensions and corner positions, in tree units.
   * base[i][j] is the tree distance between corners i and j.
   */
  function solveCorners(base) {
    const n = base.length;
    if (n === 2) return { delta: [0, 0], pts: [[0, 0], [base[0][1], 0]] };

    const evaluate = delta => {
      const L = delta.map((d, i) => base[i][(i + 1) % n] + d + delta[(i + 1) % n]);
      const perimeter = L.reduce((a, b) => a + b, 0), pts = cyclicPolygon(L);
      let tightest = Infinity, open = Infinity;
      for (let i = 0; i < n; i++) {
        for (let j = i + 2; j < n; j++) {
          if (i === 0 && j === n - 1) continue;
          const gap = norm(sub(pts[i], pts[j])) - (base[i][j] + delta[i] + delta[j]);
          tightest = Math.min(tightest, gap);
          // The paper side is at least a quarter of the perimeter.
          if (gap > EPS * perimeter / 4) open = Math.min(open, gap);
        }
      }
      return { delta: delta.slice(), pts, feasible: tightest >= -1e-12 * perimeter, roomy: open >= ROOMY_GAP * perimeter };
    };
    const feasible = delta => evaluate(delta).feasible;

    const zero = evaluate(new Array(n).fill(0));
    if (zero.feasible) return zero;

    let unitStep = 0;
    for (let i = 0; i < n; i++) unitStep += base[i][(i + 1) % n] / n;
    let lo = 0, hi = unitStep * 0.05;
    for (let i = 0; !feasible(new Array(n).fill(hi)); i++) {
      if (i > 60) fail('no feasible corner polygon');
      lo = hi;
      hi *= 2;
    }
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (feasible(new Array(n).fill(mid))) hi = mid; else lo = mid;
    }

    const shrink = order => {
      const delta = new Array(n).fill(hi);
      for (let round = 0; round < 3; round++) {
        for (const i of order) {
          const start = delta[i];
          if (start === 0) continue;
          delta[i] = 0;
          if (feasible(delta)) continue;
          let bad = 0, good = start;
          for (let it = 0; it < 60; it++) {
            delta[i] = (bad + good) / 2;
            if (feasible(delta)) good = delta[i]; else bad = delta[i];
          }
          delta[i] = good;
        }
      }
      return evaluate(delta);
    };

    // The order of the greedy pass changes which diagonals end tight. A diagonal that
    // ends almost tight gives sliver faces, so try several orders and prefer a roomy result.
    let best = null;
    const stride = Math.max(1, Math.floor(n / 4));
    for (let first = 0; first < n; first += stride) {
      for (const dir of [1, -1]) {
        const order = Array.from({ length: n }, (_, k) => (first + dir * k + n * n) % n);
        const candidate = shrink(order);
        candidate.W = fitPaper(candidate.pts).W;
        if (!best || (candidate.roomy && !best.roomy) || (candidate.roomy === best.roomy && candidate.W < best.W)) best = candidate;
      }
    }
    return best;
  }

  // ── Convex clipping with tagged edges ─────────

  /** poly.tags[i] labels the edge poly.pts[i] → poly.pts[i + 1]. */
  function tidy(pts, tags) {
    const outP = [], outT = [];
    for (let i = 0; i < pts.length; i++) {
      const j = (i + 1) % pts.length;
      if (Math.abs(pts[i][0] - pts[j][0]) <= EPS && Math.abs(pts[i][1] - pts[j][1]) <= EPS) continue;
      outP.push(pts[i]);
      outT.push(tags[i]);
    }
    if (outP.length < 3) return null;
    // A face is empty when its points lie within EPS of one line. The measure is the width,
    // not the area: a needle with a short end longer than EPS keeps that end as an edge.
    let width = Infinity;
    for (let i = 0; i < outP.length; i++) {
      const edge = unit(sub(outP[(i + 1) % outP.length], outP[i]));
      let reach = 0;
      for (const q of outP) reach = Math.max(reach, cross(edge, sub(q, outP[i])));
      width = Math.min(width, reach);
    }
    return width <= EPS ? null : { pts: outP, tags: outT };
  }

  /** Keep the part of the polygon where normal · p + c ≥ 0. The cut edge gets `tag`. */
  function clip(poly, normal, c, tag) {
    const { pts, tags } = poly, n = pts.length;
    const d = pts.map(p => { const v = dot(normal, p) + c; return Math.abs(v) <= EPS ? 0 : v; });
    const outP = [], outT = [];
    const cut = (i, j) => { const f = d[i] / (d[i] - d[j]); return [pts[i][0] + (pts[j][0] - pts[i][0]) * f, pts[i][1] + (pts[j][1] - pts[i][1]) * f]; };
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      if (d[i] >= 0) {
        outP.push(pts[i]);
        outT.push(d[j] >= 0 ? tags[i] : d[i] > 0 ? tags[i] : tag);
        if (d[i] > 0 && d[j] < 0) { outP.push(cut(i, j)); outT.push(tag); }
      } else if (d[j] > 0) {
        outP.push(cut(i, j));
        outT.push(tags[i]);
      }
    }
    return tidy(outP, outT);
  }

  // ── Faces ─────────────────────────────────────

  function sideFrames(corners) {
    const n = corners.length, s = [], u = [], nrm = [];
    for (let i = 0; i < n; i++) {
      const d = sub(corners[(i + 1) % n].p, corners[i].p);
      s.push(norm(d));
      u.push([d[0] / s[i], d[1] / s[i]]);
      nrm.push([-u[i][1], u[i][0]]);
    }
    return { s, u, nrm };
  }

  /** Side frames plus, per corner, cot of the half angle and the inset velocity. */
  function cornerGeometry(corners) {
    const g = sideFrames(corners), n = corners.length;
    g.cot = [];
    g.w = [];
    for (let i = 0; i < n; i++) {
      const back = g.u[(i + n - 1) % n];
      const sin = cross(back, g.u[i]), cos = -dot(back, g.u[i]);
      if (!(sin > 0)) fail('the corner polygon is not convex');
      g.cot.push(cos < 0 ? sin / (1 - cos) : (1 + cos) / sin);
      g.w.push([g.cot[i] * g.u[i][0] + g.nrm[i][0], g.cot[i] * g.u[i][1] + g.nrm[i][1]]);
    }
    return g;
  }

  /**
   * Cut one region of a side at the tree nodes of its path and store the pieces.
   * side: { origin, u, nrm, from, to }. A point with local (x, y) maps to the tree
   * point at distance x from `from` on the path to `to`, at height h0 + y.
   */
  function addFaces(faces, T, poly, side, h0) {
    if (!poly) return;
    const { origin, u, nrm, from, to } = side;
    const x0 = dot(origin, u), total = T.dist(from, to);
    const cuts = T.pathNodes(from, to).map(x => ({
      d: x.d,
      tag: { kind: 'hinge', node: x.node, inN: T.toward(x.node, from), outN: T.toward(x.node, to) }
    }));

    for (let k = 0; k <= cuts.length; k++) {
      let piece = poly;
      if (k > 0) piece = clip(piece, u, -(x0 + cuts[k - 1].d), cuts[k - 1].tag);
      if (piece && k < cuts.length) piece = clip(piece, [-u[0], -u[1]], x0 + cuts[k].d, cuts[k].tag);
      if (!piece) continue;

      const lo = k > 0 ? cuts[k - 1].d : 0, hi = k < cuts.length ? cuts[k].d : total;
      const mid = T.pointAt(from, to, (lo + hi) / 2), anchor = T.embed(mid);
      const ahead = sub(T.embed(T.pointAt(from, to, lo + (hi - lo) * 0.75)), anchor);
      const edge = unit(sub(T.pos[mid.v], T.pos[mid.u]));
      const dir = dot(ahead, edge) > 0 ? edge : [-edge[0], -edge[1]];
      const xMid = x0 + (lo + hi) / 2;
      faces.push({
        pts: piece.pts,
        tags: piece.tags,
        // Outward is the side of the tree edge that the CCW walk around the tree is on.
        outward: [dir[1], -dir[0]],
        fold: p => {
          const plan = along(anchor, dir, dot(p, u) - xMid);
          return [plan[0], h0 + dot(sub(p, origin), nrm), plan[1]];
        }
      });
    }
  }

  /** The paper outside Q hangs below the tree, between the outward corner bisectors. */
  function addOutside(faces, T, Q) {
    const n = Q.length;
    const g = n > 2 ? cornerGeometry(Q) : sideFrames(Q);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, a = Q[i].p, b = Q[j].p, u = g.u[i], nrm = g.nrm[i];
      let poly = { pts: [[0, 0], [1, 0], [1, 1], [0, 1]], tags: [PAPER, PAPER, PAPER, PAPER] };
      poly = clip(poly, [-nrm[0], -nrm[1]], dot(nrm, a), TOP);
      if (poly && n > 2) {
        const ma = unit([u[0] - g.cot[i] * nrm[0], u[1] - g.cot[i] * nrm[1]]);
        poly = clip(poly, ma, -dot(ma, a), RIDGE);
      }
      if (poly && n > 2) {
        const mb = unit([-u[0] - g.cot[j] * nrm[0], -u[1] - g.cot[j] * nrm[1]]);
        poly = clip(poly, mb, -dot(mb, b), RIDGE);
      }
      addFaces(faces, T, poly, { origin: a, u, nrm, from: Q[i].tau, to: Q[j].tau }, 0);
    }
  }

  /** First inset height after `earliest` at which the path between two non-adjacent corners is tight. */
  function gussetTime(a, b, wa, wb, closing, D, earliest) {
    const dp = sub(b.p, a.p), dw = sub(wb, wa);
    const A = dot(dw, dw) - closing * closing, B = 2 * (dot(dp, dw) + D * closing), C = dot(dp, dp) - D * D;
    const roots = [], speed2 = dot(dw, dw) + closing * closing;
    if (Math.abs(A) <= 1e-12 * speed2) {
      if (B !== 0) roots.push(-C / B);
    } else {
      const disc = B * B - 4 * A * C;
      // A path that becomes tight at the moment its polygon collapses touches zero without
      // crossing it. Rounding then moves a root of the quadratic by about 1e-8, which splits
      // one event into two. Inside the rounding noise of the discriminant the touch point is exact.
      if (Math.abs(disc) <= 1e-13 * (dot(dp, dp) + D * D) * speed2) {
        roots.push(-B / (2 * A));
      } else if (disc > 0) {
        const q = -(B + (B < 0 ? -1 : 1) * Math.sqrt(disc)) / 2;
        roots.push(q / A, C / q);
      }
    }
    let first = Infinity;
    for (const h of roots) if (h > earliest && h < first && D - h * closing >= -EPS) first = h;
    return first;
  }

  /** One inset stage: sweep every side up to the next event. Returns the next polygon. */
  function inset(faces, T, corners, g, h0) {
    const n = corners.length;
    let dt = Infinity;
    for (let i = 0; i < n; i++) dt = Math.min(dt, g.s[i] / (g.cot[i] + g.cot[(i + 1) % n]));
    for (let i = 0; i < n; i++) {
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        const D = T.dist(corners[i].tau, corners[j].tau);
        dt = Math.min(dt, gussetTime(corners[i], corners[j], g.w[i], g.w[j], g.cot[i] + g.cot[j], D, 0));
      }
    }

    const moved = corners.map((c, i) => {
      const travel = dt * g.cot[i];
      const tau = T.pointAt(c.tau, corners[(i + 1) % n].tau, travel);
      if (T.dist(tau, T.pointAt(c.tau, corners[(i + n - 1) % n].tau, travel)) > 10 * EPS) {
        fail('a corner left the path that its two sides share');
      }
      return { p: along(c.p, g.w[i], dt), tau };
    });

    // Corners that met become one corner. Every face of this stage uses that one point.
    const joined = moved.map((c, i) => norm(sub(c.p, moved[(i + 1) % n].p)) <= EPS);
    const next = [], slot = new Array(n);
    const start = (joined.lastIndexOf(false) + 1) % n;
    for (let k = 0; k < n; k++) {
      const i = (start + k) % n;
      if (k === 0 || !joined[(i + n - 1) % n]) next.push(moved[i]);
      else if (T.dist(moved[i].tau, next[next.length - 1].tau) > 10 * EPS) fail('corners met at different tree points');
      slot[i] = next.length - 1;
    }

    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, a = corners[i], b = corners[j];
      const poly = slot[i] === slot[j]
        ? tidy([a.p, b.p, next[slot[i]].p], [BOTTOM, RIDGE, RIDGE])
        : tidy([a.p, b.p, next[slot[j]].p, next[slot[i]].p], [BOTTOM, RIDGE, TOP, RIDGE]);
      addFaces(faces, T, poly, { origin: a.p, u: g.u[i], nrm: g.nrm[i], from: a.tau, to: b.tau }, h0);
    }
    return { corners: next, h0: h0 + dt };
  }

  /** Convex, every side as long as its tree path, no pair closer than its tree path. */
  function checkPolygon(T, corners) {
    const n = corners.length;
    cornerGeometry(corners);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const gap = norm(sub(corners[i].p, corners[j].p)) - T.dist(corners[i].tau, corners[j].tau);
        const adjacent = j === i + 1 || (i === 0 && j === n - 1);
        if (adjacent && Math.abs(gap) > 10 * EPS) fail('a polygon side is not as long as its tree path');
        if (gap < -10 * EPS) fail('two corners are closer than their tree path');
      }
    }
  }

  /**
   * The diagonal that the next inset would violate first, or null.
   * A small gap alone does not make a diagonal active. Next to a short side a diagonal
   * runs almost along a long side: its gap is far below EPS but closes only when the
   * short side collapses. A cut there makes faces thinner than EPS.
   */
  function tightDiagonal(T, corners, g) {
    const n = corners.length;
    let best = null, bestTime = Infinity;
    for (let i = 0; i < n; i++) {
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        const D = T.dist(corners[i].tau, corners[j].tau);
        const gap = norm(sub(corners[i].p, corners[j].p)) - D;
        if (gap > EPS) continue;
        const time = gap <= 0 ? 0 : Math.max(0, gussetTime(corners[i], corners[j], g.w[i], g.w[j], g.cot[i] + g.cot[j], D, -EPS));
        if (time <= EPS && time < bestTime) {
          best = [i, j];
          bestTime = time;
        }
      }
    }
    return best;
  }

  /** Universal molecule: fill the polygon with swept faces. */
  function fill(faces, T, Q, debug) {
    const pending = [{ corners: Q, h0: 0 }];
    let budget = 100 * Q.length + 100;
    while (pending.length) {
      let { corners, h0 } = pending.pop();
      while (corners.length > 2) {
        if (--budget < 0) fail('the fill did not end');
        if (debug) checkPolygon(T, corners);
        const g = cornerGeometry(corners);
        const tight = tightDiagonal(T, corners, g);
        if (tight) {
          const [i, j] = tight;
          pending.push({ corners: corners.slice(i, j + 1), h0 });
          pending.push({ corners: corners.slice(j).concat(corners.slice(0, i + 1)), h0 });
          break;
        }
        ({ corners, h0 } = inset(faces, T, corners, g, h0));
      }
    }
  }

  // ── Crease graph ──────────────────────────────

  function hingeAssignment(topo, a, b) {
    if (a.node !== b.node || a.inN !== b.inN || a.outN !== b.outN) fail('two faces disagree on a hinge');
    const k = a.node;
    if (a.inN === topo.parent[k] || a.outN === topo.parent[k]) return 'F';
    return topo.rank[k].get(a.outN) > topo.rank[k].get(a.inN) ? 'V' : 'M';
  }

  /** Assignment and crease kind of an edge from the tags of its faces. */
  function classify(topo, tags, onPaperEdge) {
    if (tags.length === 1) {
      if (!onPaperEdge) fail('an edge inside the paper has one face');
      return { assignment: 'B' };
    }
    if (tags.length !== 2) fail('an edge has more than two faces');
    const kinds = [tags[0].kind, tags[1].kind].sort().join('+');
    if (kinds === 'ridge+ridge' || kinds === 'top+top') return { assignment: 'M', kind: 'ridge' };
    if (kinds === 'bottom+bottom') return { assignment: 'V', kind: 'gusset' };
    if (kinds === 'bottom+top') return { assignment: 'F' };
    if (kinds === 'hinge+hinge') return { assignment: hingeAssignment(topo, tags[0], tags[1]), kind: 'hinge' };
    return fail('two faces disagree on an edge: ' + kinds);
  }

  function assemble(rawFaces, topo) {
    const vertices = [], foldedCoords = [], cells = new Map();
    const cell = v => Math.floor(v / (2 * EPS));
    const vertexAt = p => {
      const cx = cell(p[0]), cy = cell(p[1]);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (const i of cells.get((cx + dx) + ',' + (cy + dy)) || []) {
            if (Math.abs(vertices[i][0] - p[0]) <= EPS && Math.abs(vertices[i][1] - p[1]) <= EPS) return i;
          }
        }
      }
      const key = cx + ',' + cy;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(vertices.length);
      vertices.push([Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))]);
      return vertices.length - 1;
    };

    const faces = [], outward = [], uses = new Map();
    for (const raw of rawFaces) {
      const ids = raw.pts.map(vertexAt), face = [], tags = [];
      ids.forEach((v, k) => {
        if (v === ids[(k + 1) % ids.length]) return;
        face.push(v);
        tags.push(raw.tags[k]);
        const at = raw.fold(raw.pts[k]), known = foldedCoords[v];
        if (!known) foldedCoords[v] = at;
        else if (Math.max(Math.abs(at[0] - known[0]), Math.abs(at[1] - known[1]), Math.abs(at[2] - known[2])) > 10 * EPS) {
          fail('two faces fold a shared vertex to different points');
        }
      });
      if (face.length < 3) continue;
      if (new Set(face).size !== face.length) fail('a face touches itself');
      face.forEach((v, k) => {
        const w = face[(k + 1) % face.length], key = Math.min(v, w) + ',' + Math.max(v, w);
        if (!uses.has(key)) uses.set(key, { a: Math.min(v, w), b: Math.max(v, w), tags: [] });
        uses.get(key).tags.push(tags[k]);
      });
      faces.push(face);
      outward.push(raw.outward);
    }

    const sameSide = (p, q) => [0, 1].some(axis => [0, 1].some(v => Math.abs(p[axis] - v) <= EPS && Math.abs(q[axis] - v) <= EPS));
    const edges = [], assignments = [], kinds = [];
    for (const use of uses.values()) {
      const c = classify(topo, use.tags, sameSide(vertices[use.a], vertices[use.b]));
      edges.push([use.a, use.b]);
      assignments.push(c.assignment);
      kinds.push(c.kind || null);
    }

    // The two walls of a flap coincide. For display each vertex moves a little
    // toward the outside of its faces, so a ridge stays shut and the walls open below it.
    const push = vertices.map(() => [0, 0, 0]);
    faces.forEach((face, f) => face.forEach(v => { push[v][0] += outward[f][0]; push[v][1] += outward[f][1]; push[v][2]++; }));
    const floor = Math.min(...foldedCoords.map(c => c[1]));
    const displayCoords = foldedCoords.map((c, v) => [
      c[0] + DISPLAY_GAP * push[v][0] / push[v][2],
      c[1] - floor,
      c[2] + DISPLAY_GAP * push[v][1] / push[v][2]
    ]);

    return { model: { vertices, faces, edges, assignments, foldedCoords, displayCoords }, kinds };
  }

  /** Crease segments, with collinear neighbors of one kind and type joined. */
  function creaseList(model, kinds) {
    const TYPE = { M: 'mountain', V: 'valley', F: 'flat' };
    const { vertices, edges, assignments } = model;
    const group = edges.map((_, i) => kinds[i] && kinds[i] + '/' + TYPE[assignments[i]]);
    const owner = edges.map((_, i) => i);
    const find = i => { while (owner[i] !== i) i = owner[i] = owner[owner[i]]; return i; };

    const around = vertices.map(() => []);
    edges.forEach((e, i) => { if (group[i]) { around[e[0]].push(i); around[e[1]].push(i); } });
    around.forEach((list, v) => {
      const away = i => unit(sub(vertices[edges[i][0] === v ? edges[i][1] : edges[i][0]], vertices[v]));
      for (let a = 0; a < list.length; a++) {
        for (let b = a + 1; b < list.length; b++) {
          if (group[list[a]] !== group[list[b]]) continue;
          const da = away(list[a]), db = away(list[b]);
          if (Math.abs(cross(da, db)) <= 1e-9 && dot(da, db) < 0) owner[find(list[a])] = find(list[b]);
        }
      }
    });

    const chains = new Map();
    edges.forEach((e, i) => {
      if (!group[i]) return;
      const head = find(i);
      if (!chains.has(head)) chains.set(head, { dir: unit(sub(vertices[e[1]], vertices[e[0]])), pts: [] });
      chains.get(head).pts.push(vertices[e[0]], vertices[e[1]]);
    });
    return Array.from(chains, ([head, chain]) => {
      const sorted = chain.pts.slice().sort((p, q) => dot(p, chain.dir) - dot(q, chain.dir));
      const p = sorted[0], q = sorted[sorted.length - 1], [kind, type] = group[head].split('/');
      return { line: { x1: p[0], y1: p[1], x2: q[0], y2: q[1] }, kind, type };
    });
  }

  /** The faces must tile the paper, keep their shape when they fold, and fold flat. */
  function selfCheck(model) {
    const { vertices, faces, edges, foldedCoords } = model;
    let area = 0;
    for (const face of faces) {
      const n = face.length;
      let doubled = 0;
      for (let k = 0; k < n; k++) {
        const p = vertices[face[k]], q = vertices[face[(k + 1) % n]], r = vertices[face[(k + 2) % n]];
        doubled += cross(p, q);
        if (cross(sub(q, p), sub(r, q)) < -EPS) fail('a face is not convex');
        for (let m = k + 1; m < n; m++) {
          const a = foldedCoords[face[k]], b = foldedCoords[face[m]];
          const folded = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
          if (Math.abs(folded - norm(sub(p, vertices[face[m]]))) > 1e-7) fail('a face changes shape when it folds');
        }
      }
      if (!(doubled > 0)) fail('a face has no area');
      area += doubled / 2;
    }
    if (Math.abs(area - 1) > 1e-7 || vertices.length - edges.length + faces.length !== 1) fail('the faces do not tile the paper');
    const flat = Check.validateModel(model);
    if (flat.kawasaki !== 'pass' || flat.maekawa !== 'pass') fail('the pattern does not fold flat');
  }

  // ── Pipeline ──────────────────────────────────

  /**
   * Extension per leaf that makes near-equal sibling leaf edges equal.
   * Limbs drawn by hand to be equal differ by a few percent. The corner bisectors
   * then miss each other by as much, and the pattern gets a knot of creases too
   * small to fold where one vertex was meant.
   */
  function siblingSnap(topo, drawn) {
    const { leaves, adj } = topo, snap = leaves.map(() => 0);
    const length = i => drawn.D[leaves[i]][adj[leaves[i]][0]];
    const byStem = new Map();
    leaves.forEach((k, i) => {
      const stem = adj[k][0];
      if (!byStem.has(stem)) byStem.set(stem, []);
      byStem.get(stem).push(i);
    });
    for (const group of byStem.values()) {
      group.sort((a, b) => length(b) - length(a));
      let target = length(group[0]);
      for (const i of group) {
        if (length(i) >= target * (1 - SIBLING_SNAP)) snap[i] = target - length(i);
        else target = length(i);
      }
    }
    return snap;
  }

  function build(parsed, debug) {
    const { ids, pos, nbrs } = parsed;
    const topo = topology(pos, nbrs), drawn = metric(topo, pos);
    const leaves = topo.leaves;
    const snap = siblingSnap(topo, drawn);
    const solved = solveCorners(leaves.map((a, i) => leaves.map((b, j) => drawn.D[a][b] + (i === j ? 0 : snap[i] + snap[j]))));
    const delta = solved.delta.map((d, i) => d + snap[i]);
    const paper = fitPaper(solved.pts), scale = 1 / paper.W;

    // The plan keeps every edge as long as its tree length: an extended leaf moves outward.
    const plan = pos.map(p => p.slice());
    leaves.forEach((k, i) => { plan[k] = along(pos[k], unit(sub(pos[k], pos[topo.adj[k][0]])), delta[i]); });
    const xs = plan.map(p => p[0]), ys = plan.map(p => p[1]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const T = metric(topo, plan.map(p => [(p[0] - cx) * scale + 0.5, (p[1] - cy) * scale + 0.5]));

    const Q = leaves.map((k, i) => ({ p: paper.corners[i], tau: T.atNode(k) }));
    const faces = [];
    addOutside(faces, T, Q);
    fill(faces, T, Q, debug);
    const { model, kinds } = assemble(faces, topo);
    selfCheck(model);

    return {
      ok: true,
      scale,
      leaves: leaves.map((k, i) => {
        const stem = topo.adj[k][0], length = drawn.D[k][stem] + delta[i];
        // In a tree of one edge the two leaves share that edge.
        const r = topo.adj[stem].length === 1 ? length / 2 : length;
        return { id: ids[k], x: Q[i].p[0], y: Q[i].p[1], r: r * scale, extension: delta[i] };
      }),
      creases: creaseList(model, kinds),
      model
    };
  }

  /** Node positions on the snap grid, or null if the grid is too coarse for this tree. */
  function snapped(parsed) {
    const { pos, nbrs } = parsed;
    const moved = pos.map(p => p.map(v => Math.round(v * SNAP_GRID) / SNAP_GRID));
    const keepsLengths = nbrs.every((list, a) => list.every(b => {
      const before = norm(sub(pos[a], pos[b]));
      return Math.abs(norm(sub(moved[a], moved[b])) - before) <= before * 0.01;
    }));
    return keepsLengths ? moved : null;
  }

  /**
   * tree: { nodes: [{ id, x, y }], edges: [[id, id]] }
   * Returns { ok: true, scale, leaves, creases, model, nodes, snapped } or { ok: false, reason }.
   * nodes are the positions that the pattern is exact for. They differ from the drawing
   * only if snapped is true (see SNAP_GRID).
   * options.debug also checks the polygon invariants at every stage of the fill.
   */
  function compute(tree, options) {
    const parsed = parseTree(tree);
    if (parsed.reason) return { ok: false, reason: parsed.reason };
    let reason;
    for (const pos of [parsed.pos, snapped(parsed)]) {
      if (!pos) continue;
      try {
        const result = build({ ids: parsed.ids, pos, nbrs: parsed.nbrs }, !!(options && options.debug));
        result.nodes = pos.map((p, i) => ({ id: parsed.ids[i], x: p[0], y: p[1] }));
        result.snapped = pos !== parsed.pos;
        return result;
      } catch (error) {
        if (!error.treeMethod) throw error;
        reason = reason || 'internal: ' + error.message;
      }
    }
    return { ok: false, reason };
  }

  return { compute };
})();

if (typeof module !== 'undefined') module.exports = TreeMethod;
