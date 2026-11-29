// MAIN world 只报告本页的 Storage 方法调用。apply 在隔离 world 写入，不会经过这些方法。
const state = window as Window & { __omemUserStateHook?: boolean };
if (!state.__omemUserStateHook) {
  state.__omemUserStateHook = true;
  const { setItem, removeItem, clear } = Storage.prototype;

  function report(storage: Storage, action: "setItem" | "removeItem" | "clear", key?: string): void {
    const area = storage === window.localStorage ? "localStorage" : "sessionStorage";
    window.postMessage({ type: "omem-user-state:storage-change", area, action, key }, location.origin);
  }

  Storage.prototype.setItem = function (key, value) {
    setItem.call(this, key, value);
    report(this, "setItem", String(key));
  };
  Storage.prototype.removeItem = function (key) {
    removeItem.call(this, key);
    report(this, "removeItem", String(key));
  };
  Storage.prototype.clear = function () {
    clear.call(this);
    report(this, "clear");
  };
}
