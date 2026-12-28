/** Only strong signals stop the coding loop. Unrecognised test failures still go to the coder. */
export type EnvironmentReason = "sdk" | "program" | "sandbox" | "login" | "download" | "setup" | "approval" | "install" | "repository" | "model";
export type EnvironmentPhase = "prepare" | "coding" | "check" | "sync" | "review" | "recheck";
export type EnvironmentIssue = {
  reason: EnvironmentReason;
  message: string;
  tool?: string;
  version?: string;
  approval?: string;
  automatic?: boolean;
};
export type EnvironmentWait = EnvironmentIssue & {
  phase: EnvironmentPhase; space: string; since: string; key: string; attempts: number;
  retryAt?: string; requestedAt?: string; repair?: boolean;
};
export class EnvironmentBlocked extends Error {
  readonly space: string;
  readonly phase: EnvironmentPhase;
  readonly issue: EnvironmentIssue;
  constructor(space: string, phase: EnvironmentPhase, issue: EnvironmentIssue) {
    super(issue.message);
    this.space = space;
    this.phase = phase;
    this.issue = issue;
  }
}

export function environmentIssue(output: string, code?: number): EnvironmentIssue | undefined {
  if (code === 0) return;
  const sdk = output.match(/(?:^|\s)`?([a-z][a-z0-9+._-]{0,48})@v?([\d]+(?:\.\d+){0,3})`?\s+(?:is )?not installed\b/im);
  const go = output.match(/go: (?:go\.mod|\S+) requires go >= ([\d.]+)/);
  if (sdk || go) {
    const tool = sdk?.[1] ?? "go", version = (sdk?.[2] ?? go![1]).replace(/\.$/, "");
    return { reason: "sdk", tool, version, message: `缺少可用的 ${tool} ${version}，需要在这个仓库目录里核对版本。` };
  }
  if (/运行目录挂载已改变|工作区挂载已改变|(?:^|\n)bwrap: |没进沙箱|无法启动沙箱|只能在沙箱里跑|(?:^|\n).*?(?:index\.lock|\.git\/|mkdir |open |write |[a-z]+: ).*(?:Read-only file system|EROFS\b|只读文件系统)/i.test(output))
    return { reason: "sandbox", message: "沙箱挂载或写入失败，请检查工作区、临时目录和 Git 权限。" };
  const missing = output.match(/(?:^|\n)(?:(?:[\w./-]+(?:\[\d+\])?):\s*(?:(?:line )?\d+:\s*)?)?([a-zA-Z0-9][\w.+-]{0,80}): (?:command not found|找不到命令|未找到命令|not found)\s*(?:\n|$)/) ??
    output.match(/(?:^|\n)(?:.*?env: [‘'"]?|.*?spawn )([a-zA-Z0-9][\w.+-]{0,80})(?:[’'"]?: No such file or directory| ENOENT)/);
  if (missing && (code === undefined || code === 127 || /command not found|找不到命令|未找到命令|spawn \S+ ENOENT|env: /.test(output)))
    return { reason: "program", tool: missing[1], message: `当前环境找不到 ${missing[1]}。` };
  if (/(?:fatal: (?:could not read Username|Authentication failed)|Permission denied \(publickey|npm (?:ERR!|error) code E(?:401|403)|(?:fetch|download|registry|git ls-remote).*(?:401 Unauthorized|403 Forbidden|authentication required))/i.test(output))
    return { reason: "login", message: "拉取依赖需要登录或授权，请核对这次执行使用的账号。" };
  if (/(?:fetch|download|registry|go: |https?:\/\/|npm (?:ERR!|error)|fatal: unable to access|git ls-remote).*(?:EAI_AGAIN|ETIMEDOUT|ECONNRESET|ENETUNREACH|i\/o timeout|TLS handshake timeout|Temporary failure in name resolution|Could not resolve host|connection timed out|502 Bad Gateway|503 Service Unavailable|504 Gateway)/i.test(output))
    return { reason: "download", message: "下载依赖超时或服务暂时不可用。" };
  return undefined;
}
