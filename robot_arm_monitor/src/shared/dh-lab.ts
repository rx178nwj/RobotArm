export const DEG = Math.PI / 180;
export type Matrix = number[];
export type EditSource = "q" | "motor" | "control" | "thetaFixed";

export interface CalibrationPoint { motorDeg: number; control: number }
export interface LabAxis {
  id: string;
  enabled: boolean;
  qDeg: number;
  dh: { dMm: number; aMm: number; alphaDeg: number; thetaFixedDeg: number };
  joint: { zeroDeg: number; minDeg: number; maxDeg: number };
  motor: { zeroDeg: number; direction: -1 | 1; gearRatio: number; minDeg: number; maxDeg: number };
  control: {
    type: "piecewise-linear"; unit: string; integerOutput: boolean;
    outOfRange: "clamp" | "error"; min: number; max: number;
    calibrationPoints: CalibrationPoint[];
  };
}
export interface LabConfig {
  version: 1;
  robotName: string;
  angleUnit: "deg";
  dhConvention: "standard";
  jointIndexBase: 0 | 1;
  commandOutputEnabled: boolean;
  axes: LabAxis[];
}
export interface AxisResult {
  id: string; qDeg: number; motorDeg: number; control: number;
  thetaEffectiveDeg: number; warnings: string[]; enabled: boolean; atLimit: boolean;
}
export interface Pose { matrices: Matrix[]; positions: number[][]; end: number[] }
export const MIN_AXES = 1;
export const MAX_AXES = 12;

const finite = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label}: finite number required`);
  return value;
};
const object = (value: unknown, label: string): Record<string, any> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: object required`);
  return value as Record<string, any>;
};
function range(min: unknown, max: unknown, label: string): void {
  if (finite(min, `${label}.min`) >= finite(max, `${label}.max`)) throw new Error(`${label}: min must be below max`);
}
export function validateConfig(value: unknown): LabConfig {
  const c = object(value, "config");
  if (c.version !== 1 || c.angleUnit !== "deg" || c.dhConvention !== "standard" || ![0, 1].includes(c.jointIndexBase) || typeof c.commandOutputEnabled !== "boolean" || typeof c.robotName !== "string") throw new Error("Unsupported or incomplete DH config");
  if (!Array.isArray(c.axes) || c.axes.length < MIN_AXES || c.axes.length > MAX_AXES) throw new Error(`Axis count must be ${MIN_AXES}..${MAX_AXES}`);
  const ids = new Set<string>();
  c.axes.forEach((raw: unknown, i: number) => {
    const a = object(raw, `axes[${i}]`);
    if (typeof a.id !== "string" || !a.id.trim() || ids.has(a.id)) throw new Error(`axes[${i}]: duplicate or invalid id`);
    ids.add(a.id);
    if (typeof a.enabled !== "boolean") throw new Error(`${a.id}: enabled must be boolean`);
    finite(a.qDeg, `${a.id}.qDeg`);
    const dh = object(a.dh, `${a.id}.dh`);
    for (const key of ["dMm", "aMm", "alphaDeg", "thetaFixedDeg"]) finite(dh[key], `${a.id}.dh.${key}`);
    const joint = object(a.joint, `${a.id}.joint`);
    finite(joint.zeroDeg, `${a.id}.joint.zeroDeg`);
    range(joint.minDeg, joint.maxDeg, `${a.id}.joint`);
    const motor = object(a.motor, `${a.id}.motor`);
    finite(motor.zeroDeg, `${a.id}.motor.zeroDeg`);
    if (motor.direction !== 1 && motor.direction !== -1) throw new Error(`${a.id}: direction must be ±1`);
    if (finite(motor.gearRatio, `${a.id}.motor.gearRatio`) <= 0) throw new Error(`${a.id}: gearRatio must be positive`);
    range(motor.minDeg, motor.maxDeg, `${a.id}.motor`);
    const control = object(a.control, `${a.id}.control`);
    if (control.type !== "piecewise-linear" || !["clamp", "error"].includes(control.outOfRange) || typeof control.integerOutput !== "boolean" || typeof control.unit !== "string") throw new Error(`${a.id}: invalid control format`);
    range(control.min, control.max, `${a.id}.control`);
    if (!Array.isArray(control.calibrationPoints) || control.calibrationPoints.length < 2) throw new Error(`${a.id}: at least two calibration points required`);
    let direction = 0;
    control.calibrationPoints.forEach((point: unknown, j: number) => {
      const p = object(point, `${a.id}.calibration[${j}]`);
      finite(p.motorDeg, `${a.id}.motorDeg`); finite(p.control, `${a.id}.control`);
      if (j) {
        const previous = control.calibrationPoints[j - 1];
        if (p.motorDeg <= previous.motorDeg) throw new Error(`${a.id}: motor calibration points must increase`);
        const step = Math.sign(p.control - previous.control);
        if (!step || (direction && step !== direction)) throw new Error(`${a.id}: control calibration points must be strictly monotonic`);
        direction = step;
      }
    });
  });
  return c as LabConfig;
}

