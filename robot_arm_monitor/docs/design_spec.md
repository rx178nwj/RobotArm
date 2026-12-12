# ロボットアーム統合モニタ 実装仕様書

[../REQUIREMENTS.md](../REQUIREMENTS.md) の要件を実現するための実装アーキテクチャ・データモデル・移行方針。

| 項目 | 内容 |
|------|------|
| 関連 | [../REQUIREMENTS.md](../REQUIREMENTS.md) 0.2（要件定義の正）、[design/CONTROL_APP_REQUIREMENTS.md](../../design/CONTROL_APP_REQUIREMENTS.md) 0.4（IPC の正） |
| 版 | 0.2（CAN 構成への変更、2026-10-23） |
| 作成日 | 2026-07-25 |
| 実装状況 | 旧構成で Phase 1〜11 実装済み。本書 0.2 の構成への改修は未着手（§8） |

**0.2 での変更（2026-10-23）**：旧 SteppingMotorDriver と multi_i2c_bridge の廃止、CAN 接続の StepperMotorDriver-Node への変更に合わせて全面改訂した。
データ源を `ControlAppClient`（制御アプリの IPC）だけにし、`DeviceAdapter` 層・シリアルポート列挙・bridge 関連を削除する。
軸の識別キーを `nodeId` にし、データモデルをノード単位のテレメトリ（関節角度・ソフトリミットを含む）に置き換えた。

---

## 1. 実装アーキテクチャ（前提）

| 項目 | 選定 | 根拠 |
|------|------|------|
| フレームワーク | Electron | 現行実装を継続 |
| 言語 | TypeScript | 現行実装を継続 |
| データ源 | 制御アプリのローカル IPC（Windows Named Pipe、改行区切り JSON）のみ | [REQUIREMENTS.md §3.1](../REQUIREMENTS.md)。本アプリはノード・USB デバイスへ直接つながない |
| シリアル通信 | **使わない**（`serialport`・`@serialport/parser-readline` の依存を削除する） | bridge 廃止により直接つなぐデバイスがなくなった |
| 設定の永続化 | `electron-store` | 現行実装を継続 |
| チャート描画 | uPlot | 現行実装を継続 |
| プロセス構成 | メインプロセスが IPC 受信・パース・論理軸への対応付けを担当し、レンダラーへは正規化済みのスナップショットだけを送る | 現行方針を継続 |
| 対象OS | Windows 10/11 | [REQUIREMENTS.md §5](../REQUIREMENTS.md) |

---

## 2. ディレクトリ構成（改修後）

```
robot_arm_monitor/
├── REQUIREMENTS.md
├── docs/
│   └── design_spec.md（本書）
├── src/
│   ├── main/
│   │   ├── main.ts                      # エントリポイント、レンダラー向け IPC ハンドラ登録（§6.2）
│   │   ├── device-manager.ts            # ControlAppClient の購読、論理軸への対応付け、RobotArmSnapshot の合成（§3.2）
│   │   ├── adapters/
│   │   │   └── control-app-client.ts    # 制御アプリへの Named Pipe クライアント（§3.1）
│   │   ├── node-fields.ts               # 新規：ノードの値の意味（STATE・FAULT・STATUS 等のビット名、設定レジスタ名・範囲・単位）の定義（§4.3）
│   │   ├── axis-mapping.ts              # 論理軸 ⇔ nodeId 対応表の永続化（§5）
│   │   ├── csv-logger.ts                # F-RAM-LOG（記録項目をノードテレメトリへ変更）
│   │   ├── error-logger.ts              # 現行を継続
│   │   ├── dh-lab-service.ts            # 現行を継続（実機接続は §7.3）
│   │   └── preload.ts
│   ├── renderer/
│   │   ├── index.html
│   │   ├── renderer.ts                  # 画面（§6.1）。改修時に画面単位のファイルへ分割してよい
│   │   ├── trend-charts.ts              # F-RAM-GRAPH（系列をノードテレメトリへ変更）
│   │   ├── dh-lab-ui.ts                 # 現行を継続
│   │   └── styles.css
│   └── shared/
│       ├── types.ts                     # 共通データモデル（§4）
│       └── dh-lab.ts                    # 現行を継続
└── test/
```

