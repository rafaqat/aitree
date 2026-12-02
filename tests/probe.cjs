// Usage: PLAYWRIGHT_PATH=<path-to-playwright> [SHOTS_DIR=<dir>] node tests/probe.cjs [path-to-aitree-dir]
// SHOTS_DIR saves screenshots of the crane tree: its crease pattern and its folded base.
// Drives the real app in headless Chromium and prints one PASS/FAIL line per expected behavior.
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const appDir = process.argv[2] || path.join(__dirname, '..');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + '  ::  ' + JSON.stringify(detail));
}

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.addInitScript(() => {
    window.addEventListener('DOMContentLoaded', () => {
      if (typeof THREE === 'undefined') return;
      const R = THREE.WebGLRenderer;
      THREE.WebGLRenderer = function (params) {
        const r = new R(params);
        const orig = r.render;
        r.render = function (scene, camera) { window.__scene = scene; window.__camera = camera; return orig.call(r, scene, camera); };
        window.__isWebGL2 = (typeof WebGL2RenderingContext !== 'undefined') && r.getContext() instanceof WebGL2RenderingContext;
        return r;
      };
    });
  });
  await page.goto('file://' + path.join(appDir, 'index.html'));
  await page.waitForFunction(() => typeof THREE !== 'undefined' && typeof StepSequencer !== 'undefined' && window.__scene);
  await page.waitForTimeout(900);

  const sceneState = () => page.evaluate(() => {
    const out = { planeVisible: null, foldMeshes: 0, wireframe: [], planeMaxY: 0, creaseGroupVisible: null, creaseLineCount: 0 };
    window.__scene.traverse(o => {
      if (o.isMesh && o.geometry && o.geometry.type === 'PlaneGeometry') {
        out.planeVisible = o.visible;
        const p = o.geometry.attributes.position; let m = 0;
        for (let i = 0; i < p.count; i++) m = Math.max(m, Math.abs(p.getY(i)));
        out.planeMaxY = +m.toFixed(4);
        out.wireframe.push(!!o.material.wireframe);
      } else if (o.isMesh && o.geometry && o.geometry.type === 'BufferGeometry') {
        out.foldMeshes++;
      } else if (o.isGroup && o.children.length && o.children.every(c => c.isLine && !c.isLineLoop && !c.isLineSegments)) {
        out.creaseGroupVisible = o.visible; out.creaseLineCount = o.children.length;
      }
    });
    return out;
  });
  const ui = () => page.evaluate(() => ({
    timeline: document.getElementById('timeline').value,
    pct: document.getElementById('pct').textContent,
    steps: StepSequencer.getSteps().length,
    progress: StepSequencer.getProgress(),
    creases: document.getElementById('s-creases').textContent,
    kawasaki: document.getElementById('v-kawasaki').className,
    maekawa: document.getElementById('v-maekawa').className,
    emptyMsg: document.getElementById('empty-msg').style.display,
    cam: window.__camera.position.toArray().map(v => +v.toFixed(3)),
    activeTool: (document.querySelector('#draw-toolbar .tb.active') || {}).dataset ? document.querySelector('#draw-toolbar .tb.active').dataset.tool : null
  }));
  const unitToPage = (sel, u, v) => page.evaluate(([sel, u, v]) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    const size = Math.min(r.width, r.height) - 32;
    return { x: r.left + (r.width - size) / 2 + u * size, y: r.top + (r.height - size) / 2 + v * size };
  }, [sel, u, v]);
  const clickUnit = async (u, v) => { const p = await unitToPage('#draw-canvas', u, v); await page.mouse.move(p.x, p.y); await page.mouse.click(p.x, p.y); };
  const setTimeline = v => page.evaluate(v => { const t = document.getElementById('timeline'); t.value = v; t.dispatchEvent(new Event('input')); }, v);
  const selectPreset = k => page.evaluate(k => { const s = document.getElementById('preset-select'); s.value = k; s.dispatchEvent(new Event('change')); }, k);

  // 1. Boot
  check('boot: no console or page errors', errors.length === 0, errors.slice(0, 5));

  // 2. FOLD preset shows the folded model, so the timeline must agree with it
  let s = await sceneState(), u = await ui();
  check('fold preset: timeline agrees with displayed folded model', u.pct === '100%' && u.timeline === '1000', { pct: u.pct, timeline: u.timeline, foldMeshes: s.foldMeshes });

  // 3. Real crane crease pattern is flat-foldable
  check('validator: real crane CP passes Kawasaki', /pass/.test(u.kawasaki), u.kawasaki);
  check('validator: real crane CP passes Maekawa', /pass/.test(u.maekawa), u.maekawa);

  // 4. Crease Lines toggle while a FOLD preset is shown must not add grid crease lines
  await selectPreset('boat'); await page.waitForTimeout(100);
  await selectPreset('crane-fold'); await page.waitForTimeout(100);
  await page.click('#btn-cl'); await page.click('#btn-cl');
  s = await sceneState();
  check('fold preset: crease-lines toggle shows no stale grid crease lines', !(s.creaseGroupVisible && s.creaseLineCount > 0), { creaseGroupVisible: s.creaseGroupVisible, creaseLineCount: s.creaseLineCount });

  // 5. Drawing a crease after a FOLD preset must return to the grid paper
  await page.evaluate(() => Designer.setCreases([]));
  await clickUnit(0.5, 0); await clickUnit(0.5, 1);
  await page.waitForTimeout(100);
  s = await sceneState(); u = await ui();
  check('draw after fold preset: grid paper is visible', s.planeVisible === true && s.foldMeshes === 0, { planeVisible: s.planeVisible, foldMeshes: s.foldMeshes, steps: u.steps });
  await setTimeline(500); await page.waitForTimeout(100);
  s = await sceneState();
  check('draw after fold preset: timeline folds the drawn crease', s.planeMaxY > 0.01 && s.foldMeshes === 0, { planeMaxY: s.planeMaxY, foldMeshes: s.foldMeshes });

  // 6. Wireframe button
  await page.click('#btn-wf'); await page.waitForTimeout(50);
  s = await sceneState();
  check('wireframe button: paper material becomes wireframe', s.wireframe.length > 0 && s.wireframe.every(Boolean), s.wireframe);
  await page.click('#btn-wf');

  // 7. Keyboard: S and D belong to the camera over the 3D view and to the editor over the editor
  const vp = await page.evaluate(() => { const r = document.getElementById('vp').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  const p = await unitToPage('#draw-canvas', 0.5, 0.5);
  const creaseCount = () => page.evaluate(() => Designer.getCreases().length);
  await selectPreset('boat'); await page.waitForTimeout(100);
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await page.mouse.move(vp.x, vp.y);
  let before = await ui(); let n0 = await creaseCount();
  await page.keyboard.press('d'); await page.waitForTimeout(50);
  let after = await ui();
  await page.mouse.move(p.x, p.y); await page.mouse.click(p.x, p.y); await page.waitForTimeout(50);
  let n1c = await creaseCount();
  check('keyboard: D over the 3D view moves the camera and does not arm Delete', JSON.stringify(before.cam) !== JSON.stringify(after.cam) && n1c === n0, { camMoved: JSON.stringify(before.cam) !== JSON.stringify(after.cam), creasesBefore: n0, creasesAfter: n1c });
  await page.keyboard.press('Escape');
  await selectPreset('boat'); await page.waitForTimeout(100);
  await page.mouse.move(p.x, p.y);
  before = await ui(); n0 = await creaseCount();
  await page.keyboard.press('d'); await page.waitForTimeout(50);
  after = await ui();
  await page.mouse.click(p.x, p.y); await page.waitForTimeout(50);
  n1c = await creaseCount();
  check('keyboard: D over the editor arms Delete and does not move the camera', JSON.stringify(before.cam) === JSON.stringify(after.cam) && n1c === n0 - 1, { camMoved: JSON.stringify(before.cam) !== JSON.stringify(after.cam), creasesBefore: n0, creasesAfter: n1c });

  // 8. Keyboard tool change must update the toolbar
  await selectPreset('boat'); await page.waitForTimeout(100);
  await page.mouse.move(p.x, p.y);
  await page.keyboard.press('v'); await page.waitForTimeout(50);
  u = await ui();
  check('keyboard: V over the editor highlights the Valley button', u.activeTool === 'valley', u.activeTool);
  await page.keyboard.press('m');

  // 9. Speed label says 1.0x, so playback must run at the 1.0x rate (5/2200 per frame)
  await selectPreset('boat'); await page.waitForTimeout(100);
  const rate = await page.evaluate(() => new Promise(res => {
    StepSequencer.play(); const p0 = StepSequencer.getProgress(); let n = 0;
    (function f() { if (++n < 40) return requestAnimationFrame(f); StepSequencer.pause(); res((StepSequencer.getProgress() - p0) / 40); })();
  }));
  check('speed: default playback rate matches the 1.0x label', Math.abs(rate - 5 / 2200) < 0.0006, { perFrame: +rate.toFixed(5), expected: +(5 / 2200).toFixed(5) });

  // 10. Designer click outside the paper must not create out-of-range coordinates
  await page.evaluate(() => Designer.setCreases([]));
  await page.keyboard.press('m');
  await clickUnit(-0.04, -0.04); await clickUnit(0.5, 0.5); await page.waitForTimeout(50);
  const coords = await page.evaluate(() => Designer.getCreases().map(c => c.line));
  const inRange = coords.every(l => [l.x1, l.y1, l.x2, l.y2].every(v => v >= 0 && v <= 1));
  check('designer: click just outside the paper stays in [0,1]', coords.length === 1 && inRange, coords);

  // Grid paper after 180 degree folds: a triangle beside a fold line has the normal of its own side
  await selectPreset('fortune'); await setTimeline(1000); await page.waitForTimeout(100);
  const paperShade = await page.evaluate(() => {
    let weakest = 1, corners = 0;
    window.__scene.traverse(o => {
      if (!o.isMesh || o.geometry.type !== 'PlaneGeometry') return;
      const g = o.geometry, p = g.attributes.position, n = g.attributes.normal;
      corners = g.index ? g.index.count : p.count;
      const at = c => (g.index ? g.index.getX(c) : c);
      for (let c = 0; c < corners; c += 3) {
        const [i, j, k] = [at(c), at(c + 1), at(c + 2)];
        const u = [p.getX(j) - p.getX(i), p.getY(j) - p.getY(i), p.getZ(j) - p.getZ(i)];
        const v = [p.getX(k) - p.getX(i), p.getY(k) - p.getY(i), p.getZ(k) - p.getZ(i)];
        const side = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const size = Math.hypot(side[0], side[1], side[2]);
        if (size < 1e-9) continue;
        for (const m of [i, j, k].map((vertex, d) => (g.index ? vertex : c + d))) {
          weakest = Math.min(weakest, (n.getX(m) * side[0] + n.getY(m) * side[1] + n.getZ(m) * side[2]) / size);
        }
      }
    });
    return { weakest: +weakest.toFixed(3), corners };
  });
  check('grid paper: at 100% of the fortune, each normal points to the side of its own triangle', paperShade.corners > 0 && paperShade.weakest > 0.5, paperShade);

  // 11. Tree mode: Compute gives a flat-foldable pattern on the paper and a folded base
  await selectPreset('crane'); await page.waitForTimeout(100);
  await page.click('#mode-tree'); await page.waitForTimeout(50);
  await page.click('#btn-compute'); await page.waitForTimeout(150);
  const tr = await page.evaluate(() => {
    const c = document.getElementById('tree-canvas');
    const lines = StepSequencer.getSteps().map(s => s.line);
    const out = lines.filter(l => [l.x1, l.y1, l.x2, l.y2].some(v => v < -1e-9 || v > 1 + 1e-9));
    return { canvas: [c.width, c.height], steps: lines.length, outOfPaper: out.length, sample: out.slice(0, 2) };
  });
  check('tree compute: all creases lie on the paper', tr.steps > 0 && tr.outOfPaper === 0, tr);
  const dots = () => page.evaluate(() => ['v-kawasaki', 'v-maekawa', 'v-packing', 'v-tree'].map(id => document.getElementById(id).className));
  const foldHeights = () => page.evaluate(() => {
    let lo = Infinity, hi = -Infinity;
    window.__scene.traverse(o => {
      if (!o.isMesh || o.geometry.type !== 'BufferGeometry') return;
      const p = o.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) { lo = Math.min(lo, p.getY(i)); hi = Math.max(hi, p.getY(i)); }
    });
    return [lo, hi];
  });
  let d = await dots();
  check('tree compute: Kawasaki, Maekawa, packing and tree dots are green', d.every(c => /pass/.test(c)), d);
  s = await sceneState(); u = await ui();
  check('tree compute: the folded model is shown at 100%', s.foldMeshes === 2 && s.planeVisible === false && u.pct === '100%', { foldMeshes: s.foldMeshes, planeVisible: s.planeVisible, pct: u.pct });
  await setTimeline(0); await page.waitForTimeout(50);
  const flatY = await foldHeights();
  check('tree compute: timeline at 0% is the flat sheet', Math.max(Math.abs(flatY[0]), Math.abs(flatY[1])) < 1e-6, flatY);
  await setTimeline(1000); await page.waitForTimeout(50);
  const foldedY = await foldHeights();
  check('tree compute: timeline at 100% is a base with height', foldedY[0] > -1e-6 && foldedY[1] > 0.2, foldedY);
  if (process.env.SHOTS_DIR) await page.locator('#vp').screenshot({ path: path.join(process.env.SHOTS_DIR, 'crane-tree-3d.png') });
  await page.click('#mode-draw'); await page.waitForTimeout(50);
  s = await sceneState();
  const shown = await page.evaluate(() => ({ designer: Designer.getCreases().length, steps: StepSequencer.getSteps().length }));
  check('tree compute: Draw mode shows the pattern and keeps the folded model', shown.designer > 0 && shown.designer === shown.steps && s.foldMeshes === 2, { ...shown, foldMeshes: s.foldMeshes });
  if (process.env.SHOTS_DIR) await page.locator('#draw-canvas').screenshot({ path: path.join(process.env.SHOTS_DIR, 'crane-tree-cp.png') });
  const everyTree = await page.evaluate(() => {
    const out = {};
    for (const { key } of Presets.getList()) {
      if (!Presets.load(key).tree.nodes.length) continue;
      const sel = document.getElementById('preset-select');
      sel.value = key; sel.dispatchEvent(new Event('change'));
      document.getElementById('btn-compute').click();
      out[key] = ['v-kawasaki', 'v-maekawa', 'v-packing'].map(id => document.getElementById(id).className.replace('vdot ', '')).join(' ');
    }
    return out;
  });
  check('tree compute: every preset tree gives green Kawasaki, Maekawa and packing dots', Object.keys(everyTree).length === 8 && Object.values(everyTree).every(v => v === 'pass pass pass'), everyTree);
  await page.evaluate(() => {
    TreeGraph.setTree({ nodes: [{ id: 0, x: 50, y: 50, r: 13 }, { id: 1, x: 50, y: 50, r: 13 }, { id: 2, x: 150, y: 90, r: 13 }], edges: [[0, 1], [1, 2]] });
    document.getElementById('btn-compute').click();
  });
  s = await sceneState(); u = await ui(); d = await dots();
  check('tree compute: a tree with a zero-length edge clears the output', u.steps === 0 && s.foldMeshes === 0 && /fail/.test(d[3]), { steps: u.steps, foldMeshes: s.foldMeshes, treeDot: d[3] });

  // 12. FOLD import
  const io = await page.evaluate(() => {
    const flat = FoldIO.importFOLD({ vertices_coords: [[0, 0], [1, 1], [1, 0], [0, 1]], edges_vertices: [[0, 1], [2, 3]], edges_assignment: ['F', 'V'], edges_foldAngle: [0, 180] });
    const many = { vertices_coords: [], edges_vertices: [], edges_assignment: [] };
    for (let i = 0; i < 30; i++) { many.vertices_coords.push([i / 30, 0], [i / 30, 1]); many.edges_vertices.push([2 * i, 2 * i + 1]); many.edges_assignment.push('V'); }
    const ids = FoldIO.importFOLD(many).steps.map(s => s.id);
    let nullResult; try { nullResult = FoldIO.importFOLD('null'); } catch (e) { nullResult = 'threw: ' + e.message; }
    const exp = FoldIO.exportFOLD([{ type: 'valley', line: { x1: 0, y1: 0, x2: 1, y2: 1 }, foldAngle: Math.PI }], 'x');
    return { flatSteps: flat.steps.map(s => [s.type, +s.foldAngle.toFixed(3)]), uniqueIds: new Set(ids).size, total: ids.length, nullResult, fileSpecType: typeof exp.file_spec };
  });
  check('FOLD import: flat (F) crease is not folded 180 degrees', io.flatSteps.length === 1 && io.flatSteps[0][0] === 'valley', io.flatSteps);
  check('FOLD import: step ids are unique past 26 creases', io.uniqueIds === io.total, { unique: io.uniqueIds, total: io.total });
  check('FOLD import: non-object JSON returns null', io.nullResult === null, io.nullResult);
  check('FOLD export: file_spec is a number', io.fileSpecType === 'number', io.fileSpecType);

  // 13. Play then load another preset: Play button must not stay on Pause
  await selectPreset('boat'); await page.waitForTimeout(100);
  await page.click('#btn-play'); await page.waitForTimeout(100);
  await selectPreset('hat'); await page.waitForTimeout(200);
  const playState = await page.evaluate(() => ({ text: document.getElementById('btn-play').textContent, playing: StepSequencer.isPlaying() }));
  check('transport: Play button label matches state after preset change', (playState.text === 'Pause') === playState.playing, playState);

  // 14. Tree drag ends when the mouse is released outside the canvas
  await selectPreset('crane'); await page.waitForTimeout(100);
  await page.click('#mode-tree'); await page.waitForTimeout(50);
  await page.click('#tree-toolbar .tb[data-tmode="move"]');
  const tc = await page.evaluate(() => { const r = document.getElementById('tree-canvas').getBoundingClientRect(); const n = TreeGraph.getTree().nodes[0]; return { x: r.left + n.x, y: r.top + n.y, l: r.left, t: r.top }; });
  await page.mouse.move(tc.x, tc.y); await page.mouse.down();
  await page.mouse.move(tc.x + 20, tc.y + 20); await page.mouse.move(vp.x, vp.y); await page.mouse.up();
  const n1 = await page.evaluate(() => { const n = TreeGraph.getTree().nodes[0]; return [n.x, n.y]; });
  await page.mouse.move(tc.l + 60, tc.t + 300); await page.waitForTimeout(30);
  const n2 = await page.evaluate(() => { const n = TreeGraph.getTree().nodes[0]; return [n.x, n.y]; });
  check('tree: drag stops when mouse is released outside the canvas', n1[0] === n2[0] && n1[1] === n2[1], { afterRelease: n1, afterReentry: n2 });
  await page.click('#mode-draw');

  // 15. Crease Lines button highlight means "shown"
  await selectPreset('boat'); await page.waitForTimeout(100);
  const cl0 = await page.evaluate(() => document.getElementById('btn-cl').classList.contains('on'));
  s = await sceneState();
  await page.click('#btn-cl');
  const cl1 = await page.evaluate(() => document.getElementById('btn-cl').classList.contains('on'));
  const s2 = await sceneState();
  await page.click('#btn-cl');
  check('crease-lines button: highlighted exactly when lines are shown', cl0 === !!s.creaseGroupVisible && cl1 === !!s2.creaseGroupVisible, { shownThenHidden: [s.creaseGroupVisible, s2.creaseGroupVisible], highlighted: [cl0, cl1] });

  // 16. Import a FOLD file while a FOLD preset is shown
  await selectPreset('crane-fold'); await page.waitForTimeout(100);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#btn-import-fold')]);
  await chooser.setFiles(path.join(__dirname, 'fixtures', 'one-valley.fold'));
  await page.waitForTimeout(200);
  s = await sceneState(); u = await ui();
  await setTimeline(500); await page.waitForTimeout(100);
  const s3 = await sceneState();
  check('import after fold preset: imported crease folds on the grid paper', u.steps === 1 && s.planeVisible === true && s.foldMeshes === 0 && s3.planeMaxY > 0.01, { steps: u.steps, planeVisible: s.planeVisible, foldMeshes: s.foldMeshes, planeMaxY: s3.planeMaxY });

  // 17. A tree edit clears only output that came from the tree
  const addTreeNode = async (dx, dy) => {
    await page.click('#mode-tree'); await page.waitForTimeout(50);
    await page.click('#tree-toolbar .tb[data-tmode="add"]');
    const p = await page.evaluate(([dx, dy]) => { const r = document.getElementById('tree-canvas').getBoundingClientRect(); return { x: r.left + dx, y: r.top + dy }; }, [dx, dy]);
    await page.mouse.click(p.x, p.y); await page.waitForTimeout(100);
  };
  await selectPreset('crane-fold'); await page.waitForTimeout(100);
  const presetSteps = (await ui()).steps;
  await addTreeNode(40, 600);
  s = await sceneState(); u = await ui();
  check('tree edit after fold preset: the preset stays', s.foldMeshes === 2 && u.steps === presetSteps && u.emptyMsg !== 'block', { foldMeshes: s.foldMeshes, steps: u.steps, presetSteps, emptyMsg: u.emptyMsg });

  await page.click('#mode-draw'); await page.waitForTimeout(50);
  await page.evaluate(() => Designer.setCreases([]));
  await page.click('#draw-toolbar .tb[data-tool="valley"]');
  await clickUnit(0.25, 0); await clickUnit(0.25, 1); await page.waitForTimeout(100);
  await addTreeNode(60, 620);
  s = await sceneState(); u = await ui();
  const drawnLeft = await page.evaluate(() => Designer.getCreases().length);
  check('tree edit keeps the creases drawn in Draw mode', drawnLeft === 1 && u.steps === 1 && s.planeVisible === true, { designerCreases: drawnLeft, steps: u.steps, planeVisible: s.planeVisible });

  await selectPreset('crane'); await page.waitForTimeout(100);
  await page.click('#mode-tree'); await page.waitForTimeout(50);
  await page.click('#btn-compute'); await page.waitForTimeout(200);
  const computed = await sceneState();
  await addTreeNode(40, 600);
  s = await sceneState(); u = await ui();
  check('tree edit after Compute removes the computed model', computed.foldMeshes === 2 && s.foldMeshes === 0 && u.steps === 0, { foldMeshesBefore: computed.foldMeshes, foldMeshesAfter: s.foldMeshes, steps: u.steps });
  await page.click('#mode-draw');

  // 18. View buttons also apply to a FOLD preset, and survive a re-render
  await selectPreset('crane-fold'); await page.waitForTimeout(100);
  await page.click('#btn-wf'); await page.click('#btn-cl');
  await setTimeline(600); await page.waitForTimeout(100);
  const fv = await page.evaluate(() => {
    const out = { wire: [], edgeLinesVisible: [] };
    window.__scene.traverse(o => {
      if (o.isMesh && o.geometry.type === 'BufferGeometry') out.wire.push(!!o.material.wireframe);
      if (o.isLineSegments && o.type !== 'GridHelper' && o.geometry.attributes.color) out.edgeLinesVisible.push(o.visible);
    });
    return out;
  });
  await page.click('#btn-wf'); await page.click('#btn-cl');
  check('fold preset: Wireframe button applies to the FOLD model', fv.wire.length === 2 && fv.wire.every(Boolean), fv.wire);
  check('fold preset: Crease Lines button hides the FOLD edge lines', fv.edgeLinesVisible.length === 1 && fv.edgeLinesVisible[0] === false, fv.edgeLinesVisible);

  // 19. Tree mode folds on a computed path that keeps the paper size
  const foldMesh = () => page.evaluate(() => {
    let out = null;
    window.__scene.traverse(o => {
      if (!out && o.isMesh && o.geometry.type === 'BufferGeometry') out = { pos: Array.from(o.geometry.attributes.position.array), index: Array.from(o.geometry.index.array) };
    });
    return out;
  });
  const motion = () => page.evaluate(() => document.getElementById('timeline').dataset.motion);
  await selectPreset('crane'); await page.waitForTimeout(100);
  await page.click('#mode-tree'); await page.waitForTimeout(50);
  await page.click('#btn-compute');
  await page.waitForFunction(() => document.getElementById('timeline').dataset.motion !== 'pending', null, { timeout: 20000 });
  const craneMotion = await motion();
  await setTimeline(0); await page.waitForTimeout(50);
  const flatMesh = await foldMesh();
  await setTimeline(500); await page.waitForTimeout(50);
  const midMesh = await foldMesh();
  const edgeLength = (P, a, b) => Math.hypot(P[3 * a] - P[3 * b], P[3 * a + 1] - P[3 * b + 1], P[3 * a + 2] - P[3 * b + 2]);
  let stretch = 0;
  for (let i = 0; i < midMesh.index.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = midMesh.index[i + k], b = midMesh.index[i + (k + 1) % 3];
      stretch = Math.max(stretch, Math.abs(edgeLength(midMesh.pos, a, b) / edgeLength(flatMesh.pos, a, b) - 1));
    }
  }
  check('tree compute: at 50% every triangle edge is within 2% of its flat length', craneMotion === 'spring' && stretch <= 0.02, { motion: craneMotion, stretch: +stretch.toFixed(4) });
  // The timeline redraws the model on each frame. The materials must stay the same objects.
  const materialIds = () => page.evaluate(() => {
    const ids = [];
    window.__scene.traverse(o => { if ((o.isMesh || o.isLineSegments) && o.geometry.type === 'BufferGeometry' && o.type !== 'GridHelper') ids.push(o.material.uuid); });
    return ids.join(' ');
  });
  const idsAt50 = await materialIds();
  await setTimeline(600); await page.waitForTimeout(50);
  const idsAt60 = await materialIds();
  check('tree compute: a new timeline frame keeps the materials of the folded model', idsAt50.length > 0 && idsAt50 === idsAt60, { before: idsAt50.slice(0, 80), after: idsAt60.slice(0, 80) });

  // A path that arrives while the timeline is in the middle must not make the model jump.
  const arrival = await page.evaluate(() => new Promise(resolve => {
    const timeline = document.getElementById('timeline');
    const shape = () => {
      let out = null;
      window.__scene.traverse(o => { if (!out && o.isMesh && o.geometry.type === 'BufferGeometry') out = Array.from(o.geometry.attributes.position.array); });
      return out;
    };
    const apart = (A, B) => { let m = 0; for (let i = 0; i < A.length; i += 3) m = Math.max(m, Math.hypot(A[i] - B[i], A[i + 1] - B[i + 1], A[i + 2] - B[i + 2])); return m; };
    document.getElementById('btn-compute').click();
    timeline.value = 500; timeline.dispatchEvent(new Event('input'));
    const first = shape(), pendingAtStart = timeline.dataset.motion;
    let last = first, largestStep = 0, frames = 0;
    const started = performance.now();
    requestAnimationFrame(function frame() {
      const now = shape();
      largestStep = Math.max(largestStep, apart(now, last));
      last = now; frames++;
      if (performance.now() - started < 1500) requestAnimationFrame(frame);
      else resolve({ pendingAtStart, motion: timeline.dataset.motion, frames, total: +apart(last, first).toFixed(4), largestStep: +largestStep.toFixed(4) });
    });
  }));
  check('tree compute: a path that arrives at 50% moves the model in small steps', arrival.pendingAtStart === 'pending' && arrival.motion === 'spring' && arrival.total > 0.05 && arrival.largestStep < 0.6 * arrival.total, arrival);

  await selectPreset('crane-fold'); await page.waitForTimeout(100);
  const presetMotion = await motion();
  check('fold preset: the timeline says it has no computed fold path', presetMotion === 'linear', presetMotion);
  await page.click('#mode-draw');

  check('end: no console or page errors during the run', errors.length === 0, errors.slice(0, 5));
  const failed = results.filter(r => !r.ok).length;
  console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed, ' + results.length + ' total');
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('PROBE CRASH', e); process.exit(2); });
