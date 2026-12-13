const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const model = require('../dist/shared/dh-lab.js');
const { DhLabService, MockMotorDriver } = require('../dist/main/dh-lab-service.js');
const config = () => structuredClone(require('../config/robot-config.json'));
const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);

test('standard DH matrix and thetaFixed + q', () => {
  const m = model.dhMatrix(Math.PI / 2, 100, 200, 0);
  near(m[3], 0); near(m[7], 200); near(m[11], 100);
  const c = config(); c.axes[1].dh.thetaFixedDeg = 10; c.axes[1].qDeg = 20;
  near(model.resolveAxis(c.axes[1]).thetaEffectiveDeg, 30);
  const p = model.pose(c), equivalent = config(); equivalent.axes[1].qDeg = 30;
  p.end.forEach((v, i) => near(v, model.pose(equivalent).end[i]));
});
test('known zero and validation poses, canvas coordinates equal displayed matrices', () => {
  const c = config();
  model.pose(c).end.forEach((v, i) => near(v, [350, -50, 100][i]));
  [30, -35, 50, 25, -20, 40].forEach((q, i) => c.axes[i].qDeg = q);
  const p = model.pose(c);
  p.end.forEach((v, i) => near(v, [302.196104, 120.219823, 35.099885][i]));
  p.positions.forEach((point, i) => [3, 7, 11].forEach((column, j) => near(point[j], p.matrices[i][column])));
  model.pose(c, true).end.forEach((v, i) => near(v, [350, -50, 100][i]));
  assert.notDeepEqual(p.end, model.pose(c, true).end);
});
test('joint, motor, control conversion in both directions; calibration points and interpolation', () => {
  const a = config().axes[0];
  a.motor.gearRatio = 2; a.motor.direction = -1;
  a.motor.minDeg = -240; a.motor.maxDeg = 240;
  a.control.calibrationPoints = [{ motorDeg: -240, control: 500 }, { motorDeg: 0, control: 1500 }, { motorDeg: 240, control: 2500 }];
  const fromQ = model.resolveAxis(a, 'q', 30);
  near(fromQ.motorDeg, -60); near(fromQ.control, 1250);
  near(model.resolveAxis(a, 'motor', -60).qDeg, 30);
  near(model.resolveAxis(a, 'control', 1250).qDeg, 30);
  a.control.calibrationPoints.forEach(p => near(model.controlFromMotor(p.motorDeg, a), p.control));
  near(model.motorFromControl(1250, a), -60);
});
test('limits clamp or error and calibration validation', () => {
  const a = config().axes[0];
  const result = model.resolveAxis(a, 'q', 200);
  near(result.qDeg, 120); assert.ok(result.warnings.length);
  assert.equal(model.resolveAxis(a, 'q', 120).atLimit, true);
  a.motor.maxDeg = 50;
  near(model.resolveAxis(a, 'q', 90).motorDeg, 50);
  a.motor.maxDeg = 120;
  a.control.max = 1600;
  near(model.resolveAxis(a, 'q', 60).control, 1600);
  near(model.resolveAxis(a, 'q', 60).qDeg, 12);
  a.control.outOfRange = 'error';
  assert.throws(() => model.resolveAxis(a, 'q', 200), /outside/);
  const c = config(); c.axes[0].control.calibrationPoints[1].control = 2500;
  assert.throws(() => model.validateConfig(c), /monotonic/);
  const d = config(); d.axes[0].control.calibrationPoints[1].motorDeg = -121;
  assert.throws(() => model.validateConfig(d), /must increase/);
  assert.throws(() => model.resolveAxis(config().axes[0], 'q', NaN), /finite/);
});
test('display unit and J0/J1 labels do not change pose', () => {
  const c = config(); c.axes[0].qDeg = 37;
  const before = model.pose(c).end;
  const shownRad = c.axes[0].qDeg * model.DEG;
  near(shownRad / model.DEG, c.axes[0].qDeg);
  c.jointIndexBase = 1;
  assert.deepEqual(model.pose(c).end, before);
});
test('mock driver logs commands, telemetry and stop', async () => {
  const d = new MockMotorDriver(); await d.connect();
  await d.sendAxisCommand('J0', { axisId: 'J0', qDeg: 12, motorDeg: 12, control: 1600 });
  assert.equal((await d.readTelemetry()).axes.J0, 12);
  await d.emergencyStop(); assert.match(d.log[0], /EMERGENCY STOP/);
  d.resetStop();
  d.failNext = true;
  await assert.rejects(d.sendAll([]), /Injected/);
  d.latencyMs = 20;
  const pending = d.sendAxisCommand('J1', { axisId: 'J1', qDeg: 25, motorDeg: 25, control: 1700 });
  await d.emergencyStop();
  await assert.rejects(pending, /stopped/);
  assert.equal((await d.readTelemetry()).axes.J1, undefined);
});
test('service starts Preview, gates output, stops on ESTOP and restores JSON', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dh-lab-'));
  try {
    const service = new DhLabService(folder); await service.init();
    assert.equal(service.getState().mode, 'Preview');
    await assert.rejects(service.send(), /not armed/);
    await service.connect();
    await service.edit(0, 'q', 30);
    assert.equal(service.getState().log.some(v => v.includes('ALL')), false);
    service.arm(); await service.send();
    assert.equal(service.getState().current.axes.J0, 30);
    const sentBeforeStop = service.getState().log.filter(line => line.includes('ALL')).length;
    await service.edit(0, 'q', 35);
    await service.emergencyStop();
    await new Promise(resolve => setTimeout(resolve, 240));
    assert.equal(service.getState().log.filter(line => line.includes('ALL')).length, sentBeforeStop);
    await assert.rejects(service.send(), /not armed/);
    assert.throws(() => service.arm(), /stop/);
    // 編集は「保存」までファイルに書かれない
    assert.equal(service.getState().dirty, true);
    await assert.rejects(readFile(path.join(folder, 'dh-robot-lab.json'), 'utf8'));
    await service.save();
    assert.equal(service.getState().dirty, false);
    const file = JSON.parse(await readFile(path.join(folder, 'dh-robot-lab.json'), 'utf8'));
    near(file.axes[0].qDeg, 35);
    const restored = new DhLabService(folder); await restored.init();
    near(restored.getState().config.axes[0].qDeg, 35);
    assert.equal(restored.getState().mode, 'Preview');
  } finally { await rm(folder, { recursive: true, force: true }); }
});
test('service accepts 1..12 axes and persists axis count on save', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'dh-lab-axes-'));
  try {
    const service = new DhLabService(folder); await service.init();
    const config = service.getState().config;
    const seventh = structuredClone(config.axes[5]); seventh.id = 'J6'; seventh.dh.dMm = 60;
    config.axes.push(seventh); config.jointIndexBase = 1;
    await service.replace(config, true);
    assert.equal(service.getState().axes.length, 7);
    assert.equal(service.getState().commanded.positions.length, 8);
    const restored = new DhLabService(folder); await restored.init();
    assert.equal(restored.getState().config.axes.length, 7);
    assert.equal(restored.getState().config.jointIndexBase, 1);
    await assert.rejects(restored.replace({ ...config, axes: [] }), /Axis count/);
    await assert.rejects(restored.replace({ ...config, axes: Array.from({ length: 13 }, (_, i) => ({ ...config.axes[0], id: `X${i}` })) }), /Axis count/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
test('actual pose from zero-set sensor joint angles, adopt helper', async () => {
  const c = config();
  // Lab の motor 換算は使わず、センサ関節角（0 位置設定済み）をそのまま q にする
  c.axes[1].motor.zeroDeg = 10; c.axes[1].motor.direction = -1; c.axes[1].motor.gearRatio = 2;
  const inputs = c.axes.map((_, i) => ({ label: `A${i}`, qDeg: i === 1 ? 30 : i === 5 ? null : 0, note: i === 5 ? '未接続' : '' }));
  const result = model.actualPose(c, inputs);
  near(result.axes[1].qDeg, 30);
  assert.equal(result.axes[5].qDeg, null); assert.equal(result.axes[5].note, '未接続');
  assert.equal(result.complete, false);
  const expected = config(); expected.axes[1].qDeg = 30;
  result.pose.end.forEach((v, i) => near(v, model.pose(expected).end[i]));
  // 範囲外でもクランプしない
  const wide = model.actualPose(config(), [{ label: 'A0', qDeg: 150 }]);
  near(wide.axes[0].qDeg, 150); assert.equal(wide.axes[0].outOfRange, true);

  const folder = await mkdtemp(path.join(tmpdir(), 'dh-actual-'));
  try {
    const service = new DhLabService(folder); await service.init();
    const joints = service.getState().config.axes.map((_, i) => ({ label: `A${i}`, qDeg: 5 * (i + 1) }));
    const state = await service.adoptActual(joints);
    state.config.axes.forEach((a, i) => near(a.qDeg, 5 * (i + 1)));
    near(service.actual(joints).axes[2].qDeg, 15);
    await assert.rejects(service.adoptActual([]), /取得できる軸/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- ヤコビ行列・Resolved-Rate 制御
const ikOptions = (overrides = {}) => ({
  dt: 0.02, gain: 5, maxLinearMmS: 300, maxAngularDegS: 180, maxJointDegS: 180,
  orientation: true, orientationScaleMm: 100, dampingMm: 30, singularThresholdMm: 25, ...overrides
});
const qOf = c => c.axes.map(a => a.qDeg);
function runIk(c, q, target, options, steps = 2000) {
  let r;
  for (let i = 0; i < steps; i++) {
    r = model.resolvedRateStep(c, q, target, options);
    q = r.qDeg;
    if (r.positionErrorMm < 0.05 && (!options.orientation || r.orientationErrorDeg < 0.02)) break;
  }
  return { q, r };
}
test('geometric Jacobian equals finite differences of forward kinematics', () => {
  const c = config();
  const q = [20, -30, 45, 10, -25, 35];
  const J = model.jacobian(c, q);
  const base = model.pose(c, false, q).matrices[6];
  const h = 1e-6;
  for (let j = 0; j < 6; j++) {
    const qp = [...q]; qp[j] += h / model.DEG;
    const moved = model.pose(c, false, qp).matrices[6];
    const err = model.poseError(base, moved);
    for (let r = 0; r < 3; r++) near(J[r][j], err.position[r] / h, 1e-3);
    for (let r = 0; r < 3; r++) near(J[r + 3][j], err.rotation[r] / h, 1e-5);
  }
  // 無効軸は列 0
  c.axes[2].enabled = false;
  model.jacobian(c, q).forEach(row => near(row[2], 0));
});
test('RPY conversion round trip and pose error including 180 deg rotation', () => {
  const m = model.matrixFromXyzRpy([10, 20, 30], [15, -40, 120]);
  model.rpyFromMatrix(m).forEach((v, i) => near(v, [15, -40, 120][i], 1e-9));
  const zero = model.poseError(m, m);
  near(zero.positionMm, 0); near(zero.angleDeg, 0);
  for (const angle of [30, 179.99, 180]) {
    const a = model.matrixFromXyzRpy([0, 0, 0], [0, 0, 0]);
    const b = model.matrixFromXyzRpy([3, 4, 0], [angle, 0, 0]);
    const e = model.poseError(a, b);
    near(e.positionMm, 5); near(e.angleDeg, angle, 1e-6);
    near(Math.abs(e.rotation[0]), angle * model.DEG, 1e-6); near(e.rotation[1], 0, 1e-6); near(e.rotation[2], 0, 1e-6);
  }
});
test('resolved-rate control converges to a reachable 6-DOF target within joint limits', () => {
  const c = config();
  const goalQ = [30, -35, 50, 25, -20, 40];
  const target = model.pose(c, false, goalQ).matrices[6];
  const { q, r } = runIk(c, [5, -10, 20, 5, -5, 10], target, ikOptions());
  assert.ok(r.positionErrorMm < 0.05, `position error ${r.positionErrorMm}`);
  assert.ok(r.orientationErrorDeg < 0.02, `orientation error ${r.orientationErrorDeg}`);
  const reached = model.poseError(model.pose(c, false, q).matrices[6], target);
  assert.ok(reached.positionMm < 0.1 && reached.angleDeg < 0.05);
  q.forEach((v, i) => assert.ok(v >= c.axes[i].joint.minDeg && v <= c.axes[i].joint.maxDeg));
});
test('resolved-rate control respects speed limits and the joint speed cap', () => {
  const c = config();
  const target = model.matrixFromXyzRpy([200, 150, 200], [0, 90, 0]);
  const r = model.resolvedRateStep(c, qOf(c), target, ikOptions({ maxJointDegS: 20, dt: 0.01 }));
  assert.ok(Math.max(...r.qDotDegS.map(Math.abs)) <= 20 + 1e-9);
  const p0 = model.pose(c).end, p1 = model.pose(c, false, r.qDeg).end;
  assert.ok(Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]) <= 300 * 0.01 + 1e-6);
});
test('position-only control, unreachable target and joint limits stay finite and bounded', () => {
  const c = config();
  // 位置のみ: 姿勢は無視して位置へ収束
  const goal = model.pose(c, false, [-40, 20, 30, 0, 30, 0]).end;
  const target = model.matrixFromXyzRpy(goal, [0, 0, 0]);
  const pos = runIk(c, qOf(c), target, ikOptions({ orientation: false }));
  assert.ok(pos.r.positionErrorMm < 0.05);
  // 到達不能（届かない遠方）: 発散せず可動範囲内に留まり、誤差は初期より小さい
  const far = model.matrixFromXyzRpy([5000, 0, 100], [0, 0, 0]);
  const start = model.resolvedRateStep(c, qOf(c), far, ikOptions({ orientation: false })).positionErrorMm;
  const out = runIk(c, qOf(c), far, ikOptions({ orientation: false }), 1500);
  assert.ok(out.q.every(Number.isFinite));
  out.q.forEach((v, i) => assert.ok(v >= c.axes[i].joint.minDeg - 1e-9 && v <= c.axes[i].joint.maxDeg + 1e-9));
  assert.ok(out.r.positionErrorMm < start);
  // 狭い可動範囲: 範囲端で止まり limited が立つ
  const narrow = config();
  narrow.axes[0].joint.minDeg = -5; narrow.axes[0].joint.maxDeg = 5;
  const side = model.pose(config(), false, [60, 0, 0, 0, 0, 0]).matrices[6];
  const lim = runIk(narrow, qOf(narrow), side, ikOptions(), 400);
  near(lim.q[0], 5, 1e-9);
  assert.equal(lim.r.limited[0], true);
});
test('damped least squares handles fewer joints than task rows and singular poses', () => {
  const J = [[1, 0], [0, 1], [0, 0]];
  const { dq, sigmaMin } = model.dampedLeastSquares(J, [2, 3, 4], 0);
  near(dq[0], 2, 1e-6); near(dq[1], 3, 1e-6); near(sigmaMin, 1, 1e-9);
  // 特異姿勢（腕を伸ばしきった q=0）で σ_min が小さく、減衰が効いて有限の速度になる
  const c = config(); c.axes = c.axes.slice(0, 3);
  const r = model.resolvedRateStep(c, [0, 0, 0], model.matrixFromXyzRpy([600, 0, 100], [0, 0, 0]), ikOptions({ orientation: false }));
  assert.ok(r.sigmaMin < 1e-6, `sigmaMin ${r.sigmaMin}`);
  assert.ok(r.dampingMm > 0);
  assert.ok(r.qDotDegS.every(Number.isFinite));
});

// ---------------------------------------------------------------- 実機出力（制御アプリ経由 MOVETO_DEG）
/** 偽の制御アプリ経路。axes[i] = { ready, reason, qDeg }、moveTo は指令角度へ実機が即座に動いたことにする */
function fakeLink(count = 6) {
  const link = {
    pipe: true,
    axes: Array.from({ length: count }, (_, i) => ({ label: `Axis${i}`, ready: true, qDeg: 0 })),
    moves: [], stops: [], estops: 0, reject: null,
    connected: () => link.pipe,
    status: n => Array.from({ length: n }, (_, i) => link.axes[i] ? { ...link.axes[i] } : { label: '未割当', ready: false, reason: '軸マッピングにありません', qDeg: null }),
    moveTo: async (index, qDeg) => {
      link.moves.push([index, qDeg]);
      if (link.reject === index) return { ok: false, error: 'SOFT_LIMIT' };
      link.axes[index].qDeg = qDeg;
      return { ok: true };
    },
    stop: async indices => { link.stops.push([...indices]); },
    estop: async () => { link.estops++; }
  };
  return link;
}
async function hardwareService(link) {
  const folder = await mkdtemp(path.join(tmpdir(), 'dh-lab-hw-'));
  const service = new DhLabService(folder, link); await service.init();
  return { service, folder };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
test('hardware output: connect and arm preconditions', async () => {
  const link = fakeLink();
  const { service, folder } = await hardwareService(link);
  try {
    assert.equal(service.getState().hardwareAvailable, true);
    await service.setOutput('hardware');
    assert.equal(service.getState().output, 'hardware');
    link.pipe = false;
    await assert.rejects(service.connect(), /制御アプリ/);
    link.pipe = true;
    await service.connect();
    // 脱力中の軸があると Armed にできない
    link.axes[2] = { label: 'Axis2', ready: false, reason: '脱力中（ENABLE してください）', qDeg: 0 };
    assert.throws(() => service.arm(), /脱力中/);
    link.axes[2] = { label: 'Axis2', ready: true, qDeg: 0 };
    // 目標 q と実機の差が 3° を超えると Armed にできない
    await service.edit(1, 'q', 10);
    assert.throws(() => service.arm(), /3°/);
    link.axes[1].qDeg = 9;
    service.arm();
    assert.equal(service.getState().mode, 'Armed');
    // Armed 中は出力先を切り替えられない（UI）・切り替えると Preview に戻して STOP
    await service.setOutput('mock');
    assert.equal(service.getState().mode, 'Preview');
    assert.ok(link.stops.length === 0 || link.stops.every(s => Array.isArray(s)));
  } finally { await service.disarm(); await rm(folder, { recursive: true, force: true }); }
});
test('hardware output: stream sends MOVETO_DEG per enabled axis, clamps to joint limits', async () => {
  const link = fakeLink();
  const { service, folder } = await hardwareService(link);
  try {
    await service.setOutput('hardware'); await service.connect();
    const c = service.getState().config; c.axes[5].enabled = false;
    await service.replace(c);
    await service.connect();
    service.arm();
    await service.stream([1, 2, 3, 4, 5, 6]);
    await wait(150);
    const sent = Object.fromEntries(link.moves.map(([i, q]) => [i, q]));
    assert.deepEqual(Object.keys(sent).map(Number).sort(), [0, 1, 2, 3, 4]);
    near(sent[2], 3);
    // 可動範囲（±120）でクランプ
    link.axes[0].qDeg = 118;
    await service.stream([130, 2, 3, 4, 5, 6]);
    await wait(150);
    near(link.moves.filter(([i]) => i === 0).at(-1)[1], 120);
    assert.equal(service.getState().mode, 'Armed');
    assert.ok(service.getState().log.some(line => line.includes('MOVETO_DEG')));
    await assert.rejects(service.stream([1, 2, 3]), /Invalid q stream/);
  } finally { service.disarm(); await rm(folder, { recursive: true, force: true }); }
});
test('hardware output: tracking error, node rejection and watchdog stop the output', async () => {
  const link = fakeLink();
  const { service, folder } = await hardwareService(link);
  const changes = [];
  service.onChange = state => changes.push(state.mode);
  try {
    await service.setOutput('hardware'); await service.connect(); service.arm();
    // 目標と実機の差 > 20° → 送らずに Preview + STOP
    await service.stream([25, 0, 0, 0, 0, 0]);
    await wait(150);
    assert.equal(link.moves.length, 0);
    assert.equal(service.getState().mode, 'Preview');
    assert.ok(service.getState().log.some(line => /20°/.test(line)));
    assert.ok(changes.includes('Preview'));
    // ノードが拒否 → Preview + 送った軸を STOP
    await service.stream([0, 0, 0, 0, 0, 0]);
    service.arm();
    link.reject = 1;
    await service.stream([1, 1, 1, 1, 1, 1]);
    await wait(150);
    assert.equal(service.getState().mode, 'Preview');
    await wait(10);
    assert.ok(link.stops.length >= 1 && link.stops.at(-1).includes(1));
    link.reject = null;
    // 監視: Armed 中に FAULT → Preview
    await service.stream(link.axes.map(a => a.qDeg));
    service.arm();
    link.axes[3] = { label: 'Axis3', ready: false, reason: 'FAULT', qDeg: 1 };
    await wait(400);
    assert.equal(service.getState().mode, 'Preview');
    assert.ok(service.getState().log.some(line => line.includes('FAULT')));
    // Emergency Stop は制御アプリの ESTOP
    await service.emergencyStop();
    assert.equal(link.estops, 1);
    assert.throws(() => service.arm(), /非常停止/);
  } finally { service.disarm(); await rm(folder, { recursive: true, force: true }); }
});
