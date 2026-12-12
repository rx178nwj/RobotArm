import { EventEmitter } from "node:events";
import { getDeviceList, usb, type Device, type InEndpoint, type OutEndpoint } from "usb";
import type { CanFrame, CanTransport } from "./protocol";

/**
 * gs_usb（candleLight_fw）トランスポート。DSD TECH SH-C30L 用。
 * 正は candleLight_fw と Linux drivers/net/can/usb/gs_usb.c（CONTROL_APP_REQUIREMENTS.md §3.4.1）。
 */

export const GS_USB_VID = 0x1d50;
export const GS_USB_PID = 0x606f;

const BREQ = { HOST_FORMAT: 0, BITTIMING: 1, MODE: 2, BT_CONST: 4, DEVICE_CONFIG: 5 } as const;
const REQ_OUT = 0x41; // vendor | interface | host-to-device
const REQ_IN = 0xc1;  // vendor | interface | device-to-host
const MODE_RESET = 0;
const MODE_START = 1;
const RX_ECHO_ID = 0xffffffff;
const CAN_EFF_FLAG = 0x80000000;
const CAN_RTR_FLAG = 0x40000000;
const CAN_ERR_FLAG = 0x20000000;
const CAN_ERR_CRTL = 0x00000004;
const CAN_ERR_ACK = 0x00000020;
const CAN_ERR_BUSOFF = 0x00000040;
const CAN_ERR_RESTARTED = 0x00000100;
const HOST_FRAME_SIZE = 20;
/** 同時に送信未完了にしてよいフレーム数（Linux gs_usb の GS_MAX_TX_URBS と同じ） */
const MAX_TX = 10;
const ECHO_TIMEOUT_MS = 100;
const BITRATE = 500_000;
const TQ_PER_BIT = 16;

export interface GsUsbInfo {
  fclkCan: number;
  brp: number;
  swVersion: number;
  hwVersion: number;
  adapterCount: number;
}

interface PendingTx {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class GsUsbTransport extends EventEmitter implements CanTransport {
  private device?: Device;
  private inEp?: InEndpoint;
  private outEp?: OutEndpoint;
  private freeEcho: number[] = [];
  private readonly pending = new Map<number, PendingTx>();
  private restarting?: Promise<void>;
  private lastRestart = 0;
  private openState = false;
  info?: GsUsbInfo;

  private readonly onDetach = (device: Device): void => {
    if (device === this.device || (this.device && device.busNumber === this.device.busNumber
      && device.deviceAddress === this.device.deviceAddress)) {
      this.teardown(new Error("USB-CAN アダプタが取り外されました"));
    }
  };

  get isOpen(): boolean {
    return this.openState;
  }

  static listAdapters(): Device[] {
    return getDeviceList().filter(d => d.deviceDescriptor.idVendor === GS_USB_VID && d.deviceDescriptor.idProduct === GS_USB_PID);
  }