**削除するファイル**：`src/main/adapters/device-adapter.ts`、`multi-i2c-bridge-adapter.ts`、`parser.ts`、`port-identity.ts`、
`src/renderer/fault-trace-panel.ts`（旧ファームウェアの FAULT_TRACE。ノードに該当機能がない）。詳細は §7。

---

## 3. 通信層

### 3.1 ControlAppClient（`control-app-client.ts`）

[CONTROL_APP_REQUIREMENTS.md §5.1](../../design/CONTROL_APP_REQUIREMENTS.md) のインタフェースを実装する。

```typescript
export const CONTROL_APP_PIPE_PATH = "\\\\.\\pipe\\robotarm-control-app";

export interface ControlAppClient extends EventEmitter {
  readonly connected: boolean;
  sendCommand(nodeId: number, command: ControlCommand, args?: unknown[]): Promise<CommandResult>;
  sendEstop(): Promise<EstopResult>;
  on(event: "connectionChanged", listener: (connected: boolean) => void): this;
  on(event: "nodesChanged", listener: (state: ControlAppLinkState) => void): this;   // connection_changed フレーム
  on(event: "controlEvent", listener: (e: ControlEvent) => void): this;              // event フレーム
  on(event: "telemetry", listener: (t: NodeTelemetry) => void): this;                // telemetry フレーム
}
```

- 受信フレームの `type` で振り分ける：`result`・`estop_result`（`id` で待機中の要求へ）、`connection_changed`、`event`、`telemetry`。
  未知の `type`・未知のフィールドは無視する（[REQUIREMENTS.md §5](../REQUIREMENTS.md) 堅牢性）。
- パースは `parseTelemetryFrame`・`parseConnectionChanged`・`parseControlEvent` の純粋関数に分け、単体試験の対象にする。
  数値フィールドは型を検査し、`null` は「無効値」としてそのまま保持する。
- 要求のタイムアウトは制御アプリ側の CAN タイムアウト（50 ms＋再送）より十分長くとる（既定 2000 ms）。タイムアウトは `TIMEOUT` として返す。
- 再接続：未接続・切断時は 3 秒間隔で再試行する。切断したら全ノードの状態を「不明」にする（§3.2）。
- **コマンドのホワイトリスト**：`ControlCommand` 型（§4.1）を唯一の定義とし、`device-manager.ts` と `control-app-client.ts` の両方がこれを参照する
  （現行は2か所に別々の一覧があり、片方の更新漏れで実行時エラーになっていた）。

### 3.2 DeviceManager（`device-manager.ts`）

- `ControlAppClient` の各イベントを購読し、ノードごとの最新状態を `Map<nodeId, NodeState>` に保持する。
- 3 段階の接続状態（[REQUIREMENTS.md F-RAM-CONN-01](../REQUIREMENTS.md)）を合成する：IPC（`connected`）→ アダプタ（`connection_changed.adapter`）→ ノード（`connection_changed.nodes`）。
  上位が未接続なら下位は `unknown` にする。
- `axis-mapping.ts` の対応表で論理軸へ割り当て、`RobotArmSnapshot`（§4.2）を合成してレンダラーへ送る。
  テレメトリの受信ごとに送ると毎秒最大 80 回になるため、レンダラーへの送信は 100 ms ごとにまとめる。
- 位置と出力軸角度の比較判定（[REQUIREMENTS.md F-RAM-SENS-02](../REQUIREMENTS.md)）：`status` bit0＝0（静止）かつ `deviationDeg` が `null` でないとき、
  |`deviationDeg`| > 閾値なら `deviationWarning=true`。動作中は常に `false`。
