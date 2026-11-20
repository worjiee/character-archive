import type { IssueSeverity, SourceTable, ValidationIssue } from "./types";

const MAX_SAMPLED_ISSUES = 500;

export class IssueCollector {
  readonly issueCounts = new Map<string, number>();
  readonly severityCounts = new Map<IssueSeverity, number>([["WARNING", 0], ["ERROR", 0]]);
  readonly samples: ValidationIssue[] = [];

  add(
    table: SourceTable,
    sourceId: string | null,
    code: string,
    field: string | null,
    severity: IssueSeverity = "ERROR",
  ): void {
    const key = `${table}:${code}`;
    this.issueCounts.set(key, (this.issueCounts.get(key) ?? 0) + 1);
    this.severityCounts.set(severity, (this.severityCounts.get(severity) ?? 0) + 1);
    if (this.samples.length < MAX_SAMPLED_ISSUES) {
      this.samples.push({ table, sourceId, code, field, severity });
    }
  }

  counts(): Record<string, number> {
    return Object.fromEntries([...this.issueCounts].sort(([left], [right]) => left.localeCompare(right)));
  }

  severities(): Record<IssueSeverity, number> {
    return {
      ERROR: this.severityCounts.get("ERROR") ?? 0,
      WARNING: this.severityCounts.get("WARNING") ?? 0,
    };
  }
}
