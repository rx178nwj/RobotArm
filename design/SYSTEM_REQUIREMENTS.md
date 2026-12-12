# RobotArm2 システム要求仕様書（マスター）

RobotArm2 を構成する全サブシステム（ファームウェア・回路・PCアプリ）の要求仕様書を束ね、
どのサブシステムにも一意に属さない**システム横断の決定事項**（トポロジー、通信アーキテクチャ、
軸マッピング規約）を集約するマスタードキュメント。各サブシステムの詳細仕様はここでは再定義せず、
それぞれの要求仕様書を正とする（§2）。

| 項目 | 内容 |
|------|------|
| 対象 | RobotArm2 全体（ロボットアーム本体・制御系・監視系） |
| 正となる接続構成 | 本書§3。図は [IF_design.drawio](IF_design.drawio) の1ページ目「CAN構成（2026-10-23）」（2ページ目は廃止した旧構成の記録） |
| 版 | 0.2（モータードライバーを CAN 接続の StepperMotorDriver-Node へ変更、2026-10-23） |
| 作成日 | 2026-07-25 |

---

## 1. システム概要

RobotArm2 は、各関節に1台ずつ配置した **StepperMotorDriver-Node**（STM32L433、1軸/台）を **CAN バス**でつなぎ、
PC から駆動・監視するロボットアームである。PC側には**制御アプリ**（モーション制御・CAN バスのマスタ）と
**モニタアプリ**（監視専用、`robot_arm_monitor`）の2アプリが存在する。

各ノードは、ステッピングモータの駆動に加えて、ギヤ後の出力軸の絶対角度（AS5600）、A/B エンコーダまたは
原点・リミットスイッチの入力、モータ電源・基板温度の監視を1台で持つ。

**2026-10-23 の構成変更**：モータードライバーを、旧 SteppingMotorDriver（ESP32-S3、3軸/枚、USB-CDC）から
StepperMotorDriver-Node（CAN）へ変更した。これに伴い、ギア出力角度を集約していた multi_i2c_bridge も廃止した
（出力軸角度は各ノードの AS5600 で取る）。経緯は§7。

関節数・ノード数は固定ではない。個々の関節の呼称（J1、J2…）はユーザー設定によるラベルであり、
システム内部では固定enumとして扱わない（§5）。

---

## 2. サブシステム構成・要求仕様書一覧

