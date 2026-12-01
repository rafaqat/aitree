/**
 * validator.js — Kawasaki, Maekawa, disk packing, tree feasibility
 *
 * Implements flat-foldability theorems from computational origami research.
 * Returns pass/warn/fail status for each check.
 */
const Validator = (() => {
  const EPS = 1e-6;
  const VERTEX_EPS = 1e-3;

  /**
   * Find all interior vertices (points where 3+ crease lines meet).
   * creases: array of {line:{x1,y1,x2,y2}, type:string}
   * Returns array of {x, z, creases: [indices]}
   */
  function findVertices(creases) {
    const vtxMap = new Map(); // "x,z" → {x, z, rays: []}

    function key(x, z) {
      return Math.round(x * 1000) + ',' + Math.round(z * 1000);
    }

    function ensureVertex(x, z) {
      const k = key(x, z);
      if (!vtxMap.has(k)) vtxMap.set(k, { x, z, rays: [] });
      return vtxMap.get(k);
    }

    function samePoint(x1, z1, x2, z2) {
      return Math.abs(x1 - x2) < VERTEX_EPS && Math.abs(z1 - z2) < VERTEX_EPS;
    }

    function pointOnSegmentInterior(x, z, line) {
      if (samePoint(x, z, line.x1, line.y1) || samePoint(x, z, line.x2, line.y2)) return false;
      const cross = (line.x2 - line.x1) * (z - line.y1) - (line.y2 - line.y1) * (x - line.x1);
      if (Math.abs(cross) > VERTEX_EPS) return false;
      const minX = Math.min(line.x1, line.x2) - VERTEX_EPS;
      const maxX = Math.max(line.x1, line.x2) + VERTEX_EPS;
      const minZ = Math.min(line.y1, line.y2) - VERTEX_EPS;
      const maxZ = Math.max(line.y1, line.y2) + VERTEX_EPS;
      return x >= minX && x <= maxX && z >= minZ && z <= maxZ;
    }

    function pushRay(vertex, targetX, targetZ, creaseIndex, type) {
      vertex.rays.push({
        creaseIndex,
        type,
        angle: Math.atan2(targetZ - vertex.z, targetX - vertex.x)
      });
    }

    creases.forEach((c, i) => {
      const pts = [
        { x: c.line.x1, z: c.line.y1 },
        { x: c.line.x2, z: c.line.y2 }
      ];
      for (const p of pts) {
        ensureVertex(p.x, p.z);
      }
    });

    // Also find intersections between crease lines
    for (let i = 0; i < creases.length; i++) {
      for (let j = i + 1; j < creases.length; j++) {
        const pt = lineIntersect(creases[i].line, creases[j].line);
        if (pt) {
          ensureVertex(pt.x, pt.z);
        }
      }
    }

    // Convert candidate points into vertex ray data.
    for (const vertex of vtxMap.values()) {
      creases.forEach((c, i) => {
        if (samePoint(vertex.x, vertex.z, c.line.x1, c.line.y1)) {
          pushRay(vertex, c.line.x2, c.line.y2, i, c.type);
        } else if (samePoint(vertex.x, vertex.z, c.line.x2, c.line.y2)) {
          pushRay(vertex, c.line.x1, c.line.y1, i, c.type);
        } else if (pointOnSegmentInterior(vertex.x, vertex.z, c.line)) {
          pushRay(vertex, c.line.x1, c.line.y1, i, c.type);
          pushRay(vertex, c.line.x2, c.line.y2, i, c.type);
        }
      });
    }

    // Interior vertices have 3+ incident crease rays and lie inside the paper.
    return Array.from(vtxMap.values()).filter(v =>
      v.rays.length >= 3 && v.x > EPS && v.x < 1 - EPS && v.z > EPS && v.z < 1 - EPS
    );
  }

  /** Segment-segment intersection (returns point or null) */
  function lineIntersect(a, b) {
    const dx1 = a.x2 - a.x1, dy1 = a.y2 - a.y1;
    const dx2 = b.x2 - b.x1, dy2 = b.y2 - b.y1;
    const denom = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(denom) < EPS) return null;
    const t = ((b.x1 - a.x1) * dy2 - (b.y1 - a.y1) * dx2) / denom;
    const u = ((b.x1 - a.x1) * dy1 - (b.y1 - a.y1) * dx1) / denom;
    if (t < EPS || t > 1 - EPS || u < EPS || u > 1 - EPS) return null;
    return { x: a.x1 + t * dx1, z: a.y1 + t * dy1 };
  }

  /**
   * Kawasaki-Justin theorem: at each interior vertex,
   * alternating angles sum to 180 degrees.
   */
  function checkKawasaki(creases) {
    if (!creases || creases.length < 2) return 'warn';

    const vertices = findVertices(creases);
    if (vertices.length === 0) return 'warn'; // no interior vertices to check

    for (const vtx of vertices) {
      if (vtx.rays.length % 2 !== 0) return 'fail';

      const angles = vtx.rays.map(ray => ray.angle);
      angles.sort((a, b) => a - b);

      // Compute sector angles
      const sectors = [];
      for (let i = 0; i < angles.length; i++) {
        const next = (i + 1) % angles.length;
        let diff = angles[next] - angles[i];
        if (diff < 0) diff += 2 * Math.PI;
        sectors.push(diff);
      }

      // Alternating sums should equal PI
      let oddSum = 0, evenSum = 0;
      for (let i = 0; i < sectors.length; i++) {
        if (i % 2 === 0) evenSum += sectors[i];
        else oddSum += sectors[i];
      }

      if (Math.abs(oddSum - Math.PI) > 0.01 || Math.abs(evenSum - Math.PI) > 0.01) {
        return 'fail';
      }
    }
    return 'pass';
  }

  /**
   * Maekawa's theorem: at each vertex, |mountains - valleys| = 2
   */
  function checkMaekawa(creases) {
    if (!creases || creases.length < 2) return 'warn';

    const vertices = findVertices(creases);
    if (vertices.length === 0) return 'warn';

    for (const vtx of vertices) {
      let m = 0, v = 0;
      for (const ray of vtx.rays) {
        if (ray.type === 'mountain') m++;
        else if (ray.type === 'valley') v++;
      }
      if (m + v > 0 && Math.abs(m - v) !== 2) return 'fail';
    }
    return 'pass';
  }

  /**
   * Disk packing: no two circles overlap
   */
  function checkDiskPacking(circles) {
    if (!circles || circles.length < 2) return 'warn';
    for (let i = 0; i < circles.length; i++) {
      for (let j = i + 1; j < circles.length; j++) {
        const ci = circles[i], cj = circles[j];
        const d = Math.hypot(ci.x - cj.x, ci.y - cj.y);
        if (d < (ci.r + cj.r) * 0.999) return 'fail';
      }
    }
    return 'pass';
  }

  /**
   * Tree feasibility: connected graph, >= 2 nodes, >= 1 edge
   */
  function checkTreeFeasibility(tree) {
    if (!tree || !tree.nodes || tree.nodes.length < 2) return 'fail';
    if (!tree.edges || tree.edges.length < 1) return 'fail';
    if (tree.edges.length !== tree.nodes.length - 1) return 'fail';

    const nodeIds = new Set(tree.nodes.map(n => n.id));
    for (const edge of tree.edges) {
      if (!Array.isArray(edge) || edge.length !== 2) return 'fail';
      if (edge[0] === edge[1]) return 'fail';
      if (!nodeIds.has(edge[0]) || !nodeIds.has(edge[1])) return 'fail';
    }

    // BFS connectivity check
    const adj = new Map();
    tree.nodes.forEach(n => adj.set(n.id, []));
    tree.edges.forEach(e => {
      if (adj.has(e[0]) && adj.has(e[1])) {
        adj.get(e[0]).push(e[1]);
        adj.get(e[1]).push(e[0]);
      }
    });

    const visited = new Set();
    const queue = [tree.nodes[0].id];
    visited.add(tree.nodes[0].id);
    while (queue.length) {
      const cur = queue.shift();
      for (const nbr of (adj.get(cur) || [])) {
        if (!visited.has(nbr)) { visited.add(nbr); queue.push(nbr); }
      }
    }

    return visited.size === tree.nodes.length ? 'pass' : 'fail';
  }

  /**
   * Run all validations.
   * Returns { kawasaki, maekawa, packing, tree } each 'pass'|'warn'|'fail'
   */
  function validate(creases, circles, tree) {
    return {
      kawasaki: checkKawasaki(creases),
      maekawa: checkMaekawa(creases),
      packing: checkDiskPacking(circles),
      tree: checkTreeFeasibility(tree)
    };
  }

  /**
   * Exact flat-foldability checks on a crease graph.
   * model: { vertices: [[x,y]], edges: [[i,j]], assignments: ['M'|'V'|'F'|'B'] }
   * Checks every vertex that is not on the paper boundary and has a folded crease.
   */
  function validateModel(model) {
    const incident = model.vertices.map(() => []);
    model.edges.forEach((e, i) => {
      incident[e[0]].push({ other: e[1], assignment: model.assignments[i] });
      incident[e[1]].push({ other: e[0], assignment: model.assignments[i] });
    });

    let kawasaki = 'pass', maekawa = 'pass';
    incident.forEach((list, v) => {
      if (list.some(e => e.assignment === 'B')) return;
      const folds = list.filter(e => e.assignment === 'M' || e.assignment === 'V');
      if (!folds.length) return;

      const mountains = folds.filter(e => e.assignment === 'M').length;
      if (Math.abs(2 * mountains - folds.length) !== 2) maekawa = 'fail';

      const [x, y] = model.vertices[v];
      const angles = folds
        .map(e => Math.atan2(model.vertices[e.other][1] - y, model.vertices[e.other][0] - x))
        .sort((a, b) => a - b);
      let even = 0;
      for (let i = 0; i < angles.length; i += 2) {
        const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI;
        even += next - angles[i];
      }
      if (angles.length % 2 !== 0 || Math.abs(even - Math.PI) > EPS) kawasaki = 'fail';
    });
    return { kawasaki, maekawa };
  }

  return { validate, validateModel };
})();

if (typeof module !== 'undefined') module.exports = Validator;
