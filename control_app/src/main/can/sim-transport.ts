import { EventEmitter } from "node:events";
import {
  BROADCAST_DISABLE, BROADCAST_ESTOP, BROADCAST_STOP, CAN_ID_BROADCAST, CAN_ID_FAULT_BASE, CAN_ID_REQUEST_BASE,
  CAN_ID_RESPONSE_BASE, CMD, DEVICE_ID, OP_BAD_REQUEST, OP_READ, OP_READ_RESP, OP_WRITE, OP_WRITE_RESP, REG,
  SETTING_REGISTERS, decodeValue, encodeValue, typeSize, type CanFrame, type CanTransport
} from "./protocol";

/**
 * 擬似 CAN トランスポート：ノードのレジスタと状態機械を模擬する（実機なしの試験用、CONTROL_APP_REQUIREMENTS.md §3.4）。
 * 正確な物理挙動ではなく、プロトコル・状態遷移・受付条件の確認が目的。
 */

const SETTING_RANGE: Record<string, [number, number]> = {
  RUN_CURRENT: [250, 3000], HOLD_CURRENT: [250, 3000], MICROSTEP: [1, 32], FLAGS: [0, 0x1f], COMM_TIMEOUT: [0, 65535],
  MAX_SPEED: [1, 100000], ACCEL: [1, 10000000], DECEL: [1, 10000000], START_SPEED: [1, 100000], JOG_SPEED: [1, 100000],
  HOLD_DELAY: [0, 65535], STEPS_PER_REV: [1, 65535], GEAR_RATIO: [1, 1000], SENSOR_OFFSET: [0, 4095],
  PA7_MODE: [0, 2], J10_MODE: [0, 2], HOME_SPEED: [1, 65535],
  VM_UV_FAST_MV: [1000, 27000], VM_UV_SLOW_MV: [1000, 27000], VM_UV_SLOW_MS: [10, 60000], VM_UV_FAST_MS: [10, 60000]
};

export class SimNode {
  state = 1;
  fault = 0;
  position = 0;
  speed = 0;
  mode: "idle" | "move" | "vel" | "home" = "idle";
  target = 0;
  runSpeed = 0;
  reached = false;
  holdTicks = 0;
  inputStatus = 0;
  configStatus = 0x01;
  sensorSynced = true;
  sensorValid = true;
  /** センサとステップ位置のずれ（脱調の模擬）[°] */
  sensorErrorDeg = 0;
  homingTicks = 0;
  vmMv = 24000;
  settings: Record<string, number> = {
    RUN_CURRENT: 1000, HOLD_CURRENT: 500, MICROSTEP: 16, FLAGS: 0x02, COMM_TIMEOUT: 0, MAX_SPEED: 3200,
    ACCEL: 16000, DECEL: 16000, START_SPEED: 200, JOG_SPEED: 1600, HOLD_DELAY: 500, STEPS_PER_REV: 200,
    GEAR_RATIO: 20, SENSOR_OFFSET: 0, PA7_MODE: 1, J10_MODE: 0, HOME_SPEED: 800,
    VM_UV_FAST_MV: 6000, VM_UV_SLOW_MV: 8500, VM_UV_SLOW_MS: 1000, VM_UV_FAST_MS: 100
  };
  respond = true;

  constructor(readonly nodeId: number, shaftDeg = 0) {
    this.position = Math.round(shaftDeg * this.stepsPerRev() / 360);
  }

  stepsPerRev(): number {
    return this.settings.GEAR_RATIO * this.settings.STEPS_PER_REV * this.settings.MICROSTEP;
  }

  /** 出力軸角度（原点からの符号付き、−180〜+180°。ノード FW requirements 0.15 FR-POS-05） */
  shaftDeg(): number {
    return ((((this.position * 360 / this.stepsPerRev()) + this.sensorErrorDeg + 180) % 360 + 360) % 360) - 180;
  }

  tick(dt: number): void {
    if (this.state !== 2) { this.speed = 0; this.mode = "idle"; return; }
    const max = this.settings.MAX_SPEED;
    if (this.mode === "vel") this.speed = this.runSpeed;
    else if (this.mode === "move") {
      const remaining = this.target - this.position;
      if (Math.abs(remaining) <= max * dt) {
        this.position = this.target; this.speed = 0; this.mode = "idle"; this.reached = true; this.holdTicks = 0; return;
      }
      this.speed = Math.sign(remaining) * max;
    } else if (this.mode === "home") {
      this.speed = -this.settings.HOME_SPEED;
      if (++this.homingTicks > 10) {
        this.position = 0; this.speed = 0; this.mode = "idle"; this.inputStatus = (this.inputStatus & ~0x04) | 0x08; return;
      }
    } else { this.speed = 0; this.holdTicks++; }
    this.position += Math.round(this.speed * dt);
  }

