export type Remember = (method: string, url: string) => void;
/** 发请求前等一等：Mock 集的配置送到（最多 300 ms）、上一次命中报告完。 */
export type Candidates = (url: string) => Promise<void>;

export function absoluteUrl(value: string | URL): string {
  try {
    return new URL(String(value), location.href).href;
  } catch {
    return String(value);
  }
}
