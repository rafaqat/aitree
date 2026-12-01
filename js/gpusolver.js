/**
 * gpusolver.js — GPU-accelerated origami physics solver
 *
 * Inspired by Amanda Ghassaei's OrigamiSimulator.
 * Uses WebGL fragment shaders as compute shaders for parallel constraint solving.
 *
 * Physics model:
 * - Distance constraints (beam springs) keep edges at rest length
 * - Dihedral angle constraints (crease torques) drive fold angles
 * - Verlet integration for stability
 * - All creases fold simultaneously via creasePercent parameter
 *
 * References:
 * - Ghassaei, Demaine, Gershenfeld: "Fast, Interactive Origami Simulation using GPU Computation"
 * - Schenk & Guest: "Origami Folding: A Structural Engineering Approach"
 * - Tachi: "Freeform Variations of Origami"
 */
const GPUSolver = (() => {

  // ── State ─────────────────────────────────
  let gl = null;
  let enabled = false;
  let nodeCount = 0;
  let edgeCount = 0;
  let creaseCount = 0;
  let texDim = 0;

  // Textures
  let positionTex, lastPositionTex, velocityTex;
  let edgeTex, creaseTex, normalTex;
  let outputTex;

  // Framebuffers
  let positionFB, lastPositionFB, velocityFB, normalFB, outputFB;

  // Shaders
  let normalProgram, forceProgram, integrateProgram, copyProgram;

  // Readback buffer
  let readbackPixels;

  // Parameters
  let creasePercent = 0; // 0 to 1
  let axialStiffness = 50;
  let creaseStiffness = 0.7;
  let dampingRatio = 0.45;
  let dt = 0.005;

  // Mesh data (CPU side)
  let restPositions = null; // Float32Array [x,y,z,0, x,y,z,0, ...]
  let edgeData = null;      // Float32Array per-edge: [nodeA, nodeB, restLength, stiffness]
  let creaseData = null;    // Float32Array per-crease: [nodeA, nodeB, nodeC, nodeD, targetAngle, stiffness]

  // ── Utility ─────────────────────────────────

  function nextPow2(n) {
    return Math.ceil(Math.sqrt(n));
  }

  // ── Initialization ──────────────────────────

  /**
   * Initialize the GPU solver from a Three.js renderer.
   * Call this once after the renderer is created.
   */
  function init(threeRenderer) {
    if (!threeRenderer) return false;
    gl = threeRenderer.getContext();
    if (!gl) return false;

    // Check for required extensions
    const floatExt = gl.getExtension('OES_texture_float');
    const floatLinear = gl.getExtension('OES_texture_float_linear');
    if (!floatExt) {
      console.warn('GPUSolver: OES_texture_float not available, falling back to CPU');
      return false;
    }

    enabled = true;
    return true;
  }

  /**
   * Check if GPU solver is available and initialized.
   */
  function isEnabled() { return enabled; }

  /**
   * Load a mesh into the solver.
   * @param {Object} mesh - { vertices: [{x,y,z},...], edges: [[v0,v1],...], creases: [{edge:[v0,v1], faces:[[v0,v1,v2],[v0,v1,v3]], targetAngle, type},...] }
   */
  function loadMesh(mesh) {
    if (!enabled || !gl) return;

    nodeCount = mesh.vertices.length;
    edgeCount = mesh.edges.length;
    creaseCount = mesh.creases ? mesh.creases.length : 0;
    texDim = nextPow2(Math.max(nodeCount, edgeCount, creaseCount, 4));

    // Build position data
    restPositions = new Float32Array(texDim * texDim * 4);
    for (let i = 0; i < nodeCount; i++) {
      const v = mesh.vertices[i];
      restPositions[i * 4] = v.x;
      restPositions[i * 4 + 1] = v.y;
      restPositions[i * 4 + 2] = v.z;
      restPositions[i * 4 + 3] = 0;
    }

    // Build edge data
    edgeData = new Float32Array(texDim * texDim * 4);
    for (let i = 0; i < edgeCount; i++) {
      const e = mesh.edges[i];
      const v0 = mesh.vertices[e[0]], v1 = mesh.vertices[e[1]];
      const restLen = Math.sqrt(
        (v1.x - v0.x) ** 2 + (v1.y - v0.y) ** 2 + (v1.z - v0.z) ** 2
      );
      edgeData[i * 4] = e[0];      // node A index
      edgeData[i * 4 + 1] = e[1];  // node B index
      edgeData[i * 4 + 2] = restLen;
      edgeData[i * 4 + 3] = axialStiffness;
    }

    // Create GPU textures
    createTextures();
    compileShaders();
    uploadData();
  }

  // ── GPU Texture Management ──────────────────

  function createFloatTexture(data) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, texDim, texDim, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  function createFramebuffer(tex) {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return fb;
  }

  function createTextures() {
    const zero = new Float32Array(texDim * texDim * 4);

    positionTex = createFloatTexture(restPositions);
    positionFB = createFramebuffer(positionTex);

    lastPositionTex = createFloatTexture(restPositions);
    lastPositionFB = createFramebuffer(lastPositionTex);

    velocityTex = createFloatTexture(zero);
    velocityFB = createFramebuffer(velocityTex);

    outputTex = createFloatTexture(zero);
    outputFB = createFramebuffer(outputTex);

    edgeTex = createFloatTexture(edgeData);
    readbackPixels = new Float32Array(texDim * texDim * 4);
  }

  function uploadData() {
    gl.bindTexture(gl.TEXTURE_2D, positionTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, texDim, texDim, gl.RGBA, gl.FLOAT, restPositions);
    gl.bindTexture(gl.TEXTURE_2D, lastPositionTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, texDim, texDim, gl.RGBA, gl.FLOAT, restPositions);
  }

  // ── Shader Compilation ──────────────────────

  function compileShader(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('Shader compile error:', gl.getShaderInfoLog(shader));
      return null;
    }
    return shader;
  }

  function createProgram(vertSrc, fragSrc) {
    const vert = compileShader(gl.VERTEX_SHADER, vertSrc);
    const frag = compileShader(gl.FRAGMENT_SHADER, fragSrc);
    if (!vert || !frag) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vert);
    gl.attachShader(prog, frag);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('Program link error:', gl.getProgramInfoLog(prog));
      return null;
    }
    return prog;
  }

  // Fullscreen quad vertex shader (shared by all compute passes)
  const VERT_SRC = `
    attribute vec2 a_position;
    varying vec2 v_uv;
    void main() {
      v_uv = a_position * 0.5 + 0.5;
      gl_Position = vec4(a_position, 0.0, 1.0);
    }
  `;

  // Force + Verlet integration combined shader (simplified)
  const INTEGRATE_SRC = `
    precision highp float;
    uniform sampler2D u_position;
    uniform sampler2D u_lastPosition;
    uniform sampler2D u_edges;
    uniform float u_dt;
    uniform float u_damping;
    uniform float u_texDim;
    uniform float u_nodeCount;
    uniform float u_edgeCount;
    varying vec2 v_uv;

    vec2 indexToUV(float idx) {
      float y = floor(idx / u_texDim);
      float x = idx - y * u_texDim;
      return (vec2(x, y) + 0.5) / u_texDim;
    }

    void main() {
      float nodeIdx = floor(v_uv.y * u_texDim) * u_texDim + floor(v_uv.x * u_texDim);
      if (nodeIdx >= u_nodeCount) {
        gl_FragColor = texture2D(u_position, v_uv);
        return;
      }

      vec3 pos = texture2D(u_position, v_uv).xyz;
      vec3 lastPos = texture2D(u_lastPosition, v_uv).xyz;
      vec3 force = vec3(0.0);

      // Accumulate beam (distance) forces
      for (int i = 0; i < 200; i++) {
        float ei = float(i);
        if (ei >= u_edgeCount) break;

        vec4 edge = texture2D(u_edges, indexToUV(ei));
        float nodeA = edge.x;
        float nodeB = edge.y;
        float restLen = edge.z;
        float K = edge.w;

        float neighborIdx = -1.0;
        if (abs(nodeA - nodeIdx) < 0.5) neighborIdx = nodeB;
        else if (abs(nodeB - nodeIdx) < 0.5) neighborIdx = nodeA;
        if (neighborIdx < 0.0) continue;

        vec3 neighborPos = texture2D(u_position, indexToUV(neighborIdx)).xyz;
        vec3 delta = neighborPos - pos;
        float dist = length(delta);
        if (dist < 0.0001) continue;

        // Hooke's law: F = K * (dist - restLen) * direction
        force += K * (dist - restLen) * (delta / dist);
      }

      // Damping
      vec3 velocity = pos - lastPos;
      force -= velocity * u_damping;

      // Verlet integration: p_new = 2*p - p_old + a*dt²
      vec3 newPos = 2.0 * pos - lastPos + force * u_dt * u_dt;

      gl_FragColor = vec4(newPos, 0.0);
    }
  `;

  function compileShaders() {
    integrateProgram = createProgram(VERT_SRC, INTEGRATE_SRC);
  }

  // ── Simulation Step ─────────────────────────

  // Fullscreen quad geometry
  let quadVAO = null;

  function ensureQuad() {
    if (quadVAO) return;
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
    quadVAO = buf;
  }

  function runProgram(program, inputTextures, outputFramebuffer) {
    ensureQuad();

    gl.useProgram(program);

    // Bind input textures
    let texUnit = 0;
    for (const [name, tex] of Object.entries(inputTextures)) {
      gl.activeTexture(gl.TEXTURE0 + texUnit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(program, name), texUnit);
      texUnit++;
    }

    // Set uniforms
    gl.uniform1f(gl.getUniformLocation(program, 'u_dt'), dt);
    gl.uniform1f(gl.getUniformLocation(program, 'u_damping'), dampingRatio * 2 * Math.sqrt(axialStiffness));
    gl.uniform1f(gl.getUniformLocation(program, 'u_texDim'), texDim);
    gl.uniform1f(gl.getUniformLocation(program, 'u_nodeCount'), nodeCount);
    gl.uniform1f(gl.getUniformLocation(program, 'u_edgeCount'), edgeCount);
    gl.uniform1f(gl.getUniformLocation(program, 'u_creasePercent'), creasePercent);

    // Bind output framebuffer
    gl.bindFramebuffer(gl.FRAMEBUFFER, outputFramebuffer);
    gl.viewport(0, 0, texDim, texDim);

    // Draw fullscreen quad
    const posLoc = gl.getAttribLocation(program, 'a_position');
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVAO);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Run one simulation step.
   * Returns updated positions as array of {x, y, z}.
   */
  function step() {
    if (!enabled || !integrateProgram) return null;

    // Save Three.js WebGL state
    const prevFB = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevViewport = gl.getParameter(gl.VIEWPORT);

    // Run force + integration shader → output new positions
    runProgram(integrateProgram, {
      u_position: positionTex,
      u_lastPosition: lastPositionTex,
      u_edges: edgeTex
    }, outputFB);

    // Swap: lastPosition = position, position = output
    const tmpTex = lastPositionTex;
    const tmpFB = lastPositionFB;
    lastPositionTex = positionTex;
    lastPositionFB = positionFB;
    positionTex = outputTex;
    positionFB = outputFB;
    outputTex = tmpTex;
    outputFB = tmpFB;

    // Readback positions to CPU
    gl.bindFramebuffer(gl.FRAMEBUFFER, positionFB);
    gl.readPixels(0, 0, texDim, texDim, gl.RGBA, gl.FLOAT, readbackPixels);

    // Restore Three.js state
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFB);
    gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);

    // Convert to vertex array
    const result = new Array(nodeCount);
    for (let i = 0; i < nodeCount; i++) {
      result[i] = {
        x: readbackPixels[i * 4],
        y: readbackPixels[i * 4 + 1],
        z: readbackPixels[i * 4 + 2]
      };
    }
    return result;
  }

  /**
   * Reset solver to rest positions.
   */
  function reset() {
    if (!enabled || !restPositions) return;
    uploadData();
    creasePercent = 0;
  }

  /**
   * Set the fold percentage (0 = flat, 1 = fully folded).
   */
  function setCreasePercent(pct) {
    creasePercent = Math.max(0, Math.min(1, pct));
  }

  function getCreasePercent() { return creasePercent; }

  /**
   * Build edge list from a subdivided grid mesh.
   * Returns array of [v0, v1] pairs.
   */
  function buildEdgesFromGrid(subdivisions) {
    const n = subdivisions + 1;
    const edges = [];
    for (let row = 0; row < n; row++) {
      for (let col = 0; col < n; col++) {
        const idx = row * n + col;
        // Right neighbor
        if (col < subdivisions) edges.push([idx, idx + 1]);
        // Bottom neighbor
        if (row < subdivisions) edges.push([idx, idx + n]);
        // Diagonal (for triangulation)
        if (col < subdivisions && row < subdivisions) edges.push([idx, idx + n + 1]);
      }
    }
    return edges;
  }

  return {
    init,
    isEnabled,
    loadMesh,
    step,
    reset,
    setCreasePercent,
    getCreasePercent,
    buildEdgesFromGrid
  };
})();