  /** レジスタ空間のバイトを返す（読み出し） */
  readByte(addr: number): number {
    const bytes = new Map<number, number>();
    const put = (at: number, type: Parameters<typeof encodeValue>[0], value: number): void => {
      encodeValue(type, value).forEach((b, i) => bytes.set(at + i, b));
    };
    const moving = this.mode !== "idle" && this.state === 2;
    let status = 0x04;
    if (moving) status |= 0x01;
    if (this.state === 2 && !moving && this.holdTicks > 5) status |= 0x40;
    if (this.reached && !moving) status |= 0x80;
    put(0x00, "u8", DEVICE_ID); put(0x01, "u8", 0); put(0x02, "u8", 4); put(0x03, "u8", this.nodeId);
    put(0x04, "u8", this.state); put(0x05, "u8", this.fault); put(0x06, "u8", status); put(0x07, "u8", 0);
    put(0x08, "i32", this.position); put(0x0c, "i32", this.speed);
    put(0x10, "u16", this.vmMv); put(0x12, "i16", 300 + this.nodeId * 10); put(0x14, "i16", 350); put(0x16, "u16", 0xffff);
    put(0x18, "u8", this.configStatus);
    put(0x19, "u8", this.sensorValid ? (0x01 | (this.sensorSynced ? 0x10 : 0)) : 0x08);
    const shaft = this.shaftDeg();
    put(0x1a, "u16", this.sensorValid ? ((Math.round(shaft * 4096 / 360) % 4096) + 4096) % 4096 : 0xffff);
    put(0x1c, "i16", this.sensorValid ? Math.min(17999, Math.round(shaft * 100)) : -0x8000);
    put(0x1e, "u8", this.inputStatus);
    for (const reg of SETTING_REGISTERS) put(reg.addr, reg.type, this.settings[reg.name]);
    put(0x5c, "i32", 0);
    return bytes.get(addr) ?? 0xff;
  }

  /** 書き込み。戻り値は CMD_RESULT */
  write(reg: number, data: Uint8Array): number {
    const stopped = this.mode === "idle";
    const setting = SETTING_REGISTERS.find(r => r.addr === reg);
    if (setting) {
      if (data.length !== typeSize(setting.type)) return 2;
      const value = decodeValue(setting.type, data);
      const [min, max] = SETTING_RANGE[setting.name];
      if (value < min || value > max) return 2;
      if (setting.name === "MICROSTEP" && ![1, 2, 4, 8, 16, 32].includes(value)) return 2;
      if ((setting.name === "MICROSTEP" || setting.name === "J10_MODE") && !stopped) return 1;
      // 書いた結果が FAST < SLOW にならないものはノードが INVALID で拒否する
      if (setting.name === "VM_UV_FAST_MV" && value >= this.settings.VM_UV_SLOW_MV) return 2;
      if (setting.name === "VM_UV_SLOW_MV" && value <= this.settings.VM_UV_FAST_MV) return 2;
      this.settings[setting.name] = value;
      this.configStatus |= 0x02;
      return 0;
    }
    const i32 = (): number => decodeValue("i32", data);
    const motionOk = this.state === 2 && this.mode !== "home";
    switch (reg) {
      case REG.MOVE_ABS: if (data.length !== 4) return 2; if (!motionOk) return 1; this.mode = "move"; this.target = i32(); this.reached = false; return 0;
      case REG.MOVE_REL: if (data.length !== 4) return 2; if (!motionOk) return 1; this.mode = "move"; this.target = this.position + i32(); this.reached = false; return 0;
      case REG.RUN_SPEED:
        if (data.length !== 4) return 2;
        if (i32() === 0) { if (this.mode === "vel") this.mode = "idle"; return 0; }
        if (!motionOk) return 1; this.mode = "vel"; this.runSpeed = i32(); this.reached = false; return 0;
      case REG.SET_POSITION: if (data.length !== 4) return 2; if (!stopped) return 1; this.position = i32(); return 0;
      case REG.COMMAND: return this.command(data[0]);
      default: return 2;
    }
  }

