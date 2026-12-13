# ロボットアーム統合モニタ 要件定義書

RobotArm2 の各関節を駆動する **StepperMotorDriver-Node（CAN 接続、1軸/台、最大8台）** の状態を、
1つのデスクトップアプリから横断的に監視し、制御アプリ経由で操作するための要件定義書。

| 項目 | 内容 |
|------|------|
| 対象 | ロボットアーム統合モニタ（`robot_arm_monitor/`） |
| 位置づけ | 監視専用アプリ。ノードへの通信はすべて制御アプリのローカル IPC 中継を経由する（§3） |
| 版 | 0.2（モータードライバーを CAN 接続の StepperMotorDriver-Node へ変更、2026-10-23） |
| 作成日 | 2026-07-25 |
| 実装状況 | **CAN 構成（IPC 0.3）へ改修済み（Phase 12〜16、2026-11-07）**。制御アプリ CAN 版と合わせ、実機（ノード 1 台）で表示まで確認済み。動作を伴う実機確認（Phase 17）は未実施（§9） |

**0.2 での変更（2026-10-23）**：[design/SYSTEM_REQUIREMENTS.md](../design/SYSTEM_REQUIREMENTS.md) 0.2 の構成変更
（旧 SteppingMotorDriver（ESP32-S3）と multi_i2c_bridge を廃止し、CAN 接続の StepperMotorDriver-Node へ変更）に合わせて全面改訂した。
(1) 本アプリが直接 USB でつなぐデバイスをなくし、データ源を制御アプリの IPC だけにした（§3・§4.1）。
(2) 軸の識別キーを CAN ノード ID（0〜7）にした（§3.2）。(3) bridge 診断・ギア角度中継・突合（旧 F-RAM-GEAR）を廃止し、
ノード内蔵の出力軸センサ表示（F-RAM-SENS）に置き換えた（§4.5）。(4) 基板単位ビュー（旧 F-RAM-DASH-03）を軸詳細に統合した。
(5) 関節検証パネルから POT 角度・POT ゼロ補正を外した（§4.10）。(6) パラメータ設定をノードのレジスタ設定に置き換えた（§4.7）。
旧版の要件番号のうち廃止したものは欠番とする。

---

## 1. 概要・目的

### 1.1 背景

RobotArm2 の各関節には StepperMotorDriver-Node（STM32L433）が1台ずつ付き、CAN バスでつながる。ノードはモータ駆動に加えて、
ギヤ後の出力軸角度（AS5600）、エンコーダまたは原点・リミット入力、モータ電源電圧・温度の監視を1台で持つ
（[design/SYSTEM_REQUIREMENTS.md §1・§3](../design/SYSTEM_REQUIREMENTS.md)）。

CAN バスのマスタは制御アプリ（USB-CAN アダプタ DSD TECH SH-C30L を専有）であり、本アプリはノードに直接つながらない。
本アプリは制御アプリが周期的に読み出したテレメトリを IPC で受け取り、全関節を横断して表示する。

### 1.2 目的

1. **ロボットアーム単位の統合監視**：全論理軸の状態（STATE・位置・速度・出力軸角度・電源・温度・入力状態）を1画面で俯瞰する。
2. **位置の整合確認**：ステップ位置から換算した出力軸角度と、出力軸センサ（AS5600）の実測角度を並べ、脱調・取り付け誤差・設定誤りを切り分ける。
3. **安全操作の集約**：全ノードを止める ESTOP を常時押せる位置に置く（実行は制御アプリ経由、§4.4）。

### 1.3 対象ユーザー

- 開発者本人（実機デバッグ・チューニング・出力軸センサの較正）
- 複数関節を横断した組立検証、脱調・角度ずれの切り分け作業

### 1.4 非対象（本版スコープ外）

- ファームウェア・プロトコルの変更（ノードのレジスタ・COMMAND の正はノード側仕様書、§2）
- CAN バスの直接監視（生フレームの表示・送信）。バス解析が必要な場合は Cangaroo 等の外部ツールを使う（制御アプリがアダプタを専有するため、同時には使えない）
- ノードのファームウェア更新（ノードの USB で行う保守作業）
- クラウド同期・リモート監視

---

## 2. 対象デバイスとプロトコル（正となる仕様書）

本アプリはいずれのプロトコルも再定義しない。

