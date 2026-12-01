/** 隔离 world 直接生成键名清单，Storage 值只在求长度时读取，不返回快照。 */
export function readUserStateMetadata(origin: string) {
  if (location.origin !== origin) throw new Error("标签页已离开登录态站点");
  const read = (storage: Storage) => {
    const entries: { key: string; valueLength: number }[] = [];
    for (let index = 0; index < storage.length && entries.length < 200; index++) {
      const key = storage.key(index);
      if (key && key.length <= 256) entries.push({ key, valueLength: storage.getItem(key)?.length ?? 0 });
    }
    return entries;
  };
  return { localStorage: read(localStorage), sessionStorage: read(sessionStorage) };
}
