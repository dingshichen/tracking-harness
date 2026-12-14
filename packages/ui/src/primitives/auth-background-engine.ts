/**
 * Tracking Harness 登录页交互式动态背景引擎（纯几何与光流动画，无文字内容）。
 *
 * 视觉隐喻：
 * - 精密微距追踪点阵（Tracking Grid）：呼应白盒遥测与上下文可观测性，鼠标靠近产生柔性透镜形变与陶土橙激活；
 * - 同心追踪仪轨道（Harness Gimbal）：居中环绕登录卡片的克制精密轨道与微刻度，随鼠标方位平滑偏转追踪；
 * - 多智能体编排拓扑（Agent Constellation）：路由核心节点（Hub）、工具/技能能力节点与执行 Worker 卫星在流场中漂移与动态连线；
 * - 实时信号脉冲与轨迹丝带（Live Trajectories）：模拟智能体推理、工具调度与事件流的彗星光流；
 * - 实时鼠标交互与点击共振（Mid-flight Steering）：指针形成引力轨道与追踪尾迹，点击发射弹性共振波与信号扩散。
 *
 * 所有色彩均从文档根节点的 CSS 语义变量实时解析，严格同步浅色暖纸与深色炭灰主题。
 *
 * @author ding.shichen
 */

export type RgbTuple = readonly [number, number, number];

export interface AuthBackgroundPalette {
  isDark: boolean;
  canvas: RgbTuple;
  accent: RgbTuple;
  accentHover: RgbTuple;
  prompt: RgbTuple;
  tools: RgbTuple;
  skills: RgbTuple;
  messages: RgbTuple;
  ink: RgbTuple;
  secondary: RgbTuple;
  muted: RgbTuple;
  track: RgbTuple;
}

export type NodeKind = "hub" | "capability" | "worker";
export type CapabilityTone = "skills" | "tools" | "messages" | "prompt";

export interface LatticePoint {
  homeX: number;
  homeY: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  glow: number;
  phase: number;
}

export interface AgentNode {
  id: number;
  kind: NodeKind;
  tone: CapabilityTone;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  phase: number;
  speed: number;
  orbitBias: number;
  energy: number;
  depth: number;
}

export interface SignalPacket {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  ctrlX: number;
  ctrlY: number;
  progress: number;
  speed: number;
  tone: "accent" | "prompt" | "skills" | "tools" | "messages";
  size: number;
  targetNodeId: number | null;
}

export interface TrajectoryRibbon {
  baseYRatio: number;
  ampRatio: number;
  freq: number;
  phase: number;
  speed: number;
  tone: "accent" | "skills" | "tools" | "messages";
  pulsePos: number;
  pulseSpeed: number;
}

export interface OrbitalTracker {
  ringIndex: number;
  angle: number;
  angularSpeed: number;
  tone: "accent" | "skills" | "tools" | "messages";
  size: number;
}

export interface ResonanceWave {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  alpha: number;
  speed: number;
}

export interface PointerTrailPoint {
  x: number;
  y: number;
  age: number;
}

export interface PointerTrackerState {
  active: boolean;
  targetX: number;
  targetY: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  speed: number;
  presence: number;
  trail: PointerTrailPoint[];
  tetherEmitCooldown: number;
}

export interface AuthBackgroundState {
  width: number;
  height: number;
  time: number;
  seed: number;
  lattice: LatticePoint[];
  nodes: AgentNode[];
  packets: SignalPacket[];
  ribbons: TrajectoryRibbon[];
  orbitals: OrbitalTracker[];
  waves: ResonanceWave[];
  pointer: PointerTrackerState;
  parallaxX: number;
  parallaxY: number;
  gimbalAngleOffset: number;
  packetSpawnTimer: number;
}

const LIGHT_FALLBACK_PALETTE: AuthBackgroundPalette = {
  isDark: false,
  canvas: [250, 249, 245],
  accent: [201, 100, 66],
  accentHover: [184, 86, 53],
  prompt: [224, 122, 47],
  tools: [196, 146, 26],
  skills: [26, 163, 122],
  messages: [59, 120, 231],
  ink: [31, 30, 29],
  secondary: [104, 99, 92],
  muted: [152, 146, 136],
  track: [216, 212, 203]
};

const DARK_FALLBACK_PALETTE: AuthBackgroundPalette = {
  isDark: true,
  canvas: [28, 27, 25],
  accent: [217, 119, 87],
  accentHover: [228, 132, 100],
  prompt: [232, 136, 60],
  tools: [214, 164, 58],
  skills: [60, 184, 154],
  messages: [76, 141, 255],
  ink: [236, 234, 228],
  secondary: [168, 163, 153],
  muted: [120, 115, 106],
  track: [62, 62, 66]
};

const CAPABILITY_TONES: readonly CapabilityTone[] = [
  "skills",
  "tools",
  "messages",
  "prompt"
];