export function motorFromJoint(qDeg: number, axis: LabAxis): number {
  return axis.motor.zeroDeg + axis.motor.direction * axis.motor.gearRatio * (qDeg - axis.joint.zeroDeg);
}
export function jointFromMotor(motorDeg: number, axis: LabAxis): number {
  return axis.joint.zeroDeg + axis.motor.direction * (motorDeg - axis.motor.zeroDeg) / axis.motor.gearRatio;
}
function interpolate(value: number, points: CalibrationPoint[], x: "motorDeg" | "control", y: "motorDeg" | "control", mode: "clamp" | "error"): number {
  finite(value, x);
  const ascending = points[1][x] > points[0][x];
  const ordered = ascending ? points : [...points].reverse();
  if (value < ordered[0][x] || value > ordered[ordered.length - 1][x]) {
    if (mode === "error") throw new Error(`${x} outside calibration range`);
    value = Math.max(ordered[0][x], Math.min(ordered[ordered.length - 1][x], value));
  }
  for (let i = 1; i < ordered.length; i++) {
    if (value <= ordered[i][x]) {
      const low = ordered[i - 1], high = ordered[i];
      return low[y] + (value - low[x]) * (high[y] - low[y]) / (high[x] - low[x]);
    }
  }
  return ordered[ordered.length - 1][y];
}
export const controlFromMotor = (motorDeg: number, axis: LabAxis): number => interpolate(motorDeg, axis.control.calibrationPoints, "motorDeg", "control", axis.control.outOfRange);
export const motorFromControl = (control: number, axis: LabAxis): number => interpolate(control, axis.control.calibrationPoints, "control", "motorDeg", axis.control.outOfRange);