- ノード接続時（`nodesChanged` で新たに接続中になったノード）と起動時に、そのノードへ `READ_SETTINGS` と `JOINT_CONFIG_GET` を発行し、結果をキャッシュする
  （[REQUIREMENTS.md F-RAM-PARAM-01・03](../REQUIREMENTS.md)）。`WRITE_SETTING`・`LOAD_SETTINGS`・`FACTORY_SETTINGS`・`JOINT_CONFIG_SET`・`JOINT_ZERO_SET` の成功後、
  および `JOINT_ZERO_INVALIDATED` イベントの受信時にも読み直す。
- 操作要求（レンダラーから）は、制御アプリ未接続・ノード未接続なら IPC を送らずに `NOT_CONNECTED` を返す。

---

## 4. 共通データモデル（`src/shared/types.ts`）

### 4.1 IPC（制御アプリとの間）

```typescript
export type ControlCommand =
  | "ENABLE" | "DISABLE" | "STOP" | "CLEAR_FAULT" | "HOME"
  | "MOVE" | "MOVETO" | "VEL" | "MOVE_DEG" | "MOVETO_DEG"
  | "SET_POSITION" | "SYNC_POSITION"
  | "READ_SETTINGS" | "WRITE_SETTING" | "SAVE_SETTINGS" | "LOAD_SETTINGS" | "FACTORY_SETTINGS" | "RESET_ELEC_ANGLE"
  | "JOINT_ZERO_SET" | "JOINT_CONFIG_GET" | "JOINT_CONFIG_SET";

export type CommandError =
  | "REJECTED" | "INVALID" | "FAILED" | "BAD_REQUEST" | "TIMEOUT" | "NOT_CONNECTED" | "NOT_CONFIGURED" | "BAD_ARGS"
  | "SOFT_LIMIT" | "POSITION_UNCONFIRMED" | "JOINT_NOT_CONFIGURED" | "INVALID_JOINT_CONFIG";

export interface CommandResult {
  ok: boolean;
  error?: CommandError | string;      // 未知のコードもそのまま表示する
  message?: string;
  settings?: NodeSettings;            // READ_SETTINGS
  joint?: JointConfig;                // JOINT_CONFIG_GET
  limitMinDeg?: number; limitMaxDeg?: number; targetDeg?: number;   // SOFT_LIMIT
}

export interface EstopResult { results: Array<{ nodeId: number; ok: boolean; error?: string }>; }

export interface ControlAppLinkState {
  adapter: "connected" | "disconnected";
  nodes: Array<{ nodeId: number; fwVersion: string }>;
}

export type ControlEventName =
  | "FAULT" | "HOME_DONE" | "HOME_FAILED" | "MOVE_DONE" | "LIMIT_STOP"
  | "SOFT_LIMIT_STOP" | "SOFT_LIMIT_EXCEEDED" | "JOINT_ZERO_INVALIDATED";

export interface ControlEvent { nodeId: number; event: ControlEventName | string; state?: number; fault?: number; receivedAt: number; }

export interface NodeTelemetry {
  nodeId: number;
  state: number; fault: number; status: number; cmdResult: number | null;
  position: number; speed: number;
  vmMv: number | null; boardTempC: number | null; mcuTempC: number | null; configStatus: number;
  sensor: { status: number; raw: number | null; shaftDeg: number | null };
  inputStatus: number; encCount: number | null;
  posDeg: number | null; deviationDeg: number | null;
  joint: JointTelemetry;
  receivedAt: number;                 // 本アプリでの受信時刻（ms）
}

export interface JointConfig {
  zeroDeg: number | null;
  limitMinDeg: number | null; limitMaxDeg: number | null;
  limitsEnabled: boolean;
  marginDeg: number; sensorToleranceDeg: number;
  currentLimitMa: number | null; // RUN_CURRENT・HOLD_CURRENT の上限 [mA]、null は上限なし
}

export interface JointTelemetry extends Pick<JointConfig, "zeroDeg" | "limitMinDeg" | "limitMaxDeg" | "limitsEnabled"> {
  zeroSet: boolean;
  positionConfirmed: boolean;
  jointDeg: number | null;
  sensorJointDeg: number | null;
}

export type NodeSettings = Record<SettingName, number>;   // SettingName は node-fields.ts（§4.3）
```