const TAU = Math.PI * 2;
const MAX_PACKETS = 34;
const MAX_WAVES = 4;
const MAX_TRAIL_POINTS = 26;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function rgba(rgb: RgbTuple, alpha: number): string {
  const a = clamp(alpha, 0, 1);
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(4)})`;
}

function mixRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const k = clamp(t, 0, 1);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k)
  ];
}

/**
 * 确定性伪随机数生成器（Mulberry32），确保首帧布局均衡且测试可复现。
 * @author ding.shichen
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 将 CSS 十六进制或 rgb()/rgba() 颜色值解析为 RGB 三元组。
 * @author ding.shichen
 */
export function parseCssColorToRgb(
  raw: string | null | undefined,
  fallback: RgbTuple
): RgbTuple {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [r, g, b];
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [r, g, b];
      }
    }
    return fallback;
  }

  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([0-9.]+)(?:\s*,\s*|\s+)([0-9.]+)(?:\s*,\s*|\s+)([0-9.]+)/i
  );
  if (rgbMatch) {
    const r = clamp(Math.round(Number(rgbMatch[1])), 0, 255);
    const g = clamp(Math.round(Number(rgbMatch[2])), 0, 255);
    const b = clamp(Math.round(Number(rgbMatch[3])), 0, 255);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return [r, g, b];
    }
  }

  return fallback;
}

/**
 * 从目标根节点（默认 document.documentElement）读取当前主题语义变量，生成 Canvas 调色板。
 * @author ding.shichen
 */
export function resolveAuthBackgroundPalette(
  rootElement?: Element | null
): AuthBackgroundPalette {
  const el =
    rootElement ?? (typeof document !== "undefined" ? document.documentElement : null);
  const isDark = el ? el.classList.contains("dark") : false;
  const fallback = isDark ? DARK_FALLBACK_PALETTE : LIGHT_FALLBACK_PALETTE;

  if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return fallback;
  }

  try {
    const style = window.getComputedStyle(el);
    const read = (cssVar: string, fb: RgbTuple) =>
      parseCssColorToRgb(style.getPropertyValue(cssVar), fb);

    return {
      isDark,
      canvas: read("--bg-canvas", fallback.canvas),
      accent: read("--accent", fallback.accent),
      accentHover: read("--accent-hover", fallback.accentHover),
      prompt: read("--ctx-prompt", fallback.prompt),
      tools: read("--ctx-tools", fallback.tools),
      skills: read("--ctx-skills", fallback.skills),
      messages: read("--ctx-messages", fallback.messages),
      ink: read("--text-primary", fallback.ink),
      secondary: read("--text-secondary", fallback.secondary),
      muted: read("--text-muted", fallback.muted),
      track: read("--ctx-track", fallback.track)
    };
  } catch {
    return fallback;
  }
}

function toneToRgb(
  palette: AuthBackgroundPalette,
  tone: "accent" | CapabilityTone
): RgbTuple {
  switch (tone) {
    case "accent":
      return palette.accent;
    case "prompt":
      return palette.prompt;
    case "tools":
      return palette.tools;
    case "skills":
      return palette.skills;
    case "messages":
      return palette.messages;
  }
}

function buildLattice(width: number, height: number): LatticePoint[] {
  const spacing = width < 640 ? 48 : 44;
  const cols = Math.ceil(width / spacing) + 1;
  const rows = Math.ceil(height / spacing) + 1;
  const offsetX = (width - (cols - 1) * spacing) * 0.5;
  const offsetY = (height - (rows - 1) * spacing) * 0.5;
  const points: LatticePoint[] = [];

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const homeX = offsetX + col * spacing;
      const homeY = offsetY + row * spacing;
      points.push({
        homeX,
        homeY,
        x: homeX,
        y: homeY,
        vx: 0,
        vy: 0,
        glow: 0,
        phase: col * 0.35 + row * 0.27
      });
    }
  }
  return points;
}

function buildNodes(width: number, height: number, seed: number): AgentNode[] {
  const rng = createRng(seed);
  const area = Math.max(width * height, 320 * 320);
  const targetCount = clamp(Math.round(area / 23500), 26, 60);
  const hubCount = Math.max(6, Math.round(targetCount * 0.2));
  const capabilityCount = Math.round(targetCount * 0.35);

  const cx = width * 0.5;
  const cy = height * 0.5;
  const minDim = Math.min(width, height);
  const centerClearRadius = minDim * 0.23;

  const nodes: AgentNode[] = [];
  const margin = 36;

  // 使用分层抖动网格 + 中心柔和留白，避免节点扎堆并让登录卡片周围层次舒展
  const aspect = width / Math.max(height, 1);
  const gridCols = Math.max(4, Math.round(Math.sqrt(targetCount * aspect)));
  const gridRows = Math.max(4, Math.ceil(targetCount / gridCols));
  const cellW = (width - margin * 2) / gridCols;
  const cellH = (height - margin * 2) / gridRows;

  const candidateCells: Array<{ c: number; r: number }> = [];
  for (let r = 0; r < gridRows; r++) {
    for (let c = 0; c < gridCols; c++) {
      candidateCells.push({ c, r });
    }
  }
  // Fisher-Yates shuffle
  for (let i = candidateCells.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = candidateCells[i]!;
    candidateCells[i] = candidateCells[j]!;
    candidateCells[j] = tmp;
  }

  for (let i = 0; i < targetCount; i++) {
    const cell = candidateCells[i % candidateCells.length]!;
    let x = margin + (cell.c + 0.16 + rng() * 0.68) * cellW;
    let y = margin + (cell.r + 0.16 + rng() * 0.68) * cellH;

    // 柔和推离最中心的登录卡片核心区，使星座自然环抱表单卡片
    const dx = x - cx;
    const dy = y - cy;
    const dist = Math.hypot(dx, dy);
    if (dist < centerClearRadius && dist > 1) {
      const pushFactor = lerp(centerClearRadius * 1.06, dist, 0.22) / dist;
      x = clamp(cx + dx * pushFactor, margin, width - margin);
      y = clamp(cy + dy * pushFactor, margin, height - margin);
    }

    const kind: NodeKind =
      i < hubCount ? "hub" : i < hubCount + capabilityCount ? "capability" : "worker";
    const tone = CAPABILITY_TONES[i % CAPABILITY_TONES.length]!;
    const angle = rng() * TAU;
    const speed =
      kind === "hub" ? 7 + rng() * 6 : kind === "capability" ? 10 + rng() * 9 : 13 + rng() * 12;

    nodes.push({
      id: i,
      kind,
      tone,
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      radius:
        kind === "hub"
          ? 4.4 + rng() * 1.4
          : kind === "capability"
            ? 3.1 + rng() * 1.0
            : 2.0 + rng() * 0.8,
      phase: rng() * TAU,
      speed,
      orbitBias: rng() > 0.5 ? 1 : -1,
      energy: kind === "hub" ? 0.35 : rng() * 0.18,
      depth: kind === "hub" ? 1.0 : kind === "capability" ? 0.72 : 0.45
    });
  }

  return nodes;
}

function buildRibbons(): TrajectoryRibbon[] {
  return [
    {
      baseYRatio: 0.24,
      ampRatio: 0.095,
      freq: 1.45,
      phase: 0.3,
      speed: 0.22,
      tone: "accent",
      pulsePos: 0.18,
      pulseSpeed: 0.11
    },
    {
      baseYRatio: 0.52,
      ampRatio: 0.115,
      freq: 1.15,
      phase: 2.1,
      speed: -0.17,
      tone: "skills",
      pulsePos: 0.62,
      pulseSpeed: 0.085
    },
    {
      baseYRatio: 0.77,
      ampRatio: 0.085,
      freq: 1.65,
      phase: 4.0,
      speed: 0.19,
      tone: "tools",
      pulsePos: 0.4,
      pulseSpeed: 0.095
    },
    {
      baseYRatio: 0.38,
      ampRatio: 0.13,
      freq: 0.95,
      phase: 5.1,
      speed: -0.13,
      tone: "messages",
      pulsePos: 0.84,
      pulseSpeed: 0.075
    }
  ];
}

function buildOrbitals(): OrbitalTracker[] {
  return [
    { ringIndex: 0, angle: 0.4, angularSpeed: 0.26, tone: "accent", size: 3.0 },
    { ringIndex: 0, angle: 3.55, angularSpeed: 0.26, tone: "tools", size: 2.3 },
    { ringIndex: 1, angle: 1.5, angularSpeed: -0.18, tone: "skills", size: 2.7 },
    { ringIndex: 1, angle: 4.6, angularSpeed: -0.18, tone: "accent", size: 2.4 },
    { ringIndex: 2, angle: 2.6, angularSpeed: 0.12, tone: "messages", size: 2.5 },
    { ringIndex: 2, angle: 5.75, angularSpeed: 0.12, tone: "accent", size: 2.8 }
  ];
}

/**
 * 创建初始动态背景仿真状态。
 * @author ding.shichen
 */
export function createAuthBackgroundState(
  width: number,
  height: number,
  seed = 20261214
): AuthBackgroundState {
  const safeW = Math.max(width, 320);
  const safeH = Math.max(height, 240);

  const state: AuthBackgroundState = {
    width: safeW,
    height: safeH,
    time: 0,
    seed,
    lattice: buildLattice(safeW, safeH),
    nodes: buildNodes(safeW, safeH, seed),
    packets: [],
    ribbons: buildRibbons(),
    orbitals: buildOrbitals(),
    waves: [],
    pointer: {
      active: false,
      targetX: safeW * 0.5,
      targetY: safeH * 0.5,
      x: safeW * 0.5,
      y: safeH * 0.5,
      vx: 0,
      vy: 0,
      speed: 0,
      presence: 0,
      trail: [],
      tetherEmitCooldown: 0
    },
    parallaxX: 0,
    parallaxY: 0,
    gimbalAngleOffset: 0,
    packetSpawnTimer: 0.25
  };

  // 首帧即预置数条错位信号脉冲，确保初始画面与减弱动态模式下亦具层次感
  const initialProgresses = [0.22, 0.48, 0.72, 0.86];
  for (let i = 0; i < initialProgresses.length; i++) {
    state.time = i * 1.37;
    spawnAmbientPacket(state);
    const created = state.packets[state.packets.length - 1];
    if (created) {
      created.progress = initialProgresses[i]!;
    }
  }
  state.time = 0;

  return state;
}

/**
 * 视口尺寸变化时平滑重建网格并按比例映射现有节点，避免画面突兀重置。
 * @author ding.shichen
 */
export function resizeAuthBackgroundState(
  state: AuthBackgroundState,
  nextWidth: number,
  nextHeight: number
): void {
  const safeW = Math.max(nextWidth, 320);
  const safeH = Math.max(nextHeight, 240);
  if (Math.abs(safeW - state.width) < 2 && Math.abs(safeH - state.height) < 2) {
    return;
  }

  const scaleX = safeW / state.width;
  const scaleY = safeH / state.height;
  state.width = safeW;
  state.height = safeH;
  state.lattice = buildLattice(safeW, safeH);

  const area = Math.max(safeW * safeH, 320 * 320);
  const desiredCount = clamp(Math.round(area / 23500), 26, 60);
  if (Math.abs(desiredCount - state.nodes.length) > 10) {
    state.nodes = buildNodes(safeW, safeH, state.seed);
  } else {
    for (const node of state.nodes) {
      node.x = clamp(node.x * scaleX, 24, safeW - 24);
      node.y = clamp(node.y * scaleY, 24, safeH - 24);
    }
  }

  state.pointer.targetX *= scaleX;
  state.pointer.targetY *= scaleY;
  state.pointer.x *= scaleX;
  state.pointer.y *= scaleY;
  state.pointer.trail = [];
}

/**
 * 更新鼠标指针目标位置。
 * @author ding.shichen
 */
export function setAuthBackgroundPointer(
  state: AuthBackgroundState,
  x: number,
  y: number
): void {
  const wasActive = state.pointer.active;
  state.pointer.active = true;
  state.pointer.targetX = x;
  state.pointer.targetY = y;
  if (!wasActive && state.pointer.presence < 0.05) {
    state.pointer.x = x;
    state.pointer.y = y;
    state.pointer.vx = 0;
    state.pointer.vy = 0;
  }
}

/**
 * 标记指针离开视口，平滑淡出追踪准星与交互连线。
 * @author ding.shichen
 */
export function clearAuthBackgroundPointer(state: AuthBackgroundState): void {
  state.pointer.active = false;
}

function computeCurveControlPoint(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  curvature = 0.14
): { cx: number; cy: number } {
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const dx = x2 - x1;
  const dy = y2 - y1;
  return {
    cx: mx - dy * curvature,
    cy: my + dx * curvature
  };
}

function pushPacket(state: AuthBackgroundState, packet: SignalPacket): void {
  if (state.packets.length >= MAX_PACKETS) {
    state.packets.shift();
  }
  state.packets.push(packet);
}

/**
 * 在指定坐标触发点击共振波：弹性推开邻近节点、点亮微距点阵并沿邻近网络发射脉冲信号。
 * @author ding.shichen
 */
export function triggerAuthBackgroundPulse(
  state: AuthBackgroundState,
  x: number,
  y: number
): void {
  const maxRadius = clamp(Math.min(state.width, state.height) * 0.42, 180, 380);
  if (state.waves.length >= MAX_WAVES) {
    state.waves.shift();
  }
  state.waves.push({
    x,
    y,
    radius: 10,
    maxRadius,
    alpha: 1,
    speed: 310
  });

  // 立即沿附近最近的节点发射一束脉冲信号
  const ranked: Array<{ node: AgentNode; dist: number }> = [];
  for (const node of state.nodes) {
    const dist = Math.hypot(node.x - x, node.y - y);
    if (dist < 320) {
      ranked.push({ node, dist });
    }
  }
  ranked.sort((a, b) => a.dist - b.dist);

  const burstCount = Math.min(6, ranked.length);
  for (let i = 0; i < burstCount; i++) {
    const target = ranked[i]!.node;
    target.energy = Math.min(1, target.energy + 0.55);
    const { cx, cy } = computeCurveControlPoint(x, y, target.x, target.y, i % 2 === 0 ? 0.16 : -0.16);
    pushPacket(state, {
      fromX: x,
      fromY: y,
      toX: target.x,
      toY: target.y,
      ctrlX: cx,
      ctrlY: cy,
      progress: 0,
      speed: 1.45 + i * 0.14,
      tone: i % 3 === 0 ? "accent" : target.tone,
      size: 2.7,
      targetNodeId: target.id
    });
  }
}

function getConnectionDistance(width: number, height: number): number {
  return clamp(Math.min(width, height) * 0.21, 130, 195);
}

function spawnAmbientPacket(state: AuthBackgroundState): void {
  const { nodes, width, height } = state;
  if (nodes.length < 2) return;
  const maxLinkDist = getConnectionDistance(width, height);
  const startIdx = Math.floor(((Math.sin(state.time * 13.7 + nodes.length) + 1) * 0.5) * nodes.length) % nodes.length;
  const source = nodes[startIdx]!;

  let bestTarget: AgentNode | null = null;
  let bestScore = Infinity;

  for (let i = 0; i < nodes.length; i++) {
    const candidate = nodes[i]!;
    if (candidate.id === source.id) continue;
    const dist = Math.hypot(candidate.x - source.x, candidate.y - source.y);
    if (dist > 45 && dist < maxLinkDist * 1.15) {
      const score = dist * (candidate.kind === "hub" ? 0.72 : 1);
      if (score < bestScore) {
        bestScore = score;
        bestTarget = candidate;
      }
    }
  }

  if (!bestTarget) return;
  const dirSign = (source.id + bestTarget.id) % 2 === 0 ? 0.14 : -0.14;
  const { cx, cy } = computeCurveControlPoint(source.x, source.y, bestTarget.x, bestTarget.y, dirSign);
  source.energy = Math.min(1, source.energy + 0.35);

  pushPacket(state, {
    fromX: source.x,
    fromY: source.y,
    toX: bestTarget.x,
    toY: bestTarget.y,
    ctrlX: cx,
    ctrlY: cy,
    progress: 0,
    speed: 0.78 + (source.id % 5) * 0.12,
    tone: source.kind === "hub" ? "accent" : source.tone,
    size: source.kind === "hub" ? 2.6 : 2.1,
    targetNodeId: bestTarget.id
  });
}

/**
 * 推进一帧背景物理与动画状态（dt 单位：秒）。
 * @author ding.shichen
 */
export function stepAuthBackground(state: AuthBackgroundState, rawDt: number): void {
  const dt = clamp(rawDt, 0.001, 0.05);
  state.time += dt;

  const { width, height, pointer, nodes, lattice, waves, packets, ribbons, orbitals } = state;
  const cx = width * 0.5;
  const cy = height * 0.5;

  // 1. 指针平滑阻尼追踪与追踪尾迹记录
  const presenceTarget = pointer.active ? 1 : 0;
  pointer.presence = lerp(pointer.presence, presenceTarget, 1 - Math.exp(-dt * 8));

  const followLerp = 1 - Math.exp(-dt * 15);
  const prevPx = pointer.x;
  const prevPy = pointer.y;
  pointer.x = lerp(pointer.x, pointer.targetX, followLerp);
  pointer.y = lerp(pointer.y, pointer.targetY, followLerp);
  pointer.vx = (pointer.x - prevPx) / dt;
  pointer.vy = (pointer.y - prevPy) / dt;
  pointer.speed = Math.hypot(pointer.vx, pointer.vy);

  if (pointer.presence > 0.08) {
    const lastTrail = pointer.trail[pointer.trail.length - 1];
    if (!lastTrail || Math.hypot(pointer.x - lastTrail.x, pointer.y - lastTrail.y) > 4.5) {
      pointer.trail.push({ x: pointer.x, y: pointer.y, age: 0 });
      if (pointer.trail.length > MAX_TRAIL_POINTS) {
        pointer.trail.shift();
      }
    }
  }
  for (let i = pointer.trail.length - 1; i >= 0; i--) {
    pointer.trail[i]!.age += dt;
    if (pointer.trail[i]!.age > 0.62) {
      pointer.trail.splice(i, 1);
    }
  }

  // 2.5D 轻视差与居中追踪仪偏转角
  const normPx = pointer.presence * clamp((pointer.x - cx) / Math.max(cx, 1), -1, 1);
  const normPy = pointer.presence * clamp((pointer.y - cy) / Math.max(cy, 1), -1, 1);
  state.parallaxX = lerp(state.parallaxX, normPx * 14, 1 - Math.exp(-dt * 4.5));
  state.parallaxY = lerp(state.parallaxY, normPy * 11, 1 - Math.exp(-dt * 4.5));

  if (pointer.presence > 0.05) {
    const bearing = Math.atan2(pointer.y - cy, pointer.x - cx);
    let delta = bearing - state.gimbalAngleOffset;
    while (delta > Math.PI) delta -= TAU;
    while (delta < -Math.PI) delta += TAU;
    state.gimbalAngleOffset += delta * (1 - Math.exp(-dt * 3.2)) * pointer.presence;
  }

  // 2. 推进点击共振波
  for (let i = waves.length - 1; i >= 0; i--) {
    const wave = waves[i]!;
    wave.radius += wave.speed * dt;
    const ratio = wave.radius / wave.maxRadius;
    wave.alpha = Math.max(0, (1 - ratio) * (1 - ratio));
    if (wave.radius >= wave.maxRadius) {
      waves.splice(i, 1);
    }
  }

  // 3. 更新微距追踪点阵（指针柔性磁透镜 + 点击波纹冲击 + 弹簧回位）
  const pointerFieldRadius = 215;
  const springK = 18;
  const damping = Math.exp(-dt * 7.5);

  for (let i = 0; i < lattice.length; i++) {
    const pt = lattice[i]!;
    let targetGlow = 0;

    if (pointer.presence > 0.02) {
      const dx = pt.homeX - pointer.x;
      const dy = pt.homeY - pointer.y;
      const distSq = dx * dx + dy * dy;
      if (distSq < pointerFieldRadius * pointerFieldRadius && distSq > 0.01) {
        const dist = Math.sqrt(distSq);
        const falloff = 1 - dist / pointerFieldRadius;
        const smooth = falloff * falloff;
        // 外圈轻柔吸引，近核区轻柔撑开形成清晰“聚焦镜头”
        const lensStrength = dist < 64 ? 14 * smooth : -7.5 * smooth * (1 - smooth * 0.45);
        pt.vx += (dx / dist) * lensStrength * pointer.presence * 24 * dt;
        pt.vy += (dy / dist) * lensStrength * pointer.presence * 24 * dt;
        targetGlow = Math.max(targetGlow, smooth * pointer.presence);
      }
    }

    for (let w = 0; w < waves.length; w++) {
      const wave = waves[w]!;
      const dx = pt.homeX - wave.x;
      const dy = pt.homeY - wave.y;
      const dist = Math.hypot(dx, dy);
      const band = Math.abs(dist - wave.radius);
      if (band < 36 && dist > 1) {
        const crest = (1 - band / 36) * wave.alpha;
        pt.vx += (dx / dist) * crest * 220 * dt;
        pt.vy += (dy / dist) * crest * 220 * dt;
        targetGlow = Math.max(targetGlow, crest * 1.15);
      }
    }

    pt.vx += (pt.homeX - pt.x) * springK * dt;
    pt.vy += (pt.homeY - pt.y) * springK * dt;
    pt.vx *= damping;
    pt.vy *= damping;
    pt.x += pt.vx * dt;
    pt.y += pt.vy * dt;
    pt.glow = lerp(pt.glow, targetGlow, 1 - Math.exp(-dt * 10));
  }

  // 4. 更新智能体星座节点（有机流场漂移 + 鼠标引力轨道 + 软边界 + 共振波推力）
  const margin = 28;
  const centerAvoidRadius = Math.min(width, height) * 0.175;
  const pointerAttractRadius = 260;

  let closestToPointer: AgentNode | null = null;
  let closestPointerDist = Infinity;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    node.energy = Math.max(0, node.energy - dt * 0.42);

    // 温和的多频卷曲流场，避免机械直线碰撞
    const flowAngle =
      Math.sin(node.x * 0.0042 + state.time * 0.34 + node.phase) * 1.45 +
      Math.cos(node.y * 0.0046 - state.time * 0.28 + node.phase * 0.7) * 1.45;
    node.vx += Math.cos(flowAngle) * 11 * dt;
    node.vy += Math.sin(flowAngle) * 11 * dt;

    // 中心区柔缓排斥，让登录卡片背后保持清爽可读
    const cdx = node.x - cx;
    const cdy = node.y - cy;
    const cDist = Math.hypot(cdx, cdy);
    if (cDist < centerAvoidRadius && cDist > 1) {
      const push = (1 - cDist / centerAvoidRadius) * 24;
      node.vx += (cdx / cDist) * push * dt;
      node.vy += (cdy / cDist) * push * dt;
    }

    // 鼠标“实时纠偏引力场”：中距离轻吸、近距离绕行环抱
    if (pointer.presence > 0.04) {
      const pdx = pointer.x - node.x;
      const pdy = pointer.y - node.y;
      const pDist = Math.hypot(pdx, pdy);
      if (pDist < closestPointerDist) {
        closestPointerDist = pDist;
        closestToPointer = node;
      }
      if (pDist < pointerAttractRadius && pDist > 1) {
        const proximity = 1 - pDist / pointerAttractRadius;
        const nx = pdx / pDist;
        const ny = pdy / pDist;
        if (pDist > 78) {
          // 向鼠标温和汇聚并带有轻微切向绕行，营造智能体响应聚焦感
          const pull = proximity * 64 * pointer.presence;
          const swirl = proximity * 26 * node.orbitBias * pointer.presence;
          node.vx += (nx * pull - ny * swirl) * dt;
          node.vy += (ny * pull + nx * swirl) * dt;
        } else {
          // 靠近指针核心时柔性外推并沿切线滑行
          const repel = (1 - pDist / 78) * 125 * pointer.presence;
          const swirl = 42 * node.orbitBias * pointer.presence;
          node.vx += (-nx * repel - ny * swirl) * dt;
          node.vy += (-ny * repel + nx * swirl) * dt;
        }
        node.energy = Math.max(node.energy, proximity * 0.85 * pointer.presence);
      }
    }

    // 点击共振波弹性推力
    for (let w = 0; w < waves.length; w++) {
      const wave = waves[w]!;
      const wdx = node.x - wave.x;
      const wdy = node.y - wave.y;
      const wDist = Math.hypot(wdx, wdy);
      const band = Math.abs(wDist - wave.radius);
      if (band < 46 && wDist > 1) {
        const push = (1 - band / 46) * wave.alpha * 190;
        node.vx += (wdx / wDist) * push * dt;
        node.vy += (wdy / wDist) * push * dt;
        node.energy = Math.min(1, node.energy + (1 - band / 46) * 0.7);
      }
    }

    // 软边界回转向内
    if (node.x < margin) node.vx += (margin - node.x) * 2.4 * dt;
    if (node.x > width - margin) node.vx -= (node.x - (width - margin)) * 2.4 * dt;
    if (node.y < margin) node.vy += (margin - node.y) * 2.4 * dt;
    if (node.y > height - margin) node.vy -= (node.y - (height - margin)) * 2.4 * dt;

    // 速度阻尼与上限
    const velDamp = Math.exp(-dt * 1.35);
    node.vx *= velDamp;
    node.vy *= velDamp;
    const maxSpeed = node.speed * 2.6;
    const curSpeed = Math.hypot(node.vx, node.vy);
    if (curSpeed > maxSpeed) {
      node.vx = (node.vx / curSpeed) * maxSpeed;
      node.vy = (node.vy / curSpeed) * maxSpeed;
    } else if (curSpeed < node.speed * 0.45 && curSpeed > 0.01) {
      node.vx = (node.vx / curSpeed) * node.speed * 0.45;
      node.vy = (node.vy / curSpeed) * node.speed * 0.45;
    }

    node.x += node.vx * dt;
    node.y += node.vy * dt;
  }

  // 鼠标滑动时周期性向邻近节点发射轻盈追踪脉冲
  pointer.tetherEmitCooldown = Math.max(0, pointer.tetherEmitCooldown - dt);
  if (
    pointer.presence > 0.4 &&
    closestToPointer &&
    closestPointerDist < 240 &&
    pointer.speed > 55 &&
    pointer.tetherEmitCooldown <= 0
  ) {
    pointer.tetherEmitCooldown = 0.28;
    const { cx: ctrlX, cy: ctrlY } = computeCurveControlPoint(
      pointer.x,
      pointer.y,
      closestToPointer.x,
      closestToPointer.y,
      0.16
    );
    pushPacket(state, {
      fromX: pointer.x,
      fromY: pointer.y,
      toX: closestToPointer.x,
      toY: closestToPointer.y,
      ctrlX,
      ctrlY,
      progress: 0,
      speed: 1.85,
      tone: "accent",
      size: 2.4,
      targetNodeId: closestToPointer.id
    });
  }

  // 5. 推进轨迹丝带与轨道追踪器
  for (let i = 0; i < ribbons.length; i++) {
    const ribbon = ribbons[i]!;
    ribbon.pulsePos = (ribbon.pulsePos + ribbon.pulseSpeed * dt) % 1;
  }
  for (let i = 0; i < orbitals.length; i++) {
    const orb = orbitals[i]!;
    orb.angle = (orb.angle + orb.angularSpeed * dt) % TAU;
  }

  // 6. 推进实时信号脉冲并生成环境脉冲
  state.packetSpawnTimer -= dt;
  if (state.packetSpawnTimer <= 0) {
    state.packetSpawnTimer = 0.36;
    spawnAmbientPacket(state);
  }

  for (let i = packets.length - 1; i >= 0; i--) {
    const pkt = packets[i]!;
    pkt.progress += pkt.speed * dt;
    if (pkt.progress >= 1) {
      if (pkt.targetNodeId !== null) {
        const hitNode = nodes[pkt.targetNodeId];
        if (hitNode) {
          hitNode.energy = Math.min(1, hitNode.energy + 0.55);
        }
      }
      packets.splice(i, 1);
    }
  }
}

function evalQuadraticBezier(
  t: number,
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number
): { x: number; y: number } {
  const inv = 1 - t;
  return {
    x: inv * inv * x0 + 2 * inv * t * cx + t * t * x1,
    y: inv * inv * y0 + 2 * inv * t * cy + t * t * y1
  };
}

function evalRibbonY(
  ribbon: TrajectoryRibbon,
  x: number,
  width: number,
  height: number,
  time: number
): number {
  const u = x / Math.max(width, 1);
  const base = ribbon.baseYRatio * height;
  const amp = ribbon.ampRatio * height;
  return (
    base +
    Math.sin(u * TAU * ribbon.freq + time * ribbon.speed + ribbon.phase) * amp +
    Math.cos(u * TAU * (ribbon.freq * 0.55) - time * ribbon.speed * 0.7 + ribbon.phase) *
      (amp * 0.38)
  );
}

/**
 * 将当前仿真状态渲染至 Canvas 2D 上下文（绝不调用任何文本绘制接口）。
 * @author ding.shichen
 */
export function renderAuthBackground(
  ctx: CanvasRenderingContext2D,
  state: AuthBackgroundState,
  palette: AuthBackgroundPalette
): void {
  const { width, height, time, lattice, nodes, packets, ribbons, orbitals, waves, pointer } = state;
  const isDark = palette.isDark;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const minDim = Math.min(width, height);

  ctx.clearRect(0, 0, width, height);

  // --- Layer 1: 温暖氛围光场（浅色纸感轻盈通透，深色炭灰温润深邃） ---
  const auraSpecs: Array<{
    x: number;
    y: number;
    r: number;
    rgb: RgbTuple;
    alpha: number;
  }> = [
    {
      x: width * (0.2 + Math.sin(time * 0.14) * 0.06) - state.parallaxX * 0.6,
      y: height * (0.24 + Math.cos(time * 0.12) * 0.06) - state.parallaxY * 0.6,
      r: minDim * 0.62,
      rgb: palette.accent,
      alpha: isDark ? 0.115 : 0.075
    },
    {
      x: width * (0.82 + Math.cos(time * 0.11 + 1.2) * 0.06) + state.parallaxX * 0.4,
      y: height * (0.76 + Math.sin(time * 0.13 + 0.8) * 0.06) + state.parallaxY * 0.4,
      r: minDim * 0.58,
      rgb: palette.skills,
      alpha: isDark ? 0.085 : 0.055
    },
    {
      x: width * (0.78 + Math.sin(time * 0.09 + 2.5) * 0.05) - state.parallaxX * 0.35,
      y: height * (0.2 + Math.cos(time * 0.1 + 1.8) * 0.05) + state.parallaxY * 0.35,
      r: minDim * 0.52,
      rgb: palette.tools,
      alpha: isDark ? 0.075 : 0.055
    }
  ];

  for (const aura of auraSpecs) {
    const grad = ctx.createRadialGradient(aura.x, aura.y, 0, aura.x, aura.y, aura.r);
    grad.addColorStop(0, rgba(aura.rgb, aura.alpha));
    grad.addColorStop(0.55, rgba(aura.rgb, aura.alpha * 0.32));
    grad.addColorStop(1, rgba(aura.rgb, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }

  // 鼠标跟随暖光探照氛围
  if (pointer.presence > 0.02) {
    const spotR = clamp(minDim * 0.34, 180, 320);
    const spotGrad = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, spotR);
    spotGrad.addColorStop(0, rgba(palette.accent, (isDark ? 0.15 : 0.1) * pointer.presence));
    spotGrad.addColorStop(0.48, rgba(palette.prompt, (isDark ? 0.055 : 0.038) * pointer.presence));
    spotGrad.addColorStop(1, rgba(palette.accent, 0));
    ctx.fillStyle = spotGrad;
    ctx.fillRect(0, 0, width, height);
  }

  // --- Layer 2: 精密微距追踪点阵（Tracking Sensor Lattice） ---
  const baseDotAlpha = isDark ? 0.18 : 0.24;
  for (let i = 0; i < lattice.length; i++) {
    const pt = lattice[i]!;
    const breath = 0.5 + 0.5 * Math.sin(time * 0.9 + pt.phase);
    const glow = clamp(pt.glow, 0, 1);

    if (glow > 0.12) {
      const rgb = mixRgb(palette.muted, palette.accent, Math.min(1, glow * 1.15));
      const radius = 1.05 + glow * 1.45;
      const alpha = baseDotAlpha + glow * (isDark ? 0.52 : 0.48);

      ctx.fillStyle = rgba(rgb, alpha);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, TAU);
      ctx.fill();

      // 最靠近光标核心的点阵显现极细工程十字准星
      if (glow > 0.58) {
        const arm = 3.2 + (glow - 0.58) * 5;
        ctx.strokeStyle = rgba(palette.accent, (glow - 0.55) * (isDark ? 0.55 : 0.46));
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(pt.x - arm, pt.y);
        ctx.lineTo(pt.x + arm, pt.y);
        ctx.moveTo(pt.x, pt.y - arm);
        ctx.lineTo(pt.x, pt.y + arm);
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = rgba(palette.muted, baseDotAlpha * (0.65 + breath * 0.45));
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 0.95, 0, TAU);
      ctx.fill();
    }
  }

  // --- Layer 3: 流动轨迹丝带（Sweeping Trajectory Ribbons） ---
  ctx.save();
  for (let i = 0; i < ribbons.length; i++) {
    const ribbon = ribbons[i]!;
    const rgb = toneToRgb(palette, ribbon.tone);
    const steps = 42;
    const parallaxOffsetY = state.parallaxY * (0.25 + i * 0.14);

    ctx.beginPath();
    for (let s = 0; s <= steps; s++) {
      const x = (s / steps) * width;
      const y = evalRibbonY(ribbon, x, width, height, time) + parallaxOffsetY;
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = rgba(rgb, isDark ? 0.11 : 0.1);
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // 丝带上的流光彗星段
    const headU = ribbon.pulsePos;
    const tailLen = 0.085;
    const segments = 12;
    for (let seg = 0; seg < segments; seg++) {
      const u0 = headU - (seg / segments) * tailLen;
      const u1 = headU - ((seg + 1) / segments) * tailLen;
      if (u0 < 0 || u1 < 0 || u0 > 1 || u1 > 1) continue;
      const x0 = u0 * width;
      const y0 = evalRibbonY(ribbon, x0, width, height, time) + parallaxOffsetY;
      const x1 = u1 * width;
      const y1 = evalRibbonY(ribbon, x1, width, height, time) + parallaxOffsetY;
      const fade = 1 - seg / segments;
      ctx.strokeStyle = rgba(rgb, fade * fade * (isDark ? 0.56 : 0.45));
      ctx.lineWidth = 1.2 + fade * 1.4;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }

    const hx = headU * width;
    const hy = evalRibbonY(ribbon, hx, width, height, time) + parallaxOffsetY;
    ctx.fillStyle = rgba(rgb, isDark ? 0.78 : 0.68);
    ctx.beginPath();
    ctx.arc(hx, hy, 2.2, 0, TAU);
    ctx.fill();
  }
  ctx.restore();

  // --- Layer 4: 居中精密追踪仪轨道（Harness Concentric Gimbal） ---
  const gimbalX = cx + state.parallaxX * 0.55;
  const gimbalY = cy + state.parallaxY * 0.55;
  const ringRadii = [minDim * 0.275, minDim * 0.39, minDim * 0.51];

  ctx.save();
  for (let rIdx = 0; rIdx < ringRadii.length; rIdx++) {
    const radius = ringRadii[rIdx]!;
    const rot =
      time * (rIdx === 0 ? 0.065 : rIdx === 1 ? -0.045 : 0.03) +
      state.gimbalAngleOffset * (0.28 - rIdx * 0.06);

    // 基础纤细虚线轨
    ctx.save();
    ctx.translate(gimbalX, gimbalY);
    ctx.rotate(rot);
    ctx.strokeStyle = rgba(palette.track, isDark ? 0.42 : 0.68);
    ctx.lineWidth = 1;
    ctx.setLineDash(rIdx === 1 ? [3, 9] : [8, 12]);
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);

    // 高亮品牌陶土橙跟踪弧段（类似雷达/调度仪锁定弧）
    const arcSpan = rIdx === 0 ? 0.85 : rIdx === 1 ? 0.62 : 0.48;
    const arcAlpha = (isDark ? 0.44 : 0.36) + pointer.presence * 0.22;
    ctx.strokeStyle = rgba(rIdx === 1 ? palette.skills : palette.accent, arcAlpha);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, radius, -arcSpan * 0.5, arcSpan * 0.5);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, radius, Math.PI - arcSpan * 0.35, Math.PI + arcSpan * 0.35);
    ctx.stroke();

    // 精密刻度短线（纯几何，零文字）
    const ticks = rIdx === 0 ? 24 : rIdx === 1 ? 36 : 48;
    ctx.strokeStyle = rgba(palette.muted, isDark ? 0.22 : 0.28);
    ctx.lineWidth = 0.85;
    for (let t = 0; t < ticks; t++) {
      const a = (t / ticks) * TAU;
      const isMajor = t % 6 === 0;
      const inner = radius - (isMajor ? 5 : 2.5);
      const outer = radius + (isMajor ? 5 : 2.5);
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
      ctx.lineTo(Math.cos(a) * outer, Math.sin(a) * outer);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 轨道上的自主追踪器光点
  for (let i = 0; i < orbitals.length; i++) {
    const orb = orbitals[i]!;
    const radius = ringRadii[orb.ringIndex] ?? ringRadii[0]!;
    const ox = gimbalX + Math.cos(orb.angle) * radius;
    const oy = gimbalY + Math.sin(orb.angle) * radius;
    const rgb = toneToRgb(palette, orb.tone);

    // 轨道光晕
    const halo = ctx.createRadialGradient(ox, oy, 0, ox, oy, orb.size * 5.2);
    halo.addColorStop(0, rgba(rgb, isDark ? 0.45 : 0.32));
    halo.addColorStop(1, rgba(rgb, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(ox, oy, orb.size * 5.2, 0, TAU);
    ctx.fill();

    ctx.fillStyle = rgba(rgb, isDark ? 0.92 : 0.85);
    ctx.beginPath();
    ctx.arc(ox, oy, orb.size, 0, TAU);
    ctx.fill();
  }
  ctx.restore();

  // --- Layer 5: 智能体编排拓扑网络（连线 + 节点） ---
  const linkDist = getConnectionDistance(width, height);
  const linkDistSq = linkDist * linkDist;

  // 预计算带轻微视差的渲染坐标
  const renderPos = nodes.map((node) => ({
    x: node.x + state.parallaxX * node.depth * 0.65,
    y: node.y + state.parallaxY * node.depth * 0.65
  }));

  // 5a. 拓扑曲线连线
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    const pa = renderPos[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const pb = renderPos[j]!;
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const dSq = dx * dx + dy * dy;
      if (dSq > linkDistSq) continue;

      const dist = Math.sqrt(dSq);
      const proximity = 1 - dist / linkDist;
      const energyBoost = Math.max(a.energy, b.energy);
      const isHubEdge = a.kind === "hub" || b.kind === "hub";
      const lineRgb =
        energyBoost > 0.25 || isHubEdge
          ? mixRgb(palette.muted, palette.accent, clamp(energyBoost * 0.9 + (isHubEdge ? 0.25 : 0), 0, 1))
          : palette.muted;
      const alpha =
        proximity *
        proximity *
        ((isDark ? 0.24 : 0.21) + energyBoost * (isDark ? 0.34 : 0.3));

      const curveSign = (a.id + b.id) % 2 === 0 ? 0.11 : -0.11;
      const { cx: ctrlX, cy: ctrlY } = computeCurveControlPoint(pa.x, pa.y, pb.x, pb.y, curveSign);

      ctx.strokeStyle = rgba(lineRgb, alpha);
      ctx.lineWidth = 0.75 + proximity * 0.6 + energyBoost * 0.55;
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.quadraticCurveTo(ctrlX, ctrlY, pb.x, pb.y);
      ctx.stroke();
    }
  }

  // 5b. 鼠标实时引力连线（Cursor Attention Tethers）
  if (pointer.presence > 0.03) {
    const tetherRadius = 245;
    const nearby: Array<{ node: AgentNode; px: number; py: number; dist: number }> = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      const pos = renderPos[i]!;
      const dist = Math.hypot(pos.x - pointer.x, pos.y - pointer.y);
      if (dist < tetherRadius) {
        nearby.push({ node, px: pos.x, py: pos.y, dist });
      }
    }
    nearby.sort((a, b) => a.dist - b.dist);

    const maxTethers = Math.min(7, nearby.length);
    for (let i = 0; i < maxTethers; i++) {
      const item = nearby[i]!;
      const strength = (1 - item.dist / tetherRadius) * pointer.presence;
      const { cx: ctrlX, cy: ctrlY } = computeCurveControlPoint(
        pointer.x,
        pointer.y,
        item.px,
        item.py,
        i % 2 === 0 ? 0.12 : -0.12
      );

      const tetherGrad = ctx.createLinearGradient(pointer.x, pointer.y, item.px, item.py);
      tetherGrad.addColorStop(0, rgba(palette.accent, strength * (isDark ? 0.62 : 0.54)));
      tetherGrad.addColorStop(
        1,
        rgba(
          item.node.kind === "hub" ? palette.accent : toneToRgb(palette, item.node.tone),
          strength * (isDark ? 0.36 : 0.3)
        )
      );

      ctx.strokeStyle = tetherGrad;
      ctx.lineWidth = 0.9 + strength * 1.1;
      ctx.beginPath();
      ctx.moveTo(pointer.x, pointer.y);
      ctx.quadraticCurveTo(ctrlX, ctrlY, item.px, item.py);
      ctx.stroke();
    }
  }

  // 5c. 实时信号脉冲（Signal Packets）
  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i]!;
    const rgb = toneToRgb(palette, pkt.tone);
    const head = evalQuadraticBezier(
      pkt.progress,
      pkt.fromX,
      pkt.fromY,
      pkt.ctrlX,
      pkt.ctrlY,
      pkt.toX,
      pkt.toY
    );

    const tailSteps = 8;
    const tailSpan = 0.18;
    for (let s = 0; s < tailSteps; s++) {
      const t0 = Math.max(0, pkt.progress - (s / tailSteps) * tailSpan);
      const t1 = Math.max(0, pkt.progress - ((s + 1) / tailSteps) * tailSpan);
      const p0 = evalQuadraticBezier(t0, pkt.fromX, pkt.fromY, pkt.ctrlX, pkt.ctrlY, pkt.toX, pkt.toY);
      const p1 = evalQuadraticBezier(t1, pkt.fromX, pkt.fromY, pkt.ctrlX, pkt.ctrlY, pkt.toX, pkt.toY);
      const fade = (1 - s / tailSteps) * Math.sin(clamp(pkt.progress, 0, 1) * Math.PI);
      ctx.strokeStyle = rgba(rgb, fade * (isDark ? 0.72 : 0.62));
      ctx.lineWidth = pkt.size * (0.45 + fade * 0.65);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }

    const envelope = Math.sin(clamp(pkt.progress, 0, 1) * Math.PI);
    const glowGrad = ctx.createRadialGradient(head.x, head.y, 0, head.x, head.y, pkt.size * 4.5);
    glowGrad.addColorStop(0, rgba(rgb, envelope * (isDark ? 0.65 : 0.45)));
    glowGrad.addColorStop(1, rgba(rgb, 0));
    ctx.fillStyle = glowGrad;
    ctx.beginPath();
    ctx.arc(head.x, head.y, pkt.size * 4.5, 0, TAU);
    ctx.fill();

    ctx.fillStyle = rgba(rgb, envelope * 0.95);
    ctx.beginPath();
    ctx.arc(head.x, head.y, pkt.size * 0.85, 0, TAU);
    ctx.fill();
  }

  // 5d. 绘制三种语义层级的智能体节点
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const pos = renderPos[i]!;
    const pulse = 0.5 + 0.5 * Math.sin(time * 2.1 + node.phase);
    const energy = clamp(node.energy, 0, 1);

    if (node.kind === "hub") {
      // 路由核心节点：柔和光晕 + 精密外环 + 陶土橙实心核
      const glowR = node.radius * (3.8 + energy * 2.4 + pulse * 0.6);
      const halo = ctx.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, glowR);
      halo.addColorStop(0, rgba(palette.accent, (isDark ? 0.34 : 0.24) + energy * 0.25));
      halo.addColorStop(1, rgba(palette.accent, 0));
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, glowR, 0, TAU);
      ctx.fill();

      // 外圈呼吸环
      ctx.strokeStyle = rgba(palette.accent, (isDark ? 0.48 : 0.42) + energy * 0.42);
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, node.radius * (1.85 + pulse * 0.22 + energy * 0.35), 0, TAU);
      ctx.stroke();

      // 核心实心点
      ctx.fillStyle = rgba(palette.accent, isDark ? 0.92 : 0.88);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, node.radius * (0.85 + energy * 0.2), 0, TAU);
      ctx.fill();
    } else if (node.kind === "capability") {
      // 能力/工具/Skill 节点：精致菱形微图标（纯几何）
      const rgb = toneToRgb(palette, node.tone);
      const r = node.radius * (1.1 + energy * 0.35);

      if (energy > 0.1) {
        const halo = ctx.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, r * 3.8);
        halo.addColorStop(0, rgba(rgb, energy * (isDark ? 0.42 : 0.3)));
        halo.addColorStop(1, rgba(rgb, 0));
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r * 3.8, 0, TAU);
        ctx.fill();
      }

      ctx.save();
      ctx.translate(pos.x, pos.y);
      ctx.rotate(Math.PI * 0.25 + time * 0.2 * node.orbitBias);
      ctx.fillStyle = rgba(palette.canvas, isDark ? 0.88 : 0.92);
      ctx.strokeStyle = rgba(rgb, (isDark ? 0.78 : 0.72) + energy * 0.22);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.rect(-r, -r, r * 2, r * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = rgba(rgb, 0.9);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, 1.35, 0, TAU);
      ctx.fill();
    } else {
      // Worker 执行卫星节点：温润墨色圆点，受能量激活时转为陶土橙
      const rgb = mixRgb(palette.secondary, palette.accent, energy);
      ctx.fillStyle = rgba(rgb, (isDark ? 0.56 : 0.52) + energy * 0.4);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, node.radius * (0.9 + energy * 0.45), 0, TAU);
      ctx.fill();
    }
  }

  // --- Layer 6: 点击共振波纹（Resonance Waves） ---
  for (let i = 0; i < waves.length; i++) {
    const wave = waves[i]!;
    ctx.strokeStyle = rgba(palette.accent, wave.alpha * (isDark ? 0.58 : 0.48));
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(wave.x, wave.y, wave.radius, 0, TAU);
    ctx.stroke();

    if (wave.radius > 24) {
      ctx.strokeStyle = rgba(palette.prompt, wave.alpha * (isDark ? 0.28 : 0.24));
      ctx.lineWidth = 0.9;
      ctx.setLineDash([5, 7]);
      ctx.beginPath();
      ctx.arc(wave.x, wave.y, wave.radius * 0.74, 0, TAU);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // --- Layer 7: 鼠标追踪尾迹与精密准星（Pointer Tracking Ribbon & Reticle） ---
  if (pointer.trail.length > 1) {
    for (let i = 1; i < pointer.trail.length; i++) {
      const p0 = pointer.trail[i - 1]!;
      const p1 = pointer.trail[i]!;
      const life = clamp(1 - p1.age / 0.62, 0, 1);
      const ratio = i / pointer.trail.length;
      const alpha = life * life * ratio * (isDark ? 0.48 : 0.4);
      ctx.strokeStyle = rgba(palette.accent, alpha);
      ctx.lineWidth = 0.8 + ratio * 1.8;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(p1.x, p1.y);
      ctx.stroke();
    }
  }

  if (pointer.presence > 0.04) {
    const speedStretch = clamp(pointer.speed / 1200, 0, 0.55);
    const reticleR = 13 + speedStretch * 10;
    const rot = time * 0.85;

    ctx.save();
    ctx.translate(pointer.x, pointer.y);
    ctx.rotate(rot);
    ctx.strokeStyle = rgba(palette.accent, pointer.presence * (isDark ? 0.62 : 0.52));
    ctx.lineWidth = 1.15;

    // 4 段克制的精密准星弧，呼应 AI 跟踪与聚焦
    for (let q = 0; q < 4; q++) {
      const start = q * (Math.PI * 0.5) + 0.24;
      const end = start + Math.PI * 0.26;
      ctx.beginPath();
      ctx.arc(0, 0, reticleR, start, end);
      ctx.stroke();
    }
    ctx.restore();

    ctx.fillStyle = rgba(palette.accent, pointer.presence * (isDark ? 0.82 : 0.74));
    ctx.beginPath();
    ctx.arc(pointer.x, pointer.y, 2.3, 0, TAU);
    ctx.fill();
  }
}
