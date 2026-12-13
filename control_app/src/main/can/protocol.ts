import type { EventEmitter } from "node:events";

/**
 * StepperMotorDriver-Node の CAN プロトコル定義。
 * 正はノード側 firmware/docs/can_interface.md §3〜§6、usb_interface.md 8.3〜8.5 章。
 */

export interface CanFrame {
  /** 標準 11bit ID */
  id: number;
  /** DLC = data.length（0〜8） */
  data: Uint8Array;
}

export interface CanTransport extends EventEmitter {
  open(): Promise<void>;
  close(): Promise<void>;
  /** バスへの送出完了（ACK 受領）で解決する */
  send(frame: CanFrame): Promise<void>;
  readonly isOpen: boolean;
  on(event: "frame", listener: (frame: CanFrame) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "busError", listener: (info: BusErrorInfo) => void): this;
  on(event: "closed", listener: () => void): this;
}

export interface BusErrorInfo {
  kind: "no_ack" | "error_frame" | "bus_off" | "restart";
  detail: string;
}

export const CAN_ID_BROADCAST = 0x000;
export const CAN_ID_FAULT_BASE = 0x080;
export const CAN_ID_REQUEST_BASE = 0x100;
export const CAN_ID_RESPONSE_BASE = 0x180;

export const OP_WRITE = 0x01;
export const OP_READ = 0x02;
export const OP_WRITE_RESP = 0x81;
export const OP_READ_RESP = 0x82;
export const OP_BAD_REQUEST = 0xff;

export const BROADCAST_DISABLE = 2;
export const BROADCAST_STOP = 3;
export const BROADCAST_ESTOP = 4;

export const DEVICE_ID = 0xa3;

export const REG = {
  DEVICE_ID: 0x00,
  STATE: 0x04,
  POSITION: 0x08,
  SPEED: 0x0c,
  VM_MV: 0x10,
  CONFIG_STATUS: 0x18,
  SENSOR_STATUS: 0x19,
  SHAFT_ANGLE: 0x1c,
  INPUT_STATUS: 0x1e,
  MOVE_ABS: 0x40,
  MOVE_REL: 0x44,
  RUN_SPEED: 0x48,
  SET_POSITION: 0x4c,
  COMMAND: 0x50,
  ENC_COUNT: 0x5c
} as const;

export const CMD = {
  ENABLE: 1,
  DISABLE: 2,
  STOP: 3,
  ESTOP: 4,
  CLEAR_FAULT: 5,
  RESET_ELEC_ANGLE: 6,
  SAVE_SETTINGS: 7,
  LOAD_SETTINGS: 8,
  FACTORY_SETTINGS: 9,
  SYNC_POSITION: 10,
  HOME_NEG: 11,
  HOME_POS: 12
} as const;

export const CMD_RESULT_NAMES = ["OK", "REJECTED", "INVALID", "FAILED"] as const;

export type ValueType = "u8" | "u16" | "u32" | "i16" | "i32";

export interface SettingRegister {
  name: string;
  addr: number;
  type: ValueType;
}

/** 設定レジスタ（usb_interface.md 8.5 章）。READ_SETTINGS/WRITE_SETTING の名前はこれ。 */
export const SETTING_REGISTERS: SettingRegister[] = [
  { name: "RUN_CURRENT", addr: 0x20, type: "u16" },
  { name: "HOLD_CURRENT", addr: 0x22, type: "u16" },
  { name: "MICROSTEP", addr: 0x24, type: "u8" },
  { name: "FLAGS", addr: 0x25, type: "u8" },
  { name: "COMM_TIMEOUT", addr: 0x26, type: "u16" },
  { name: "MAX_SPEED", addr: 0x28, type: "u32" },
  { name: "ACCEL", addr: 0x2c, type: "u32" },
  { name: "DECEL", addr: 0x30, type: "u32" },
  { name: "START_SPEED", addr: 0x34, type: "u32" },
  { name: "JOG_SPEED", addr: 0x38, type: "u32" },
  { name: "HOLD_DELAY", addr: 0x3c, type: "u16" },
  { name: "STEPS_PER_REV", addr: 0x3e, type: "u16" },
  { name: "GEAR_RATIO", addr: 0x54, type: "u16" },
  { name: "SENSOR_OFFSET", addr: 0x56, type: "u16" },
  { name: "PA7_MODE", addr: 0x58, type: "u8" },
  { name: "J10_MODE", addr: 0x59, type: "u8" },
  { name: "HOME_SPEED", addr: 0x5a, type: "u16" },
  // VM 低電圧（FAULT VM_UV）の判定。FAST=一発判定、SLOW=継続判定。MS は 10 ms 周期の積算時間
  { name: "VM_UV_FAST_MV", addr: 0x60, type: "u16" },
  { name: "VM_UV_SLOW_MV", addr: 0x62, type: "u16" },
  { name: "VM_UV_SLOW_MS", addr: 0x64, type: "u16" },
  { name: "VM_UV_FAST_MS", addr: 0x66, type: "u16" }
];

/** 設定の読み出し範囲（6 B ずつ）。0x20〜0x3F、0x54〜0x5B、0x60〜0x67 */
export const SETTING_READ_BLOCKS: Array<[number, number]> = [
  [0x20, 6], [0x26, 6], [0x2c, 6], [0x32, 6], [0x38, 6], [0x3e, 2], [0x54, 6], [0x5a, 2], [0x60, 6], [0x66, 2]
];

export function typeSize(type: ValueType): number {
  return type === "u8" ? 1 : type === "u16" || type === "i16" ? 2 : 4;
}

export function encodeValue(type: ValueType, value: number): Uint8Array {
  const buffer = Buffer.alloc(typeSize(type));
  switch (type) {
    case "u8": buffer.writeUInt8(value); break;
    case "u16": buffer.writeUInt16LE(value); break;
    case "i16": buffer.writeInt16LE(value); break;
    case "u32": buffer.writeUInt32LE(value); break;
    case "i32": buffer.writeInt32LE(value); break;
  }
  return new Uint8Array(buffer);
}

export function decodeValue(type: ValueType, bytes: Uint8Array, offset = 0): number {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (type) {
    case "u8": return buffer.readUInt8(offset);
    case "u16": return buffer.readUInt16LE(offset);
    case "i16": return buffer.readInt16LE(offset);
    case "u32": return buffer.readUInt32LE(offset);
    case "i32": return buffer.readInt32LE(offset);
  }
}

/** 値がその型で表せるか（範囲の判定はノードに任せるが、エンコードできない値は送らない） */
export function fitsType(type: ValueType, value: number): boolean {
  if (!Number.isInteger(value)) return false;
  switch (type) {
    case "u8": return value >= 0 && value <= 0xff;
    case "u16": return value >= 0 && value <= 0xffff;
    case "i16": return value >= -0x8000 && value <= 0x7fff;
    case "u32": return value >= 0 && value <= 0xffffffff;
    case "i32": return value >= -0x80000000 && value <= 0x7fffffff;
  }
}

/** 設定レジスタの読み出し結果（アドレス→バイト）から名前付きの値を作る */
export function decodeSettings(memory: Map<number, number>): Record<string, number> | undefined {
  const settings: Record<string, number> = {};
  for (const reg of SETTING_REGISTERS) {
    const size = typeSize(reg.type);
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      const value = memory.get(reg.addr + i);
      if (value === undefined) return undefined;
      bytes[i] = value;
    }
    settings[reg.name] = decodeValue(reg.type, bytes);
  }
  return settings;
}

export function hex(data: Uint8Array): string {
  return Array.from(data, b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}