### 4.2 レンダラー向け

```typescript
export type LinkStatus = "connected" | "disconnected" | "unknown";

export interface AxisSnapshot {
  axisId: number;                     // 論理軸番号（1〜8）
  label: string;                      // 表示名（"J1" 等）
  nodeId: number | null;              // null = 未割当
  link: LinkStatus;                   // ノードの接続状態（上位が未接続なら unknown）
  telemetry: NodeTelemetry | null;    // 最終受信値（link が connected 以外なら古い値として表示）
  stale: boolean;                     // 最終受信から 3 周期（既定 300 ms）以上経過
  deviationWarning: boolean;          // F-RAM-SENS-02
  settings: NodeSettings | null;
  joint: JointConfig | null;
}

export interface RobotArmSnapshot {
  controlApp: Exclude<LinkStatus, "unknown">;
  adapter: LinkStatus;
  axes: AxisSnapshot[];               // 論理軸の設定数（最大 8）
  unassignedNodes: number[];          // 接続中だが論理軸に割り当てられていないノード
  timestamp: number;
}
```

### 4.3 ノードの値の意味（`src/main/node-fields.ts`）

ノード側仕様（`usb_interface.md` 8.4・8.5 章）の定義をこのファイル1か所にまとめる（[REQUIREMENTS.md §5](../REQUIREMENTS.md) 保守性）。
メインプロセスで表示用の文字列に変換してからレンダラーへ渡すか、`shared/` に置いて両方から参照する。

| 定義 | 内容 |
|------|------|
| `STATE_NAMES` | 0 NO_VM、1 DISABLED、2 ENABLED、3 FAULT |
| `FAULT_BITS` | bit0 OPD、bit1 ISD、bit2 TSD、bit3 VM_UV、bit4 VM_OV、bit5 OVERTEMP |
| `STATUS_BITS` | bit0 MOVING、bit2 外部5V、bit3 SW1、bit4 SW2、bit5 温度警告、bit6 保持電流中、bit7 目標到達 |
| `SENSOR_STATUS_BITS` | bit0 有効、bit1 MH、bit2 ML、bit3 応答なし、bit4 初期位置確定、bit5 Z レベル |
| `INPUT_STATUS_BITS` | bit0 HOME1、bit1 HOME2、bit2 原点復帰中、bit3 原点確定、bit4 原点失敗、bit5 リミット停止 |
| `CONFIG_STATUS_BITS` | bit0 LOADED、bit1 UNSAVED、bit2 SAVE_FAILED、bit3 CORRECTED |
| `SETTINGS` | 設定レジスタ17項目の名前・単位・範囲・既定値・「停止中のみ」「位置の再確定が必要」「関節 0° が無効になる」の属性。FLAGS はビット定義を持つ |

---

## 5. 設定の永続化（`axis-mapping.ts`、`electron-store`）

```jsonc
{
  "schemaVersion": 2,
  "axes": [
    { "axisId": 1, "label": "J1", "nodeId": 0 },
    { "axisId": 2, "label": "J2", "nodeId": 1 }
    // ... 最大 8。nodeId は重複不可、null = 未割当
  ],
  "deviationThresholdDeg": 1.0,
  "graphWindowSeconds": 60,
  "showTelemetryInCommLog": false,
  "csvOutputDir": null
}
```

- 旧スキーマ（`axisMapping` の `motorBoardId`・`motorLocalAxis`・`bridgeBoardId`・`bridgeLocalChannel`、`boardLabels`、`pollingMs`）は、
  対応する識別子がなくなったため**移行せず破棄**する。起動時に `schemaVersion` がない設定を見つけたら、表示名（`label`）だけを残して `nodeId=null` で読み込み、
  利用者に再割り当てを促す。