| 対象 | 本アプリとの関係 | 正となる仕様書 |
|------|------------------|----------------|
| 制御アプリ（IPC サーバ） | **唯一の接続先**。Windows Named Pipe・改行区切り JSON | [design/CONTROL_APP_REQUIREMENTS.md](../design/CONTROL_APP_REQUIREMENTS.md) 0.3 |
| StepperMotorDriver-Node | 直接はつながない。テレメトリの値の意味（STATE・FAULT・STATUS・SENSOR_STATUS・INPUT_STATUS のビット、設定レジスタの範囲）の定義元 | ノード側リポジトリ（ローカル作業コピー `H:\OneDrive\CraftWork\SteppingMotorDriver_NEMA23`）の `firmware/docs/usb_interface.md` 8.3〜8.6 章、`firmware/docs/can_interface.md` |

---

## 3. システム構成

システム全体のトポロジー・通信方針は [design/SYSTEM_REQUIREMENTS.md](../design/SYSTEM_REQUIREMENTS.md) §3〜§5 を正とし、
本書では robot_arm_monitor 固有の要件だけを書く。

### 3.1 前提（[design/SYSTEM_REQUIREMENTS.md §3/§4](../design/SYSTEM_REQUIREMENTS.md)より要約）

```
robot_arm_monitor ◄─ローカルIPC─► 制御アプリ ─USB─ SH-C30L ─CAN─ Node ID 0〜7
```

- 1 ノード = 1 軸、1 バスに最大 8 ノード。
- 本アプリはノード・アダプタへの直接接続を持たない。テレメトリ・イベント・ノードの接続状態はすべて制御アプリから IPC で受け取り、
  操作（ESTOP を含む）はすべて制御アプリへ中継する。
- ステップ⇔角度の換算は制御アプリが行う。本アプリは換算しない（受け取った `posDeg`・`deviationDeg` をそのまま表示する）。

### 3.2 論理軸マッピング

- 論理軸の識別キーは **CAN ノード ID（0〜7）**。論理軸と表示名（「J1」「J2」等）の対応はユーザーが設定するラベルである。
- ユーザーは論理軸ごとにノード ID を1つ選んで保存する。設定はアプリ設定に永続化する。
- 未割当の論理軸、および割り当てたノードが接続されていない論理軸は「未割当」「未接続」として区別して表示する。
- UI・データモデルの上限は 8 軸（1 バス）とする。
- ノード ID は DIP スイッチの値であり、関節とノードの取り違えは検出できない（[SYSTEM_REQUIREMENTS.md §5](../design/SYSTEM_REQUIREMENTS.md)）。
  取り違えの確認を助けるため、マッピング画面でノードごとに GEAR_RATIO・STEPS_PER_REV 等の設定値を並べて表示する（§4.2）。

---

## 4. 機能要件

### 4.1 接続状態（F-RAM-CONN）

#### F-RAM-CONN-01: 3段階の接続状態表示

次の3段階を常時表示する。

| 段階 | 情報源 | 表示 |
|------|--------|------|
| 本アプリ ⇔ 制御アプリ | Named Pipe の接続状態（`connectionChanged`） | 接続中／未接続（再接続を試行中） |
| 制御アプリ ⇔ USB-CAN アダプタ | `connection_changed` の `adapter` | 接続中／未接続 |
| 制御アプリ ⇔ 各ノード | `connection_changed` の `nodes`（ノード ID・ファームウェア版） | ノードごとに接続中／未接続 |

- 上位の段階が未接続のとき、下位の段階は「不明」と表示する（最終受信値を接続中と誤認させない）。
- 本アプリにシリアルポート列挙・USB デバイス判別の機能は持たない（旧 VID 一次分類・基板固有ID識別は廃止）。

#### F-RAM-CONN-02: 再接続

- 制御アプリとの IPC が切れた場合、既定3秒間隔で再接続を試行する（[CONTROL_APP_REQUIREMENTS.md §5.1](../design/CONTROL_APP_REQUIREMENTS.md)）。
- ノードの接続・切断は制御アプリが検出する。本アプリは通知に従って表示と操作可否を切り替える。

#### F-RAM-CONN-03: 通信ログ

- IPC で送受信したフレーム（コマンド・結果・イベント・接続状態）を時刻付きで表示できる（開閉可能パネル）。
  テレメトリフレームは量が多いため既定で非表示とし、切り替えで表示できるようにする。

### 4.2 軸マッピング設定（F-RAM-MAP）

