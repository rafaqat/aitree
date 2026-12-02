/**
 * app.js — Boot, wiring, global state
 *
 * Uses GPUSolver for physics-based simultaneous folding.
 * Falls back to FoldEngine (virtual UV) if GPU not available.
 */
(function() {
  'use strict';

  let currentMode = 'draw';
  let wfOn = false, clOn = true;
  let useGPU = false;
  let gpuAnimating = false;
  let gpuRAF = null;
  // FOLD face data shown in the 3D view, or null when the grid paper shows the steps.
  let foldModel = null;
  // True while the output on screen came from Compute in Tree mode. Only that output goes stale when the tree changes.
  let treeOutputShown = false;

  // ── Boot ──────────────────────────────────

  window.addEventListener('DOMContentLoaded', function() {
    if (typeof THREE === 'undefined') {
      document.getElementById('empty-msg').textContent = 'Failed to load Three.js.';
      return;
    }

    try { Renderer.init(); } catch(e) { console.error('Renderer init failed:', e); }

    // Try to init GPU solver (optional — fails gracefully)
    try {
      useGPU = GPUSolver.init(Renderer.getRenderer());
    } catch(e) {
      useGPU = false;
      console.warn('GPU solver unavailable:', e.message);
    }

    Designer.init(document.getElementById('draw-canvas'));
    TreeGraph.init(document.getElementById('tree-canvas'));

    wirePresets();
    wireMode();
    wireToolbar();
    wireTreeToolbar();
    wireTransport();
    wireSliders();
    wireViewButtons();
    wireCallbacks();

    setTimeout(function() { loadPreset('crane-fold'); }, 300);
  });

  // ── Presets ───────────────────────────────

  function wirePresets() {
    var sel = document.getElementById('preset-select');
    Presets.getList().forEach(function(p) {
      var opt = document.createElement('option');
      opt.value = p.key;
      opt.textContent = p.name;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', function() {
      if (sel.value) loadPreset(sel.value);
    });
  }

  function loadPreset(key) {
    var data = Presets.load(key);
    if (!data) return;

    document.getElementById('preset-select').value = key;
    StepSequencer.setSteps(data.steps);
    StepSequencer.renderStepList(document.getElementById('step-list'));

    if (data.tree && data.tree.nodes && data.tree.nodes.length) {
      TreeGraph.setTree(data.tree);
    }

    var designerCreases = data.steps.map(function(s) {
      return { line: s.line, type: s.type, stepId: s.id };
    });
    Designer.setCreases(designerCreases);

    if (data.isFOLD && data.foldData) {
      foldModel = data.foldData;
      treeOutputShown = false;
      StepSequencer.setProgress(1);
    } else {
      loadStepsIntoEngine(data.steps);
    }
    Renderer.showEmpty(false);

    runValidation(designerCreases, [], data.tree);
    updateStats(
      data.foldData ? data.foldData.vertices.length : data.tree.nodes.length,
      0, data.steps.length, data.steps.length
    );
  }

  // ── Engine Loading ───────────────────────

  function loadStepsIntoEngine(steps) {
    foldModel = null;
    treeOutputShown = false;
    Renderer.clearFOLD();

    // Build mesh with fold-line-snapped vertices
    var foldLines = steps.map(function(s) { return s.line; });
    Renderer.rebuildMesh(foldLines);

    if (useGPU) {
      loadGPUSolver(steps);
    } else {
      // CPU fallback — update fold at 0
      updateFoldCPU(0);
    }
    updateCreaseLines(steps);
    syncTransportUI(0);
  }

  function loadGPUSolver(steps) {
    var baseMesh = Renderer.getBaseMesh();
    var verts = baseMesh.vertices;
    var subdivisions = baseMesh.subdivisions;

    // Build edges from grid
    var edges = GPUSolver.buildEdgesFromGrid(subdivisions);

    // Build crease info (which edges are fold creases + target angles)
    // For now we just load the mesh topology — the GPU solver
    // enforces distance constraints which keeps the paper rigid
    GPUSolver.loadMesh({
      vertices: verts.map(function(v) { return { x: v.x, y: 0, z: v.z }; }),
      edges: edges,
      creases: steps
    });

    GPUSolver.setCreasePercent(0);
    stopGPUAnimation();
  }

  // ── GPU Animation Loop ──────────────────

  function startGPUAnimation() {
    if (gpuAnimating) return;
    gpuAnimating = true;

    function tick() {
      if (!gpuAnimating) return;

      // Run multiple solver steps per frame for convergence
      for (var i = 0; i < 8; i++) {
        var positions = GPUSolver.step();
        if (positions) {
          Renderer.updatePaper(positions);
        }
      }

      var pct = GPUSolver.getCreasePercent();
      syncTransportUI(pct);

      gpuRAF = requestAnimationFrame(tick);
    }
    gpuRAF = requestAnimationFrame(tick);
  }

  function stopGPUAnimation() {
    gpuAnimating = false;
    if (gpuRAF) {
      cancelAnimationFrame(gpuRAF);
      gpuRAF = null;
    }
  }

  // ── CPU Fallback ────────────────────────

  function updateFoldCPU(globalT) {
    var baseMesh = Renderer.getBaseMesh();
    var steps = StepSequencer.getSteps();
    var folded = FoldEngine.computeFoldState(baseMesh, steps, globalT);
    Renderer.updatePaper(folded);
  }

  // ── Mode Switching ────────────────────────

  function wireMode() {
    document.getElementById('mode-draw').addEventListener('click', function() { setMode('draw'); });
    document.getElementById('mode-tree').addEventListener('click', function() { setMode('tree'); });
  }

  function setMode(mode) {
    currentMode = mode;
    var btnDraw = document.getElementById('mode-draw');
    var btnTree = document.getElementById('mode-tree');

    if (mode === 'draw') {
      btnDraw.classList.add('active');
      btnTree.classList.remove('active');
      document.getElementById('draw-toolbar').style.display = '';
      document.getElementById('tree-toolbar').style.display = 'none';
      document.getElementById('draw-canvas').style.display = '';
      document.getElementById('tree-canvas').style.display = 'none';
      Designer.resize();
    } else {
      btnTree.classList.add('active');
      btnDraw.classList.remove('active');
      document.getElementById('draw-toolbar').style.display = 'none';
      document.getElementById('tree-toolbar').style.display = '';
      document.getElementById('draw-canvas').style.display = 'none';
      document.getElementById('tree-canvas').style.display = '';
      TreeGraph.resize();
    }
  }

  // ── Toolbars ──────────────────────────────

  function wireToolbar() {
    var buttons = document.querySelectorAll('#draw-toolbar .tb[data-tool]');
    Designer.onToolChanged = function(tool) {
      buttons.forEach(function(b) { b.classList.toggle('active', b.dataset.tool === tool); });
    };
    buttons.forEach(function(btn) {
      btn.addEventListener('click', function() { Designer.setTool(btn.dataset.tool); });
    });
  }

  function wireTreeToolbar() {
    var buttons = document.querySelectorAll('#tree-toolbar .tb[data-tmode]');
    buttons.forEach(function(btn) {
      btn.addEventListener('click', function() {
        buttons.forEach(function(b) { if (b.dataset.tmode) b.classList.remove('active'); });
        btn.classList.add('active');
        TreeGraph.setMode(btn.dataset.tmode);
      });
    });

    document.getElementById('btn-clear-tree').addEventListener('click', function() {
      TreeGraph.clear();
    });

    document.getElementById('btn-compute').addEventListener('click', function() {
      computeFromTree();
    });
  }

  // ── Transport ─────────────────────────────

  function wireTransport() {
    document.getElementById('btn-prev').addEventListener('click', function() {
      if (useGPU) {
        var pct = Math.max(0, GPUSolver.getCreasePercent() - 0.1);
        GPUSolver.setCreasePercent(pct);
        startGPUAnimation();
        setTimeout(stopGPUAnimation, 500);
      } else {
        StepSequencer.prev();
      }
    });

    document.getElementById('btn-play').addEventListener('click', function() {
      if (useGPU) {
        if (gpuAnimating) {
          stopGPUAnimation();
        } else {
          // Animate creasePercent from current to 1
          animateGPUFold();
        }
        var btn = document.getElementById('btn-play');
        btn.textContent = gpuAnimating ? 'Pause' : 'Play';
        btn.classList.toggle('on', gpuAnimating);
      } else {
        StepSequencer.togglePlay();
        var btn = document.getElementById('btn-play');
        btn.textContent = StepSequencer.isPlaying() ? 'Pause' : 'Play';
        btn.classList.toggle('on', StepSequencer.isPlaying());
      }
    });

    document.getElementById('btn-next').addEventListener('click', function() {
      if (useGPU) {
        var pct = Math.min(1, GPUSolver.getCreasePercent() + 0.1);
        GPUSolver.setCreasePercent(pct);
        startGPUAnimation();
        setTimeout(stopGPUAnimation, 500);
      } else {
        StepSequencer.next();
      }
    });
  }

  function animateGPUFold() {
    var speed = parseFloat(document.getElementById('speed').value) / 5;
    gpuAnimating = true;

    function tick() {
      if (!gpuAnimating) return;

      var pct = GPUSolver.getCreasePercent();
      pct += 0.002 * speed;

      if (pct >= 1) {
        pct = 1;
        GPUSolver.setCreasePercent(pct);
        // Run final convergence steps
        for (var i = 0; i < 20; i++) {
          var positions = GPUSolver.step();
          if (positions) Renderer.updatePaper(positions);
        }
        stopGPUAnimation();
        syncTransportUI(1);
        var btn = document.getElementById('btn-play');
        btn.textContent = 'Play';
        btn.classList.remove('on');
        return;
      }

      GPUSolver.setCreasePercent(pct);

      for (var j = 0; j < 6; j++) {
        var positions = GPUSolver.step();
        if (positions) Renderer.updatePaper(positions);
      }

      syncTransportUI(pct);
      gpuRAF = requestAnimationFrame(tick);
    }

    gpuRAF = requestAnimationFrame(tick);
  }

  // ── Sliders ───────────────────────────────

  function wireSliders() {
    var timeline = document.getElementById('timeline');
    timeline.addEventListener('input', function() {
      var val = parseFloat(timeline.value) / 1000;
      if (useGPU) {
        GPUSolver.setCreasePercent(val);
        startGPUAnimation();
        setTimeout(stopGPUAnimation, 300);
      } else {
        StepSequencer.setProgress(val);
      }
    });

    var speed = document.getElementById('speed');
    function applySpeed() {
      var val = parseFloat(speed.value);
      StepSequencer.setSpeed(val);
      document.getElementById('spd-val').textContent = (val / 5).toFixed(1) + 'x';
    }
    speed.addEventListener('input', applySpeed);
    applySpeed();
  }

  // ── View Buttons ──────────────────────────

  function wireViewButtons() {
    document.getElementById('btn-wf').addEventListener('click', function() {
      wfOn = !wfOn;
      Renderer.setWireframe(wfOn);
      this.classList.toggle('on', wfOn);
    });

    document.getElementById('btn-cl').addEventListener('click', function() {
      clOn = !clOn;
      Renderer.setCreaseLinesVisible(clOn);
      this.classList.toggle('on', clOn);
    });

    document.getElementById('btn-export').addEventListener('click', exportSVG);

    document.getElementById('btn-export-fold').addEventListener('click', function() {
      var steps = StepSequencer.getSteps();
      if (!steps.length) return;
      FoldIO.downloadFOLD(steps, 'origami');
    });

    document.getElementById('btn-import-fold').addEventListener('click', function() {
      FoldIO.openFOLDFile().then(function(data) {
        if (!data || !data.steps.length) return;
        StepSequencer.setSteps(data.steps);
        StepSequencer.renderStepList(document.getElementById('step-list'));

        var designerCreases = data.steps.map(function(s) {
          return { line: { ...s.line }, type: s.type, stepId: s.id };
        });
        Designer.setCreases(designerCreases);
        loadStepsIntoEngine(data.steps);
        Renderer.showEmpty(false);
        runValidation(designerCreases, [], null);
        updateStats(0, 0, data.steps.length, data.steps.length);
      });
    });
  }

  // ── Callbacks ─────────────────────────────

  function wireCallbacks() {
    StepSequencer.onUpdate = function(globalT, activeIdx) {
      if (foldModel) {
        foldModel.t = globalT;
        Renderer.renderFOLD(foldModel);
      } else if (useGPU) {
        return;
      } else {
        Renderer.setActiveStep(activeIdx);
        updateFoldCPU(globalT);
      }
      syncTransportUI(globalT);
    };

    // Designer changes
    Designer.onChanged = function(creases) {
      var subdivided = FoldIO.subdivideCrossings(creases);
      var steps = subdivided.map(function(c, i) {
        return {
          id: stepIdForIndex(i),
          label: c.type + ' fold',
          type: c.type,
          line: c.line,
          angle: 180,
          foldAngle: Math.PI
        };
      });
      StepSequencer.setSteps(steps);
      StepSequencer.renderStepList(document.getElementById('step-list'));
      loadStepsIntoEngine(steps);
      runValidation(subdivided, [], null);
      updateStats(0, 0, subdivided.length, steps.length);
      Renderer.showEmpty(steps.length === 0);
    };

    // Tree graph changes
    TreeGraph.onChanged = function(tree) {
      dropTreeOutput(tree, Validator.validate([], [], tree).tree);
    };

    // Window resize
    window.addEventListener('resize', function() {
      Renderer.resize();
      if (currentMode === 'draw') Designer.resize();
      else TreeGraph.resize();
    });
  }

  // ── Shared Helpers ───────────────────────

  function updateCreaseLines(steps) {
    var progress = useGPU ? GPUSolver.getCreasePercent() : StepSequencer.getProgress();
    Renderer.updateCreaseLines(steps, FoldEngine.activeStepIndex(steps, progress));
  }

  function computeFromTree() {
    var tree = TreeGraph.getTree();
    if (!tree.nodes.length || !tree.edges.length) return;
    var treeStatus = Validator.validate([], [], tree).tree;
    var result = treeStatus === 'pass' ? TreeMethod.compute(tree) : null;
    if (!result || !result.ok) {
      dropTreeOutput(tree, 'fail');
      return;
    }
    TreeGraph.setCircles(result.leaves);

    var steps = result.creases
      .filter(function(c) { return c.type !== 'flat'; })
      .map(function(c, i) {
        return {
          id: stepIdForIndex(i),
          label: c.type + ' ' + c.kind,
          type: c.type,
          line: c.line,
          angle: 180,
          foldAngle: Math.PI
        };
      });
    StepSequencer.setSteps(steps);
    StepSequencer.renderStepList(document.getElementById('step-list'));
    Designer.setCreases(steps.map(function(s) {
      return { line: s.line, type: s.type, stepId: s.id };
    }));

    // Unfolded edges are not drawn on the 3D model.
    var model = result.model;
    var drawn = model.edges.map(function(_, i) { return i; })
      .filter(function(i) { return model.assignments[i] !== 'F'; });
    foldModel = {
      vertices: model.vertices,
      faces: model.faces,
      edges: drawn.map(function(i) { return model.edges[i]; }),
      assignments: drawn.map(function(i) { return model.assignments[i]; }),
      foldedCoords: model.foldedCoords,
      displayCoords: model.displayCoords
    };
    treeOutputShown = true;
    StepSequencer.setProgress(1);
    Renderer.showEmpty(false);

    runValidation([], result.leaves, tree);
    var flatFold = Validator.validateModel(model);
    setDot('v-kawasaki', flatFold.kawasaki);
    setDot('v-maekawa', flatFold.maekawa);
    updateStats(tree.nodes.length, result.leaves.length, steps.length, steps.length);
  }

  // ── Validation ────────────────────────────

  function runValidation(creases, circles, tree) {
    var result = Validator.validate(creases, circles, tree);
    setDot('v-kawasaki', result.kawasaki);
    setDot('v-maekawa', result.maekawa);
    setDot('v-packing', result.packing);
    setDot('v-tree', result.tree);
    return result;
  }

  function setDot(id, status) {
    var el = document.getElementById(id);
    if (el) el.className = 'vdot ' + status;
  }

  // ── Stats ─────────────────────────────────

  function updateStats(nodes, disks, creases, steps) {
    setText('s-nodes', nodes);
    setText('s-disks', disks);
    setText('s-creases', creases);
    setText('s-steps', steps);
  }

  function setText(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function stepIdForIndex(index) {
    var letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    var id = '';
    var value = index;
    do {
      id = letters[value % 26] + id;
      value = Math.floor(value / 26) - 1;
    } while (value >= 0);
    return id;
  }

  function syncTransportUI(globalT) {
    if (typeof globalT !== 'number') {
      globalT = useGPU ? GPUSolver.getCreasePercent() : StepSequencer.getProgress();
    }

    StepSequencer.updateStepList(globalT);
    StepSequencer.updateOverlay(globalT);

    var timeline = document.getElementById('timeline');
    if (timeline) timeline.value = Math.round(globalT * 1000);

    var pct = document.getElementById('pct');
    if (pct) pct.textContent = Math.round(globalT * 100) + '%';

    if (!useGPU) {
      var btn = document.getElementById('btn-play');
      if (btn) {
        btn.textContent = StepSequencer.isPlaying() ? 'Pause' : 'Play';
        btn.classList.toggle('on', StepSequencer.isPlaying());
      }
    }
  }

  function dropTreeOutput(tree, treeStatus) {
    if (treeOutputShown) {
      runValidation([], [], tree);
      clearComputedTreeOutput(tree);
    } else {
      TreeGraph.setCircles([]);
      setText('s-nodes', tree.nodes.length);
    }
    setDot('v-tree', treeStatus);
  }

  function clearComputedTreeOutput(tree) {
    TreeGraph.setCircles([]);
    StepSequencer.setSteps([]);
    StepSequencer.renderStepList(document.getElementById('step-list'));
    loadStepsIntoEngine([]);
    Renderer.showEmpty(true);
    Designer.setCreases([]);
    updateStats(tree && tree.nodes ? tree.nodes.length : 0, 0, 0, 0);
  }

  // ── SVG Export ────────────────────────────

  function exportSVG() {
    var steps = StepSequencer.getSteps();
    if (!steps.length) return;

    var W = 400, H = 400;
    var parts = [];
    parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '">');
    parts.push('<rect width="' + W + '" height="' + H + '" fill="#faf8f0" stroke="#bbb" stroke-width="0.5"/>');

    steps.forEach(function(s) {
      var col = s.type === 'mountain' ? '#dc143c' : s.type === 'valley' ? '#4169e1' : '#d3d3d3';
      var dash = s.type === 'valley' ? ' stroke-dasharray="4,2"' : '';
      var x1 = (s.line.x1 * (W - 40) + 20).toFixed(1);
      var y1 = (s.line.y1 * (H - 40) + 20).toFixed(1);
      var x2 = (s.line.x2 * (W - 40) + 20).toFixed(1);
      var y2 = (s.line.y2 * (H - 40) + 20).toFixed(1);
      parts.push('<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 +
        '" stroke="' + col + '" stroke-width="1"' + dash + '/>');
    });

    parts.push('</svg>');
    var blob = new Blob([parts.join('\n')], { type: 'image/svg+xml' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'crease_pattern.svg';
    a.click();
    URL.revokeObjectURL(a.href);
  }

})();