- 関節設定（関節 0°・ソフトリミット）は本アプリには保存しない（制御アプリが正、[CONTROL_APP_REQUIREMENTS.md §4.7.2](../../design/CONTROL_APP_REQUIREMENTS.md)）。
- テレメトリ周期は制御アプリの設定であり、本アプリでは持たない。

---

## 6. UI 構成

### 6.1 画面

```
robot_arm_monitor/
├── ヘッダー（常時）
│   ├── 接続状態：制御アプリ／アダプタ／ノード数（F-RAM-CONN-01）
│   └── ESTOP ボタン（制御アプリ未接続時は無効化＋警告、F-RAM-CTRL-02）
├── ダッシュボード（F-RAM-DASH-01）：論理軸ごとの1行サマリー（状態・関節角度・可動範囲バー・角度差・電源・温度・原点・接続）
├── 軸詳細（F-RAM-DASH-02）
│   ├── テレメトリ全項目（生値＋単位付き）
│   ├── 出力軸センサ（F-RAM-SENS-01〜03、「センサから位置を合わせる」）
│   ├── 操作パネル（F-RAM-CTRL-01）
│   └── トレンド（F-RAM-GRAPH-01：速度／位置／出力軸角度／電源・温度）
├── 軸横断比較（F-RAM-GRAPH-02）
├── 関節検証（F-RAM-VERIFY）：論理軸ごとのパネル（関節角度×2・差・エンコーダ、回転・角度指定・位置再確定・関節0°設定）
├── 設定
│   ├── 軸マッピング（F-RAM-MAP）
│   ├── ノード設定（F-RAM-PARAM-01・02）：17項目、保存／読み直し／工場出荷値
│   └── 関節設定（F-RAM-PARAM-03）：関節 0°・可動範囲・リミット有効
├── DH ラボ（現行を継続）
└── イベントログ／通信ログ（開閉可能）
```

- 旧画面の「基板単位ビュー」「bridge 保守（チャンネルカード）」「ギア角度パネル」「FAULT トレース」は削除する。

### 6.2 メイン⇔レンダラーの IPC チャネル

| チャネル | 方向 | 内容 |
|----------|------|------|
| `robot-arm:snapshot` | invoke／push | `RobotArmSnapshot`（push は 100 ms ごと） |
| `control:command` | invoke | `{ axisId, command, args }` → `CommandResult`（メインで `axisId` → `nodeId` に変換） |
| `control:estop` | invoke | `EstopResult` |
| `control:event` | push | `ControlEvent`（論理軸名を付けて送る） |
| `mapping:get`／`mapping:set` | invoke | §5 の設定 |
| `log:*` | invoke | CSV 記録の開始・停止・出力（現行の `bridge:logging:*` を改名） |
| `dh-lab:*` | invoke | 現行を継続 |

- 削除：`ports:list`、`device:connect`、`device:disconnect`、`bridge:*`、`control:boards`。

---

## 7. 既存コードからの移行

### 7.1 ファイルごとの扱い