#### F-RAM-MAP-01: 論理軸割当 UI

- 論理軸（最大 8）ごとに、表示名とノード ID（0〜7、または未割当）を設定・保存できる画面を提供する。
- 同じノード ID を2つの論理軸に割り当てることはできない。
- 各ノードについて、接続状態と設定値（GEAR_RATIO・STEPS_PER_REV・MICROSTEP・J10_MODE）を並べて表示し、関節との対応確認に使う。

#### F-RAM-MAP-02: 未割当・未接続表示

- 未割当の論理軸はダッシュボード上でグレーアウトする。割り当て済みでノードが未接続の論理軸は「未接続」と明示する。

### 4.3 統合ダッシュボード（F-RAM-DASH）

#### F-RAM-DASH-01: 論理軸横断サマリー

論理軸を並べた一覧で、軸ごとに以下を表示する（値は制御アプリの `telemetry` フレーム、[CONTROL_APP_REQUIREMENTS.md §4.5](../design/CONTROL_APP_REQUIREMENTS.md)）。

| 項目 | 元のフィールド | 表示 |
|------|----------------|------|
| 状態 | `state` | NO_VM／DISABLED／ENABLED／FAULT を色分け |
| 動作 | `status` bit0・bit6・bit7 | 動作中／保持電流中／目標到達 |
| 異常 | `fault` | FAULT のとき、ビット（OPD・ISD・TSD・VM_UV・VM_OV・OVERTEMP）を名前で表示 |
| 関節角度 | `joint.jointDeg`、`joint.sensorJointDeg` | 度（ステップ位置からの値とセンサからの値）。関節 0° 未設定は「0°未設定」、位置未確定は「位置未確定」と表示 |
| 可動範囲 | `joint.limitMinDeg`〜`joint.limitMaxDeg`、`joint.limitsEnabled` | 範囲内の位置を横棒で表示。ソフトリミット無効の軸は「リミット無効」を警告色で表示 |
| 位置 | `position`、`posDeg` | ステップと出力軸角度（度） |
| 速度 | `speed` | step/s |
| 出力軸角度 | `sensor.shaftDeg` | 度。センサ無効は「—」 |
| 角度差 | `deviationDeg` | 度。§4.5 F-RAM-SENS-02 の条件で警告色 |
| 電源 | `vmMv` | V |
| 温度 | `boardTempC` | °C。`status` bit5（温度警告、70 °C 以上）で警告色 |
| 原点 | `inputStatus` bit2〜bit5 | 原点復帰中／原点確定／原点失敗／リミット停止 |
| 接続 | F-RAM-CONN-01 | ノードの接続状態 |

#### F-RAM-DASH-02: 軸詳細画面

- 論理軸を1つ選ぶと、その軸の全テレメトリ（`telemetry` フレームの全フィールドを生値と単位付きの値の両方）、
  出力軸センサの詳細（§4.5）、設定値（§4.7）、トレンド（§4.6）を1画面にまとめて表示する。
- 旧「基板単位ビュー」（旧 F-RAM-DASH-03）は、1 ノード = 1 軸になったため本画面に統合した（F-RAM-DASH-03 は欠番）。

### 4.4 モーション制御パネル（F-RAM-CTRL、制御アプリへの中継）

#### F-RAM-CTRL-00: 中継方式

- 本アプリは操作パネルの UI を持つが、コマンドは発行せず、**ローカル IPC で制御アプリへ依頼**する。
  制御アプリがノードへ送り、結果を返す（[CONTROL_APP_REQUIREMENTS.md §4.2・§4.4](../design/CONTROL_APP_REQUIREMENTS.md)）。
