import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CredentialFinding {
  file: string;
  line: number;
  category: string;
}

const MAX_SCANNED_FILE_BYTES = 2 * 1024 * 1024;
const PLACEHOLDER_PATTERN =
  /(?:example|placeholder|dummy|fake|mock|test|sample|fixture|redacted|change(?:me|_me)|replace(?:me|_me)|your(?:[-_]|%2d|%5f)|\$\{|<[^>]+>|\*{3,})/i;

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function hasPlaceholderAnnotation(text: string, index: number): boolean {
  const precedingText = text.slice(0, index);
  const lines = precedingText.split(/\r?\n/);
  return lines.at(-2)?.trim() === "# credential-scan: allow-placeholder-next-line";
}

function addMatches(
  findings: CredentialFinding[],
  file: string,
  text: string,
  category: string,
  pattern: RegExp,
  isPlaceholder: (match: RegExpExecArray) => boolean = (match) =>
    PLACEHOLDER_PATTERN.test(match[0]),
): void {
  for (const match of text.matchAll(pattern)) {
    if (isPlaceholder(match) || hasPlaceholderAnnotation(text, match.index)) continue;
    findings.push({ file, line: lineNumberAt(text, match.index), category });
  }
}

function jwtRole(token: string): string | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).role ?? null;
  } catch {
    return null;
  }
}

export function scanTextForCredentials(file: string, text: string): CredentialFinding[] {
  const findings: CredentialFinding[] = [];

  addMatches(
    findings,
    file,
    text,
    "authenticated-postgresql-uri",
    /postgres(?:ql)?:\/\/[^\s'"`/:]+:([^\s@'"`]+)@[^\s'"`]+/gi,
    (match) => {
      const password = match[1] ?? "";
      try {
        return PLACEHOLDER_PATTERN.test(decodeURIComponent(password));
      } catch {
        return PLACEHOLDER_PATTERN.test(password);
      }
    },
  );
  addMatches(findings, file, text, "supabase-secret-key", /\bsb_secret_[A-Za-z0-9_-]{12,}\b/g);
  addMatches(findings, file, text, "vercel-token", /\bvercel_[A-Za-z0-9_-]{12,}\b/g);
  addMatches(findings, file, text, "cloud-access-key-id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g);
  addMatches(findings, file, text, "github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g);
  addMatches(
    findings,
    file,
    text,
    "literal-bearer-token",
    /\bBearer\s+[A-Za-z0-9._~+/-]{20,}\b/g,
  );
  addMatches(
    findings,
    file,
    text,
    "private-key",
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  );

  for (const match of text.matchAll(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g)) {
    if (jwtRole(match[0]) === "service_role") {
      findings.push({
        file,
        line: lineNumberAt(text, match.index),
        category: "supabase-service-role-jwt",
      });
    }
  }

  return findings;
}

function candidateFiles(root: string): string[] {
  const output = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return output.split("\0").filter(Boolean);
}

export function scanRepository(root = process.cwd()): CredentialFinding[] {
  const findings: CredentialFinding[] = [];
  for (const relativeFile of candidateFiles(root)) {
    const absoluteFile = path.join(root, relativeFile);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absoluteFile);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_SCANNED_FILE_BYTES) continue;

    const bytes = fs.readFileSync(absoluteFile);
    if (bytes.includes(0)) continue;
    findings.push(...scanTextForCredentials(relativeFile.replaceAll("\\", "/"), bytes.toString("utf8")));
  }
  return findings;
}

function main(): void {
  const findings = scanRepository();
  if (findings.length === 0) {
    console.log("Tracked and untracked source files passed credential scanning.");
    return;
  }

  console.error(`Credential scan failed with ${findings.length} finding(s):`);
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line} ${finding.category}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