| ファイル | 扱い |
|----------|------|
| `adapters/device-adapter.ts`、`multi-i2c-bridge-adapter.ts`、`parser.ts`、`port-identity.ts` | 削除 |
| `adapters/control-app-client.ts` | 改修：`boardId`/`axis` → `nodeId`、`parseTelemetryFrame` を `NodeTelemetry` 用に作り直す。`parseAxes`・`parsePower`・`parseFault`・`parseGear`・`parseJointAngle`・`parseFaultTraceFrame` は削除 |
| `device-manager.ts` | 改修：シリアルポート管理・bridge 保守（`bridgeMaintenanceCommand` 等）・ギア突合（`shortestAngleDifference`）を削除。`composeRobotArmSnapshot` を §4.2 のモデルで作り直す。`axisFaultDisplay` は `node-fields.ts` を使う形に変える |
| `axis-mapping.ts` | 改修：§5 のスキーマ（`nodeId`）。`validateMappingSettings` に nodeId の範囲（0〜7）と重複の検査を入れる |
| `csv-logger.ts` | 改修：記録項目を `NodeTelemetry` の全フィールドとイベントにする |
| `shared/types.ts` | 改修：§4 に置き換え。`DeviceKind`・`PortInfo`・`Bridge*`・`ChannelData`・`MasterStats`・`Motor*`・`FaultTrace*`・`SyncMoveAxisRequest` を削除 |
| `renderer/renderer.ts`、`index.html`、`styles.css` | 改修：§6.1 の画面構成へ。bridge・ギア・FAULT トレース・基板ビューの UI を削除 |
| `renderer/fault-trace-panel.ts` | 削除 |
| `renderer/trend-charts.ts` | 改修：系列を [REQUIREMENTS.md F-RAM-GRAPH-01・02](../REQUIREMENTS.md) に変更（電流・偏差グループを削除） |
| `dh-lab-service.ts`、`dh-lab-ui.ts`、`shared/dh-lab.ts`、`error-logger.ts` | 変更なし（§7.3） |
| `package.json` | `serialport`・`@serialport/parser-readline` を削除 |

### 7.2 試験

- `test/mock-control-app-server.js` を IPC 0.4 のフレーム（`nodeId`、`telemetry`、`connection_changed` のノード一覧、関節コマンド、新エラー・新イベント）に合わせて作り直し、
  実機なしで全画面を確認できるようにする。
- 旧 Phase の試験のうち bridge・USB 接続に依存するもの（`phase2-smoke`〜`phase4-smoke` の該当部分）は削除し、Phase 12〜17（§8）の試験に置き換える。
- 単体試験の対象：フレームのパース（§3.1）、接続状態の合成と角度差の判定（§3.2）、設定スキーマの検証と旧スキーマの読み込み（§5）。

### 7.3 DH ラボとの関係

- DH ラボ（`dh-lab-service.ts`）は `MotorDriver` インタフェースで実機と切り離されており、現状はモック実装だけで動く。
- 将来実機につなぐ場合は、`MotorDriver` を `ControlAppClient` で実装し、`sendAxisCommand` の関節角度 `qDeg` を `MOVETO_DEG`（関節角度、
  [CONTROL_APP_REQUIREMENTS.md §4.7](../../design/CONTROL_APP_REQUIREMENTS.md)）に、`emergencyStop` を `sendEstop` に対応させる。
  DH の 0° と関節 0°（出力軸センサ基準）を一致させておくことが前提。本書の改修範囲には含めない。

---

## 8. 実装ロードマップ（[REQUIREMENTS.md §9](../REQUIREMENTS.md) に対応）

| Phase | 技術タスク | 前提 |
|-------|-----------|------|
| 12 | 旧構成向けファイルの削除（§7.1）、`types.ts`・`node-fields.ts`・`control-app-client.ts` の作り直し、モック IPC サーバの更新 | 制御アプリ CAN 版の IPC（0.4）が固まっていること（モックで先行可） |
| 13 | `device-manager.ts`（接続状態の合成・スナップショット）、`axis-mapping.ts`（nodeId・旧スキーマ読み込み）、ヘッダーと軸マッピング画面 | Phase 12 |
| 14 | ダッシュボード、軸詳細、出力軸センサ表示 | Phase 13 |
| 15 | 操作パネル・ESTOP、関節検証パネル | Phase 14 |
| 16 | ノード設定・関節設定、トレンド、CSV 記録 | Phase 14 |
| 17 | 制御アプリ CAN 版と SH-C30L・実ノードでの結合確認、パッケージ化 | Phase 15・16、制御アプリ CAN 版の実装 |

---

## 9. 未確定事項

本アプリ固有の未確定事項は [REQUIREMENTS.md §8](../REQUIREMENTS.md)、システム横断の事項は [design/SYSTEM_REQUIREMENTS.md §6](../../design/SYSTEM_REQUIREMENTS.md) を参照。
