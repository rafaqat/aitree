/**
 * foldpath.js — Fold path from the flat sheet to a Tree mode base
 *
 * The paper is the renderer's fan triangulation of the faces. A spring model walks
 * from the flat sheet to the base: a spring on each mesh edge holds its length, and a
 * spring on each hinge pulls its fold angle toward a target that rises from zero.
 * Faces can bend along their triangulation diagonals, and edges can strain a little.
 *
 *   FoldPath.start(model) -> job; job.step(budgetMs) runs until the budget is used and
 *   returns true when job.result is set. FoldPath.compute(model) runs a job to the end.
 *   A result is { ok: true, frames, arc, strain, attempt, at(t, out) } or { ok: false, reason }.
 *   strain is the worst edge strain of at(t) over all t. It is at most FoldPath.MAX_STRAIN.
 */
const FoldPath = (() => {
  // Tried in order until one reaches the base. Measured without the work limit on seeds 1 to 500
  // of the random trees in tests/foldpath.test.cjs: the first row reaches 409, the other rows 45 more.
  const LADDER = [
    { kLen: 1e4, sweep: 100 },
    { kLen: 1e4, sweep: 300 },
    { kLen: 2e3, sweep: 100 },
    { kLen: 5e2, sweep: 100 }
  ];
  const CAP = 0.02;
  const MAX_ITERATIONS = 1500;
  // Multiply-adds of all Cholesky factorizations of one job. Measured at 0.67e6 to 1.07e6 per ms,
  // about 0.75e6 at the median, so the limit stops a job after about 8 s.
  const WORK_LIMIT = 6e9;
  // A job stops at the start when the work limit permits fewer factorizations than this.
  // Measured on 167 random trees with 283 to 881 vertices: none of the 71 trees below 400
  // reached the base, and the smallest budget of a tree that reached it was 476.
  const FEWEST_STEPS = 400;
  const MAX_TRIES = 30;
  const SETTLED = 1e-10;
  const FIT = 1e-4;
  const SHUT = 1e-6;
  const ROOF = 0.05;
  // A path that stretches or shortens an edge by more than this is not a result.
  const MAX_STRAIN = 0.08;
  const CENTRE = [0.5, 0, 0.5];

  const wrap = x => x - 2 * Math.PI * Math.round(x / (2 * Math.PI));

  // Signed angle between the normals of (a, b, c) and (b, a, d) about the edge a -> b.
  // grad, if given, receives d(angle)/d(position) for a, b, c, d in that order.
  function foldAngle(X, a, b, c, d, grad) {
    const ax = X[3 * a], ay = X[3 * a + 1], az = X[3 * a + 2];
    const ex = X[3 * b] - ax, ey = X[3 * b + 1] - ay, ez = X[3 * b + 2] - az;
    const cx = X[3 * c] - ax, cy = X[3 * c + 1] - ay, cz = X[3 * c + 2] - az;
    const dx = X[3 * d] - ax, dy = X[3 * d + 1] - ay, dz = X[3 * d + 2] - az;
    const n1x = ey * cz - ez * cy, n1y = ez * cx - ex * cz, n1z = ex * cy - ey * cx;
    const n2x = dy * ez - dz * ey, n2y = dz * ex - dx * ez, n2z = dx * ey - dy * ex;
    const ee = ex * ex + ey * ey + ez * ez, el = Math.sqrt(ee);
    const mx = n1y * n2z - n1z * n2y, my = n1z * n2x - n1x * n2z, mz = n1x * n2y - n1y * n2x;
    const angle = Math.atan2((mx * ex + my * ey + mz * ez) / el, n1x * n2x + n1y * n2y + n1z * n2z);
    if (grad) {
      const k1 = -el / (n1x * n1x + n1y * n1y + n1z * n1z), k2 = -el / (n2x * n2x + n2y * n2y + n2z * n2z);
      const tc = (cx * ex + cy * ey + cz * ez) / ee, td = (dx * ex + dy * ey + dz * ez) / ee;
      const gcx = k1 * n1x, gcy = k1 * n1y, gcz = k1 * n1z, gdx = k2 * n2x, gdy = k2 * n2y, gdz = k2 * n2z;
      grad[0] = (tc - 1) * gcx + (td - 1) * gdx;
      grad[1] = (tc - 1) * gcy + (td - 1) * gdy;
      grad[2] = (tc - 1) * gcz + (td - 1) * gdz;
      grad[3] = -tc * gcx - td * gdx;
      grad[4] = -tc * gcy - td * gdy;
      grad[5] = -tc * gcz - td * gdz;
      grad[6] = gcx; grad[7] = gcy; grad[8] = gcz;
      grad[9] = gdx; grad[10] = gdy; grad[11] = gdz;
    }
    return angle;
  }

  // ── Mesh and springs ─────────────────────────

  function buildSystem(model) {
    const V = model.vertices.length, n = 3 * V;
    const X0 = new Float64Array(n), X1 = new Float64Array(n);
    model.vertices.forEach((p, i) => { X0[3 * i] = p[0]; X0[3 * i + 2] = p[1]; });
    const floor = Math.min(...model.foldedCoords.map(c => c[1]));
    model.foldedCoords.forEach((c, i) => { X1[3 * i] = c[0]; X1[3 * i + 1] = c[1] - floor; X1[3 * i + 2] = c[2]; });

    const tris = [];
    for (const f of model.faces) for (let j = 1; j + 1 < f.length; j++) tris.push(f[0], f[j], f[j + 1]);

    const key = (u, v) => Math.min(u, v) * V + Math.max(u, v);
    const index = new Map(), ends = [], opposite = [];
    for (let t = 0; t < tris.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const u = tris[t + k], v = tris[t + (k + 1) % 3], w = tris[t + (k + 2) % 3];
        if (!index.has(key(u, v))) { index.set(key(u, v), opposite.length); ends.push(u, v); opposite.push([]); }
        opposite[index.get(key(u, v))].push(w);
      }
    }
    const rest = new Float64Array(opposite.length);
    for (let e = 0; e < rest.length; e++) {
      const a = ends[2 * e], b = ends[2 * e + 1];
      rest[e] = Math.hypot(X0[3 * a] - X0[3 * b], X0[3 * a + 2] - X0[3 * b + 2]);
    }

    const crease = new Set(model.edges.map(([a, b]) => key(a, b)));
    const roof = Float64Array.from(X0);
    for (let i = 0; i < V; i++) roof[3 * i + 1] = ROOF * X1[3 * i + 1];
    const hinges = [], target = [];
    opposite.forEach((w, e) => {
      if (w.length !== 2) return;
      const h = [ends[2 * e], ends[2 * e + 1], w[0], w[1]];
      let goal = 0;
      if (crease.has(key(h[0], h[1]))) {
        goal = foldAngle(X1, ...h);
        // A shut crease reads as +pi or -pi by rounding. A slightly raised base tells which way it closes.
        if (Math.abs(Math.abs(goal) - Math.PI) < SHUT) goal = Math.PI * Math.sign(foldAngle(roof, ...h));
      }
      hinges.push(...h);
      target.push(goal);
    });

    let anchor = 0, most = -1;
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
      const area = Math.abs((X0[3 * b] - X0[3 * a]) * (X0[3 * c + 2] - X0[3 * a + 2]) - (X0[3 * b + 2] - X0[3 * a + 2]) * (X0[3 * c] - X0[3 * a]));
      if (area > most) { most = area; anchor = t; }
    }

    return {
      V, n, X0, X1,
      ends: Int32Array.from(ends), rest,
      hinges: Int32Array.from(hinges), target: Float64Array.from(target),
      anchor: [tris[anchor], tris[anchor + 1], tris[anchor + 2]],
      ...envelope(V, tris, hinges)
    };
  }

  // ── Sparse normal matrix ─────────────────────
  //
  // Two vertices couple when they share a triangle or a hinge. Reverse Cuthill-McKee
  // orders the vertices so that every coupling lies near the diagonal, and the
  // Cholesky factor fits in the envelope of each row.

  function envelope(V, tris, hinges) {
    const near = Array.from({ length: V }, () => new Set());
    const link = list => { for (const u of list) for (const v of list) if (u !== v) near[u].add(v); };
    for (let t = 0; t < tris.length; t += 3) link(tris.slice(t, t + 3));
    for (let h = 0; h < hinges.length; h += 4) link(hinges.slice(h, h + 4));
    const adj = near.map(s => Array.from(s).sort((u, v) => near[u].size - near[v].size));

    const order = reverseCuthillMcKee(adj);
    const pos = new Int32Array(V);
    order.forEach((v, p) => { pos[v] = p; });
    const n = 3 * V, first = new Int32Array(n), base = new Int32Array(n);
    let size = 0, work = 0;
    for (let p = 0; p < V; p++) {
      let lo = p;
      for (const w of adj[order[p]]) lo = Math.min(lo, pos[w]);
      for (let k = 0; k < 3; k++) {
        const row = 3 * p + k, width = row - 3 * lo + 1;
        first[row] = 3 * lo;
        base[row] = size - first[row];
        size += width;
        work += width * width / 2;
      }
    }
    return {
      pos, first, base, work,
      A: new Float64Array(size), M: new Float64Array(size),
      g: new Float64Array(n), d: new Float64Array(n), grad: new Float64Array(12), slots: new Int32Array(4)
    };
  }

  function reverseCuthillMcKee(adj) {
    const V = adj.length, order = [], seen = new Uint8Array(V);
    const farthest = from => {
      const reached = new Uint8Array(V), queue = [from];
      reached[from] = 1;
      for (let i = 0; i < queue.length; i++) for (const w of adj[queue[i]]) if (!reached[w]) { reached[w] = 1; queue.push(w); }
      return queue[queue.length - 1];
    };
    while (order.length < V) {
      let start = -1;
      for (let v = 0; v < V; v++) if (!seen[v] && (start < 0 || adj[v].length < adj[start].length)) start = v;
      start = farthest(farthest(start));
      seen[start] = 1;
      for (let i = order.push(start) - 1; i < order.length; i++) {
        for (const w of adj[order[i]]) if (!seen[w]) { seen[w] = 1; order.push(w); }
      }
    }
    return order.reverse();
  }

  // Adds the outer product of one residual's gradient to the lower envelope of A, and r * gradient to g.
  function accumulate(sys, count, r) {
    const { A, g, base, grad, slots } = sys;
    for (let p = 0; p < count; p++) {
      const i0 = slots[p];
      for (let a = 0; a < 3; a++) g[i0 + a] += grad[3 * p + a] * r;
      for (let q = 0; q < count; q++) {
        const j0 = slots[q];
        if (j0 > i0) continue;
        for (let a = 0; a < 3; a++) {
          const row = base[i0 + a], ga = grad[3 * p + a];
          for (let b = 0; b < 3; b++) if (j0 + b <= i0 + a) A[row + j0 + b] += ga * grad[3 * q + b];
        }
      }
    }
  }

  function cholesky(sys) {
    const { M, first, base, n } = sys;
    for (let i = 0; i < n; i++) {
      const fi = first[i], bi = base[i];
      for (let j = fi; j <= i; j++) {
        const bj = base[j];
        let sum = M[bi + j];
        for (let k = Math.max(fi, first[j]); k < j; k++) sum -= M[bi + k] * M[bj + k];
        if (j < i) M[bi + j] = sum / M[bj + j];
        else if (sum > 0) M[bi + i] = Math.sqrt(sum);
        else return false;
      }
    }
    return true;
  }

  function solve(sys) {
    const { M, first, base, n, g, d } = sys;
    for (let i = 0; i < n; i++) {
      let sum = g[i];
      for (let k = first[i]; k < i; k++) sum -= M[base[i] + k] * d[k];
      d[i] = sum / M[base[i] + i];
    }
    for (let i = n - 1; i >= 0; i--) {
      const x = d[i] /= M[base[i] + i];
      for (let k = first[i]; k < i; k++) d[k] -= M[base[i] + k] * x;
    }
  }

  // ── Energy ───────────────────────────────────

  // Sum of squared residuals at sweep fraction s. With build, also puts J^T J in A and J^T r in g.
  function energy(sys, X, s, sk, build) {
    const { ends, rest, hinges, target, pos, grad, slots } = sys;
    if (build) { sys.A.fill(0); sys.g.fill(0); }
    let E = 0;
    for (let e = 0; e < rest.length; e++) {
      const a = ends[2 * e], b = ends[2 * e + 1];
      const dx = X[3 * a] - X[3 * b], dy = X[3 * a + 1] - X[3 * b + 1], dz = X[3 * a + 2] - X[3 * b + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz), r = sk * (len - rest[e]) / rest[e];
      E += r * r;
      if (!build) continue;
      const c = sk / (rest[e] * len);
      grad[0] = dx * c; grad[1] = dy * c; grad[2] = dz * c;
      grad[3] = -grad[0]; grad[4] = -grad[1]; grad[5] = -grad[2];
      slots[0] = 3 * pos[a]; slots[1] = 3 * pos[b];
      accumulate(sys, 2, r);
    }
    for (let h = 0; h < target.length; h++) {
      const a = hinges[4 * h], b = hinges[4 * h + 1], c = hinges[4 * h + 2], d = hinges[4 * h + 3];
      const r = wrap(foldAngle(X, a, b, c, d, build ? grad : null) - s * target[h]);
      E += r * r;
      if (!build) continue;
      slots[0] = 3 * pos[a]; slots[1] = 3 * pos[b]; slots[2] = 3 * pos[c]; slots[3] = 3 * pos[d];
      accumulate(sys, 4, r);
    }
    return E;
  }

  // Builds J^T J and J^T r of the next iteration at its sweep fraction.
  function build(sys, run, setting) {
    run.k++;
    run.s = Math.min(1, run.k / setting.sweep);
    run.E = energy(sys, run.X, run.s, Math.sqrt(setting.kLen), true);
    run.ready = true;
    run.tries = 0;
  }

  // One damped Gauss-Newton step from the built equations. Returns true when it lowers the energy.
  function trial(sys, run, setting) {
    const { n, V, pos, A, M, base, d } = sys;
    run.tries++;
    run.factorizations++;
    M.set(A);
    for (let i = 0; i < n; i++) M[base[i] + i] += run.lambda;
    if (!cholesky(sys)) { run.lambda *= 10; return false; }
    solve(sys);
    let size = 0;
    for (let v = 0; v < V; v++) size = Math.max(size, Math.hypot(d[3 * pos[v]], d[3 * pos[v] + 1], d[3 * pos[v] + 2]));
    const scale = size > CAP ? CAP / size : 1, Y = new Float64Array(n);
    for (let v = 0; v < V; v++) for (let k = 0; k < 3; k++) Y[3 * v + k] = run.X[3 * v + k] - scale * d[3 * pos[v] + k];
    const E = energy(sys, Y, run.s, Math.sqrt(setting.kLen), false);
    if (!(E < run.E)) { run.lambda *= 5; return false; }
    if (scale === 1) run.lambda = Math.max(run.lambda / 3, 1e-9);
    run.X = Y;
    run.E = E;
    run.frames.push(Y);
    run.ready = false;
    return true;
  }

  // ── Job ──────────────────────────────────────

  function start(model) {
    const sys = buildSystem(model), causes = [];
    const job = { phase: 'sweep', attempt: 0, result: null, step };
    let run = begin(sys), spent = 0;
    if (FEWEST_STEPS * sys.work > WORK_LIMIT) stop('mesh too large (' + sys.V + ' vertices)');

    function step(budgetMs) {
      const until = now() + budgetMs;
      while (job.phase === 'sweep' || job.phase === 'settle') {
        advance();
        if (now() >= until) break;
      }
      return job.result !== null;
    }

    function advance() {
      const setting = LADDER[job.attempt];
      if ((spent + run.factorizations + 1) * sys.work > WORK_LIMIT) {
        return stop('mesh too large (' + sys.V + ' vertices; the work limit ran out in setting ' + job.attempt + ')');
      }
      if (!run.ready) build(sys, run, setting);
      if (!trial(sys, run, setting)) {
        if (run.tries === MAX_TRIES) giveUp('no step lowers the energy at iteration ' + run.k);
        return;
      }
      if (run.k === setting.sweep) job.phase = 'settle';
      if (job.phase === 'settle' && run.E < SETTLED) return finish();
      if (run.k === MAX_ITERATIONS) giveUp('not settled after ' + MAX_ITERATIONS + ' iterations');
    }

    function finish() {
      const path = pathFrom(sys, run.frames, job.attempt);
      if (typeof path === 'string') return giveUp(path);
      job.phase = 'done';
      job.result = path;
      run = null;
    }

    function giveUp(cause) {
      causes.push('setting ' + job.attempt + ': ' + cause);
      spent += run.factorizations;
      if (job.attempt + 1 === LADDER.length) return stop('no fold path reaches the base (' + causes.join('; ') + ')');
      job.attempt++;
      job.phase = 'sweep';
      run = begin(sys);
    }

    function stop(reason) {
      job.phase = 'failed';
      job.result = { ok: false, reason };
      run = null;
    }

    return job;
  }

  function begin(sys) {
    const X = Float64Array.from(sys.X0);
    return { X, frames: [X], k: 0, s: 0, E: Infinity, lambda: 1e-3, ready: false, tries: 0, factorizations: 0 };
  }

  function compute(model) {
    const job = start(model);
    while (!job.step(Infinity));
    return job.result;
  }

  const now = () => performance.now();

  // ── Path ─────────────────────────────────────

  // The energy does not see rigid motions, so the last frame matches the base only up to one.
  // Each frame takes its share of that motion, and the last frame becomes the base exactly.
  function pathFrom(sys, frames, attempt) {
    const { V, X1 } = sys, last = frames[frames.length - 1];
    const R = alignment(sys, last), t = [0, 1, 2].map(i => X1[3 * sys.anchor[0] + i] - rotate(R, last, sys.anchor[0])[i]);
    let miss = 0;
    for (let v = 0; v < V; v++) {
      const p = rotate(R, last, v);
      miss = Math.max(miss, Math.hypot(p[0] + t[0] - X1[3 * v], p[1] + t[1] - X1[3 * v + 1], p[2] + t[2] - X1[3 * v + 2]));
    }
    if (!(miss <= FIT)) return 'the end shape is ' + miss.toExponential(1) + ' from the base';

    const { axis, angle } = axisAngle(R), c = CENTRE, Rc = R.map(row => row[0] * c[0] + row[1] * c[1] + row[2] * c[2]);
    const shift = [0, 1, 2].map(i => t[i] + Rc[i] - c[i]), share = arcOf(frames, V);
    for (let k = 1; k < frames.length - 1; k++) {
      const u = share[k], turn = rodrigues(axis, u * angle), F = frames[k], out = new Float64Array(F.length);
      for (let v = 0; v < V; v++) {
        const x = F[3 * v] - c[0], y = F[3 * v + 1] - c[1], z = F[3 * v + 2] - c[2];
        for (let i = 0; i < 3; i++) out[3 * v + i] = turn[i][0] * x + turn[i][1] * y + turn[i][2] * z + c[i] + u * shift[i];
      }
      frames[k] = out;
    }
    frames[frames.length - 1] = Float64Array.from(X1);

    let strain = 0;
    for (let k = 1; k < frames.length; k++) strain = Math.max(strain, worstStrain(sys, frames[k - 1], frames[k]));
    if (strain > MAX_STRAIN) return 'an edge stretches by ' + (100 * strain).toFixed(1) + '%, and the limit is ' + 100 * MAX_STRAIN + '%';
    return makePath(frames, arcOf(frames, V), strain, attempt);
  }

  // Proper rotation that turns the largest flat triangle of A onto the same triangle of the base.
  function alignment(sys, A) {
    const [p, q, r] = sys.anchor, from = basis(A, p, q, r), to = basis(sys.X1, p, q, r);
    return [0, 1, 2].map(i => [0, 1, 2].map(j => to[0][i] * from[0][j] + to[1][i] * from[1][j] + to[2][i] * from[2][j]));
  }

  function basis(X, p, q, r) {
    const at = (v, i) => X[3 * v + i];
    const unit = w => { const l = Math.hypot(w[0], w[1], w[2]); return [w[0] / l, w[1] / l, w[2] / l]; };
    const cross = (u, w) => [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const e1 = unit([0, 1, 2].map(i => at(q, i) - at(p, i)));
    const e3 = unit(cross(e1, [0, 1, 2].map(i => at(r, i) - at(p, i))));
    return [e1, cross(e3, e1), e3];
  }

  const rotate = (R, X, v) => R.map(row => row[0] * X[3 * v] + row[1] * X[3 * v + 1] + row[2] * X[3 * v + 2]);

  function axisAngle(R) {
    const tr = R[0][0] + R[1][1] + R[2][2];
    let q;
    if (tr > 0) {
      const S = 2 * Math.sqrt(tr + 1);
      q = [S / 4, (R[2][1] - R[1][2]) / S, (R[0][2] - R[2][0]) / S, (R[1][0] - R[0][1]) / S];
    } else if (R[0][0] > R[1][1] && R[0][0] > R[2][2]) {
      const S = 2 * Math.sqrt(1 + R[0][0] - R[1][1] - R[2][2]);
      q = [(R[2][1] - R[1][2]) / S, S / 4, (R[0][1] + R[1][0]) / S, (R[0][2] + R[2][0]) / S];
    } else if (R[1][1] > R[2][2]) {
      const S = 2 * Math.sqrt(1 + R[1][1] - R[0][0] - R[2][2]);
      q = [(R[0][2] - R[2][0]) / S, (R[0][1] + R[1][0]) / S, S / 4, (R[1][2] + R[2][1]) / S];
    } else {
      const S = 2 * Math.sqrt(1 + R[2][2] - R[0][0] - R[1][1]);
      q = [(R[1][0] - R[0][1]) / S, (R[0][2] + R[2][0]) / S, (R[1][2] + R[2][1]) / S, S / 4];
    }
    if (q[0] < 0) q = q.map(x => -x);
    const sin = Math.hypot(q[1], q[2], q[3]);
    if (sin === 0) return { axis: [1, 0, 0], angle: 0 };
    return { axis: [q[1] / sin, q[2] / sin, q[3] / sin], angle: 2 * Math.atan2(sin, q[0]) };
  }

  function rodrigues(k, angle) {
    const c = Math.cos(angle), s = Math.sin(angle), C = 1 - c;
    return [
      [c + k[0] * k[0] * C, k[0] * k[1] * C - k[2] * s, k[0] * k[2] * C + k[1] * s],
      [k[1] * k[0] * C + k[2] * s, c + k[1] * k[1] * C, k[1] * k[2] * C - k[0] * s],
      [k[2] * k[0] * C - k[1] * s, k[2] * k[1] * C + k[0] * s, c + k[2] * k[2] * C]
    ];
  }

  // Cumulative RMS vertex move from frame 0, scaled so that the last frame is at 1.
  function arcOf(frames, V) {
    const arc = new Float64Array(frames.length);
    for (let k = 1; k < frames.length; k++) {
      const A = frames[k - 1], B = frames[k];
      let sum = 0;
      for (let i = 0; i < A.length; i++) sum += (B[i] - A[i]) * (B[i] - A[i]);
      arc[k] = arc[k - 1] + Math.sqrt(sum / V);
    }
    const total = arc[arc.length - 1];
    for (let k = 1; k < arc.length; k++) arc[k] /= total;
    return arc;
  }

  // Worst edge strain on the straight move from frame A to frame B, which is what at(t) returns.
  // An edge is longest at one end of the move. It can be shortest between the ends.
  function worstStrain(sys, A, B) {
    const { ends, rest } = sys;
    let worst = 0;
    for (let e = 0; e < rest.length; e++) {
      const a = 3 * ends[2 * e], b = 3 * ends[2 * e + 1];
      const ax = A[a] - A[b], ay = A[a + 1] - A[b + 1], az = A[a + 2] - A[b + 2];
      const dx = B[a] - B[b] - ax, dy = B[a + 1] - B[b + 1] - ay, dz = B[a + 2] - B[b + 2] - az;
      const dd = dx * dx + dy * dy + dz * dz;
      const f = dd > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy + az * dz) / dd)) : 0;
      const longest = Math.max(Math.hypot(ax, ay, az), Math.hypot(ax + dx, ay + dy, az + dz));
      const shortest = Math.hypot(ax + f * dx, ay + f * dy, az + f * dz);
      worst = Math.max(worst, (longest - rest[e]) / rest[e], (rest[e] - shortest) / rest[e]);
    }
    return worst;
  }

  function makePath(frames, arc, strain, attempt) {
    const last = frames.length - 1, n = frames[0].length;
    function at(t, out) {
      const x = Math.min(1, Math.max(0, t)), into = out || new Float64Array(n);
      let lo = 0, hi = last - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (arc[mid] <= x) lo = mid; else hi = mid - 1;
      }
      const span = arc[lo + 1] - arc[lo], f = span > 0 ? (x - arc[lo]) / span : 0, A = frames[lo], B = frames[lo + 1];
      for (let i = 0; i < n; i++) into[i] = (1 - f) * A[i] + f * B[i];
      return into;
    }
    return { ok: true, frames, arc, strain, attempt, at };
  }

  return { start, compute, foldAngle, MAX_STRAIN };
})();

if (typeof module !== 'undefined') module.exports = FoldPath;
