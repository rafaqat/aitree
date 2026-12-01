/**
 * foldio.js — FOLD format import/export (spec 1.2)
 *
 * Implements the FOLD file format by Erik Demaine, Jason Ku, Robert Lang.
 * https://github.com/edemaine/fold
 *
 * Also provides edge crossing subdivision — automatically splits crease
 * lines at intersection points, which is essential for proper topology.
 */
const FoldIO = (() => {

  // ── Edge Crossing Subdivision ─────────────────
  // When users draw crease lines that cross, split them at intersection
  // points. This creates proper vertices at crossings, which is required
  // for Kawasaki/Maekawa validation and correct face computation.

  function segIntersect(a, b) {
    const dx1 = a.x2 - a.x1, dy1 = a.y2 - a.y1;
    const dx2 = b.x2 - b.x1, dy2 = b.y2 - b.y1;
    const denom = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(denom) < 1e-9) return null;
    const t = ((b.x1 - a.x1) * dy2 - (b.y1 - a.y1) * dx2) / denom;
    const u = ((b.x1 - a.x1) * dy1 - (b.y1 - a.y1) * dx1) / denom;
    if (t < 0.005 || t > 0.995 || u < 0.005 || u > 0.995) return null;
    return { x: a.x1 + t * dx1, y: a.y1 + t * dy1, t, u };
  }

  /**
   * Subdivide crossing edges in a crease list.
   * Returns a new array of creases with intersecting lines split at crossing points.
   */
  function subdivideCrossings(creases) {
    if (creases.length < 2) return creases.map(c => ({ ...c, line: { ...c.line } }));

    // Collect all split points for each crease
    const splits = creases.map(() => []);

    for (let i = 0; i < creases.length; i++) {
      for (let j = i + 1; j < creases.length; j++) {
        const pt = segIntersect(creases[i].line, creases[j].line);
        if (pt) {
          splits[i].push(pt.t);
          splits[j].push(pt.u);
        }
      }
    }

    const result = [];
    for (let i = 0; i < creases.length; i++) {
      const c = creases[i];
      const ts = splits[i];
      if (ts.length === 0) {
        result.push({ ...c, line: { ...c.line } });
        continue;
      }

      // Sort split parameters and add endpoints
      ts.push(0, 1);
      ts.sort((a, b) => a - b);

      // Remove near-duplicates
      const unique = [ts[0]];
      for (let k = 1; k < ts.length; k++) {
        if (ts[k] - unique[unique.length - 1] > 0.003) {
          unique.push(ts[k]);
        }
      }

      // Create sub-segments
      for (let k = 0; k < unique.length - 1; k++) {
        const t0 = unique[k], t1 = unique[k + 1];
        if (t1 - t0 < 0.003) continue;
        const dx = c.line.x2 - c.line.x1;
        const dy = c.line.y2 - c.line.y1;
        result.push({
          type: c.type,
          stepId: c.stepId || '',
          line: {
            x1: c.line.x1 + t0 * dx,
            y1: c.line.y1 + t0 * dy,
            x2: c.line.x1 + t1 * dx,
            y2: c.line.y1 + t1 * dy
          }
        });
      }
    }
    return result;
  }

  // ── FOLD Export ────────────────────────────────

  /**
   * Export current crease pattern + fold steps to FOLD format JSON.
   */
  function exportFOLD(steps, name) {
    // Collect unique vertices
    const EPS = 0.001;
    const verts = [];
    const edges = [];

    function findOrAddVertex(x, y) {
      for (let i = 0; i < verts.length; i++) {
        if (Math.abs(verts[i][0] - x) < EPS && Math.abs(verts[i][1] - y) < EPS) return i;
      }
      verts.push([x, y]);
      return verts.length - 1;
    }

    // Add paper boundary
    const c0 = findOrAddVertex(0, 0);
    const c1 = findOrAddVertex(1, 0);
    const c2 = findOrAddVertex(1, 1);
    const c3 = findOrAddVertex(0, 1);
    edges.push({ verts: [c0, c1], assignment: 'B', angle: 0 });
    edges.push({ verts: [c1, c2], assignment: 'B', angle: 0 });
    edges.push({ verts: [c2, c3], assignment: 'B', angle: 0 });
    edges.push({ verts: [c3, c0], assignment: 'B', angle: 0 });

    // Add fold edges
    steps.forEach(s => {
      const v1 = findOrAddVertex(s.line.x1, s.line.y1);
      const v2 = findOrAddVertex(s.line.x2, s.line.y2);
      const assignment = s.type === 'mountain' ? 'M' : s.type === 'valley' ? 'V' : 'F';
      const angle = s.type === 'mountain' ? -180 : s.type === 'valley' ? 180 : 0;
      edges.push({ verts: [v1, v2], assignment, angle: (s.foldAngle || Math.PI) * (180 / Math.PI) * (s.type === 'mountain' ? -1 : 1) });
    });

    const fold = {
      file_spec: 1.2,
      file_creator: 'Origami Designer (aitree)',
      file_author: '',
      file_title: name || 'Untitled',
      file_classes: ['singleModel'],
      frame_title: name || 'Untitled',
      frame_classes: ['creasePattern'],
      frame_attributes: ['2D'],
      frame_unit: 'unit',
      vertices_coords: verts,
      edges_vertices: edges.map(e => e.verts),
      edges_assignment: edges.map(e => e.assignment),
      edges_foldAngle: edges.map(e => e.angle)
    };

    return fold;
  }

  /**
   * Download a FOLD file.
   */
  function downloadFOLD(steps, name) {
    const fold = exportFOLD(steps, name);
    const json = JSON.stringify(fold, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (name || 'origami') + '.fold';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ── FOLD Import ────────────────────────────────

  /**
   * Import a FOLD file and extract crease lines as steps.
   * Returns { steps, name } or null on error.
   */
  function importFOLD(json) {
    let fold;
    try {
      fold = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) {
      return null;
    }

    if (!fold || typeof fold !== 'object') return null;

    const verts = fold.vertices_coords;
    const edgesV = fold.edges_vertices;
    const assignments = fold.edges_assignment || [];
    const angles = fold.edges_foldAngle || [];

    if (!verts || !edgesV) return null;

    const steps = [];
    let stepIdx = 0;
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

    for (let i = 0; i < edgesV.length; i++) {
      const asgn = (assignments[i] || 'U').toUpperCase();
      // Only mountain and valley edges fold. Boundary, flat, unassigned, cut and join edges do not.
      if (asgn !== 'M' && asgn !== 'V') continue;

      const v1 = verts[edgesV[i][0]];
      const v2 = verts[edgesV[i][1]];
      if (!v1 || !v2) continue;

      const type = asgn === 'M' ? 'mountain' : 'valley';

      const foldAngle = angles[i] ? Math.abs(angles[i]) * Math.PI / 180 : Math.PI;

      steps.push({
        id: stepIdx < 26 ? letters[stepIdx] : letters[Math.floor(stepIdx / 26) - 1] + letters[stepIdx % 26],
        label: type.charAt(0).toUpperCase() + type.slice(1) + ' fold',
        type,
        line: { x1: v1[0], y1: v1[1], x2: v2[0], y2: v2[1] },
        angle: Math.abs(angles[i]) || 180,
        foldAngle
      });
      stepIdx++;
    }

    return {
      steps,
      name: fold.frame_title || fold.file_title || 'Imported'
    };
  }

  /**
   * Open a file dialog and import a FOLD file.
   * Returns a promise that resolves with { steps, name } or null.
   */
  function openFOLDFile() {
    return new Promise(resolve => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.fold,.json';
      input.onchange = function () {
        const file = input.files[0];
        if (!file) { resolve(null); return; }
        const reader = new FileReader();
        reader.onload = function () {
          resolve(importFOLD(reader.result));
        };
        reader.onerror = function () { resolve(null); };
        reader.readAsText(file);
      };
      input.click();
    });
  }

  // ── FOLD → Sorted Steps ────────────────────────

  /**
   * Parse a FOLD file and return crease edges sorted into folding order.
   * Sorting heuristic: longer creases (structural) first, shorter (detail) last.
   * Groups into phases for the step list UI.
   *
   * Returns { steps, vertices, edges, faces, foldedCoords, faceOrders, name }
   */
  function parseFOLDComplete(json) {
    let fold;
    try {
      fold = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) { return null; }

    const verts = fold.vertices_coords;
    const edgesV = fold.edges_vertices;
    const assignments = fold.edges_assignment || [];

    if (!verts || !edgesV) return null;

    // Collect M/V edges with geometry
    const creases = [];
    for (let i = 0; i < edgesV.length; i++) {
      const asgn = (assignments[i] || 'U').toUpperCase();
      if (asgn === 'B' || asgn === 'U') continue;

      const v0 = verts[edgesV[i][0]], v1 = verts[edgesV[i][1]];
      const len = Math.hypot(v1[0] - v0[0], v1[1] - v0[1]);
      const mx = (v0[0] + v1[0]) / 2, my = (v0[1] + v1[1]) / 2;
      const distFromCenter = Math.hypot(mx - 0.5, my - 0.5);

      creases.push({
        edgeIdx: i,
        type: asgn === 'M' ? 'mountain' : 'valley',
        line: { x1: v0[0], y1: v0[1], x2: v1[0], y2: v1[1] },
        length: len,
        distFromCenter: distFromCenter,
        foldAngle: Math.PI
      });
    }

    // Sort: longest (structural) creases first, shortest (detail) last
    // Secondary sort: closer to center first (main folds before edge detail)
    creases.sort(function(a, b) {
      var lenDiff = b.length - a.length;
      if (Math.abs(lenDiff) > 0.01) return lenDiff;
      return a.distFromCenter - b.distFromCenter;
    });

    // Assign step IDs
    var letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    var steps = creases.map(function(c, i) {
      var phase;
      if (c.length > 0.4) phase = 'Base fold';
      else if (c.length > 0.25) phase = 'Structural fold';
      else if (c.length > 0.1) phase = 'Shaping fold';
      else phase = 'Detail fold';

      return {
        id: i < 26 ? letters[i] : letters[Math.floor(i / 26) - 1] + letters[i % 26],
        label: phase + ' (' + c.type + ')',
        type: c.type,
        line: c.line,
        angle: 180,
        foldAngle: c.foldAngle
      };
    });

    // Extract folded 3D coords if available
    var foldedCoords = null;
    var faceOrders = null;
    if (fold.file_frames && fold.file_frames[0]) {
      var frame = fold.file_frames[0];
      if (frame.vertices_coords) foldedCoords = frame.vertices_coords;
      if (frame.faceOrders) faceOrders = frame.faceOrders;
    }

    return {
      steps: steps,
      vertices: verts,
      edges: edgesV,
      faces: fold.faces_vertices || [],
      assignments: assignments,
      foldedCoords: foldedCoords,
      faceOrders: faceOrders,
      name: fold.file_title || fold.frame_title || 'Imported'
    };
  }

  /**
   * Fetch a .fold file from a URL and parse it.
   */
  function fetchFOLD(url) {
    return fetch(url)
      .then(function(r) { return r.json(); })
      .then(function(json) { return parseFOLDComplete(json); });
  }

  return {
    subdivideCrossings,
    exportFOLD,
    downloadFOLD,
    importFOLD,
    parseFOLDComplete,
    fetchFOLD,
    openFOLDFile
  };
})();
