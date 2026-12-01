/** 操作规则与浏览器身份探针共用字段路径；引号中的点和括号属于键名。 */
export const jsonPathPattern = /^\$(?:\.[\w-]+|\[\d+\]|\["(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"\])*$/;
export function jsonPathParts(path: string): string[] {
  const parts: string[] = [];
  const segment = /\.([^.[\]]+)|\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]/y;
  let offset = 1;
  while (offset < path.length) {
    segment.lastIndex = offset;
    const match = segment.exec(path);
    if (!match) return [path];
    parts.push(match[3] ? JSON.parse(match[3]) : match[1] ?? match[2]!);
    offset = segment.lastIndex;
  }
  return parts;
}
export function field(obj: unknown, path: string): unknown {
  for (const key of jsonPathParts(path)) {
    if (!obj || typeof obj !== "object" || !Object.hasOwn(obj, key)) return undefined;
    obj = (obj as Record<string, unknown>)[key];
  }
  return obj;
}
