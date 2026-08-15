import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DANGEROUS_PATHS = [
  /(^|\/)wrangler(?:\.[^/]+)?$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)pnpm-lock\.yaml$/i,
  /(^|\/)(?:migrations?|sql)(?:\/|\.|$)/i,
  /(^|\/)mail-worker\/src\/(?:init|db|migration)(?:\/|\.|$)/i,
];
const DANGEROUS_CONTENT = [
  /\bALTER\s+TABLE\b/i,
  /\bCREATE\s+TABLE\b/i,
  /\bDROP\s+TABLE\b/i,
  /\bPRAGMA\s+(?:user_version|table_info|quick_check)\b/i,
  /d1_databases|kv_namespaces|r2_buckets|database_id|namespace_id/i,
  /compatibility_date|keep_vars|custom_domain|\[triggers\]|\[ai\]/i,
  /send_email/i,
];

function argValue(argv, name, required = true) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (required && !value) throw new Error(`Missing ${name}`);
  return value;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function isDangerousPath(file) {
  return DANGEROUS_PATHS.some((pattern) => pattern.test(file));
}

function isTextCandidate(file) {
  return /\.(?:js|mjs|cjs|ts|json|jsonc|toml|yaml|yml|sql|lock)$/i.test(file);
}

export function classifyChangedFiles(changedFiles, changedContents = new Map()) {
  if (changedFiles.length === 0) {
    return { decision: "no_change", blocked: false, safeCodeOnly: false, reasons: [], changedFiles: [] };
  }

  const hardReasons = [];
  for (const file of changedFiles) {
    if (isDangerousPath(file)) hardReasons.push(`configuration/schema/dependency path changed: ${file}`);
    if (isTextCandidate(file) && file.startsWith("mail-worker/")) {
      const content = changedContents.get(file) || "";
      if (DANGEROUS_CONTENT.some((pattern) => pattern.test(content))) {
        hardReasons.push(`deployment or schema marker changed in: ${file}`);
      }
    }
  }

  if (hardReasons.length > 0) {
    return {
      decision: "hard_blocked",
      blocked: true,
      safeCodeOnly: false,
      reasons: [...new Set(hardReasons)],
      changedFiles,
    };
  }

  return {
    decision: "requires_review",
    blocked: false,
    safeCodeOnly: false,
    reasons: ["upstream source changed; production review is required before deployment"],
    changedFiles,
  };
}

function changedFilesFromGitDiff(baselinePath, candidatePath) {
  const baselineSha = git(["rev-parse", "HEAD"], baselinePath);
  const candidateSha = git(["rev-parse", "HEAD"], candidatePath);
  const output = git(["diff", "--name-status", "--no-renames", baselineSha, candidateSha], candidatePath);
  if (!output) return [];
  return [...new Set(output.split(/\r?\n/).flatMap((line) => line.split("\t").slice(1)).filter(Boolean))].sort();
}

export function compareTrees(baselinePath, candidatePath) {
  const changedFiles = changedFilesFromGitDiff(baselinePath, candidatePath);
  const contents = new Map();
  for (const file of changedFiles) {
    const candidateFile = path.join(candidatePath, file);
    const baselineFile = path.join(baselinePath, file);
    const source = fs.existsSync(candidateFile) ? candidateFile : baselineFile;
    if (isTextCandidate(file) && fs.existsSync(source)) contents.set(file, fs.readFileSync(source, "utf8"));
  }
  return classifyChangedFiles(changedFiles, contents);
}

async function main(argv = process.argv.slice(2)) {
  const baselinePath = path.resolve(argValue(argv, "--baseline"));
  const candidatePath = path.resolve(argValue(argv, "--candidate"));
  const outputPath = path.resolve(argValue(argv, "--output"));
  const result = compareTrees(baselinePath, candidatePath);
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ decision: result.decision, changedFileCount: result.changedFiles.length, reasons: result.reasons }));
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
