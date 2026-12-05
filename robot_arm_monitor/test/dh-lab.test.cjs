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
test('actual pose from node motor angles, alignment helpers', async () => {
  const c = config();
  c.axes[1].motor.zeroDeg = 10; c.axes[1].motor.direction = -1; c.axes[1].motor.gearRatio = 2;
  const inputs = c.axes.map((_, i) => ({ label: `A${i}`, motorDeg: i === 1 ? -50 : i === 5 ? null : 0, note: i === 5 ? '未接続' : '' }));
  const result = model.actualPose(c, inputs);
  near(result.axes[1].qDeg, 30); // 0 + (-1) * (-50 - 10) / 2
  assert.equal(result.axes[5].qDeg, null); assert.equal(result.axes[5].note, '未接続');
  assert.equal(result.complete, false);
  const expected = config(); expected.axes[1].qDeg = 30;
  result.pose.end.forEach((v, i) => near(v, model.pose(expected).end[i]));
  // 範囲外でもクランプしない
  const wide = model.actualPose(config(), [{ label: 'A0', motorDeg: 150 }]);
  near(wide.axes[0].qDeg, 150); assert.equal(wide.axes[0].outOfRange, true);

  const folder = await mkdtemp(path.join(tmpdir(), 'dh-actual-'));
  try {
    const service = new DhLabService(folder); await service.init();
    const motors = service.getState().config.axes.map((_, i) => ({ label: `A${i}`, motorDeg: 5 * (i + 1) }));
    let state = await service.adoptActual(motors);
    state.config.axes.forEach((a, i) => near(a.qDeg, 5 * (i + 1)));
    await service.edit(2, 'q', 0);
    state = await service.zeroFromActual(motors.map(m => ({ ...m, motorDeg: 40 })));
    near(state.config.axes[2].motor.zeroDeg, 40);
    near(service.actual(motors.map(m => ({ ...m, motorDeg: 40 }))).axes[2].qDeg, 0);
    await assert.rejects(service.adoptActual([]), /取得できる軸/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
