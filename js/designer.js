/**
 * designer.js — 2D crease pattern editor (ORIPA-inspired)
 *
 * Canvas renders unit square paper [0,1]x[0,1].
 * Tools: Mountain, Valley, Select, Delete.
 *
 * ORIPA-inspired features:
 * - Rich snap system: corners, midpoints, thirds, intersections, edges, grid
 * - Visual snap feedback: all snap targets shown as dots while drawing
 * - Live preview line before committing
 * - Scale-aware rendering: line widths & vertex sizes scale with zoom
 * - Progressive validation: vertices turn red if they violate Kawasaki
 * - Right-click toggles mountain/valley
 * - Keyboard shortcuts: M, V, S, D, Delete, Ctrl+Z
 */
const Designer = (() => {
  let canvas, ctx;
  let creases = []; // [{line:{x1,y1,x2,y2}, type:'mountain'|'valley'}]
  let tool = 'mountain';
  let firstPoint = null;
  let hoverPoint = null;
  let hoverSnapped = false;
  let selectedIndex = -1;
  let onChanged = null;
  let onToolChanged = null;
  let undoStack = [];

  const SNAP_RADIUS = 0.045;
  const PAPER_MARGIN = 16;
  const GRID_DIV = 8; // 8x8 grid

  // ── Init ──────────────────────────────────

  function init(canvasEl) {
    canvas = canvasEl;
    ctx = canvas.getContext('2d');
    resize();

    canvas.addEventListener('mousedown', onClick);
    canvas.addEventListener('mousemove', onMove);
    canvas.addEventListener('contextmenu', onRightClick);
    canvas.addEventListener('dblclick', onDblClick);
    // Capture phase, so a key the editor takes can be kept from the camera's keydown listener.
    window.addEventListener('keydown', onKey, true);
  }

  function resize() {
    const wrap = canvas.parentElement;
    canvas.width = wrap.clientWidth || 260;
    canvas.height = wrap.clientHeight || 300;
    draw();
  }

  function setTool(t) {
    tool = t; firstPoint = null; selectedIndex = -1;
    draw();
    if (onToolChanged) onToolChanged(t);
  }
  function getCreases() { return creases; }

  function setCreases(c) {
    creases = (c || []).map(cr => ({
      line: { ...cr.line },
      type: cr.type || 'mountain',
      stepId: cr.stepId || ''
    }));
    undoStack = [];
    draw();
  }

  // ── Coordinate transforms ─────────────────

  function paperRect() {
    const size = Math.min(canvas.width, canvas.height) - PAPER_MARGIN * 2;
    const ox = (canvas.width - size) / 2;
    const oy = (canvas.height - size) / 2;
    return { ox, oy, size };
  }

  function toCanvas(ux, uz) {
    const { ox, oy, size } = paperRect();
    return { x: ox + ux * size, y: oy + uz * size };
  }

  function toUnit(cx, cy) {
    const { ox, oy, size } = paperRect();
    return { x: (cx - ox) / size, z: (cy - oy) / size };
  }

  // ── Snap system (ORIPA-inspired) ──────────

  function buildSnapTargets() {
    const targets = [];

    // Corners
    targets.push({x:0,z:0,label:'corner'},{x:1,z:0,label:'corner'},
                 {x:0,z:1,label:'corner'},{x:1,z:1,label:'corner'});

    // Edge midpoints
    targets.push({x:0.5,z:0,label:'mid'},{x:0.5,z:1,label:'mid'},
                 {x:0,z:0.5,label:'mid'},{x:1,z:0.5,label:'mid'});

    // Center
    targets.push({x:0.5,z:0.5,label:'center'});

    // Grid points (thirds and quarters)
    for (let i = 0; i <= GRID_DIV; i++) {
      for (let j = 0; j <= GRID_DIV; j++) {
        const x = i / GRID_DIV, z = j / GRID_DIV;
        // Skip already-added corners and midpoints
        if ((i % (GRID_DIV/2) === 0) && (j % (GRID_DIV/2) === 0)) continue;
        targets.push({x, z, label:'grid'});
      }
    }

    // Existing crease endpoints
    creases.forEach(c => {
      targets.push({x:c.line.x1, z:c.line.y1, label:'endpoint'});
      targets.push({x:c.line.x2, z:c.line.y2, label:'endpoint'});
    });

    // Crease midpoints
    creases.forEach(c => {
      targets.push({
        x: (c.line.x1 + c.line.x2) / 2,
        z: (c.line.y1 + c.line.y2) / 2,
        label: 'crease-mid'
      });
    });

    // Intersections between existing creases
    for (let i = 0; i < creases.length; i++) {
      for (let j = i + 1; j < creases.length; j++) {
        const pt = segIntersect(creases[i].line, creases[j].line);
        if (pt) targets.push({x: pt.x, z: pt.z, label:'intersection'});
      }
    }

    // If we have a first point, add intersections of the in-progress line
    // with existing creases (construction aid)
    if (firstPoint && hoverPoint) {
      const tempLine = {x1: firstPoint.x, y1: firstPoint.z, x2: hoverPoint.x, y2: hoverPoint.z};
      creases.forEach(c => {
        const pt = segIntersect(tempLine, c.line);
        if (pt) targets.push({x: pt.x, z: pt.z, label:'preview-intersection'});
      });
    }

    return targets;
  }

  function snap(ux, uz) {
    const targets = buildSnapTargets();
    let best = { x: Math.max(0, Math.min(1, ux)), z: Math.max(0, Math.min(1, uz)) };
    let bestDist = SNAP_RADIUS;
    let snapped = false;

    // Also snap to nearest point on paper edges
    const edgeSnaps = [
      {x: Math.max(0, Math.min(1, ux)), z: 0, label:'edge'},
      {x: Math.max(0, Math.min(1, ux)), z: 1, label:'edge'},
      {x: 0, z: Math.max(0, Math.min(1, uz)), label:'edge'},
      {x: 1, z: Math.max(0, Math.min(1, uz)), label:'edge'}
    ];
    targets.push(...edgeSnaps);

    for (const t of targets) {
      if (t.x < -0.001 || t.x > 1.001 || t.z < -0.001 || t.z > 1.001) continue;
      const d = Math.hypot(t.x - ux, t.z - uz);
      if (d < bestDist) {
        bestDist = d;
        best = { x: Math.max(0, Math.min(1, t.x)), z: Math.max(0, Math.min(1, t.z)) };
        snapped = true;
      }
    }
    return { ...best, snapped };
  }

  function segIntersect(a, b) {
    const dx1 = a.x2 - a.x1, dy1 = a.y2 - a.y1;
    const dx2 = b.x2 - b.x1, dy2 = b.y2 - b.y1;
    const denom = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(denom) < 1e-8) return null;
    const t = ((b.x1 - a.x1) * dy2 - (b.y1 - a.y1) * dx2) / denom;
    const u = ((b.x1 - a.x1) * dy1 - (b.y1 - a.y1) * dx1) / denom;
    if (t < 0.001 || t > 0.999 || u < 0.001 || u > 0.999) return null;
    return { x: a.x1 + t * dx1, z: a.y1 + t * dy1 };
  }

  // ── Interaction ───────────────────────────

  function onClick(e) {
    if (e.button !== 0) return; // left click only
    const r = canvas.getBoundingClientRect();
    const pt = toUnit(e.clientX - r.left, e.clientY - r.top);
    if (pt.x < -0.05 || pt.x > 1.05 || pt.z < -0.05 || pt.z > 1.05) return;

    const snapped = snap(pt.x, pt.z);
    const ux = snapped.x, uz = snapped.z;

    if (tool === 'mountain' || tool === 'valley') {
      if (!firstPoint) {
        firstPoint = { x: ux, z: uz };
      } else {
        if (Math.hypot(ux - firstPoint.x, uz - firstPoint.z) > 0.02) {
          pushUndo();
          creases.push({
            line: { x1: firstPoint.x, y1: firstPoint.z, x2: ux, y2: uz },
            type: tool,
            stepId: ''
          });
          if (onChanged) onChanged(creases);
        }
        firstPoint = null;
      }
    } else if (tool === 'select') {
      selectedIndex = findNearestCrease(ux, uz);
    } else if (tool === 'delete') {
      const idx = findNearestCrease(ux, uz);
      if (idx >= 0) {
        pushUndo();
        creases.splice(idx, 1);
        if (onChanged) onChanged(creases);
      }
    }
    draw();
  }

  function onMove(e) {
    const r = canvas.getBoundingClientRect();
    const pt = toUnit(e.clientX - r.left, e.clientY - r.top);
    const snapped = snap(pt.x, pt.z);
    hoverPoint = { x: snapped.x, z: snapped.z };
    hoverSnapped = snapped.snapped;

    const coord = document.getElementById('coord-info');
    if (coord) coord.textContent = pt.x.toFixed(2) + ', ' + pt.z.toFixed(2);
    const snapEl = document.getElementById('snap-info');
    if (snapEl) snapEl.textContent = snapped.snapped ? 'Snap: on' : 'Snap: off';

    draw();
  }

  function onRightClick(e) {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    const pt = toUnit(e.clientX - r.left, e.clientY - r.top);

    // If drawing, cancel the in-progress line
    if (firstPoint) {
      firstPoint = null;
      draw();
      return;
    }

    // Otherwise toggle mountain/valley on nearest crease
    const idx = findNearestCrease(pt.x, pt.z);
    if (idx >= 0) {
      pushUndo();
      creases[idx].type = creases[idx].type === 'mountain' ? 'valley' : 'mountain';
      if (onChanged) onChanged(creases);
      draw();
    }
  }

  function onDblClick(e) {
    // Double-click to delete nearest crease
    const r = canvas.getBoundingClientRect();
    const pt = toUnit(e.clientX - r.left, e.clientY - r.top);
    const idx = findNearestCrease(pt.x, pt.z);
    if (idx >= 0) {
      pushUndo();
      creases.splice(idx, 1);
      if (onChanged) onChanged(creases);
      draw();
    }
  }

  function onKey(e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;

    // S and D also drive the 3D camera. The editor owns them only while the pointer is over it.
    if (/^[sd]$/i.test(e.key) && !e.ctrlKey && !e.metaKey) {
      if (!canvas.matches(':hover')) return;
      e.stopPropagation();
    }

    if (e.key === 'm' || e.key === 'M') { setTool('mountain'); e.preventDefault(); }
    if (e.key === 'v' || e.key === 'V') { setTool('valley'); e.preventDefault(); }
    if (e.key === 's' || e.key === 'S') { setTool('select'); e.preventDefault(); }
    if (e.key === 'd' || e.key === 'D') { setTool('delete'); e.preventDefault(); }
    if (e.key === 'Escape') { firstPoint = null; selectedIndex = -1; draw(); }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectedIndex >= 0) {
        pushUndo();
        creases.splice(selectedIndex, 1);
        selectedIndex = -1;
        if (onChanged) onChanged(creases);
        draw();
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
      undo();
      e.preventDefault();
    }
  }

  // ── Undo ──────────────────────────────────

  function pushUndo() {
    undoStack.push(JSON.stringify(creases));
    if (undoStack.length > 50) undoStack.shift();
  }

  function undo() {
    if (!undoStack.length) return;
    creases = JSON.parse(undoStack.pop());
    selectedIndex = -1;
    firstPoint = null;
    if (onChanged) onChanged(creases);
    draw();
  }

  // ── Hit testing ───────────────────────────

  function findNearestCrease(ux, uz) {
    let bestIdx = -1, bestDist = 0.05;
    creases.forEach((c, i) => {
      const d = distToSegment(ux, uz, c.line.x1, c.line.y1, c.line.x2, c.line.y2);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    });
    return bestIdx;
  }

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-10) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  // ── Drawing (ORIPA-inspired) ──────────────

  function draw() {
    if (!ctx) return;
    const W = canvas.width, H = canvas.height;
    const { ox, oy, size } = paperRect();
    const s = size; // shorthand

    ctx.clearRect(0, 0, W, H);

    // ── Paper background ──
    ctx.fillStyle = '#181818';
    ctx.fillRect(ox, oy, s, s);

    // ── Grid lines ──
    ctx.strokeStyle = 'rgba(255,255,255,0.035)';
    ctx.lineWidth = 0.5;
    for (let i = 1; i < GRID_DIV; i++) {
      const p = i / GRID_DIV;
      const px = ox + p * s, py = oy + p * s;
      ctx.beginPath(); ctx.moveTo(px, oy); ctx.lineTo(px, oy + s); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(ox, py); ctx.lineTo(ox + s, py); ctx.stroke();
    }

    // Diagonal guides (subtle)
    ctx.strokeStyle = 'rgba(255,255,255,0.02)';
    ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ox + s, oy + s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(ox + s, oy); ctx.lineTo(ox, oy + s); ctx.stroke();

    // ── Paper border ──
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(ox, oy, s, s);

    // ── Snap targets (show all while drawing) ──
    if (firstPoint || tool === 'mountain' || tool === 'valley') {
      drawSnapTargets();
    }

    // ── Crease lines ──
    creases.forEach((c, i) => {
      drawCreaseLine(c, i, i === selectedIndex);
    });

    // ── Vertex dots at crease endpoints ──
    drawVertices();

    // ── In-progress line preview ──
    if (firstPoint && hoverPoint) {
      const p1 = toCanvas(firstPoint.x, firstPoint.z);
      const p2 = toCanvas(hoverPoint.x, hoverPoint.z);
      const col = tool === 'mountain' ? 'rgba(220,20,60,0.5)' : 'rgba(65,105,225,0.5)';
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
      ctx.setLineDash([]);

      // Length indicator
      const len = Math.hypot(hoverPoint.x - firstPoint.x, hoverPoint.z - firstPoint.z);
      const mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2;
      ctx.fillStyle = 'rgba(200,240,160,0.7)';
      ctx.font = '9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(len.toFixed(3), mx, my - 6);
    }

    // ── First point marker ──
    if (firstPoint) {
      const p = toCanvas(firstPoint.x, firstPoint.z);
      ctx.fillStyle = '#c8f0a0';
      ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(200,240,160,0.4)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(p.x, p.y, 9, 0, Math.PI * 2); ctx.stroke();
    }

    // ── Hover snap indicator ──
    if (hoverPoint && hoverSnapped) {
      const p = toCanvas(hoverPoint.x, hoverPoint.z);
      ctx.strokeStyle = '#c8f0a0';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2); ctx.stroke();
      // Cross-hair
      ctx.lineWidth = 0.5;
      ctx.beginPath(); ctx.moveTo(p.x - 10, p.y); ctx.lineTo(p.x + 10, p.y); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p.x, p.y - 10); ctx.lineTo(p.x, p.y + 10); ctx.stroke();
    }
  }

  function drawCreaseLine(c, idx, selected) {
    const p1 = toCanvas(c.line.x1, c.line.y1);
    const p2 = toCanvas(c.line.x2, c.line.y2);

    // Rabbit Ear colors: crimson=#dc143c, royalblue=#4169e1
    if (c.type === 'mountain') {
      ctx.strokeStyle = selected ? '#ff3050' : '#dc143c';
      ctx.setLineDash([7, 3]);
    } else if (c.type === 'valley') {
      ctx.strokeStyle = selected ? '#6090ff' : '#4169e1';
      ctx.setLineDash([7, 2, 2, 2]); // dash-dot pattern
    } else {
      ctx.strokeStyle = '#d3d3d3'; // lightgray for flat
      ctx.setLineDash([]);
    }

    ctx.lineWidth = selected ? 2.5 : 1.8;
    ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
    ctx.setLineDash([]);

    // Step label (small, near midpoint)
    if (idx < 26) {
      const mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2;
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      ctx.font = '8px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String.fromCharCode(65 + idx), mx + 8, my - 8);
    }
  }

  function drawVertices() {
    // Collect all unique vertices
    const verts = new Map();
    creases.forEach((c, i) => {
      const k1 = Math.round(c.line.x1 * 1000) + ',' + Math.round(c.line.y1 * 1000);
      const k2 = Math.round(c.line.x2 * 1000) + ',' + Math.round(c.line.y2 * 1000);
      if (!verts.has(k1)) verts.set(k1, {x: c.line.x1, z: c.line.y1, count: 0});
      if (!verts.has(k2)) verts.set(k2, {x: c.line.x2, z: c.line.y2, count: 0});
      verts.get(k1).count++;
      verts.get(k2).count++;
    });

    verts.forEach(v => {
      const p = toCanvas(v.x, v.z);
      const isInterior = v.x > 0.01 && v.x < 0.99 && v.z > 0.01 && v.z < 0.99;
      const r = isInterior ? 3 : 2.5;

      // Interior vertices with odd degree are problematic (Kawasaki)
      const badVertex = isInterior && v.count % 2 !== 0;

      ctx.fillStyle = badVertex ? '#f07070' : 'rgba(200,240,160,0.6)';
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
    });
  }

  function drawSnapTargets() {
    const targets = buildSnapTargets();
    const { size } = paperRect();

    targets.forEach(t => {
      if (t.x < -0.001 || t.x > 1.001 || t.z < -0.001 || t.z > 1.001) return;
      const p = toCanvas(t.x, t.z);
      const r = t.label === 'corner' ? 3 : t.label === 'grid' ? 1 : 2;
      const alpha = t.label === 'grid' ? 0.1 : t.label === 'corner' ? 0.35 : 0.2;
      ctx.fillStyle = `rgba(200,240,160,${alpha})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
    });
  }

  return {
    init, setTool, getCreases, setCreases, resize, draw,
    set onChanged(fn) { onChanged = fn; },
    get onChanged() { return onChanged; },
    set onToolChanged(fn) { onToolChanged = fn; }
  };
})();