  async open(): Promise<void> {
    if (this.openState) return;
    const devices = GsUsbTransport.listAdapters();
    if (!devices.length) throw new Error("USB-CAN アダプタ（candleLight, VID 1D50/PID 606F）が見つかりません");
    const device = devices[0];
    try {
      device.open();
    } catch (error) {
      throw new Error(describeOpenError(error));
    }
    this.device = device;
    try {
      const iface = device.interface(0);
      iface.claim();
      const inEp = iface.endpoints.find(e => e.direction === "in") as InEndpoint | undefined;
      const outEp = iface.endpoints.find(e => e.direction === "out") as OutEndpoint | undefined;
      if (!inEp || !outEp) throw new Error("gs_usb のバルクエンドポイントが見つかりません");
      this.inEp = inEp;
      this.outEp = outEp;

      await this.control(REQ_OUT, BREQ.HOST_FORMAT, 1, 0, u32(0x0000beef));
      const config = await this.controlIn(BREQ.DEVICE_CONFIG, 1, 12);
      const bt = await this.controlIn(BREQ.BT_CONST, 0, 40);
      const fclkCan = bt.readUInt32LE(4);
      const brpMin = bt.readUInt32LE(28);
      const brpMax = bt.readUInt32LE(32);
      const brp = fclkCan / (BITRATE * TQ_PER_BIT);
      if (!Number.isInteger(brp) || brp < brpMin || brp > brpMax) {
        throw new Error(`CAN クロック ${fclkCan} Hz では 500 kbit/s・16 tq を設定できません`);
      }
      this.info = { fclkCan, brp, swVersion: config.readUInt32LE(4), hwVersion: config.readUInt32LE(8), adapterCount: devices.length };

      await this.setMode(MODE_RESET);
      // 1 bit = 16 tq：SYNC 1 + PROP 1 + PHASE1 12 + PHASE2 2、サンプルポイント 87.5 %、SJW 1（ノードと同じ）
      await this.control(REQ_OUT, BREQ.BITTIMING, 0, 0, Buffer.concat([u32(1), u32(12), u32(2), u32(1), u32(brp)]));
      await this.setMode(MODE_START);

      this.freeEcho = Array.from({ length: MAX_TX }, (_, i) => i);
      inEp.on("data", (data: Buffer) => this.onData(data));
      inEp.on("error", (error: Error) => this.teardown(new Error(`USB 受信エラー: ${error.message}`)));
      inEp.startPoll(4, 64);
      usb.on("detach", this.onDetach);
      this.openState = true;
    } catch (error) {
      this.release();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async close(): Promise<void> {
    if (!this.openState) return;
    this.openState = false;
    await this.setMode(MODE_RESET).catch(() => undefined);
    this.teardown(new Error("アダプタを閉じました"), false);
  }

  send(frame: CanFrame): Promise<void> {
    if (!this.openState || !this.outEp) return Promise.reject(new Error("アダプタが開いていません"));
    if (frame.data.length > 8 || frame.id < 0 || frame.id > 0x7ff) return Promise.reject(new Error("不正な CAN フレームです"));
    const echoId = this.freeEcho.shift();
    if (echoId === undefined) return Promise.reject(new Error("アダプタの送信バッファが一杯です（ACK が返っていません）"));
    const buffer = Buffer.alloc(HOST_FRAME_SIZE);
    buffer.writeUInt32LE(echoId, 0);
    buffer.writeUInt32LE(frame.id, 4);
    buffer.writeUInt8(frame.data.length, 8);
    buffer.writeUInt8(0, 9); // channel
    Buffer.from(frame.data).copy(buffer, 12);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(echoId)) return;
        reject(new Error("送信が完了しません（ACK なし：ノードの電源・配線・終端を確認）"));
        this.emit("busError", { kind: "no_ack", detail: `ID 0x${frame.id.toString(16)} の送信に ACK がありません` });
        // ACK がないとアダプタが再送を続けて送信枠を塞ぐので、チャネルをリセットして捨てる
        void this.restart();
      }, ECHO_TIMEOUT_MS);
      this.pending.set(echoId, { resolve, reject, timer });
      this.outEp!.transfer(buffer, error => {
        if (!error) return;
        const pending = this.pending.get(echoId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(echoId);
        this.freeEcho.push(echoId);
        pending.reject(new Error(`USB 送信エラー: ${error.message}`));
      });
    });
  }

  private onData(data: Buffer): void {
    if (data.length < HOST_FRAME_SIZE) return;
    const echoId = data.readUInt32LE(0);
    const canId = data.readUInt32LE(4);
    const dlc = Math.min(data.readUInt8(8), 8);
    if (echoId !== RX_ECHO_ID) {
      const pending = this.pending.get(echoId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(echoId);
        pending.resolve();
      }
      if (echoId < MAX_TX && !this.freeEcho.includes(echoId)) this.freeEcho.push(echoId);
      return;
    }
    if (canId & CAN_ERR_FLAG) {
      const payload = data.subarray(12, 12 + dlc);
      const kinds: string[] = [];
      if (canId & CAN_ERR_BUSOFF) kinds.push("バスオフ");
      if (canId & CAN_ERR_ACK) kinds.push("ACK なし");
      if (canId & CAN_ERR_CRTL) kinds.push(controllerState(payload[1] ?? 0));
      if (canId & CAN_ERR_RESTARTED) kinds.push("復帰");
      this.emit("busError", {
        kind: canId & CAN_ERR_BUSOFF ? "bus_off" : "error_frame",
        detail: kinds.join("・") || `エラーフレーム 0x${(canId & 0x1fffffff).toString(16)}`
      });
      if (canId & CAN_ERR_BUSOFF) void this.restart();
      return;
    }
    if (canId & (CAN_EFF_FLAG | CAN_RTR_FLAG)) return; // 拡張 ID・リモートフレームは捨てる
    this.emit("frame", { id: canId & 0x7ff, data: new Uint8Array(data.subarray(12, 12 + dlc)) } satisfies CanFrame);
  }

  /** MODE=RESET→START でアダプタの送信待ちを捨ててやり直す（ACK なし・バスオフからの復帰） */
  private restart(): Promise<void> {
    if (this.restarting) return this.restarting;
    if (Date.now() - this.lastRestart < 300) return Promise.resolve();
    this.restarting = (async () => {
      this.lastRestart = Date.now();
      try {
        await this.setMode(MODE_RESET);
        this.failPending(new Error("アダプタをリセットしました"));
        this.freeEcho = Array.from({ length: MAX_TX }, (_, i) => i);
        await this.setMode(MODE_START);
        this.emit("busError", { kind: "restart", detail: "アダプタの送信をリセットしました" });
      } catch (error) {
        this.teardown(new Error(`アダプタのリセットに失敗: ${error instanceof Error ? error.message : String(error)}`));
      } finally {
        this.restarting = undefined;
      }
    })();
    return this.restarting;
  }

  private setMode(mode: number): Promise<void> {
    return this.control(REQ_OUT, BREQ.MODE, 0, 0, Buffer.concat([u32(mode), u32(0)]));
  }

  private control(type: number, request: number, value: number, index: number, data: Buffer): Promise<void> {
    const device = this.device;
    if (!device) return Promise.reject(new Error("アダプタが開いていません"));
    return new Promise((resolve, reject) => {
      device.controlTransfer(type, request, value, index, data, error => error ? reject(error) : resolve());
    });
  }

  private controlIn(request: number, value: number, length: number): Promise<Buffer> {
    const device = this.device;
    if (!device) return Promise.reject(new Error("アダプタが開いていません"));
    return new Promise((resolve, reject) => {
      device.controlTransfer(REQ_IN, request, value, 0, length, (error, data) => {
        if (error) reject(error);
        else if (!data || !Buffer.isBuffer(data) || data.length < length) reject(new Error("gs_usb の応答が短すぎます"));
        else resolve(data);
      });
    });
  }

  private failPending(error: Error): void {
    for (const [echoId, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(echoId);
      pending.reject(error);
    }
  }

  private teardown(error: Error, emitError = true): void {
    const wasOpen = this.openState || this.device !== undefined;
    this.openState = false;
    this.failPending(error);
    this.release();
    if (wasOpen) {
      if (emitError) this.emit("error", error);
      this.emit("closed");
    }
  }

  private release(): void {
    usb.removeListener("detach", this.onDetach);
    const inEp = this.inEp;
    const device = this.device;
    this.inEp = undefined;
    this.outEp = undefined;
    this.device = undefined;
    const finish = (): void => {
      try { device?.interface(0).release(true, () => { try { device.close(); } catch { /* 既に閉じている */ } }); }
      catch { try { device?.close(); } catch { /* 既に閉じている */ } }
    };
    if (inEp) {
      inEp.removeAllListeners("data");
      inEp.removeAllListeners("error");
      inEp.on("error", () => undefined);
      try { inEp.stopPoll(finish); } catch { finish(); }
    } else {
      finish();
    }
  }
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
}

function controllerState(byte: number): string {
  if (byte & 0x30) return "エラーパッシブ";
  if (byte & 0x0c) return "エラー警告";
  if (byte & 0x03) return "受信あふれ";
  return "コントローラ異常";
}

function describeOpenError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/NOT_SUPPORTED|NOT_FOUND/.test(message)) {
    return `アダプタを開けません（${message}）。WinUSB ドライバが割り当てられていない可能性があります。Zadig で「candleLight USB to CAN adapter (Interface 0)」に WinUSB を割り当ててください`;
  }
  if (/ACCESS|BUSY/.test(message)) {
    return `アダプタを開けません（${message}）。Cangaroo など他のアプリが使用中でないか確認してください`;
  }
  return `アダプタを開けません: ${message}`;
}