function bounded(value: number, min: number, max: number, label: string, mode: "clamp" | "error", warnings: string[]): number {
  finite(value, label);
  if (value >= min && value <= max) return value;
  if (mode === "error") throw new Error(`${label} outside ${min}..${max}`);
  warnings.push(`${label} clamped to ${min}..${max}`);
  return Math.max(min, Math.min(max, value));
}
export function resolveAxis(axis: LabAxis, source: EditSource = "q", input = axis.qDeg): AxisResult {
  const warnings: string[] = [];
  const mode = axis.control.outOfRange;
  let q = axis.qDeg;
  finite(input, `${axis.id} input`);
  if (source === "q") q = input;
  else if (source === "motor") q = jointFromMotor(input, axis);
  else if (source === "control") q = jointFromMotor(motorFromControl(input, axis), axis);
  q = bounded(q, axis.joint.minDeg, axis.joint.maxDeg, `${axis.id} joint`, mode, warnings);
  const requestedMotor = motorFromJoint(q, axis);
  let motor = requestedMotor;
  motor = bounded(motor, axis.motor.minDeg, axis.motor.maxDeg, `${axis.id} motor`, mode, warnings);
  const points = axis.control.calibrationPoints;
  motor = bounded(motor, points[0].motorDeg, points[points.length - 1].motorDeg, `${axis.id} calibration motor`, mode, warnings);
  if (motor !== requestedMotor) q = jointFromMotor(motor, axis);
  const mappedControl = controlFromMotor(motor, axis);
  const control = bounded(mappedControl, axis.control.min, axis.control.max, `${axis.id} control`, mode, warnings);
  if (control !== mappedControl) {
    motor = motorFromControl(control, axis);
    q = jointFromMotor(motor, axis);
  }
  if (source === "q" && Math.abs(q - input) > 1e-9 && !warnings.length) warnings.push(`${axis.id} calibration range clamped`);
  if (source === "motor" && Math.abs(motor - input) > 1e-9 && !warnings.length) warnings.push(`${axis.id} calibration range clamped`);
  if (source === "control" && Math.abs(control - input) > 1e-9 && !warnings.length) warnings.push(`${axis.id} calibration range clamped`);
  if (q < axis.joint.minDeg - 1e-9 || q > axis.joint.maxDeg + 1e-9) throw new Error(`${axis.id}: inconsistent joint/motor/control limits`);
  const atLimit = [
    [q, axis.joint.minDeg, axis.joint.maxDeg],
    [motor, axis.motor.minDeg, axis.motor.maxDeg],
    [control, axis.control.min, axis.control.max]
  ].some(([value, min, max]) => Math.abs(value - min) < 1e-9 || Math.abs(value - max) < 1e-9);
  return { id: axis.id, qDeg: q, motorDeg: motor, control, thetaEffectiveDeg: axis.dh.thetaFixedDeg + q, warnings, enabled: axis.enabled, atLimit };
}
export const identity = (): Matrix => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export function multiply(a: Matrix, b: Matrix): Matrix {
  const c = Array(16).fill(0);
  for (let row = 0; row < 4; row++) for (let col = 0; col < 4; col++) for (let k = 0; k < 4; k++) c[row * 4 + col] += a[row * 4 + k] * b[k * 4 + col];
  return c;
}
export function dhMatrix(thetaRad: number, dMm: number, aMm: number, alphaRad: number): Matrix {
  const ct = Math.cos(thetaRad), st = Math.sin(thetaRad), ca = Math.cos(alphaRad), sa = Math.sin(alphaRad);
  return [ct, -st * ca, st * sa, aMm * ct, st, ct * ca, -ct * sa, aMm * st, 0, sa, ca, dMm, 0, 0, 0, 1];
}
/** qOverride[i] が有限数ならその軸の q として使う（実機角度から姿勢を求める場合） */
export function pose(config: LabConfig, fixedOnly = false, qOverride?: Array<number | null>): Pose {
  let cumulative = identity();
  const matrices = [cumulative];
  const positions = [[0, 0, 0]];
  for (const [i, axis] of config.axes.entries()) {
    const override = qOverride?.[i];
    const qRad = fixedOnly ? 0 : (typeof override === "number" && Number.isFinite(override) ? override : axis.qDeg) * DEG;
    cumulative = multiply(cumulative, dhMatrix(axis.dh.thetaFixedDeg * DEG + qRad, axis.dh.dMm, axis.dh.aMm, axis.dh.alphaDeg * DEG));
    matrices.push(cumulative);
    positions.push([cumulative[3], cumulative[7], cumulative[11]]);
  }
  return { matrices, positions, end: positions[positions.length - 1] };
}

/**
 * 実機（CAN ノード）から得た 1 軸分の関節角度。
 * 制御アプリで 0 位置設定済みの「関節角度（センサ）」= 出力軸センサ角度 − Z（joint.sensorJointDeg）を
 * そのまま DH の q として使う（Lab の motor zero / direction / gearRatio による換算はしない）。
 */
export interface ActualAxisInput { label: string; qDeg: number | null; note?: string }
export interface ActualAxis { label: string; qDeg: number | null; outOfRange: boolean; note: string }
export interface ActualPose { axes: ActualAxis[]; pose: Pose; complete: boolean }
/**
 * 実機の関節角度（センサ, 0 位置設定済み）→ 順運動学。
 * 角度が取れない軸は目標 q のまま描く（complete=false）。可動範囲外でもクランプせず実際の姿勢を出す。
 */
