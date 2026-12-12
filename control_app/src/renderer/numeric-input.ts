// 数値入力欄をキーボード（日本語入力 ON のままでも）で打てるようにする。
// <input type="number"> は IME が出す全角数字（１２３）を受け付けず、何も入らなくなる。
// そこで type="number" の欄を実行時に text 化し、全角→半角へ変換する。
// ↑↓キーとマウスホイール（フォーカス中のみ）での増減は step/min/max 属性に従って残す。
// 後から innerHTML で作られる欄も MutationObserver で同様に変換する。
// 変換後の欄は data-numeric 属性で識別する（type 属性では選択しないこと）。
// このファイルは robot_arm_monitor/src/renderer/numeric-input.ts と同一内容。
(() => {
  const MAP: Record<string, string> = {
    "．": ".", "。": ".", "－": "-", "ー": "-", "―": "-", "−": "-", "‐": "-", "＋": "+", "ｅ": "e", "Ｅ": "e"
  };
  const half = (text: string): string => text
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[．。－ー―−‐＋ｅＥ]/g, c => MAP[c])
    .replace(/[^0-9.+\-eE]/g, "");

  const isNumeric = (target: EventTarget | null): target is HTMLInputElement =>
    target instanceof HTMLInputElement && target.dataset.numeric !== undefined;

  function upgrade(input: HTMLInputElement): void {
    if (input.type !== "number") return;
    input.type = "text";
    input.dataset.numeric = "";
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.spellcheck = false;
  }
  function scan(root: ParentNode): void {
    root.querySelectorAll<HTMLInputElement>('input[type="number"]').forEach(upgrade);
  }

  function normalize(input: HTMLInputElement): void {
    const value = input.value, fixed = half(value);
    if (fixed === value) return;
    const caret = half(value.slice(0, input.selectionStart ?? value.length)).length;
    input.value = fixed;
    input.setSelectionRange(caret, caret);
  }

  const decimals = (text: string): number => (text.split(".")[1] ?? "").replace(/e.*$/i, "").length;
  function stepBy(input: HTMLInputElement, direction: 1 | -1): void {
    if (input.disabled || input.readOnly) return;
    const stepAttr = input.getAttribute("step") ?? "1";
    const step = Number(stepAttr) > 0 ? Number(stepAttr) : 1; // "any" は 1
    const current = Number(half(input.value));
    let next = (Number.isFinite(current) ? current : 0) + direction * step;
    const min = Number(input.getAttribute("min") ?? NaN), max = Number(input.getAttribute("max") ?? NaN);
    if (Number.isFinite(min)) next = Math.max(min, next);
    if (Number.isFinite(max)) next = Math.min(max, next);
    const places = Math.min(10, Math.max(decimals(String(step)), Number(stepAttr) > 0 ? 0 : decimals(input.value)));
    input.value = String(Number(next.toFixed(places)));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  scan(document);
  new MutationObserver(records => {
    for (const record of records) {
      record.addedNodes.forEach(node => {
        if (node instanceof HTMLInputElement) upgrade(node);
        else if (node instanceof Element) scan(node);
      });
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  document.addEventListener("input", event => {
    if (isNumeric(event.target) && !(event as InputEvent).isComposing) normalize(event.target);
  }, true);
  document.addEventListener("compositionend", event => {
    if (isNumeric(event.target)) normalize(event.target);
  }, true);
  document.addEventListener("keydown", event => {
    if (!isNumeric(event.target) || event.isComposing) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    stepBy(event.target, event.key === "ArrowUp" ? 1 : -1);
  }, true);
  document.addEventListener("wheel", event => {
    if (!isNumeric(event.target) || document.activeElement !== event.target || event.deltaY === 0) return;
    event.preventDefault();
    stepBy(event.target, event.deltaY < 0 ? 1 : -1);
  }, { capture: true, passive: false });
})();
