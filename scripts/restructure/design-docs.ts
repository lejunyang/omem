function group(to: string, ...files: string[]): [string, string][] {
  return files.map(file => [`docs/v2/${file}`, `docs/v2/${to}/${file}`]);
}

export const designDocs = [
  ...group("adapters",
    "browser-extension.md", "connectors.md", "doubao-cloud-backend.md", "ide.md", "lark-cards.md",
    "lark-message-action.md", "remote.md", "web-research.md"),
  ...group("app", "remote-clients.md"),
  ...group("context",
    "agent-skills.md", "asks.md", "cite-anchors.md", "code-index.md", "item-maintenance.md", "judge-models.md",
    "personal-skills.md", "quality.md", "requirements.md", "source-findings.md", "team-work.md",
    "wiki-verify.md", "work-state.md"),
  ...group("kernel",
    "agent-accounts.md", "ai-models.md", "ai-policy.md", "command-gate.md", "credentials.md",
    "external-access.md", "interactive-ui.md", "mesh.md", "multi-user.md", "plugin-telemetry.md",
    "restart-hold.md", "sandbox-egress-compatibility.md", "sandbox-everyday.md"),
  ...group("kernel/db",
    "external-services.md", "pg-suite-report.md", "postgres-driver.md", "postgres-import.md",
    "sql-driver-comparison.md", "sql-inventory.md", "sql-pg-diff-report.md", "sql-pg-report.md",
    "sql-pg-uncovered.md", "sql-triggers-fts-plan.md", "text-index-postgres-report.md",
    "text-index-sqlite-report.md"),
  ...group("loops",
    "archive-routing.md", "awareness.md", "evals.md", "first-look.md", "flows.md", "learning-loop.md",
    "mentions.md", "pairing.md", "replay.md", "reply-outcomes.md", "reply-sweep.md", "rules.md",
    "situations.md", "studies.md", "supervisor.md", "ticket-follow.md", "ui-design.md"),
  ...group("loops/coding",
    "artifacts.md", "coding-loop.md", "coding-plan.md", "coding-work.md", "pre-check.md", "preview.md",
    "review.md"),
];
