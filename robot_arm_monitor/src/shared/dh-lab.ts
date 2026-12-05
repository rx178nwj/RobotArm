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

/** 実機（CAN ノード）から得た 1 軸分のモーター角度 */
export interface ActualAxisInput { label: string; motorDeg: number | null; note?: string }
export interface ActualAxis { label: string; motorDeg: number | null; qDeg: number | null; outOfRange: boolean; note: string }
export interface ActualPose { axes: ActualAxis[]; pose: Pose; complete: boolean }
/**
 * 実機のモーター角度 → 関節角 q（Lab の motor zero / direction / gearRatio で換算）→ 順運動学。
 * 角度が取れない軸は目標 q のまま描く（complete=false）。可動範囲外でもクランプせず実際の姿勢を出す。
 */
export function actualPose(config: LabConfig, inputs: ActualAxisInput[]): ActualPose {
  const axes = config.axes.map((axis, i): ActualAxis => {
    const input = inputs[i];
    const motorDeg = input && typeof input.motorDeg === "number" && Number.isFinite(input.motorDeg) ? input.motorDeg : null;
    const qDeg = motorDeg === null ? null : jointFromMotor(motorDeg, axis);
    const outOfRange = qDeg !== null && (qDeg < axis.joint.minDeg - 1e-9 || qDeg > axis.joint.maxDeg + 1e-9);
    return { label: input?.label ?? "未割当", motorDeg, qDeg, outOfRange, note: motorDeg === null ? (input?.note || "角度なし") : [input.note, outOfRange ? "可動範囲外" : ""].filter(Boolean).join(" · ") };
  });
  return { axes, pose: pose(config, false, axes.map(a => a.qDeg)), complete: axes.every(a => a.qDeg !== null) };
}