export function actualPose(config: LabConfig, inputs: ActualAxisInput[]): ActualPose {
  const axes = config.axes.map((axis, i): ActualAxis => {
    const input = inputs[i];
    const qDeg = input && typeof input.qDeg === "number" && Number.isFinite(input.qDeg) ? input.qDeg : null;
    const outOfRange = qDeg !== null && (qDeg < axis.joint.minDeg - 1e-9 || qDeg > axis.joint.maxDeg + 1e-9);
    return { label: input?.label ?? "未割当", qDeg, outOfRange, note: qDeg === null ? (input?.note || "角度なし") : [input.note, outOfRange ? "可動範囲外" : ""].filter(Boolean).join(" · ") };
  });
  return { axes, pose: pose(config, false, axes.map(a => a.qDeg)), complete: axes.every(a => a.qDeg !== null) };
}

// ============================================================================
// ヤコビ行列による手先目標への追従（Resolved-Rate 制御 / 減衰最小二乗法）
// ----------------------------------------------------------------------------
// 全関節を回転関節として扱う（q は DH の θ に加算される角度）。
// 幾何ヤコビ行列 J (6×n): 列 i = [ z_{i} × (p_e − p_{i}) ; z_{i} ]
//   （z_i, p_i は座標系 {i}（関節 i+1 の回転軸）の z 軸と原点、基準座標系表記）
// 並進は mm/rad、回転は rad/rad。enabled=false の軸は固定（列 0）。
// ============================================================================
export type Vec3 = [number, number, number];
const cross3 = (a: number[], b: number[]): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (v: number[]): number => Math.hypot(v[0], v[1], v[2]);

/** 幾何ヤコビ行列（6 行 × 軸数）。行 0-2 = 並進 [mm/rad]、行 3-5 = 回転 [rad/rad] */
export function jacobian(config: LabConfig, qDeg: ArrayLike<number>): number[][] {
  const p = pose(config, false, Array.from(qDeg));
  const n = config.axes.length;
  const J = Array.from({ length: 6 }, () => Array<number>(n).fill(0));
  config.axes.forEach((axis, i) => {
    if (!axis.enabled) return;
    const m = p.matrices[i];
    const z = [m[2], m[6], m[10]];
    const o = p.positions[i];
    const v = cross3(z, [p.end[0] - o[0], p.end[1] - o[1], p.end[2] - o[2]]);
    for (let r = 0; r < 3; r++) { J[r][i] = v[r]; J[r + 3][i] = z[r]; }
  });
  return J;
}

/** ZYX オイラー角（R = Rz(yaw)·Ry(pitch)·Rx(roll)）[deg] → 4×4 同次変換（行優先） */
export function matrixFromXyzRpy(xyzMm: number[], rpyDeg: number[]): Matrix {
  const [r, p, y] = rpyDeg.map(v => v * DEG);
  const cr = Math.cos(r), sr = Math.sin(r), cp = Math.cos(p), sp = Math.sin(p), cy = Math.cos(y), sy = Math.sin(y);
  return [
    cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr, xyzMm[0],
    sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr, xyzMm[1],
    -sp, cp * sr, cp * cr, xyzMm[2],
    0, 0, 0, 1
  ];
}
/** 4×4 同次変換 → ZYX オイラー角 [roll, pitch, yaw] [deg] */
export function rpyFromMatrix(m: Matrix): number[] {
  return [Math.atan2(m[9], m[10]) / DEG, Math.atan2(-m[8], Math.hypot(m[9], m[10])) / DEG, Math.atan2(m[4], m[0]) / DEG];
}

/**
 * 手先姿勢の誤差（目標 − 現在、基準座標系表記）。
 * rotation は R_err = R_target·R_currentᵀ の回転ベクトル（軸 × 角度 [rad]）。
 */