| サブシステム | 役割 | 要求仕様書（正） | 実装状況 |
|-------------|------|------------------|----------|
| StepperMotorDriver-Node（ファームウェア・回路） | STM32L433、1軸のモーション制御、出力軸角度（AS5600）、エンコーダ／原点・リミット入力、CAN・USB 通信 | 外部リポジトリ [rx178nwj/StepperMotorDriver-Node](https://github.com/rx178nwj/StepperMotorDriver-Node)（ローカル作業コピー：`H:\OneDrive\CraftWork\SteppingMotorDriver_NEMA23`）：`firmware/docs/requirements.md`（要求仕様）、`firmware/docs/can_interface.md`（CAN IF、上位機器向け）、`firmware/docs/usb_interface.md` 8.3〜8.6 章（レジスタマップ・COMMAND の定義元） | ファームウェア 0.4 実装済み（ノード側リポジトリで管理） |
| USB-CAN アダプタ | PC と CAN バスの接続（市販品、DSD TECH SH-C30L、candleLight/gs_usb） | 本書§4.2 | 機種確定（2026-10-23）。Windows での動作は実機確認待ち（§6 #8） |
| 制御アプリ | CAN バスのマスタ。モーション制御・テレメトリ取得・ソフトリミット・関節設定の保管・モニタアプリへの IPC 中継 | [design/CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md)（CAN マスタ動作・IPC）、[control_app/REQUIREMENTS.md](../control_app/REQUIREMENTS.md)（画面・接続管理・パラメータ範囲・起動終了） | 旧 USB-CDC 版を実装済み。CAN 版への改修は未着手（control_app/REQUIREMENTS.md §9） |
| robot_arm_monitor | 統合監視アプリ（制御アプリ経由でテレメトリ取得・操作中継） | [robot_arm_monitor/REQUIREMENTS.md](../robot_arm_monitor/REQUIREMENTS.md)、[docs/design_spec.md](../robot_arm_monitor/docs/design_spec.md) | Phase1〜11 を旧構成で実装済み。要求仕様は 0.2 で CAN 構成へ改訂済み（2026-10-23）。実装の改修は未着手（同書§9 Phase 12〜17） |

**廃止したサブシステム（2026-10-23）**：以下は新規開発・改修の対象外とする。仕様書・コードは参照用に残す
（multi_i2c_bridge は作業ツリーから削除済み）。

| サブシステム | 旧要求仕様書 |
|-------------|--------------|
| SteppingMotorDriver ファームウェア（ESP32-S3、3軸） | [SteppingMotorDriver/firmware/REQUIREMENTS.md](../SteppingMotorDriver/firmware/REQUIREMENTS.md) |
| SteppingMotorDriver ギア角度モニタ機能 | [GEAR_ANGLE_MONITOR_REQUIREMENTS.md](../SteppingMotorDriver/firmware/GEAR_ANGLE_MONITOR_REQUIREMENTS.md) |
| SteppingMotorDriver BLE・WiFi 通信 | [BLE_WIFI_REQUIREMENTS.md](../SteppingMotorDriver/firmware/BLE_WIFI_REQUIREMENTS.md) |
| SteppingMotorDriver monitor_app | [SteppingMotorDriver/monitor_app/REQUIREMENTS.md](../SteppingMotorDriver/monitor_app/REQUIREMENTS.md) |
| multi_i2c_bridge（ファームウェア・回路・USB 診断 IF・monitor_app） | multi_i2c_bridge/docs/（削除済み） |

---

## 3. システムトポロジー（確定）

```
                         モニター/制御 PC
   ┌──────────────────────────────────────────────────────────┐
   │ モニタアプリ（robot_arm_monitor） ◄─ローカルIPC─► 制御アプリ │
   └──────────────────────────────────────────────┬───────────┘
                                                  │ USB（制御アプリが専有）
                                           USB-CAN アダプタ
                                                  │ CAN 2.0A 500 kbit/s（CANH / CANL / GND）
        ┌─────────────┬─────────────┬──── … ──────┴───┐
     Node ID=0     Node ID=1     Node ID=2   …    Node ID=7
        │             │             │                 │
   ステッピングモータ＋ギヤ＋AS5600（出力軸角度）＋（エンコーダ または 原点・リミットSW）
```

- **1 ノード = 1 軸**。1 本の CAN バスに最大 8 ノード（ノード ID 0〜7、各ノードの DIP スイッチ SW2 の 1〜3 極で設定）。
  現行の関節数（J1〜J6）は 1 バスに収まる。
- ノード ID は**ノードの起動時に 1 回だけ読まれる**。変更後はノードの電源を入れ直す。**同じ ID のノードを 2 台つながない**
  （ノード側に重複検出はなく、バスエラーになる）。
- **終端はバスの物理的な両端の 2 機器だけ**（合成 60Ω）。ノードは SW2 の 4 極目で 120Ω を ON/OFF する。
  USB-CAN アダプタ（SH-C30L）は通常バスの端に置くため、アダプタの終端スイッチと反対端のノードの終端を ON にし、
  途中のノードはすべて OFF にする。
- ノードは CAN バスに 5V を供給しない。モータ電源（VM、10.5〜28 V）はノードごとに別途供給する。
- 物理層・コネクタ（JST PH 3 ピン、J1/J2 は数珠つなぎ用の並列）の詳細はノード側 `can_interface.md` §2 を正とする。

---

## 4. 通信アーキテクチャ方針（サブシステム横断の決定事項、確定）

### 4.1 接続と役割

| 接続 | トランスポート | 役割 |
|------|----------------|------|
| 制御アプリ ⇔ ノード | **USB-CAN アダプタ経由の CAN（制御アプリが専有）** | CAN バスのマスタとして、レジスタの読み書き・COMMAND による制御、ブロードキャストによる全台停止、異常通知の受信、テレメトリの周期読み出し。プロトコルはノード側 `can_interface.md` に従う（[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md) §4） |
| モニタアプリ ⇔ ノード | **直接接続なし** | テレメトリ・操作はすべて制御アプリのローカル IPC 中継を経由する（従来方針を維持） |
| モニタアプリ ⇔ 制御アプリ | ローカル IPC（Windows Named Pipe、[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md)） | 操作の中継、テレメトリ・イベントの中継 |
| 保守用 PC ⇔ ノード（USB） | USB-CDC（ノード単体） | **保守専用**：ファームウェア更新（DFU への移行）、`nemadbg` による調査、通信統計（comm_stats）の読み出し。CAN で運転中のノードに USB から動作指令を出さない（ノード側に CAN・USB 間の排他がない、ノード側 U-9） |

- CAN バスはマスタ・スレーブ方式。ノードが自発的に送るのは FAULT 遷移時の**異常通知**（CAN ID 0x080+ID）だけで、
  周期送信・起動通知はない。状態は制御アプリが周期的に読み出して把握する。
- ノードは無線（BLE/WiFi）を持たない。旧 SteppingMotorDriver で確定していた「無線は読み取り専用」の方針は、
  将来無線経路を追加する場合にもそのまま引き継ぐ。

### 4.2 USB-CAN アダプタへの要求

| 項目 | 要求 |
|------|------|
| プロトコル | CAN 2.0A（クラシック CAN）、標準 11bit ID、500 kbit/s。CAN FD は不要（ノードが非対応） |
| 自動再送 | 有効のまま使う（ノード側 `can_interface.md` §9.1） |
| OS・API | Windows 10/11 で動作し、制御アプリ（Electron / Node.js）から送受信できること |
| 終端 | 内蔵終端を ON/OFF できること（バスの端に置く場合に使う） |

**採用機種（2026-10-23 確定）：DSD TECH SH-C30L**（[製品ページ](https://www.deshide.com/product-details_SH-C30L.html)、
[DSD TECH can-adapters](https://github.com/dsdtech-official/can-adapters)）。

| 項目 | SH-C30L の仕様 | 上記要求との対応 |
|------|----------------|------------------|
| 構成 | CANable 互換、MCU STM32F072C8T6、非絶縁。CAN 線ごとにヒューズと TVS | — |
| プロトコル | CAN 2.0A/2.0B、最大 1 Mbit/s。CAN FD 非対応 | 満たす |
| ファームウェア | **出荷時 candleLight（gs_usb）をそのまま使う**（書き換えない）。slcan への書き換えも可能だが採用しない | — |
| PC 側 API | gs_usb プロトコル（USB ベンダクラス、Windows は WinUSB）を制御アプリから直接扱う（[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md) §3.4）。動作確認・バス解析には Cangaroo（Windows 版あり）を使える | 満たす（Windows での WinUSB 自動認識は実機で確認、§6 #8） |
| 自動再送 | gs_usb の通常モード（ワンショットモードを指定しない）で有効 | 満たす |
| 終端 | 120Ω をスライドスイッチで ON/OFF | 満たす |
| コネクタ | 3 ピン 3.81 mm 端子台（CAN_H / CAN_L / GND）、USB-A ケーブル約 39 cm | ノードは JST PH 3 ピン（1=CANH、2=CANL、3=GND）のため**変換ケーブルを作る** |

slcan への書き換えは採用しない。出荷状態のまま使えること、送信完了の通知（TX echo）とエラーフレームを受け取れることが理由。
制御アプリはアダプタ依存部分を 1 層に閉じ込める（[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md) §3.4）。

### 4.3 緊急停止と通信断時の停止

- 全台停止は、制御アプリが**ブロードキャスト（CAN ID 0x000、DATA=`04` ESTOP）**を 1 フレーム送ることで行う。
  全ノードが同時に受信するため、旧構成の「基板ごとに並行送信」は不要になった。
- モニタアプリからの ESTOP は従来どおり制御アプリへの IPC 中継だけを通る（§6 #5）。
- **各ノードの通信タイムアウト（COMM_TIMEOUT、レジスタ 0x26）を有効にして運用する**。制御アプリが停止・
  ハングした場合や、USB-CAN アダプタ・CAN 配線が外れた場合に、ノードは最後の要求から設定時間後に**減速停止**する
  （FAULT にはならず ENABLED のまま）。制御アプリのテレメトリ読み出しが生存通知を兼ねる。
  設定値は暫定で COMM_TIMEOUT=500 ms、テレメトリ周期 100 ms（タイムアウトの 1/3 以下、§6 #9）。
  ブロードキャストは生存通知に数えられない。

### 4.4 角度換算の責務（旧方針からの変更）

- 旧構成ではステップ⇔角度の換算をファームウェアが行っていた（旧 F-MOT-12、`GET POS_DEG` 等）。
  ノードのファームウェアは、出力軸角度（SHAFT_ANGLE、0.01°）以外を角度で返さず、位置・移動指令はステップ単位である。
- **ステップ⇔出力軸角度の換算は制御アプリが一元的に行う**。換算係数は出力軸 1 回転あたりのステップ数
  `N = GEAR_RATIO × STEPS_PER_REV × MICROSTEP`（いずれもノードのレジスタ）で、制御アプリは接続時と設定変更時に
  ノードから読み直す。**換算に使う設定をアプリ側に重複して持たない**（ノードのレジスタを正とする）。
- モニタアプリは換算しない（制御アプリが換算済みの値を中継する。従来方針を維持）。

### 4.5 関節角度とソフトリミット（2026-10-23 確定）

- **関節の 0° は出力軸センサ（AS5600）の角度で決める**。関節が基準姿勢（DH パラメータの 0°）にあるときの出力軸角度 `Z` を関節ごとに保存し、
  関節角度 = 出力軸角度 − `Z` とする。`Z` は制御アプリの設定として持つ（ノードに該当レジスタがないため）。
- 関節の可動範囲が出力軸センサの 0° をまたがないよう、ノードの SENSOR_OFFSET を先に調整する（ノード側 FR-POS-07 の前提）。
- **ソフトリミットは制御アプリが行い、範囲外への移動指令は拒否する**（旧ファームウェアのクランプ動作から変更）。
  ジョグは停止予測位置で手前に止め、さらに出力軸センサの角度が範囲を外れたらそのノードを ESTOP する。
- 位置（POSITION）は出力軸センサに合わせた（SYNC_POSITION）ときだけ「確定」とし、未確定の間はソフトリミット有効の関節を動かさない。
- 詳細は [CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md) §4.7。

---

## 5. 軸マッピング規約

- **1 ノード = 1 論理軸**。システム内部の識別キーは **CAN ノード ID（0〜7）**とする。
  旧構成の「基板固有ID（factory MAC）＋ローカル軸番号（0〜2）」は廃止した。
- 表示名（「J1」「J2」等）とノード ID の対応はユーザーが設定するラベルであり、識別キーにはしない。
- ノード ID は DIP スイッチの設定値であり、ノードを個体識別するシリアル番号ではない。DIP の設定誤り・配線の
  取り違え（関節とノードの対応違い）はシステムでは検出できないため、組み立て時に確認する。
- 上限は 1 バスあたり 8 軸。8 軸を超える場合は 2 本目のバス（アダプタ追加）が必要になる（§6 #12）。
- この規約は制御アプリ・モニタアプリで共通に用いる。

---

## 6. 未解決事項（システム全体、外部依存）

以下はいずれかの単一サブシステムの要求仕様書には収まらない、システム横断の未解決事項。
旧 #1〜#4（BLE テレメトリ・IPC 未設計・BLE ペアリング・WiFi）は解決済み、または 2026-10-23 の構成変更で対象外になった。
旧 #6（12 軸上限）は §5 の 1 バス 8 軸に置き換えた。

| # | 項目 | 優先度 | 影響先 |
|---|------|--------|--------|
| 5 | **残存安全リスク**：モニタアプリからの ESTOP は制御アプリへの中継経路のみを通るため、制御アプリが未起動・無応答の場合は実行できない。2026-10-23 以降は、ノードの COMM_TIMEOUT（§4.3）により、制御アプリが応答しなくなった場合でもノードは減速停止する（ただし即停止ではなく、制御アプリが未起動のまま手動でノードを動かしている場合は対象外）。ハードウェア非常停止（VM 遮断等）の要否は別途検討 | High | 制御アプリ、robot_arm_monitor、安全設計全体 |
| ~~7~~ | ~~制御アプリ自身の要求仕様書が未作成~~（解決：[control_app/REQUIREMENTS.md](../control_app/REQUIREMENTS.md) を作成） | — | — |
| 8 | ~~USB-CAN アダプタの機種と PC 側 API の選定~~（機種は DSD TECH SH-C30L、API は出荷時ファームの gs_usb に確定、§4.2）。**残り**：Windows で WinUSB として自動認識されること（認識されない場合は Zadig 等で WinUSB を割り当てる）、Electron から USB ライブラリ（npm `usb`）で開けることを実機で確認する | Medium | 制御アプリ（CAN トランスポート層） |
| 9 | COMM_TIMEOUT とテレメトリ周期の確定値（暫定 500 ms / 100 ms）。バス負荷（6 ノード・100 ms 周期で約 2 割の見込み）と応答性を実機で確認して決める | Medium | 制御アプリ、ノード設定 |
| ~~10~~ | ~~複数軸の同期移動~~（**現時点では不要**、2026-10-23 決定。複数軸は軸ごとの指令を順に送る。直線補間など同期が要る動作が必要になった時点で再検討する、§8 段階3） | — | — |
| ~~11~~ | ~~旧ドライバにあってノードにない機能の扱い~~（(a) ソフトリミットは解決（§4.5）。(c) 脱調検出は出力軸センサの監視で一部代替。(b) 電流計測、(d) ポテンショメータ、(e) 外付けドライバ、(f) アイドルタイムアウトによる自動脱力は**現時点では不要**、2026-10-23 決定） | — | — |
| 15 | **DH パラメータの正が一本化されていない**：[check_dh.py](check_dh.py)（2026-07-19 更新、ヘッダは Rev 0.9）の値と、以前の記録（Rev 0.9、2026-06-28）の表が食い違う。robot_arm_monitor の DH ラボは設定ファイルから読む。段階2（§8）の前に、正となる DH 表を1つの文書に定め、関節 0°・正の向きとの対応を書く | High | 段階2・3、robot_arm_monitor（DH ラボ）、制御アプリ |
| 16 | **運動学の計算とロボット構成（DH 表・関節⇔ノード ID の対応）をどのアプリが持つか**。案：制御アプリが「ロボット構成」として持ち（姿勢指令を実行し安全判定を行うのが制御アプリのため）、モニタアプリは IPC で読む。現状は関節⇔ノード ID の対応（論理軸マッピング）をモニタアプリが持っているため、移すかどうかを段階2の前に決める | High | 制御アプリ、robot_arm_monitor |
| 17 | J6 のモータ仕様（型番・減速比・取り付け）が未記載 | Medium | 段階1（J6 の検証）、DH 表 |
| 12 | 8 軸を超える構成（2 本目の CAN バス）の要否 | Low | 全体 |
| ~~13~~ | ~~[IF_design.drawio](IF_design.drawio) を CAN 構成へ更新する~~（解決：1ページ目に CAN 構成を追加、旧構成は2ページ目に保存） | — | — |
| ~~14~~ | ~~関節の角度 0 と出力軸センサの角度 0 の関係~~（解決：関節 0° は出力軸センサの角度 `Z` で決め、制御アプリが関節ごとに保存する。§4.5） | — | — |

各サブシステム固有の未解決事項は、それぞれの要求仕様書（§2）を参照。

---

## 7. 決定ログ

| 日付 | 決定内容 |
|------|---------|
| 2026-07-25 | `robot_arm_monitor`（統合モニタアプリ）の新設を決定。SteppingMotorDriver・multi_i2c_bridgeの既存単体アプリとは別に新規プロジェクトとして開始 |
| 2026-07-25 | bridge:SteppingMotorDriverの1:1ペアリング、種別混在ポート自動判別（VID一次分類）を確定 |
| 2026-07-25 | ギア角度突合判定は静止中限定・閾値1.0°、グラフ表示は系列数を絞ったレイアウトで確定 |
| 2026-07-25 | USB通信ブリッジ（ブローカー）方式を検討したが撤回。[IF_design.drawio](IF_design.drawio) の確定により、制御アプリ=USB専有・モニタアプリ=Bluetooth（読取専用）+USB(bridge直接) のトランスポート分離方式へ変更 |
| 2026-07-25 | 基板構成を2+2から3+3（現行）・将来最大4+4へ更新。軸マッピングを固定J1〜J6から動的な論理軸リスト（最大12軸）へ一般化 |
| 2026-07-25 | モニタアプリのモーション制御操作は制御アプリへのIPC中継方式に確定。ESTOPも同経路のみを通ることを確定し、残存安全リスクとして記録 |
| 2026-07-25 | システム横断の要求仕様（本書）を新設し、[robot_arm_monitor/REQUIREMENTS.md](../robot_arm_monitor/REQUIREMENTS.md) §7 の内容を移管 |
| 2026-07-25 | SteppingMotorDriverのBLE・WiFi通信要件を新設（[BLE_WIFI_REQUIREMENTS.md](../SteppingMotorDriver/firmware/BLE_WIFI_REQUIREMENTS.md)）。GATTサービス構成（既存USBコマンドのJSON構造を転用）、ペアリング方式（Just Works+ボンディング）、WiFi用途（BLE代替の高帯域テレメトリ、USB-CDC経由プロビジョニング）を確定し、§6 #1/#3/#4をクローズ |
| 2026-08-01 | multi_i2c_bridgeに0位置設定機能（磁石取付誤差の補正）を追加。ch毎に現在位置を0degとして設定するコマンド（上流I2C `CMD=ZERO_SET`/USBシリアル`ch zero set`）と、オフセットのEEPROM永続化を要件化し、Arduino版ファームウェアへ実装（[multi_i2c_bridge/docs/design_spec.md](../multi_i2c_bridge/docs/design_spec.md) §5.5、[command_spec.md](../multi_i2c_bridge/docs/command_spec.md) §4.10） |
| 2026-08-01 | SteppingMotorDriverに、multi_i2c_bridgeの0位置設定を発行する`SET GEAR_ZERO`/`GEAR_ZERO_CLEAR`コマンドを追加（[GEAR_ANGLE_MONITOR_REQUIREMENTS.md F-GEAR-10](../SteppingMotorDriver/firmware/GEAR_ANGLE_MONITOR_REQUIREMENTS.md)）。BLE/WiFi経由での発行案を検討したが、§4の恒久方針（BLE/WiFiは読み取り専用・書き込みコマンド恒久対象外）を維持することを確認し、**USB-CDC（制御アプリ）限定**で確定。BLE/WiFiは較正状態の参照（`zero_calibrated`）のみ追加（[BLE_WIFI_REQUIREMENTS.md](../SteppingMotorDriver/firmware/BLE_WIFI_REQUIREMENTS.md) §1.3/§4.1） |
| 2026-07-26 | 制御アプリ・モニタアプリのIPC中継プロトコルを新設（[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md)）。Windows Named Pipe・改行区切りJSON、基板固有ID＋ローカル軸番号でのコマンドアドレス指定、ESTOP集約の並行発行方式を確定し、§6 #2をクローズ。制御アプリ自身のGUI要求仕様書は新たな未解決事項（§6 #7）として記録 |
| 2026-08-01 | robot_arm_monitorのbridge保守コマンドGUIに0位置設定（`ch <0..5> zero set/clear`）を追加。チャンネルカードにボタンを追加し、`channel_zero_set`実行時のみ確認ダイアログを表示（[robot_arm_monitor/REQUIREMENTS.md F-RAM-GEAR-04](../robot_arm_monitor/REQUIREMENTS.md)） |
| 2026-08-02 | multi_i2c_bridgeに0位置設定後の角度確認用USBコマンド`ch <0..5> angle`を要件化（[usb_serial_spec.md §4.8](../multi_i2c_bridge/docs/usb_serial_spec.md)、ファームウェア未実装）。robot_arm_monitorにも対応する参照機能（チャンネルカードでの角度即時表示）を要件化（[robot_arm_monitor/REQUIREMENTS.md F-RAM-GEAR-04](../robot_arm_monitor/REQUIREMENTS.md)、いずれも未実装） |
| 2026-08-09 | §4のBluetooth（読み取り専用）方式を撤回し、モニタアプリのSteppingMotorDriverテレメトリ取得経路をUSB-CDC（制御アプリ経由のローカルIPC中継）へ変更。制御アプリがUSB-CDCの既存`GET`系コマンド（`GET STATE`/`GET POS`/`GET VEL`/`GET ENC`/`GET ADC`/`GET FAULT_INFO`/`GET POS_DEG`/`GET ENC_DEG`/`GET POT_DEG`/`GET GEAR_STATUS`）を周期ポーリングし、既存IPCプロトコル（[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md)）に新設した`telemetry`フレームでモニタアプリへ中継する（同書§4.3改訂）。ファームウェア側のBLE/WiFiテレメトリ機能自体は変更せず恒久方針として維持し、robot_arm_monitorの`stepping-motor-ble-adapter.ts`（BLE central実装）は削除した |
| 2026-10-23 | **モータードライバーを CAN 接続の StepperMotorDriver-Node（STM32L433、1軸/台、[rx178nwj/StepperMotorDriver-Node](https://github.com/rx178nwj/StepperMotorDriver-Node)）へ変更**。CAN バスのマスタは PC＋USB-CAN アダプタとし、制御アプリがアダプタを専有する（ゲートウェイ基板は置かない）。旧 SteppingMotorDriver（ESP32-S3、3軸、USB-CDC）と multi_i2c_bridge を廃止し、出力軸角度は各ノードの AS5600 で取る。軸の識別キーを「基板固有ID＋ローカル軸番号」から「CAN ノード ID（0〜7）」へ変更（§5）。全台停止はブロードキャスト ESTOP 1 フレーム、通信断時はノードの COMM_TIMEOUT で減速停止（§4.3）。ステップ⇔角度の換算をファームウェアから制御アプリへ移す（§4.4）。BLE/WiFi は対象ハードウェアがなくなった。§1〜§6 を全面改訂し、新たな未解決事項 #8〜#14 を追加。本日は仕様書のみの更新で、制御アプリ・robot_arm_monitor の実装は旧構成のまま |
| 2026-10-23 | USB-CAN アダプタを **DSD TECH SH-C30L**（CANable 互換、STM32F072、CAN 2.0A/B、終端スイッチ付き）に確定。出荷時ファームの candleLight（gs_usb）をそのまま使い、制御アプリが gs_usb プロトコルを WinUSB 経由で直接扱う（slcan への書き換えは採用しない）。コネクタが 3.81 mm 端子台のため、ノードの JST PH への変換ケーブルが必要（§4.2）。§6 #8 は Windows での実機確認を残して優先度を Medium に下げた |
| 2026-10-23 | **関節の 0° を出力軸センサ（AS5600）の角度で決め、ソフトリミットを制御アプリで行う**ことを確定（§4.5、[CONTROL_APP_REQUIREMENTS.md](CONTROL_APP_REQUIREMENTS.md) 0.4 §4.7）。範囲外の移動指令は拒否（旧ファームのクランプから変更）、ジョグは停止予測で手前に停止、センサの関節角度が範囲を外れたらそのノードを ESTOP。制御アプリ自身の要求仕様書 [control_app/REQUIREMENTS.md](../control_app/REQUIREMENTS.md) を新設、robot_arm_monitor の実装仕様書（docs/design_spec.md 0.2）を CAN 構成へ改訂、[IF_design.drawio](IF_design.drawio) に CAN 構成図を追加。§6 #7・#13・#14 をクローズし、#11 の (a) を解決 |
| 2026-10-23 | §6 #10（複数軸の同期移動）と #11 の残り（電流計測・ポテンショメータ・外付けドライバ・自動脱力）を**現時点では不要**としてクローズ。開発を **段階1 各軸の動作確認・検証 → 段階2 順運動学による基本姿勢の構成 → 段階3 逆運動学による姿勢制御** の順に進めることを決定し、§8 に開発ロードマップを新設。段階2の前提として #15（DH 表の一本化）・#16（運動学とロボット構成の持ち主）・#17（J6 モータ仕様）を追加 |

---

## 8. 開発ロードマップ（2026-10-23 決定）

システムを次の3段階で立ち上げる。各段階は前の段階の完了条件を満たしてから始める。

| 段階 | 目的 | 主な成果物 |
|------|------|-----------|
| 0 | ソフトウェアの準備：制御アプリ CAN 版（[control_app/REQUIREMENTS.md](../control_app/REQUIREMENTS.md) §9 Phase C1〜C4）、必要に応じて robot_arm_monitor の関節検証パネル | 制御アプリでノードを操作・監視できる |
| 1 | **各軸の動作確認・検証**：関節ごとに、配線・設定・センサ・向き・ギア比・関節 0°・可動範囲・速度・保持・安全機能を確かめ、値を確定する | [AXIS_VERIFICATION.md](AXIS_VERIFICATION.md) の検証記録、ノードに保存した設定、制御アプリの関節設定 |
| 2 | **順運動学による基本姿勢の構成**：DH 表と関節角度から手先位置を計算し、基本姿勢（ホーム・格納など）を関節角度の組として定義・検証する | 正となる DH 表、基本姿勢の定義（関節角度と計算上の手先位置）、実測との照合記録 |
| 3 | **逆運動学による姿勢制御**：目標の手先位置・姿勢から関節角度を求め、基本姿勢と組み合わせて腕を動かす | 逆運動学の計算、手先目標での移動指令、作業空間の制限 |

### 8.1 段階1：各軸の動作確認・検証

- 手順と記録様式は [AXIS_VERIFICATION.md](AXIS_VERIFICATION.md) に定める。関節は1つずつ（他の関節は脱力または保持）検証する。
- 完了条件：全関節について同書の全項目が合格し、(1) ノード設定（電流・分割数・ギア比・速度・加減速・COMM_TIMEOUT・センサ設定）がノードに保存され、
  (2) 関節 0° と可動範囲が制御アプリに保存され、ソフトリミットが有効になっていること。

### 8.2 段階2：順運動学による基本姿勢の構成

- **前提**：§6 #15（正となる DH 表）と #16（運動学とロボット構成の持ち主）を決めておく。DH 表の各関節の θ=0（オフセット込み）と正の回転向きを、
  段階1で設定した関節 0°（出力軸センサ基準）と向きに一致させる。一致しない場合は DH 表のオフセットではなく関節 0° の設定側で合わせることを基本とする。
- **順運動学**：関節角度 q（全関節の関節角度）から各関節の位置と手先の位置・姿勢を計算する。計算は TypeScript の純粋関数として1か所にまとめ、
  制御アプリとモニタアプリ（DH ラボ）で共用する。既存の DH ラボの計算（`robot_arm_monitor/src/shared/dh-lab.ts`）を基にし、[check_dh.py](check_dh.py) と同じ結果になることを試験で確かめる。
- **基本姿勢**：名前付きの関節角度の組として定義する（例：ホーム（直立）、格納（折りたたみ）、作業準備、保守）。各姿勢について次を満たすこと。
  - すべての関節角度がソフトリミットの範囲内
  - 順運動学で計算した各関節・手先の位置が床（ベース面）より上にあり、腕どうしが干渉しない（簡易判定：関節位置どうしの最小距離）
  - 計算上の手先位置を記録する
- **姿勢間の移動**：同期移動は行わない（§6 #10）。姿勢ごとに関節を動かす順序（例：格納へは手首→肘→肩→旋回の順、展開はその逆）を定義し、
  1 関節ずつ移動完了を待って次へ進む。途中で ESTOP・ソフトリミット・FAULT が起きたら残りを中止する。
- **検証**：各基本姿勢で手先の位置を実測し（定規・治具）、計算値との差を記録する。初期の目標は差 5 mm 以内とし、超える場合は DH 表の寸法・関節 0° を見直す。
- 完了条件：基本姿勢がすべて定義・検証され、制御アプリから姿勢名を指定して移動できること。

### 8.3 段階3：逆運動学による姿勢制御

- **逆運動学**：目標の手先位置・姿勢（ベース座標）から関節角度を求める。まず数値解法（ヤコビアンを使った減衰最小二乗法）で実装し、
  現在の関節角度（または指定した基本姿勢）を初期値として、それに最も近い解を採る。手首の構造から解析解が得られる場合は後で置き換えてよい。
- **解の検証**：求めた関節角度を順運動学に戻して目標との差（位置 1 mm・姿勢 0.5° 以内を目安）を確かめ、ソフトリミット・床・干渉・特異姿勢の近く
  （ヤコビアンの条件が悪い）でないことを確認する。満たさなければ指令を出さない。
- **移動のしかた**：目標の関節角度へ、段階2と同じく関節ごとに移動する（関節空間での移動。途中の手先の経路は直線にならない）。
  基本姿勢を経由点として使える（例：格納 → 作業準備 → 目標）。
- **手先での微小移動（任意）**：手先を X/Y/Z・姿勢の小さな刻みで動かす操作は、刻みごとに逆運動学を解いて関節を順に動かす形で行う。
- **対象外**：手先の直線補間・連続経路の追従。複数関節の同期が必要なため、必要になった時点で §6 #10 を再検討する。
- 完了条件：作業空間内の試験点（数点〜十数点）へ手先目標で移動でき、実測の手先位置が目標と許容差内に入ること。繰り返し精度を出力軸センサと実測で記録する。
