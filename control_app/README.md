# Robot Arm Control（CAN 版）

USB-CAN アダプタ **DSD TECH SH-C30L**（candleLight／gs_usb）を専有して CAN バスのマスタとなり、
**StepperMotorDriver-Node**（ノード ID 0〜7、1 軸/台）を操作・監視する Electron アプリです。
`robot_arm_monitor` からの操作もこのアプリが Named Pipe（`\\.\pipe\robotarm-control-app`、IPC 0.3）で受けてノードへ送ります。

要件は [REQUIREMENTS.md](REQUIREMENTS.md)、CAN 上の手順・IPC・関節角度とソフトリミットは
[design/CONTROL_APP_REQUIREMENTS.md](../design/CONTROL_APP_REQUIREMENTS.md) 0.4 を正とします。

```
robot_arm_monitor ◄─IPC─► 制御アプリ ─USB(WinUSB)─ SH-C30L ─CAN 500 kbit/s─ Node ID 0〜7
```

## 起動

```powershell
cd control_app
npm ci
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm start
```

モニタも一緒に使う場合は、リポジトリ直下の `start_robot_arm_apps.cmd`（制御アプリ → モニタの順に起動）を使えます。
`robot_arm_monitor` の模擬制御アプリ（`npm run mock`）とは同じ Named Pipe を使うので、同時には起動しないでください。

- 起動するとアダプタを自動で開き、ID 0〜7 を 3 秒ごとに探索します。見つかったノードは 100 ms 周期で状態を読み出します。
- **起動時・再接続時にノードを自動で励磁しません**。励磁・移動は必ず操作で始めます。
- ESTOP は画面右上の赤いボタン、または **Esc キー**。全ノードへブロードキャスト ESTOP（励磁は維持）を送ります。
- 終了時は全ノードへ STOP を送り、停止を待ってからアダプタを閉じます（脱力はしません）。

### アダプタが開けない場合

| 表示 | 対処 |
|------|------|
| アダプタが見つかりません | USB を挿し直す。デバイスマネージャーに「candleLight USB to CAN adapter」があるか確認 |
| WinUSB ドライバが割り当てられていない | Zadig で「candleLight USB to CAN adapter (Interface 0)」に WinUSB を割り当てる |
| 他のアプリが使用中 | Cangaroo などを閉じる |
| バス「ACK なし」 | ノードの電源、CANH/CANL の配線、両端の終端（DIP 4 番）を確認 |

## 実機なしで動かす（擬似アダプタ）

```powershell
npm run sim      # ノード 0〜2 を模擬（実機には送信しません）
```

## 試験

```powershell
npm test               # 擬似 CAN でノード管理・ソフトリミット・ESTOP・IPC（モニタのクライアントで接続）
npm run test:ui        # 画面のスモーク試験（擬似アダプタ）
npm run hardware:probe # 実機：アダプタを開いて ID 0〜7 を探索し、状態と設定を表示（読み出しのみ）
npm run test:hardware  # 実機：アダプタ→制御アプリ→IPC→モニタのクライアントの結合試験（動作なし）
```

## 設定ファイル

ユーザーデータフォルダ（`%APPDATA%\robotarm-control-app\`）に置きます。

| ファイル | 内容 |
|----------|------|
| `settings.json` | テレメトリ周期・応答待ち・ジョグ中の読み出し周期・探索周期、ノードの表示名 |
| `joints.json` | ノードごとの関節 0°・可動範囲・ソフトリミット（ノードには保存しない） |
| `logs\control_YYYYMMDD.log` | 操作・イベント・接続のログ（7 日分） |

## 構成

| ファイル | 役割 |
|----------|------|
| `src/main/can/gs-usb-transport.ts` | gs_usb（SH-C30L）の送受信。500 kbit/s、送信完了（エコー）待ち、ACK なし・バスオフからのリセット |
| `src/main/can/sim-transport.ts` | 擬似トランスポート（ノードのレジスタ・状態機械の模擬） |
| `src/main/can/protocol.ts` | フレーム・レジスタ・COMMAND の定義 |
| `src/main/node-bus.ts` | 探索、ノードごとの直列キュー、テレメトリ、イベント合成、コマンド、関節角度・ソフトリミット・センサ監視、ESTOP |
| `src/main/joint-store.ts` | `joints.json` と関節設定の検証 |
| `src/main/ipc-server.ts` | モニタアプリ向け IPC 0.3 |
