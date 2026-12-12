import { EventEmitter } from "node:events";
import net from "node:net";
import type { NodeEvent, NodeTelemetry } from "../shared/types";
import type { NodeBus } from "./node-bus";

/** モニタアプリ向け IPC サーバ（CONTROL_APP_REQUIREMENTS.md §3.1・§3.2・§5.2）。Named Pipe・改行区切り JSON・単一クライアント。 */
export const CONTROL_APP_PIPE_PATH = "\\\\.\\pipe\\robotarm-control-app";

export class ControlIpcServer extends EventEmitter {
  private server?: net.Server;
  private client?: net.Socket;
  private receiveBuffer = "";

  constructor(private readonly bus: NodeBus, private readonly pipePath = CONTROL_APP_PIPE_PATH) {
    super();
    bus.on("telemetry", (t: NodeTelemetry) => this.send({ type: "telemetry", ...t }));
    bus.on("event", (event: NodeEvent) => this.send({ type: "event", ...event }));
    bus.on("nodesChanged", () => this.send(this.connectionFrame()));
  }

  get clientConnected(): boolean {
    return Boolean(this.client && !this.client.destroyed);
  }

  get listening(): boolean {
    return Boolean(this.server?.listening);
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    const server = net.createServer(socket => this.accept(socket));
    this.server = server;
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        if (this.server === server) this.server = undefined;
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        server.on("error", error => this.emit("log", `サーバエラー: ${error.message}`));
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.pipePath);
    });
  }

  close(): Promise<void> {
    this.client?.destroy();
    this.client = undefined;
    const server = this.server;
    this.server = undefined;
    if (!server?.listening) return Promise.resolve();
    return new Promise(resolve => server.close(() => resolve()));
  }

  private connectionFrame(): Record<string, unknown> {
    return {
      type: "connection_changed",
      adapter: this.bus.adapterConnected ? "connected" : "disconnected",
      nodes: this.bus.connectedNodes()
    };
  }

  private accept(socket: net.Socket): void {
    if (this.client && !this.client.destroyed) {
      this.emit("log", "2 本目の IPC 接続を拒否しました");
      socket.destroy();
      return;
    }
    this.client = socket;
    this.receiveBuffer = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => { if (this.client === socket) this.handleData(String(chunk)); });
    socket.on("error", error => this.emit("log", `クライアントエラー: ${error.message}`));
    socket.on("close", () => {
      if (this.client !== socket) return;
      this.client = undefined;
      this.receiveBuffer = "";
      // モニタアプリからのジョグは IPC が切れたら止める（S-3）
      this.bus.stopJogsFrom("ipc");
      this.emit("clientConnectionChanged", false);
      this.emit("log", "モニタアプリが切断しました");
    });
    this.emit("clientConnectionChanged", true);
    this.emit("log", "モニタアプリが接続しました");
    this.send(this.connectionFrame(), socket);
  }

  private handleData(chunk: string): void {
    this.receiveBuffer += chunk;
    if (this.receiveBuffer.length > 1024 * 1024) {
      this.emit("log", "IPC 受信バッファの上限を超えたため切断しました");
      this.client?.destroy();
      return;
    }
    let newline = this.receiveBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.receiveBuffer.slice(0, newline).trim();
      this.receiveBuffer = this.receiveBuffer.slice(newline + 1);
      if (line) void this.handleFrame(line);
      newline = this.receiveBuffer.indexOf("\n");
    }
  }

  private async handleFrame(line: string): Promise<void> {
    const socket = this.client;
    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      frame = parsed as Record<string, unknown>;
    } catch {
      this.emit("log", "不正な JSON を無視しました");
      return;
    }
    if (typeof frame.id !== "number" || !Number.isSafeInteger(frame.id)) return;
    const id = frame.id;
    if (frame.type === "estop") {
      const result = await this.bus.estop("ipc");
      this.send({ id, type: "estop_result", ...result }, socket);
      return;
    }
    if (frame.type !== "command") {
      this.send({ id, type: "result", ok: false, error: "BAD_ARGS", message: "未知のフレーム種別" }, socket);
      return;
    }
    if (!Number.isInteger(frame.nodeId) || typeof frame.command !== "string" || (frame.args !== undefined && !Array.isArray(frame.args))) {
      this.send({ id, type: "result", ok: false, error: "BAD_ARGS", message: "コマンドの形式が不正" }, socket);
      return;
    }
    const result = await this.bus.execute(frame.nodeId as number, frame.command, (frame.args as unknown[] | undefined) ?? [], "ipc");
    this.send({ id, type: "result", ...result }, socket);
  }

  private send(frame: Record<string, unknown>, client = this.client): void {
    // 切断済みクライアント宛ての遅れた応答を、次のクライアントへ送らない
    if (!client || client !== this.client || client.destroyed || !client.writable) return;
    client.write(`${JSON.stringify(frame)}\n`);
  }
}