export function poseError(current: Matrix, target: Matrix): { position: Vec3; rotation: Vec3; positionMm: number; angleDeg: number } {
  const position: Vec3 = [target[3] - current[3], target[7] - current[7], target[11] - current[11]];
  // R = Rt · Rcᵀ
  const R = (r: number, c: number): number => target[r * 4] * current[c * 4] + target[r * 4 + 1] * current[c * 4 + 1] + target[r * 4 + 2] * current[c * 4 + 2];
  const r00 = R(0, 0), r11 = R(1, 1), r22 = R(2, 2);
  const skew = [R(2, 1) - R(1, 2), R(0, 2) - R(2, 0), R(1, 0) - R(0, 1)];
  // acos は 0°付近で精度が落ちるため atan2(sinθ, cosθ) で求める（|skew| = 2 sinθ）
  const angle = Math.atan2(norm3(skew) / 2, (r00 + r11 + r22 - 1) / 2);
  let rotation: Vec3;
  if (angle < 1e-9) rotation = [0, 0, 0];
  else if (Math.PI - angle > 1e-4) {
    const k = angle / (2 * Math.sin(angle));
    rotation = [skew[0] * k, skew[1] * k, skew[2] * k];
  } else {
    // θ ≈ π: 対角成分から軸を求め、符号は反対称成分に合わせる
    const axis = [Math.sqrt(Math.max(0, (r00 + 1) / 2)), Math.sqrt(Math.max(0, (r11 + 1) / 2)), Math.sqrt(Math.max(0, (r22 + 1) / 2))];
    const big = axis.indexOf(Math.max(...axis));
    const ref = [R(0, 1) + R(1, 0), R(0, 2) + R(2, 0), R(1, 2) + R(2, 1)]; // 2·a_i·a_j の組
    if (big === 0) { axis[1] = Math.sign(ref[0] || 1) * axis[1]; axis[2] = Math.sign(ref[1] || 1) * axis[2]; }
    else if (big === 1) { axis[0] = Math.sign(ref[0] || 1) * axis[0]; axis[2] = Math.sign(ref[2] || 1) * axis[2]; }
    else { axis[0] = Math.sign(ref[1] || 1) * axis[0]; axis[1] = Math.sign(ref[2] || 1) * axis[1]; }
    if (axis[0] * skew[0] + axis[1] * skew[1] + axis[2] * skew[2] < 0) axis.forEach((v, i) => axis[i] = -v);
    const len = norm3(axis) || 1;
    rotation = [axis[0] / len * angle, axis[1] / len * angle, axis[2] / len * angle];
  }
  return { position, rotation, positionMm: norm3(position), angleDeg: angle / DEG };
}

/** 対称行列の固有値（ヤコビ回転法。k ≤ 12 程度の小行列用） */
export function symmetricEigenvalues(input: number[][]): number[] {
  const k = input.length;
  const a = input.map(row => [...row]);
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < k; p++) for (let q = p + 1; q < k; q++) off += a[p][q] * a[p][q];
    if (off < 1e-22) break;
    for (let p = 0; p < k; p++) for (let q = p + 1; q < k; q++) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let r = 0; r < k; r++) {
        const arp = a[r][p], arq = a[r][q];
        a[r][p] = c * arp - s * arq; a[r][q] = s * arp + c * arq;
      }
      for (let r = 0; r < k; r++) {
        const apr = a[p][r], aqr = a[q][r];
        a[p][r] = c * apr - s * aqr; a[q][r] = s * apr + c * aqr;
      }
    }
  }
  return a.map((row, i) => row[i]);
}
/** 連立一次方程式 A x = b（部分ピボット付きガウス消去） */
function solveLinear(A: number[][], b: number[]): number[] {
  const k = b.length;
  const m = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < k; col++) {
    let pivot = col;
    for (let r = col + 1; r < k; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const d = m[col][col];
    if (Math.abs(d) < 1e-12) throw new Error("singular system");
    for (let r = col + 1; r < k; r++) {
      const f = m[r][col] / d;
      if (f) for (let c = col; c <= k; c++) m[r][c] -= f * m[col][c];
    }
  }
  const x = Array<number>(k).fill(0);
  for (let r = k - 1; r >= 0; r--) {
    let s = m[r][k];
    for (let c = r + 1; c < k; c++) s -= m[r][c] * x[c];
    x[r] = s / m[r][r];
  }
  return x;
}

