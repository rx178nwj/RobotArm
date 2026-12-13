# 制御アプリ・モニタアプリIPC中継 要求仕様書

RobotArm2 の**制御アプリ**（USB-CAN アダプタを専有して CAN バスのマスタとなり、StepperMotorDriver-Node を
制御するデスクトップアプリ）と、**モニタアプリ**（`robot_arm_monitor`）が制御アプリへ操作を中継する
ローカルIPCプロトコルの要求仕様書。

| 項目 | 内容 |
|------|------|
| 対象 | 制御アプリ（CAN マスタ・IPC サーバ）／`robot_arm_monitor`（モニタアプリ側のIPCクライアント実装） |
| 関連（外部） | [design/SYSTEM_REQUIREMENTS.md](SYSTEM_REQUIREMENTS.md) §3〜§5（トポロジー・通信方針・軸マッピング）・§6 |
| 関連（外部） | [robot_arm_monitor/REQUIREMENTS.md](../robot_arm_monitor/REQUIREMENTS.md) §4.4 F-RAM-CTRL（本書が実装する中継方式の消費側要件） |
| 関連（外部） | [robot_arm_monitor/docs/design_spec.md](../robot_arm_monitor/docs/design_spec.md) §3.5（`ControlAppClient`） |
| 関連（外部） | StepperMotorDriver-Node（[GitHub](https://github.com/rx178nwj/StepperMotorDriver-Node)）`firmware/docs/can_interface.md`（CAN プロトコル）、`firmware/docs/usb_interface.md` 8.3〜8.6 章（レジスタマップ・STATE・FAULT・COMMAND の定義元）。**制御アプリが CAN で発行する操作の唯一の正** |
| 版 | 0.4.1（出力軸角度の符号付き化に追従、2026-12-13） |
| 作成日 | 2026-07-26 |

**0.4.1 での変更（2026-12-13）**：ノードのファームウェア requirements 0.15（2026-12-12）で SHAFT_ANGLE（0x1C）が符号付き i16
（−18000〜+17999、0.01°、無効は 0x8000）になり、SYNC_POSITION の結果も符号付き（原点から ±半回転）になったのに合わせた。
制御アプリは SHAFT_ANGLE を i16 で読み、`Z` を −180°以上 180°未満、可動範囲の折り返し点を原点の反対側（±180°）とする（§4.7.1・§4.7.2）。
符号なしで読んでいた間に保存された範囲外の `Z` は、起動時に未設定へ戻す。

**0.4 での変更（2026-10-23）**：関節の 0° を**出力軸センサ（AS5600）の角度**で決め、ソフトリミットを制御アプリで行うことにした（§4.7）。
`MOVE_DEG`/`MOVETO_DEG` の角度を出力軸角度から**関節角度**に変更し、関節設定のコマンド（`JOINT_ZERO_SET` ほか）、
エラー（`SOFT_LIMIT` ほか）、イベント（`SOFT_LIMIT_STOP`・`SOFT_LIMIT_EXCEEDED`）、テレメトリの `joint` を追加した。

**0.3 での変更（2026-10-23）**：[SYSTEM_REQUIREMENTS.md](SYSTEM_REQUIREMENTS.md) の構成変更に合わせて全面改訂した。
(1) 制御アプリの下位接続を SteppingMotorDriver の USB-CDC（テキストコマンド）から、USB-CAN アダプタ経由の CAN
（ノードのレジスタ読み書き）へ変更（§3.3〜§3.5）。(2) IPC のアドレス指定を `boardId`＋`axis` から `nodeId`（0〜7）へ
変更（§4.1、**IPC の破壊的変更**）。(3) コマンドマッピングをノードのレジスタ・COMMAND に置き換え、旧ファームウェア固有の
コマンド（`STOP_FREE`・`POT_ZERO_SET/CLEAR`・`SYNC_MOVE` の同時開始）を廃止または変更（§4.2）。(4) 非同期イベントを
ノードの異常通知とテレメトリからの合成に変更（§4.3）。(5) テレメトリをレジスタの周期読み出しに変更し、周期を既定 100 ms
とした（§4.5）。(6) ESTOP をブロードキャスト 1 フレームに変更（§6）。旧版（0.2）の USB-CDC コマンド体系は廃止した。

---

## 1. 概要・位置づけ

### 1.1 目的

[design/SYSTEM_REQUIREMENTS.md §4](SYSTEM_REQUIREMENTS.md) の確定方針により、CAN バス（USB-CAN アダプタ）は
制御アプリが専有し、モニタアプリはノードへの直接接続を持たない。そのためモニタアプリのモーション制御パネル
（`robot_arm_monitor/REQUIREMENTS.md` F-RAM-CTRL）は、実際の操作を**ローカルIPC経由で制御アプリへ中継**し、
テレメトリ（軸状態・位置・速度・出力軸角度・電源・温度・入力状態）も同じIPC経由で受け取る（§4.5）。

本書はこのIPC中継の**プロトコル・接続方式・コマンドマッピング・テレメトリ中継**と、それを実現するために
制御アプリが CAN バス上で守るべき動作（§3.3〜§3.5）を定義する。

### 1.2 スコープ

本書が定義するのは以下のみ：

- 制御アプリの CAN マスタとしての振る舞いのうち、IPC 中継に必要な部分（§3.3〜§3.5、§4、§6）
- 制御アプリのIPCサーバとしての振る舞い（§3〜§5）
- モニタアプリのIPCクライアントとしての振る舞い（`ControlAppClient`、§5）

**本書がスコープ外とするもの**（別途要件化が必要）：

- 制御アプリ自身のGUI設計（ジョグ操作パネル、軸パラメータ編集画面等の画面構成）
- USB-CAN アダプタの接続管理の UX（アダプタは DSD TECH SH-C30L に確定、§3.4.1）
- ノードのファームウェア更新（ノードの USB 経由で行う保守作業。制御アプリの対象外）

---

## 2. システム構成（[design/SYSTEM_REQUIREMENTS.md §3/§4](SYSTEM_REQUIREMENTS.md)より抜粋）

```
        モニタアプリ（robot_arm_monitor）        制御アプリ
        ┌───────────────────────┐ ローカルIPC(コマンド+テレメトリ) ┌───────────────────────┐
        │ ControlAppClient      │◄───────(本書§3・§4.5)──────────►│ IPC Server            │
        └────────────────────────┘                              │ Node Manager          │
                                                                │ CAN Transport         │
                                                                └──────┬────────────────┘
                                                                       │USB（専有）
                                                                 USB-CAN アダプタ
                                                                       │CAN 500 kbit/s
                                                         Node ID=0 … Node ID=7（1ノード=1軸）
```

- モニタアプリ・制御アプリは**同一PC上で動作する別プロセス**（ネットワーク越しの通信は想定しない）。
- 制御アプリは起動時にIPCサーバを開始し、CAN アダプタの接続とは独立して待ち受け続ける（アダプタ未接続でも
  IPCサーバは起動できる。個別コマンド実行時にアダプタ未接続・対象ノード不在なら `NOT_CONNECTED` を返す、§4.4）。
- モニタアプリは起動時にIPC接続を試行し、切断時は自動再接続する（§5.1）。

---

## 3. IPCトランスポートと CAN マスタ動作

### 3.1 IPCトランスポート：Windows Named Pipe（変更なし）

| 項目 | 採用 | 理由 |
|------|------|------|
| トランスポート | Windows Named Pipe（`\\.\pipe\robotarm-control-app`） | 対象OSがWindows 10/11のみ。TCPループバックより単純な権限モデルで、他プロセスからの誤接続のリスクが低い。Node.js（`net.createServer({ path: ... })`）・Electronの双方から標準APIで扱える |
| パイプ名 | `\\.\pipe\robotarm-control-app`（固定） | 両アプリで固定文字列として共有する。**0.3 で IPC に破壊的変更があるが、両アプリを同時に改修する前提でパイプ名は変えない** |
| 認証 | なし | ローカルホスト内で完結する接続のみ |
| 同時接続数 | 1（モニタアプリの1インスタンスのみ） | 2本目の接続要求は拒否する |

### 3.2 フレーム形式

改行区切りJSONテキスト（`\n`終端）。

```
→ {"id":1,"type":"command","nodeId":3,"command":"ENABLE"}\n
← {"id":1,"type":"result","ok":true}\n

→ {"id":2,"type":"command","nodeId":3,"command":"MOVETO","args":[3200]}\n
← {"id":2,"type":"result","ok":false,"error":"REJECTED"}\n

→ {"id":3,"type":"estop"}\n
← {"id":3,"type":"estop_result","results":[{"nodeId":0,"ok":true},{"nodeId":3,"ok":false,"error":"TIMEOUT"}]}\n
```

- `id`：リクエスト側が採番するリクエストID（連番、レスポンスと突合するため）。
- `nodeId`：対象ノードの CAN ノード ID（整数 0〜7、§4.1）。
- 通常コマンドは1リクエスト=1レスポンス。制御アプリはノードの応答（CAN ID 0x180+ID）を待ってからIPCレスポンスを返す。
- ノードの接続状態変化は、制御アプリからモニタアプリへの非同期通知（`type: "connection_changed"`）として送る（§5.2）。

### 3.3 CAN 要求の発行規則（ノード側 `can_interface.md` §4・§6・§9 に従う）

| 項目 | 規則 |
|------|------|
| 要求フレーム | CAN ID 0x100+ID。書き込み `[0x01][REG][VALUE 1〜6 B]`、読み出し `[0x02][REG][LEN 1〜6]`。多バイト値はリトルエンディアン |
| 応答の対応付け | 応答の CAN ID（0x180+ID）・第1バイト（0x81 / 0x82 / 0xFF）・REG が要求と一致するものを採用する（CAN に通し番号はない） |
| 直列化 | **同一ノードへの要求は1つずつ**（応答を受け取ってから次を送る）。モーション指令・設定・テレメトリ読み出しはノードごとの1本のキューに乗せる。**異なるノードへは並行して要求してよい** |
| 書き込みの単位 | 設定の書き込みは**1フレーム1レジスタ**とする（結果の解釈を単純にするため、ノード側の推奨） |
| 応答待ち | 50 ms（ノードの応答時間 2 ms 以内＋アダプタ・OS の遅延の余裕） |
| 再送 | **読み出しのみ**最大3回再送する。書き込み・COMMAND は再送しない（実行済みで応答だけ失われた可能性があり、`MOVE` の再送は二重移動になる）。応答がなければ `TIMEOUT` を返し、次のテレメトリ周期で状態を読み直す |
| SAVE_SETTINGS の後 | ノードは Flash 消去で最大約 25 ms 止まり、受信を取りこぼしうる。**SAVE_SETTINGS の応答後 100 ms は同ノードへの要求を止める**（テレメトリも休止） |
| 不正応答 | `[0xFF][REG][0x02]` は制御アプリの実装誤り。`BAD_REQUEST` として返し、再送しない |

### 3.4 CAN トランスポート層

アダプタ依存部分を1層（`CanTransport`）に閉じ込め、上位（ノード管理・IPC）はアダプタに依存しない。
アダプタは **DSD TECH SH-C30L（出荷時ファームウェア candleLight、gs_usb プロトコル）** に確定している
（[SYSTEM_REQUIREMENTS.md §4.2](SYSTEM_REQUIREMENTS.md)）。

```typescript
interface CanFrame { id: number; data: Uint8Array; }   // 標準 11bit ID、DLC = data.length（0〜8）
interface CanTransport extends EventEmitter {
  open(): Promise<void>;          // 500 kbit/s、標準 ID、自動再送有効
  close(): Promise<void>;
  send(frame: CanFrame): Promise<void>;
  on(event: "frame", listener: (frame: CanFrame) => void): this;
  on(event: "error", listener: (err: Error) => void): this;   // バスオフ、アダプタ切断等
}
```

- 受信はアダプタからの非同期イベントで受け、0x180+ID は待機中の要求へ、0x080+ID は異常通知（§4.3）へ振り分ける。
- 実機なしの試験のため、ノードのレジスタ・状態機械を模擬する擬似トランスポートを用意する（旧版の Duplex モック基板の置き換え）。

#### 3.4.1 gs_usb 実装（SH-C30L）

gs_usb は USB のベンダクラス（制御転送＋バルク転送）で CAN フレームをやり取りするプロトコルで、仕様書はなく、
**candleLight_fw と Linux カーネルの `drivers/net/can/usb/gs_usb.c` の実装を正**とする。制御アプリは USB ライブラリ
（npm `usb`、libusb／WinUSB）で直接扱う。シリアルポート（serialport）は使わない。

| 項目 | 要求 |
|------|------|
| デバイスの検出 | VID 0x1D50 / PID 0x606F（candleLight）で列挙する。複数台あっても先頭の1台のみ使う（1 バス構成、[SYSTEM_REQUIREMENTS.md §5](SYSTEM_REQUIREMENTS.md)）。抜き差しを検出して再接続する |
| Windows ドライバ | candleLight は WinUSB として自動認識される想定。認識されない場合の手順（Zadig 等で WinUSB を割り当てる）をセットアップ手順に書く（実機確認は [SYSTEM_REQUIREMENTS.md §6 #8](SYSTEM_REQUIREMENTS.md)） |
| 開く手順 | 制御転送（ベンダ要求）で HOST_FORMAT → BT_CONST（CAN クロック `fclk_can` を取得）→ BITTIMING → MODE=START の順に設定する。閉じるときは MODE=RESET |
| ビットタイミング | 500 kbit/s、1 ビット 16 tq、サンプルポイント 87.5%、SJW=1（ノードと同じ）。`fclk_can` から BRP を計算する（48 MHz なら BRP=6、prop_seg＋phase_seg1=13、phase_seg2=2）。割り切れない場合は開くのを失敗にする |
| モード | 通常モード。リスンオンリー・ループバック・ワンショットは指定しない（自動再送を有効のまま使う） |
| フレーム | バルク OUT/IN で gs_host_frame（echo_id、can_id、can_dlc、channel、flags、data[8]）を送受信する。標準 ID のみ送り、拡張 ID・リモートフレームの受信は捨てる |
| 送信完了 | 送信フレームに echo_id を付け、同じ echo_id のエコー（バスへの送出完了＝ACK 受領）を受けて `send()` を完了とする。受信フレームは echo_id=0xFFFFFFFF。同時に未完了の送信は、アダプタの送信バッファに合わせて上限を設ける |
| 送信が終わらない場合 | エコーが 100 ms 返らない場合は `send()` を失敗にし、`error` イベント（ACK なし・バス異常）を出す。ノードが1台も電源投入されていない、配線断、終端不良のときに起きる（ACK が返らずアダプタが再送を続けるため） |
| エラー | エラーフレーム（can_id の CAN_ERR_FLAG）を受けたら `error` イベントで通知し、ログに残す。バスオフからの復帰はアダプタに任せ、復帰しない場合は MODE=RESET→START でやり直す |

### 3.5 ノードの検出と接続状態

- CAN にはセッション・起動通知がないため、制御アプリは**アダプタを開いた時点と、その後 3 秒ごとに ID 0〜7 を探索**する。
  探索は `02 00 04`（0x00 から 4 バイト：DEVICE_ID・FW_MAJOR・FW_MINOR・BOARD_ID）の読み出しで行い、
  **DEVICE_ID=0xA3 かつ BOARD_ID=要求先 ID** のノードを「接続中」とする。
- 接続中のノードで、テレメトリの読み出しが**3周期続けて**失敗したら「切断」とする。
- 接続時に、角度換算と設定表示に使う設定（MICROSTEP・STEPS_PER_REV・GEAR_RATIO ほか §4.2 `READ_SETTINGS` の項目）を読み、
  制御アプリ内にキャッシュする。`WRITE_SETTING`・`LOAD_SETTINGS`・`FACTORY_SETTINGS` の後、および再接続時に読み直す。
- ノードの再起動（電源断・IWDG）はノードからは通知されない。再起動したノードは STATE=NO_VM または DISABLED・
  原点未確定に戻るため、上位で STATE を見て復帰処理を行う。
- ノードに COMM_TIMEOUT が設定されていない（0）場合、制御アプリはその旨をログに残す（自動では書き換えない。
  設定値の決定は [SYSTEM_REQUIREMENTS.md §6 #9](SYSTEM_REQUIREMENTS.md)）。

---

## 4. コマンドマッピング

### 4.1 アドレス指定方式（変更：CAN ノード ID）

IPCリクエストは **CAN ノード ID（`nodeId`、0〜7）** で対象を指定する（[SYSTEM_REQUIREMENTS.md §5](SYSTEM_REQUIREMENTS.md)）。
1 ノード = 1 軸のため、旧版の `axis`（ローカル軸番号）は廃止した。

- 論理軸（表示名 J1〜）とノード ID の対応表はモニタアプリ側の設定であり、制御アプリは知らない（関心分離の方針は従来どおり）。
- モニタアプリは論理軸番号から IPC 送信前に `nodeId` へ変換する。

### 4.2 中継するコマンド

`W reg=値` はレジスタ書き込み、`CMD n` は COMMAND（0x50）への n の書き込みを表す。受付条件・動作は
ノード側 `usb_interface.md` 8.5 章を正とし、制御アプリは前提条件を先回りして判定しない（ノードの CMD_RESULT をそのまま返す、§4.4）。

**動作指令**

| IPC `command` | 引数（`args`） | CAN 上の操作 | 備考 |
|---------------|---------------|--------------|------|
| `ENABLE` | - | `CMD 1` | DISABLED のときのみ受理される |
| `DISABLE` | - | `CMD 2` | 即停止し脱力、原点復帰を中止。旧 `STOP_FREE` はこれに統合（廃止） |
| `STOP` | - | `CMD 3` | 減速停止、原点復帰を中止 |
| `CLEAR_FAULT` | - | `CMD 5` | **ノード単位**（旧版は基板の全軸一括） |
| `HOME` | `["NEG"]` または `["POS"]` | `CMD 11`（HOME_NEG）/ `CMD 12`（HOME_POS） | 原点・リミット入力（J10_MODE=2）が必要。完了はテレメトリの INPUT_STATUS から `HOME_DONE`/`HOME_FAILED` を合成（§4.3） |
| `MOVE` | `[steps]` | `W 0x44 MOVE_REL=steps`（i32） | 相対移動（step）。**再送しない** |
| `MOVETO` | `[pos]` | `W 0x40 MOVE_ABS=pos`（i32） | 絶対位置（step） |
| `VEL` | `[speed]` | `W 0x48 RUN_SPEED=speed`（i32、step/s） | 0 で減速停止。ジョグはこのコマンドを継続発行する |
| `MOVE_DEG` | `[deg]` | `W 0x44 MOVE_REL=round(deg × N / 360)` | **関節角度**の相対移動。`N` は§4.6 |
| `MOVETO_DEG` | `[deg]` | `W 0x40 MOVE_ABS=round((Z + deg) × N / 360)` | **関節角度**の絶対位置。`Z` は関節 0° の出力軸角度（§4.7）。関節 0° 未設定のノードでは `JOINT_NOT_CONFIGURED` |
| `SET_POSITION` | `[steps]` | `W 0x4C SET_POSITION=steps`（i32） | 停止中のみ。実行後、位置は「未確定」になる（§4.7.3） |
| `SYNC_POSITION` | - | `CMD 10` | 出力軸センサの角度から POSITION を設定。センサ無効は `FAILED`。成功で位置が「確定」になる |

- `MOVE`・`MOVETO`・`VEL`・`MOVE_DEG`・`MOVETO_DEG` は、ソフトリミットが有効なノードでは CAN に送る前に §4.7.4 の判定を行う。

**関節設定**（§4.7。ノードのレジスタではなく制御アプリの設定ファイルに保存する）

| IPC `command` | 引数 | 動作 | 備考 |
|---------------|------|------|------|
| `JOINT_ZERO_SET` | - | SHAFT_ANGLE（0x1C）と SENSOR_STATUS を読み、現在の出力軸角度を関節 0° の `Z` として保存する | 停止中かつセンサ有効のときのみ。現在の姿勢が関節の基準姿勢であることは利用者が保証する |
| `JOINT_CONFIG_GET` | - | 関節設定を返す | 結果 `{"ok":true,"joint":{...}}`（§4.7.2） |
| `JOINT_CONFIG_SET` | `[{zeroDeg?, limitMinDeg, limitMaxDeg, limitsEnabled, marginDeg?, sensorToleranceDeg?, currentLimitMa?}]` | 関節設定を検証して保存する | 検証（§4.7.2）に失敗したら `INVALID_JOINT_CONFIG` |

**設定**

| IPC `command` | 引数 | CAN 上の操作 | 備考 |
|---------------|------|--------------|------|
| `READ_SETTINGS` | - | 0x20〜0x3F と 0x54〜0x5B の読み出し（6 B ずつ） | 結果 `settings` に名前付きで返す（RUN_CURRENT、HOLD_CURRENT、MICROSTEP、FLAGS、COMM_TIMEOUT、MAX_SPEED、ACCEL、DECEL、START_SPEED、JOG_SPEED、HOLD_DELAY、STEPS_PER_REV、GEAR_RATIO、SENSOR_OFFSET、PA7_MODE、J10_MODE、HOME_SPEED）。旧 `GET_MICROSTEP`・`GET_GEAR_RATIO` の置き換え |
| `WRITE_SETTING` | `[name, value]` | 該当レジスタ1つの書き込み | `name` は上記のレジスタ名。範囲外はノードが `INVALID` を返す（丸めない）。RAM への反映のみ。RUN_CURRENT・HOLD_CURRENT が関節設定の `currentLimitMa`（§4.7.2）を超える場合はノードへ送らず `CURRENT_LIMIT`（`currentLimitMa` を付ける）を返す |
| `SAVE_SETTINGS` | - | `CMD 7` | 停止中のみ。応答後 100 ms は同ノードへの要求を止める（§3.3） |
| `LOAD_SETTINGS` | - | `CMD 8` | 停止中のみ |
| `FACTORY_SETTINGS` | - | `CMD 9` | 停止中のみ。RAM のみ（保存は `SAVE_SETTINGS`） |
| `RESET_ELEC_ANGLE` | - | `CMD 6` | |

**廃止したコマンド**（旧 SteppingMotorDriver 固有）

| 旧 IPC `command` | 扱い |
|------------------|------|
| `STOP_FREE` | `DISABLE` に統合 |
| `POT_ZERO_SET` / `POT_ZERO_CLEAR` | 廃止（ポテンショメータがない）。関節の 0° は `JOINT_ZERO_SET`（出力軸センサの角度で決める、§4.7）に置き換え |
| `SYNC_MOVE` | 同時開始を保証できないため廃止（[SYSTEM_REQUIREMENTS.md §6 #10](SYSTEM_REQUIREMENTS.md)）。複数軸を動かす場合は軸ごとに `MOVE`/`MOVETO` を送る |

- `ESTOP` は上記とは別枠（`type: "estop"`、§6）。

### 4.3 非同期イベント

ノードが自発的に送るのは FAULT 遷移時の異常通知（CAN ID 0x080+ID、DATA=`[STATE][FAULT]`）だけである。
制御アプリは異常通知をそのまま転送し、それ以外のイベントは**テレメトリ（§4.5）の変化から合成**する。

```
← {"type":"event","nodeId":3,"event":"FAULT","state":3,"fault":4}\n
← {"type":"event","nodeId":3,"event":"HOME_DONE"}\n
```

| `event` | 発生源 | 条件 |
|---------|--------|------|
| `FAULT` | 異常通知 0x080+ID | 受信したとき。`fault` は FAULT レジスタのビット（ノード側 8.4 章）。通知は取りこぼしうるため、テレメトリで STATE が FAULT へ変わったのを検出した場合も（通知を受けていなければ）同じイベントを出す |
| `HOME_DONE` | テレメトリ合成 | INPUT_STATUS bit2（原点復帰中）が 1→0 で、bit3（原点確定）が 1 |
| `HOME_FAILED` | テレメトリ合成 | INPUT_STATUS bit2 が 1→0 で、bit4（原点失敗）が 1 |
| `MOVE_DONE` | テレメトリ合成 | `MOVE`/`MOVETO`/`MOVE_DEG`/`MOVETO_DEG` の受理後、STATUS bit0（MOVING）が 1→0 |
| `LIMIT_STOP` | テレメトリ合成 | INPUT_STATUS bit5（リミット停止）が 0→1 |
| `SOFT_LIMIT_STOP` | 制御アプリ | ジョグ（`VEL`）中にソフトリミット手前で制御アプリが STOP を送った（§4.7.4） |
| `SOFT_LIMIT_EXCEEDED` | 制御アプリ | 出力軸センサの関節角度が可動範囲を許容差以上に外れ、制御アプリが ESTOP を送った（§4.7.5） |
| `JOINT_ZERO_INVALIDATED` | 制御アプリ | SENSOR_OFFSET・FLAGS bit2 の変更により関節 0° が無効になった（§4.7.2） |

- 合成イベントの時刻分解能はテレメトリ周期（既定 100 ms）である。
- イベント転送は読み取り方向の通知であり、モーション制御コマンドの発行経路ではない。

### 4.4 結果・エラー

| 状況 | IPC レスポンス |
|------|----------------|
| ノードの CMD_RESULT=0（OK） | `{"ok":true}` |
| CMD_RESULT=1（REJECTED：今の状態では受け付けない） | `{"ok":false,"error":"REJECTED"}` |
| CMD_RESULT=2（INVALID：値・アドレスが不正） | `{"ok":false,"error":"INVALID"}` |
| CMD_RESULT=3（FAILED：実行したが失敗） | `{"ok":false,"error":"FAILED"}` |
| 不正要求の応答（0xFF） | `{"ok":false,"error":"BAD_REQUEST"}` |
| 応答待ちタイムアウト（§3.3、読み出しは再送後） | `{"ok":false,"error":"TIMEOUT"}` |
| アダプタ未接続・対象ノードが未接続 | `{"ok":false,"error":"NOT_CONNECTED"}` |
| 角度換算の係数が未取得・`N` が 0 | `{"ok":false,"error":"NOT_CONFIGURED"}` |
| 未知の `command`・引数の型や個数の誤り | `{"ok":false,"error":"BAD_ARGS"}`（CAN には送らない） |
| 目標が可動範囲外（§4.7.4） | `{"ok":false,"error":"SOFT_LIMIT","limitMinDeg":..,"limitMaxDeg":..,"targetDeg":..}`（CAN には送らない） |
| ソフトリミット有効で位置が未確定（§4.7.3） | `{"ok":false,"error":"POSITION_UNCONFIRMED"}`（CAN には送らない） |
| 関節 0° が未設定（`MOVETO_DEG`、ソフトリミット有効時の移動指令） | `{"ok":false,"error":"JOINT_NOT_CONFIGURED"}` |
| 関節設定の検証失敗（§4.7.2） | `{"ok":false,"error":"INVALID_JOINT_CONFIG","message":"..."}` |

- 制御アプリはノードの結果を再解釈しない。移動指令の `ok:true` は受理であり完了ではない（完了は `MOVE_DONE` またはテレメトリで判断）。
- `READ_SETTINGS` の成功時は `{"ok":true,"settings":{...}}` を返す。

### 4.5 テレメトリ中継

**ポーリング方式：** 制御アプリは、接続中の各ノードについて、既定 **100 ms** 周期で以下を読み出し（ノードごとの直列キュー、§3.3）、
1周期分をまとめてIPCクライアントへ非同期送信する。この読み出しはノードの COMM_TIMEOUT に対する生存通知を兼ねる
（[SYSTEM_REQUIREMENTS.md §4.3](SYSTEM_REQUIREMENTS.md)）。

| 読み出し（REG, LEN） | 内容 |
|----------------------|------|
| 0x04, 4 | STATE、FAULT、STATUS、CMD_RESULT |
| 0x08, 4 | POSITION（i32、step） |
| 0x0C, 4 | SPEED（i32、step/s） |
| 0x10, 6 | VM_MV（u16）、BOARD_TEMP（i16、0.1 °C、0x8000 は無効）、MCU_TEMP（i16、0.1 °C） |
| 0x18, 6 | CONFIG_STATUS、SENSOR_STATUS、SENSOR_RAW（u16、無効 0xFFFF）、SHAFT_ANGLE（u16、0.01°、無効 0xFFFF） |
| 0x1E, 1 | INPUT_STATUS |
| 0x5C, 4 | ENC_COUNT（i32）。J10_MODE=1 のノードのみ読む |

- 1ノードあたり1周期6〜7要求。6ノード・100 ms 周期でバス負荷は約2割の見込み（周期の確定は [SYSTEM_REQUIREMENTS.md §6 #9](SYSTEM_REQUIREMENTS.md)）。
  周期は定数として実装し、実機確認後に調整できるようにする。
- モーション指令は同じキューに乗るため、指令の待ち時間はテレメトリ1周期分の読み出し時間（数 ms〜十数 ms）以内になる。

**フレーム形式：**

```
← {"type":"telemetry","nodeId":3,"state":2,"fault":0,"status":128,"cmdResult":0,"position":3200,"speed":0,
   "vmMv":24010,"boardTempC":35.2,"mcuTempC":38.0,"configStatus":1,
   "sensor":{"status":17,"raw":1820,"shaftDeg":160.0},"inputStatus":8,"encCount":null,
   "posDeg":160.0,"deviationDeg":0.0,
   "joint":{"zeroSet":true,"zeroDeg":120.0,"positionConfirmed":true,"limitsEnabled":true,
            "limitMinDeg":-90.0,"limitMaxDeg":90.0,"jointDeg":40.0,"sensorJointDeg":40.0}}\n
```

- 生値（state〜inputStatus、encCount）はレジスタの値をそのまま入れる（温度は °C、角度は度に単位だけ変える）。無効値は `null`。
- `posDeg`：POSITION を出力軸角度へ換算した値（`POSITION × 360 / N`、§4.6）。
- `deviationDeg`：`posDeg` と `sensor.shaftDeg` の差（−180〜+180° に正規化）。旧 `GET GEAR_STATUS` の deviation の置き換え。
  SENSOR_STATUS bit0（有効）が 0 のとき、または bit4（初期位置確定済み）が 0 のときは `null`。
- `joint`：関節設定と関節角度（§4.7）。`jointDeg` は `posDeg − Z`（位置が未確定なら `null`）、`sensorJointDeg` は `sensor.shaftDeg − Z`
  （センサ無効なら `null`）。関節 0° が未設定なら両方 `null`。
- 旧版から**なくなったフィールド**：モータ電流（`current_mA`）、ポテンショメータ（`pot[]`）、エンコーダ角度（`encDeg`）、
  フォルトの軸マスク・タイムスタンプ。代替の要否は [SYSTEM_REQUIREMENTS.md §6 #11](SYSTEM_REQUIREMENTS.md)。

### 4.6 角度換算（[SYSTEM_REQUIREMENTS.md §4.4](SYSTEM_REQUIREMENTS.md)）

- 出力軸1回転のステップ数 `N = GEAR_RATIO × STEPS_PER_REV × MICROSTEP`（ノードのレジスタ、§3.5 でキャッシュ）。
- 度→step：`round(deg × N / 360)`。step→度：`step × 360 / N`。
- 換算は制御アプリだけが行い、モニタアプリは換算済みの値（`posDeg`）と度単位のコマンド（`MOVE_DEG`/`MOVETO_DEG`）を使う。
- MICROSTEP は停止中にしか変えられないが、変えると POSITION の単位が変わる。`WRITE_SETTING` で MICROSTEP・STEPS_PER_REV・GEAR_RATIO を
  変えた後は `N` を読み直し、位置を「未確定」にする（§4.7.3。`SYNC_POSITION` で確定に戻す）。

### 4.7 関節角度とソフトリミット（2026-10-23 確定）

#### 4.7.1 方針

- **関節の 0° は出力軸センサ（AS5600）の角度で決める**。関節が基準姿勢（DH パラメータの 0°）にあるときの出力軸角度 `Z`
  （原点 SENSOR_OFFSET からの符号付き角度、−180°以上 180°未満）を関節ごとに保存し、関節角度を `θ = 出力軸角度 − Z` とする。
- ノードは SYNC_POSITION で POSITION を原点からの符号付き位置（概ね −N/2〜N/2−1）に合わせ、角度の折り返しは原点の反対側（±180°）になる
  （ノード側 FR-POS-05・07）。関節の可動範囲 `[Z + limitMinDeg, Z + limitMaxDeg]` が −180°〜+180° に収まらない場合だけ、
  SENSOR_OFFSET で原点を可動範囲の中央付近へ移す。
  これにより関節角度は 360° の折り返しなしに計算できる。
- **ソフトリミット（関節ごとの可動範囲）は制御アプリが行う**。範囲外への移動指令は**拒否**する（`SOFT_LIMIT`）。
  旧ファームウェアは範囲内へ丸めて実行（クランプ）していたが、指令と違う位置へ黙って動くことを避けるため拒否に変えた。
- 位置の基準は出力軸センサである。POSITION は `SYNC_POSITION` でセンサの角度に合わせたときだけ「確定」とする（§4.7.3）。

#### 4.7.2 関節設定と保存

| 項目 | 内容 | 既定 |
|------|------|------|
| `zeroDeg`（`Z`） | 関節 0° のときの出力軸角度（0 ≦ Z < 360）。`JOINT_ZERO_SET` で現在角度から設定するか、数値で入力する | 未設定 |
| `limitMinDeg`・`limitMaxDeg` | 関節角度の可動範囲（limitMinDeg < limitMaxDeg） | 未設定 |
| `limitsEnabled` | ソフトリミットの有効／無効 | 無効 |
| `marginDeg` | ジョグ停止の余裕（§4.7.4） | 1.0° |
| `sensorToleranceDeg` | センサ監視の許容差（§4.7.5） | 2.0° |
| `currentLimitMa` | 運転電流・保持電流（RUN_CURRENT・HOLD_CURRENT）の上限。モーター定格を超える書き込みを防ぐアプリ側の保護。`null` は上限なし（ノードの 250〜3000 mA のみ） | なし |

- 保存先は制御アプリの設定ファイル（ユーザーデータフォルダ、ノード ID をキー）。ノードには保存しない（該当レジスタがない）。
- 検証：`−180 ≦ Z < 180`、`limitMinDeg < limitMaxDeg`、かつ `−180 < Z + limitMinDeg` と `Z + limitMaxDeg < 180`（範囲がセンサの ±180° をまたがない）。
  満たさない場合は `INVALID_JOINT_CONFIG` とし、SENSOR_OFFSET の調整が必要である旨を `message` に入れる。
  `limitsEnabled=true` にするには `Z`・`limitMinDeg`・`limitMaxDeg` がすべて設定済みであること。
  `currentLimitMa` は `null` または 250〜3000 の整数。
- 電流上限は `WRITE_SETTING` でだけ検査する。上限を設定・変更した時点や `LOAD_SETTINGS`・`FACTORY_SETTINGS` の後にノードの値が上限を超えていても、ノードの値は変えずにログへ警告を出す（UI も警告を表示する）。
- `Z` を保存するとき、その時点のノードの SENSOR_OFFSET と FLAGS bit2（センサ方向）を一緒に記録する。
  以後、設定キャッシュ（§3.5）のこれらの値が記録と違う場合（`WRITE_SETTING`・`LOAD_SETTINGS`・`FACTORY_SETTINGS`、別の手段での変更を含む）は、
  出力軸角度の基準が変わったため `Z` を**未設定に戻し**、`JOINT_ZERO_INVALIDATED` イベントを出す。

#### 4.7.3 位置の確定

POSITION を関節角度の計算・ソフトリミットの判定に使えるのは、位置が「確定」のときだけとする。

| 事象 | 位置の状態 |
|------|-----------|
| `SYNC_POSITION` 成功、またはノード起動時の自動同期（SENSOR_STATUS bit4=1 になった） | 確定 |
| `SET_POSITION` の実行 | 未確定 |
| 原点復帰の完了（POSITION=0 に再定義される） | 未確定。ただし制御アプリは `HOME_DONE` を検出したら、センサが有効なら `SYNC_POSITION` を自動で送り、成功で確定に戻す |
| MICROSTEP・STEPS_PER_REV・GEAR_RATIO の変更 | 未確定 |
| ノードの切断・再接続 | 再接続時に SENSOR_STATUS bit4 を読み、1 なら確定 |

#### 4.7.4 移動指令の判定（ソフトリミット有効時）

**判定はセンサ基準（2026-12-13 変更）**：ギアのバックラッシュ・歪みで、ステップ位置から求めた関節角度と出力軸センサの関節角度は必ずずれる。
位置の基準はセンサなので、下表の「関節角度」は、ステップ位置から換算した角度から、最新テレメトリの
`ずれ = jointDeg（ステップ位置）− sensorJointDeg（センサ）` を引いた**センサ予測値**とする（`SOFT_LIMIT` の `targetDeg` もこの値）。
センサ無効などで `sensorJointDeg` が無いときは、ずれ 0（ステップ位置）で判定する。`MOVETO_DEG` の引数そのものは従来どおりステップ位置基準である。

| 指令 | 判定 |
|------|------|
| `MOVETO_DEG` | 目標関節角度が `[limitMinDeg, limitMaxDeg]` の外なら `SOFT_LIMIT` |
| `MOVETO` | 目標 step を関節角度に換算して同じ判定 |
| `MOVE`・`MOVE_DEG` | 送る直前に POSITION（0x08）を読み、現在位置＋移動量を関節角度に換算して同じ判定 |
| `VEL`（ジョグ、0 以外） | 移動方向の限界まで `marginDeg` 以内なら拒否（`SOFT_LIMIT`）。受理した後は、そのノードだけ読み出し周期を 20 ms に上げて POSITION・SPEED を読み、停止予測位置（`現在位置 + v² / (2 × DECEL)`、DECEL は設定キャッシュ）が `限界 − marginDeg` に達したら `STOP` を送り、`SOFT_LIMIT_STOP` イベントを出す。`VEL 0`・`STOP` で通常周期に戻す |

- 位置が未確定なら移動指令（`STOP`・`DISABLE`・`ESTOP` 以外）はすべて `POSITION_UNCONFIRMED` で拒否する。復帰は `SYNC_POSITION`。
- 判定に通っても、ジョグの停止は読み出し周期と CAN の遅延の分だけ遅れうる（20 ms × 速度の行き過ぎ）。原点・リミットスイッチ（J10_MODE=2）が
  付いている関節では、それを最後の安全装置とする。
- `limitsEnabled=false` のノードでは判定しない（組み立て・初期設定用）。モニタアプリ・制御アプリの画面に「ソフトリミット無効」を常時表示する。

#### 4.7.5 センサによる監視

- テレメトリごとに、センサが有効で関節 0° が設定済みのノードについて `sensorJointDeg` を調べ、
  `[limitMinDeg − sensorToleranceDeg, limitMaxDeg + sensorToleranceDeg]` の外にあれば、そのノードへ ESTOP（`CMD 4`）を送り、
  `SOFT_LIMIT_EXCEEDED` イベントを出す（脱調・位置の取り違えによる POSITION とのずれを検出するため）。
- その後は、範囲内へ戻る向きの移動指令だけを受け付ける（目標が範囲内の `MOVETO`・`MOVETO_DEG`、範囲に近づく向きの `VEL`）。

---

## 5. 接続ライフサイクル

### 5.1 モニタアプリ側（`ControlAppClient`）

```typescript
// src/main/adapters/control-app-client.ts
export interface ControlAppClient extends EventEmitter {
  readonly connected: boolean;
  sendCommand(nodeId: number, command: string, args?: unknown[]): Promise<CommandResult>;
  sendEstop(): Promise<EstopResult>;
  on(event: "connectionChanged", listener: (connected: boolean) => void): this;
  on(event: "nodesChanged", listener: (nodes: NodeConnection[]) => void): this;     // §5.2
  on(event: "controlEvent", listener: (e: { nodeId: number; event: string; [k: string]: unknown }) => void): this;
  on(event: "telemetry", listener: (snapshot: NodeTelemetry) => void): this;      // §4.5
}
```

- 起動時にNamed Pipeへの接続を試行する。失敗時（制御アプリ未起動）は既定3秒間隔でリトライする。
- 切断を検知したら`connectionChanged(false)`をemitし、`robot_arm_monitor/REQUIREMENTS.md F-RAM-CTRL-00`の方針どおり
  操作パネルを全て無効化する。切断後も同様にリトライを継続する。

### 5.2 制御アプリ側（IPCサーバ）

- 起動時にNamed Pipeサーバを開始する。モニタアプリが未接続でも制御アプリ自体は通常動作する。
- 2本目のIPC接続要求は拒否する（§3.1）。
- アダプタの接続状態またはノードの接続状態（§3.5）が変わったとき、およびIPCクライアントの接続直後に、
  接続中ノードの一覧を通知する：

```
← {"type":"connection_changed","adapter":"connected","nodes":[{"nodeId":0,"fwVersion":"0.4"},{"nodeId":3,"fwVersion":"0.4"}]}\n
```

### 5.3 残存安全リスク（[design/SYSTEM_REQUIREMENTS.md §6 #5](SYSTEM_REQUIREMENTS.md)）

モニタアプリからのESTOPは本IPC経由の中継のみを通る。制御アプリが未起動・無応答の場合、モニタアプリからのESTOPは
実行できない。0.3 以降は、制御アプリが応答しなくなるとテレメトリ読み出しが止まり、各ノードが COMM_TIMEOUT で
減速停止する（[SYSTEM_REQUIREMENTS.md §4.3](SYSTEM_REQUIREMENTS.md)、COMM_TIMEOUT が設定されている場合のみ）。

---

## 6. 全停止（ESTOP）

1. モニタアプリから`{"type":"estop"}`を受信する（制御アプリ自身のGUIの非常停止も同じ処理）。
2. 制御アプリは**ブロードキャスト（CAN ID 0x000、DLC=1、DATA=`04`）を直ちに送る**。ノードごとのキューを待たず、
   他の要求に割り込んで最優先で送る（CAN ID 0x000 はバス上の調停でも最優先）。ブロードキャストは冪等なので、
   取りこぼし対策として 10 ms 間隔で計3回送る。
3. 各接続中ノードの SPEED（0x0C）を読み、0 であることを確認する。ノードごとの結果を`estop_result`として返す
   （`ok:true`＝停止を確認、`TIMEOUT`＝応答なし）。
4. ブロードキャストは全ノードが同時に受けるため、一部ノードが無応答でも他のノードの停止は妨げられない。

- ESTOP は即停止で**励磁は維持**する（ノードの COMMAND 4）。脱力が必要な場合は続けて各ノードに `DISABLE` を送る。
- ブロードキャストはノードの COMM_TIMEOUT の生存通知に数えられず、CMD_RESULT も更新しない。

---

## 7. 非機能要件

| 項目 | 要件 |
|------|------|
| 信頼性 | IPC切断・再接続、アダプタの抜き差し、ノードの電源断で制御アプリ・モニタアプリのいずれもクラッシュしないこと |
| レイテンシ | ESTOP は制御アプリのIPC受信から最初のブロードキャスト送信まで 10 ms 以内を目標とする（実機評価は制御アプリ実装時に実施） |
| 対象OS | Windows 10/11のみ（両アプリ共通方針） |
| セキュリティ | ローカルNamed Pipeのみ、ネットワーク越しの接続は提供しない（§3.1） |
| 試験 | 擬似 CAN トランスポート（§3.4）で、§4.2 の全コマンド、§4.4 の全エラー、ESTOP、ノードの接続・切断を実機なしで試験できること |

---

## 8. 未解決事項

| # | 項目 | 優先度 | 備考 |
|---|------|--------|------|
| ~~1~~ | ~~制御アプリ自身の要求仕様書が未作成~~（解決：[control_app/REQUIREMENTS.md](../control_app/REQUIREMENTS.md)） | — | — |
| 2 | Named Pipeの接続可否をアプリ間でどう初回検知するか（制御アプリ未起動時のUI表現） | Medium | 0.3 で bridge が廃止されたため、モニタアプリ単体で見られる情報はなくなった |
| 3 | 複数モニタアプリ的クライアントからの同時利用要否 | Low | 現状は単一クライアントのみ許容（§3.1） |
| 4 | ESTOP レイテンシ目標（10 ms）とブロードキャスト3回送信の妥当性 | Medium | 実機評価が必要 |
| 5 | ~~USB-CAN アダプタの機種と `CanTransport` の実装方式~~（SH-C30L・gs_usb に確定、§3.4.1）。残りは Windows での WinUSB 認識、Electron からの npm `usb` の動作、エコー待ち 100 ms とアダプタ送信バッファ上限の実機確認 | Medium | [SYSTEM_REQUIREMENTS.md §6 #8](SYSTEM_REQUIREMENTS.md) |
| ~~6~~ | ~~ソフトリミット（関節ごとの可動範囲制限）を制御アプリで行うか~~（解決：制御アプリで行い、範囲外は拒否。関節 0° は出力軸センサの角度で決める、§4.7） | — | ジョグ停止の行き過ぎ量（20 ms 周期）、`marginDeg`・`sensorToleranceDeg` の既定値は実機で確認する |
| 7 | ノードの再起動（位置・原点の喪失）を制御アプリが検出する方法 | Medium | ノードは起動通知を送らない。STATE が指令なしに ENABLED から DISABLED/NO_VM へ変わったことで推定するか、SENSOR_STATUS bit4 等で判定するか |