- **制御アプリが未接続の場合、操作パネルはすべて無効化（グレーアウト）する**。対象ノードが未接続の場合はその軸の操作を無効化する。
- **ESTOP も本中継経路を通る**。制御アプリが応答不能な場合、本アプリからの ESTOP は実行できない
  （残存安全リスク、[SYSTEM_REQUIREMENTS.md §6 #5](../design/SYSTEM_REQUIREMENTS.md)）。

#### F-RAM-CTRL-01: 操作内容

論理軸単位で以下を発行する（IPC の `nodeId` は §3.2 のマッピングで決める）。

| 操作 | IPC `command` | 備考 |
|------|---------------|------|
| 励磁 ON／脱力 | `ENABLE`／`DISABLE` | |
| 減速停止 | `STOP` | |
| 異常解除 | `CLEAR_FAULT` | ノード単位 |
| 原点復帰 | `HOME` `["NEG"]`／`["POS"]` | 方向を選ぶ。J10_MODE=2（原点・リミット）以外のノードではボタンを無効化する。完了は `HOME_DONE`／`HOME_FAILED` イベント |
| ジョグ | `VEL` を押下中に継続発行、離すと `STOP` | 速度は UI 入力（step/s） |
| 相対移動／絶対移動 | `MOVE`／`MOVETO`（step）、`MOVE_DEG`／`MOVETO_DEG`（度） | 完了は `MOVE_DONE` イベント |

- 旧 `STOP_FREE` は `DISABLE` に統合、旧 `SYNC_MOVE`（同一基板内の同時開始）は廃止した。複数軸を同時に動かす操作は本版では提供しない
  （[SYSTEM_REQUIREMENTS.md §6 #10](../design/SYSTEM_REQUIREMENTS.md)）。
- コマンドの結果（`REJECTED`・`INVALID`・`FAILED`・`TIMEOUT`・`NOT_CONNECTED` 等）は操作パネルとイベントログに表示する。
  `REJECTED` は「今の状態では受け付けない」（例：DISABLED で移動指令）であることを利用者にわかる文言で示す。
- `MOVE_DEG`／`MOVETO_DEG` の角度は**関節角度**である（[CONTROL_APP_REQUIREMENTS.md §4.7](../design/CONTROL_APP_REQUIREMENTS.md)）。
  ソフトリミットによる拒否（`SOFT_LIMIT`、可動範囲と目標を併記）、位置未確定（`POSITION_UNCONFIRMED`、「センサから位置を合わせる」への導線を示す）、
  関節 0° 未設定（`JOINT_NOT_CONFIGURED`）は、それぞれ理由と対処がわかる文言で表示する。

#### F-RAM-CTRL-02: 全停止（ESTOP）

- 全ノードを即停止する ESTOP ボタンを常時表示する（`{"type":"estop"}`、制御アプリがブロードキャストで全ノードへ送る、
  [CONTROL_APP_REQUIREMENTS.md §6](../design/CONTROL_APP_REQUIREMENTS.md)）。
- 結果（ノードごとの停止確認／応答なし）を表示する。ESTOP は励磁を維持するため、脱力が必要な場合は続けて DISABLE する旨を結果表示に添える。

### 4.5 出力軸センサ（F-RAM-SENS、旧 F-RAM-GEAR の置き換え）

旧 F-RAM-GEAR（multi_i2c_bridge の直接診断・中継角度・突合・bridge 保守コマンド・0位置設定）は、bridge の廃止に伴い**廃止**した。
出力軸角度はノード内蔵の AS5600 から得る。

#### F-RAM-SENS-01: センサ状態の表示

- 軸詳細画面（F-RAM-DASH-02）に、`sensor.raw`（0〜4095）、`sensor.shaftDeg`、`sensor.status` の各ビット
  （有効・磁石が強すぎ（MH）・弱すぎ（ML）・応答なし・初期位置確定済み）を表示する。
- センサが無効・応答なし・磁石異常のときは、ダッシュボードの出力軸角度欄を「—」とし、詳細画面で理由を示す。

#### F-RAM-SENS-02: 位置と出力軸角度の比較（判定条件）

- `posDeg`（ステップ位置の換算）と `sensor.shaftDeg`、差分 `deviationDeg`（いずれも制御アプリが計算）を並べて表示する。
- **警告判定は、軸が静止中（`status` bit0＝0）かつ `deviationDeg` が `null` でない場合に限る**（動作中は読み出しタイミングのずれで差が出るため）。
  静止中に |`deviationDeg`| が閾値（既定 1.0°、UI 設定可）を超えたら警告色で表示する。判定はモーション制御に影響しない（表示のみ）。
- `deviationDeg` は、センサ無効または初期位置未確定（`sensor.status` bit4＝0）のとき `null` になる。このとき「未確定」と表示する。

#### F-RAM-SENS-03: 位置の再確定（SYNC_POSITION）

- 軸詳細画面に「センサから位置を合わせる」ボタンを置き、`SYNC_POSITION` を発行する。
  POSITION を書き換える操作のため実行前に確認ダイアログを表示する。停止中のみ有効にする。
- 結果が `FAILED`（センサ無効）・`REJECTED`（動作中）の場合はその旨を表示する。

### 4.6 トレンドグラフ（F-RAM-GRAPH）

チャートあたりの系列数を絞る方針（1チャート最大4系列）は旧版を引き継ぐ。系列の元データは `telemetry` フレーム（既定 100 ms 周期）である。

#### F-RAM-GRAPH-01: 軸詳細画面のチャートグループ

| チャートグループ | 系列 |
|-----------------|------|
| 速度 | `speed`（step/s） |
| 位置 | `position`（step）、`encCount`（J10_MODE=1 のノードのみ） |
| 出力軸角度 | `posDeg`、`sensor.shaftDeg`、`deviationDeg`（静止中に閾値を超えた区間をハイライト） |
| 電源・温度 | `vmMv`、`boardTempC`、`mcuTempC` |

- 旧版の「偏差（ステップ／エンコーダ）」「電流」グループは廃止した（ノードに電流計測がなく、エンコーダの角度換算も未定義のため。
  [SYSTEM_REQUIREMENTS.md §6 #11](../design/SYSTEM_REQUIREMENTS.md)）。

#### F-RAM-GRAPH-02: 軸横断比較ビュー

- メトリックを1つ選び、接続中の論理軸の値を1チャートに重ねて表示する（最大 8 系列）。
  対象メトリックは速度・`deviationDeg`・`sensor.shaftDeg`・`vmMv`・`boardTempC`。

#### F-RAM-GRAPH-03: ダッシュボードはグラフを持たない

- ダッシュボード（F-RAM-DASH-01）は数値と状態の色分けのみとする（旧版どおり）。

#### F-RAM-GRAPH-04: 共通操作

- 表示時間幅切替（10s/30s/60s/300s）、一時停止・カーソル確認、しきい値ライン表示を全チャート共通で提供する。描画ライブラリは uPlot を継続採用する。

### 4.7 パラメータ設定（F-RAM-PARAM）

ノードの設定レジスタを、制御アプリの `READ_SETTINGS`／`WRITE_SETTING`／`SAVE_SETTINGS`／`LOAD_SETTINGS`／`FACTORY_SETTINGS`
（[CONTROL_APP_REQUIREMENTS.md §4.2](../design/CONTROL_APP_REQUIREMENTS.md)）で読み書きする。

#### F-RAM-PARAM-01: 設定の表示と自動読み込み

- 論理軸ごとに設定値（RUN_CURRENT、HOLD_CURRENT、MICROSTEP、FLAGS、COMM_TIMEOUT、MAX_SPEED、ACCEL、DECEL、START_SPEED、JOG_SPEED、
  HOLD_DELAY、STEPS_PER_REV、GEAR_RATIO、SENSOR_OFFSET、PA7_MODE、J10_MODE、HOME_SPEED）を単位付きで表示する。
- **ノードの接続時（`connection_changed` で新たに接続中になったとき）と本アプリの起動時に自動で `READ_SETTINGS` を発行**して表示に反映する
  （旧ドライバ設定パネルの GET_MICROSTEP・GET_GEAR_RATIO 自動発行の置き換え）。
- 範囲（ノード側 `usb_interface.md` 8.5 章）を入力欄に示す。範囲外の値はノードが `INVALID` で拒否する（丸めない）ので、その結果を表示する。
- FLAGS はビットごとのチェックボックス（方向反転、ローカルジョグ有効、センサ DIR、AGC、HOME 入力の論理）で編集する。

#### F-RAM-PARAM-02: 書き込みと保存

- 書き込みは1項目ずつ `WRITE_SETTING` で行う。書き込みは RAM への反映だけであり、`telemetry` の `configStatus` bit1（未保存の変更あり）で
  「未保存」を表示する。電源を切っても残すには `SAVE_SETTINGS` を押す。
- MICROSTEP・STEPS_PER_REV・GEAR_RATIO を変えた場合、角度換算と位置の単位が変わるため、
  「位置の再確定（F-RAM-SENS-03 または原点復帰）が必要」と表示する。
- 停止中のみ受け付ける操作（MICROSTEP、J10_MODE、SAVE/LOAD/FACTORY）は、動作中はボタンを無効化する。
- COMM_TIMEOUT が 0（無効）のノードは、設定画面とダッシュボードに注意表示を出す（[SYSTEM_REQUIREMENTS.md §4.3](../design/SYSTEM_REQUIREMENTS.md)）。

#### F-RAM-PARAM-03: 関節設定（関節 0°・ソフトリミット）

- 論理軸ごとに関節設定（関節 0° の出力軸角度 `zeroDeg`、可動範囲 `limitMinDeg`・`limitMaxDeg`、ソフトリミットの有効／無効、
  `marginDeg`、`sensorToleranceDeg`、電流上限 `currentLimitMa`）を `JOINT_CONFIG_GET` で表示し、`JOINT_CONFIG_SET` で変更する
  （保存先は制御アプリ、[CONTROL_APP_REQUIREMENTS.md §4.7.2](../design/CONTROL_APP_REQUIREMENTS.md)）。
- 「現在の姿勢を関節 0° にする」ボタンで `JOINT_ZERO_SET` を発行する。関節 0° を置き換える操作のため確認ダイアログを表示する（F-RAM-VERIFY からも同じ操作ができる）。
- 検証エラー（`INVALID_JOINT_CONFIG`。可動範囲が出力軸センサの ±180°（原点の反対側）をまたぐ等）は、制御アプリが返す `message` をそのまま表示し、
  SENSOR_OFFSET の調整が必要であることを示す。
- `JOINT_ZERO_INVALIDATED` イベントを受けたら、その軸の関節 0° を「未設定」と表示し、再設定を促す。

### 4.8 ログ記録・エクスポート（F-RAM-LOG）

- 論理軸ごとのテレメトリを CSV に記録できる。記録項目は時刻、論理軸名、ノード ID、`telemetry` フレームの全フィールド（生値）とする。
- イベント（`FAULT`・`HOME_DONE`・`HOME_FAILED`・`MOVE_DONE`・`LIMIT_STOP`・`SOFT_LIMIT_STOP`・`SOFT_LIMIT_EXCEEDED`・`JOINT_ZERO_INVALIDATED`）と
  操作（コマンドと結果）も時刻付きで記録する。

### 4.9 安全機能（F-RAM-SAFETY）

- `ESTOP` 以外で状態を大きく変える操作（`FACTORY_SETTINGS`、`LOAD_SETTINGS`、`SYNC_POSITION`、`JOINT_ZERO_SET`、ソフトリミットの無効化、
  MICROSTEP・GEAR_RATIO・STEPS_PER_REV・SENSOR_OFFSET・J10_MODE の変更）には確認ダイアログを設ける。
- `SOFT_LIMIT_EXCEEDED`（センサの関節角度が可動範囲を外れ、制御アプリがその軸を ESTOP した）は FAULT と同等に強調表示し、
  範囲内へ戻す操作だけが受け付けられることを示す。
- 通信切断時（F-RAM-CONN-01 のいずれかの段階）は、該当する論理軸の操作 UI を無効化し、表示値が古いことを示す。
- FAULT イベントは、ダッシュボード上で該当軸を強調し、イベントログに FAULT のビット名と共に残す。

### 4.10 関節検証パネル（F-RAM-VERIFY）

**目的：** 組立検証・較正時に、同じ関節の位置情報（ステップ位置の換算、出力軸センサ、エンコーダ）を1画面で比べながら、
その場で回転指示を出して挙動を確認する（本番の操作パネル F-RAM-CTRL とは目的・UI を分ける）。

#### F-RAM-VERIFY-01: パネル構成（論理軸ごとに1パネル）

接続・割り当て済みの全論理軸のパネルを並べて表示する。未割当の論理軸はグレーアウトする。

**センサ値ブロック（読み取り専用）**：制御アプリの `telemetry`（[CONTROL_APP_REQUIREMENTS.md §4.5](../design/CONTROL_APP_REQUIREMENTS.md)）から次を表示する。
本アプリでは換算しない。

- 関節角度（ステップ位置から）：`joint.jointDeg`
- 関節角度（AS5600 から）：`joint.sensorJointDeg`
- 差：`deviationDeg`
- 参考：出力軸角度 `posDeg`・`sensor.shaftDeg`、関節 0° の出力軸角度 `joint.zeroDeg`、可動範囲
- エンコーダカウント：`encCount`（J10_MODE=1 のノードのみ。角度への換算はエンコーダの分解能・取り付け位置が未定のため行わない、ノード側 U-15）

旧版の POT 角度（補正なし・補正あり）とエンコーダ角度は、該当する計測がなくなったため削除した。

**モータ制御ブロック（制御アプリへの IPC 中継）**

- プラス回転／マイナス回転ボタン：
  - 角度モード：固定角度（既定 1.0°、UI 入力可）だけ `MOVE_DEG` をワンショット発行
  - 連続モード：押下中 `VEL` を継続発行し、離すと `STOP`（F-RAM-CTRL のジョグ実装を再利用）
- 角度入力：関節角度を入力し、実行ボタンで `MOVETO_DEG` を発行する
- 位置の再確定：`SYNC_POSITION`（F-RAM-SENS-03 と同じ。確認ダイアログあり）
- 関節 0° 設定：関節を基準姿勢に合わせた状態で `JOINT_ZERO_SET` を発行し、現在の出力軸センサの角度を関節 0° とする（確認ダイアログあり、F-RAM-PARAM-03）。
  旧「0位置設定／0位置クリア」（`POT_ZERO_SET`／`POT_ZERO_CLEAR`）の置き換え。
- 制御アプリ未接続時はモータ制御ブロック全体をグレーアウトし、センサ値は最終受信値のまま「更新停止」と示す。

#### F-RAM-VERIFY-02: 乖離の目視確認

3つの値を並べ、組立誤差・センサ異常・脱調の切り分けをオペレータが目視で行う。本パネルでは警告判定を行わない
（判定はダッシュボード・軸詳細の F-RAM-SENS-02 で行う）。

#### F-RAM-VERIFY-03: 前提条件・依存

- 制御アプリの CAN 版（テレメトリ、`MOVE_DEG`／`MOVETO_DEG`／`SYNC_POSITION`／`JOINT_ZERO_SET` の中継、[CONTROL_APP_REQUIREMENTS.md](../design/CONTROL_APP_REQUIREMENTS.md) 0.4）が実装されていること。
  未実装の間、該当する表示・操作は「未対応」とする。

---

## 5. 非機能要件

| 項目 | 要件 |
|------|------|
| 対象OS | Windows 10/11 |
| パフォーマンス | 8 ノード × 100 ms 周期の `telemetry` フレーム（毎秒 80 フレーム）を受信・表示・グラフ化して破綻しないこと |
| 堅牢性 | IPC 切断・不正な JSON・未知のフィールドで、アプリ全体をクラッシュさせない。未知のフィールドは無視する |
| 保守性 | ノードの値の意味（ビット名・単位）の定義は1か所にまとめ、ノード側仕様の変更時に追随しやすくする |
| 設定永続化 | 論理軸⇔ノード ID・表示名のマッピング、角度差の警告閾値、グラフ表示区間、ログ出力先をローカル設定ファイルに保存し、次回起動時に復元する |

---

## 6. 既存アプリとの関係・移行方針

- 旧 SteppingMotorDriver の monitor_app、multi_i2c_bridge の monitor_app は、対象ハードウェアの廃止により使わない
  （[SYSTEM_REQUIREMENTS.md §2](../design/SYSTEM_REQUIREMENTS.md)）。
- 本アプリ内の旧構成向けの実装（multi_i2c_bridge 向け `DeviceAdapter`、シリアルポート列挙・VID 判別、bridge 保守コマンド GUI、
  ギア角度中継・突合、POT 関連表示）は CAN 構成への改修時に削除する。
- ノード単体の調査は、ノード側リポジトリの `nemadbg`（ノードの USB 接続）で行う。本アプリには取り込まない。

---

## 7. 通信アーキテクチャ方針：本アプリの実装への影響

システム横断の決定事項は [design/SYSTEM_REQUIREMENTS.md §4](../design/SYSTEM_REQUIREMENTS.md) を正とする。本章では本アプリの実装への影響のみを書く。

- データ源は `ControlAppClient`（[CONTROL_APP_REQUIREMENTS.md §5.1](../design/CONTROL_APP_REQUIREMENTS.md)）だけになる。
  旧 `DeviceAdapter`（デバイス種別ごとの通信層）の仕組みは、bridge 向けアダプタの削除により不要になる。
- **IPC は 0.3 で破壊的に変わる**：アドレス指定が `boardId`＋`axis` から `nodeId` へ、テレメトリが旧 `MotorSnapshot`（3軸分の `axes`・`power`・`gear`・`jointAngle`）から
  ノード単位の `telemetry` フレームへ、接続通知がノード一覧を含む形へ変わる。**制御アプリと本アプリは同時に改修する**（片方だけでは動かない）。
- コマンドのホワイトリストは `src/shared/node-defs.ts` の `CONTROL_COMMANDS` の1か所にまとめた（旧版は `device-manager.ts` と `control-app-client.ts` の2か所にあった）。ノードの値の意味（ビット名・設定範囲）も同じファイルに置く（§5 保守性）。

---

## 8. 未解決事項

| # | 項目 | 優先度 |
|---|------|--------|
| 1〜7 | 旧版の未解決事項（ポート判別、bridge 台数、突合閾値、グラフライブラリ、bridge 保守コマンド、パッケージ化、ブローカー方式）は解決済み、または 0.2 の構成変更で対象外になった。突合閾値（静止中・1.0°）とグラフライブラリ（uPlot）の決定は §4.5・§4.6 に引き継いだ | — |
| ~~8~~ | ~~関節の基準姿勢（0°）の補正をどこで持つか~~（解決：出力軸センサの角度で決め、制御アプリが保存。本アプリは F-RAM-PARAM-03・F-RAM-VERIFY から設定する） | — |
| ~~9~~ | ~~ソフトリミットを表示・設定する UI の要否~~（解決：ダッシュボードに可動範囲を表示し、F-RAM-PARAM-03 で設定する） | — |
| 10 | エンコーダカウントを角度で表示するか（分解能・取り付け位置が決まってから） | Low |
| 11 | 制御アプリが未起動のとき、本アプリ単体で見られる情報がない。起動時の案内（制御アプリの起動を促す表示）の要否 | Low（[CONTROL_APP_REQUIREMENTS.md §8 #2](../design/CONTROL_APP_REQUIREMENTS.md)） |

システム横断の未解決事項（ESTOP の残存安全リスク、制御アプリの要求仕様書、同期移動、テレメトリ周期等）は
[design/SYSTEM_REQUIREMENTS.md §6](../design/SYSTEM_REQUIREMENTS.md) に集約する。

---

## 9. 開発ロードマップ

旧構成での Phase 1〜11（bridge 接続、軸マッピング、bridge 保守コマンド、制御アプリ経由テレメトリ、操作中継、関節検証パネル等）は実装済みだが、
0.2 の構成変更により大部分を作り直す。CAN 構成への改修は次の順に行う。**いずれも制御アプリの CAN 版（IPC 0.3）の実装が前提**。

| Phase | 内容 | 状態 | 前提 |
|-------|------|------|------|
| 12 | 旧構成向け実装の削除（bridge アダプタ、ポート列挙、GEAR・POT 関連）、IPC 0.3 の型定義と `ControlAppClient` の改修（`nodeId`、`telemetry`、`connection_changed`） | 完了（2026-11-07） | 制御アプリ CAN 版の IPC 実装 |
| 13 | 接続状態表示（F-RAM-CONN）、軸マッピング（F-RAM-MAP）の `nodeId` 化 | 完了（2026-11-07） | Phase 12 |
| 14 | ダッシュボード・軸詳細（F-RAM-DASH）、出力軸センサ（F-RAM-SENS） | 完了（2026-11-07） | Phase 13 |
| 15 | 操作パネル・ESTOP（F-RAM-CTRL）、関節検証パネル（F-RAM-VERIFY） | 完了（2026-11-07） | Phase 14 |
| 16 | パラメータ設定（F-RAM-PARAM）、トレンド（F-RAM-GRAPH）、ログ（F-RAM-LOG） | 完了（2026-11-07） | Phase 14 |
| 17 | 実機（ノード複数台＋SH-C30L）での総合確認、パッケージ化 | 未着手 | Phase 15・16、制御アプリ CAN 版 |

**Phase 12〜16 の実装メモ（2026-11-07）**：データ源は `MonitorService`（`src/main/monitor-service.ts`、旧 `DeviceManager` の置き換え）。画面は「モニタ（軸カード）／軸詳細・操作／関節検証／トレンド比較／設定」の5タブに整理し、旧「Motor単体動作確認」「フォルト閾値調整」タブは廃止した。
制御アプリの CAN 版ができるまでは `test/mock-control-app-server.js`（IPC 0.3 の模擬、`npm run mock`）で動作を確認する。試験は `npm test`・`npm run test:ui`。