/**
 * 減衰最小二乗（DLS）: dq = Jᵀ (J Jᵀ + λ² I)⁻¹ e  ≡ (JᵀJ + λ² I)⁻¹ Jᵀ e。
 * 小さい方の次元で解く。active=false の列は使わない（dq=0）。
 * 戻り値の sigmaMin は J の最小特異値（行数 > 有効列数なら列空間の最小特異値）。
 */
export function dampedLeastSquares(J: number[][], e: number[], lambda: number, active?: boolean[]): { dq: number[]; sigmaMin: number } {
  const rows = J.length, n = J[0]?.length ?? 0;
  const cols = [...Array(n).keys()].filter(i => !active || active[i]);
  const dq = Array<number>(n).fill(0);
  if (!cols.length || !rows) return { dq, sigmaMin: 0 };
  const lam2 = lambda * lambda;
  if (rows <= cols.length) {
    const A = Array.from({ length: rows }, (_, r) => Array.from({ length: rows }, (_, c) => cols.reduce((s, j) => s + J[r][j] * J[c][j], 0)));
    const sigmaMin = Math.sqrt(Math.max(0, Math.min(...symmetricEigenvalues(A))));
    A.forEach((row, i) => row[i] += Math.max(lam2, 1e-9));
    const y = solveLinear(A, e);
    for (const j of cols) dq[j] = y.reduce((s, v, r) => s + J[r][j] * v, 0);
    return { dq, sigmaMin };
  }
  const k = cols.length;
  const A = Array.from({ length: k }, (_, a) => Array.from({ length: k }, (_, b) => J.reduce((s, row) => s + row[cols[a]] * row[cols[b]], 0)));
  const sigmaMin = Math.sqrt(Math.max(0, Math.min(...symmetricEigenvalues(A))));
  A.forEach((row, i) => row[i] += Math.max(lam2, 1e-9));
  const g = cols.map(j => J.reduce((s, row, r) => s + row[j] * e[r], 0));
  solveLinear(A, g).forEach((v, a) => dq[cols[a]] = v);
  return { dq, sigmaMin };
}

export interface ResolvedRateOptions {
  /** 制御周期 [s] */
  dt: number;
  /** 手先誤差のフィードバックゲイン Kp [1/s]（v = Kp·e） */
  gain: number;
  /** 手先並進速度の上限 [mm/s] */
  maxLinearMmS: number;
  /** 手先角速度の上限 [deg/s] */
  maxAngularDegS: number;
  /** 関節速度の上限 [deg/s]（超える場合は全関節を同じ比率で減速し、手先の進行方向を保つ） */
  maxJointDegS: number;
  /** true = 位置 + 姿勢（6 自由度）、false = 位置のみ（3 自由度） */
  orientation: boolean;
  /** 姿勢誤差を長さに換算する係数 [mm/rad]（位置と姿勢の重み付け） */
  orientationScaleMm: number;
  /** 特異点近傍での最大減衰 λmax [mm]（最小特異値が singularThresholdMm 未満で 0→λmax に増える） */
  dampingMm: number;
  /** 特異点近傍とみなす最小特異値 [mm/rad] */
  singularThresholdMm: number;
}
export interface ResolvedRateResult {
  /** 1 ステップ後の関節角 [deg]（可動範囲でクランプ済み） */
  qDeg: number[];
  /** 関節速度 [deg/s] */
  qDotDegS: number[];
  /** ステップ前の手先誤差 */
  positionErrorMm: number;
  orientationErrorDeg: number;
  /** ヤコビ行列（制御に使う行・有効列）の最小特異値 [mm/rad] */
  sigmaMin: number;
  /** 使った減衰 λ [mm] */
  dampingMm: number;
  /** 可動範囲端で動きを止めた関節 */
  limited: boolean[];
}