  command(cmd: number): number {
    const stopped = this.mode === "idle";
    switch (cmd) {
      case CMD.ENABLE: if (this.state !== 1) return 1; this.state = 2; this.holdTicks = 0; return 0;
      case CMD.DISABLE: if (this.state !== 2) return 1; this.state = 1; this.mode = "idle"; return 0;
      case CMD.STOP: case CMD.ESTOP: this.mode = "idle"; this.speed = 0; return 0;
      case CMD.CLEAR_FAULT: if (this.state !== 3) return 1; this.state = 1; this.fault = 0; return 0;
      case CMD.RESET_ELEC_ANGLE: return 0;
      case CMD.SAVE_SETTINGS: case CMD.LOAD_SETTINGS: if (!stopped) return 1; this.configStatus &= ~0x02; return 0;
      case CMD.FACTORY_SETTINGS: if (!stopped) return 1; this.configStatus |= 0x02; return 0;
      case CMD.SYNC_POSITION:
        if (!stopped) return 1;
        if (!this.sensorValid) return 3;
        this.position = Math.round(this.shaftDeg() * this.stepsPerRev() / 360); this.sensorErrorDeg = 0; this.sensorSynced = true; return 0;
      case CMD.HOME_NEG: case CMD.HOME_POS:
        if (this.settings.J10_MODE !== 2 || this.state !== 2 || !stopped) return 1;
        this.mode = "home"; this.homingTicks = 0; this.inputStatus = (this.inputStatus & ~0x18) | 0x04; return 0;
      default: return 2;
    }
  }
}

export class SimCanTransport extends EventEmitter implements CanTransport {
  readonly nodes = new Map<number, SimNode>();
  private timer?: NodeJS.Timeout;
  private openState = false;
  /** 送信フレームの記録（試験用） */
  readonly sent: CanFrame[] = [];
  latencyMs = 1;
  failOpen = false;

  constructor(nodeIds: number[] = [0, 1, 2], private readonly tickMs = 20) {
    super();
    nodeIds.forEach((id, i) => this.nodes.set(id, new SimNode(id, 150 - i * 40))); // 出力軸角度は符号付き −180〜+180°
  }

  get isOpen(): boolean { return this.openState; }

  async open(): Promise<void> {
    if (this.failOpen) throw new Error("擬似アダプタ: 開けません");
    this.openState = true;
    this.timer = setInterval(() => { for (const node of this.nodes.values()) node.tick(this.tickMs / 1000); }, this.tickMs);
  }

  async close(): Promise<void> {
    if (!this.openState) return;
    this.openState = false;
    if (this.timer) clearInterval(this.timer);
    this.emit("closed");
  }

  /** 試験用：アダプタが抜かれた */
  unplug(): void {
    this.openState = false;
    if (this.timer) clearInterval(this.timer);
    this.emit("closed");
  }

  /** 試験用：FAULT にして異常通知を送る */
  fault(nodeId: number, bits: number): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.state = 3; node.fault = bits; node.mode = "idle";
    this.reply({ id: CAN_ID_FAULT_BASE + nodeId, data: Uint8Array.of(3, bits) });
  }

  async send(frame: CanFrame): Promise<void> {
    if (!this.openState) throw new Error("擬似アダプタが開いていません");
    this.sent.push({ id: frame.id, data: Uint8Array.from(frame.data) });
    if (this.sent.length > 5000) this.sent.splice(0, 1000);
    if (frame.id === CAN_ID_BROADCAST) {
      const cmd = frame.data[0];
      for (const node of this.nodes.values()) {
        if (cmd === BROADCAST_STOP || cmd === BROADCAST_ESTOP) node.command(CMD.STOP);
        if (cmd === BROADCAST_DISABLE && node.state === 2) node.command(CMD.DISABLE);
      }
      return;
    }
    const nodeId = frame.id - CAN_ID_REQUEST_BASE;
    const node = this.nodes.get(nodeId);
    if (!node || !node.respond) return;
    const [op, reg] = frame.data;
    const respond = (data: number[]): void => this.reply({ id: CAN_ID_RESPONSE_BASE + nodeId, data: Uint8Array.from(data) });
    if (op === OP_READ && frame.data.length === 3) {
      const len = frame.data[2];
      if (len < 1 || len > 6) { respond([OP_BAD_REQUEST, reg, 2]); return; }
      respond([OP_READ_RESP, reg, ...Array.from({ length: len }, (_, i) => node.readByte(reg + i))]);
    } else if (op === OP_WRITE && frame.data.length >= 3) {
      respond([OP_WRITE_RESP, reg, node.write(reg, frame.data.subarray(2))]);
    } else {
      respond([OP_BAD_REQUEST, reg ?? 0, 2]);
    }
  }

  private reply(frame: CanFrame): void {
    setTimeout(() => { if (this.openState) this.emit("frame", frame); }, this.latencyMs);
  }
}