/**
 * Resolved-Rate 制御の 1 ステップ。
 *   e = [p_t − p ; L·ω_err]、 v = Kp·e（並進・角速度の上限でクリップ）
 *   q̇ = J⁺_DLS · v（λ は最小特異値に応じて可変）、 q ← q + q̇·dt
 * 可動範囲端を越えようとする関節は固定して残りの関節で解き直す。
 */
export function resolvedRateStep(config: LabConfig, qDeg: ArrayLike<number>, target: Matrix, o: ResolvedRateOptions): ResolvedRateResult {
  const n = config.axes.length;
  const q = Array.from(qDeg);
  const current = pose(config, false, q);
  const err = poseError(current.matrices[n], target);
  const L = o.orientationScaleMm;
  const Jfull = jacobian(config, q);
  const J = o.orientation ? [...Jfull.slice(0, 3), ...Jfull.slice(3).map(row => row.map(v => v * L))] : Jfull.slice(0, 3);
  // 目標手先速度（指数収束 + 上限）
  const gain = Math.min(Math.max(0, o.gain), 1 / Math.max(1e-6, o.dt));
  const scaleTo = (v: Vec3, max: number): Vec3 => { const s = norm3(v); return s > max && s > 0 ? v.map(x => x * max / s) as Vec3 : v; };
  const v = scaleTo(err.position.map(x => x * gain) as Vec3, o.maxLinearMmS);
  const w = scaleTo(err.rotation.map(x => x * gain) as Vec3, o.maxAngularDegS * DEG);
  const task = o.orientation ? [...v, ...w.map(x => x * L)] : v;

  const active = config.axes.map(a => a.enabled);
  const limited = Array<boolean>(n).fill(false);
  let dq = Array<number>(n).fill(0), sigmaMin = 0, lambda = 0;
  for (let pass = 0; pass <= n; pass++) {
    // 可変減衰: σ_min が閾値未満のときだけ λ² = (1 − (σ/ε)²)·λmax²
    const probe = dampedLeastSquares(J, task, 0, active);
    sigmaMin = probe.sigmaMin;
    const eps = Math.max(1e-9, o.singularThresholdMm);
    lambda = sigmaMin < eps ? o.dampingMm * Math.sqrt(1 - (sigmaMin / eps) ** 2) : 0;
    dq = lambda > 0 ? dampedLeastSquares(J, task, lambda, active).dq : probe.dq;
    // 可動範囲を越える関節を固定して解き直す
    let changed = false;
    config.axes.forEach((axis, i) => {
      if (!active[i]) return;
      const next = q[i] + dq[i] / DEG * o.dt;
      if ((next > axis.joint.maxDeg && dq[i] > 0) || (next < axis.joint.minDeg && dq[i] < 0)) {
        if (Math.abs(q[i] - (dq[i] > 0 ? axis.joint.maxDeg : axis.joint.minDeg)) < 1e-6) { active[i] = false; limited[i] = true; changed = true; }
      }
    });
    if (!changed) break;
  }
  // 関節速度の上限（全関節同比率で減速）
  let qDot = dq.map(x => x / DEG);
  const peak = Math.max(0, ...qDot.map(Math.abs));
  if (peak > o.maxJointDegS) qDot = qDot.map(x => x * o.maxJointDegS / peak);
  const next = config.axes.map((axis, i) => {
    const value = q[i] + qDot[i] * o.dt;
    if (value >= axis.joint.maxDeg) { if (qDot[i] > 0) limited[i] = true; return axis.joint.maxDeg; }
    if (value <= axis.joint.minDeg) { if (qDot[i] < 0) limited[i] = true; return axis.joint.minDeg; }
    return value;
  });
  return {
    qDeg: next, qDotDegS: next.map((value, i) => (value - q[i]) / o.dt),
    positionErrorMm: err.positionMm, orientationErrorDeg: err.angleDeg,
    sigmaMin, dampingMm: lambda, limited
  };
}
