import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

function argValue(argv, name, required = true) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (required && !value) throw new Error(`Missing ${name}`);
  return value;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function prepareSources({ repository, baselineSha, candidateSha, outputRoot }) {
  const root = path.resolve(outputRoot);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const repositoryPath = path.join(root, "repository");
  git(["clone", "--filter=blob:none", "--no-checkout", "--no-tags", `https://github.com/${repository}.git`, repositoryPath], process.cwd());

  const shas = [baselineSha, candidateSha].filter(Boolean);
  for (const sha of [...new Set(shas)]) git(["fetch", "--no-tags", "origin", sha], repositoryPath);

  const result = { repository, repositoryPath };
  if (baselineSha) {
    result.baselinePath = path.join(root, "baseline");
    git(["worktree", "add", "--detach", result.baselinePath, baselineSha], repositoryPath);
  }
  if (candidateSha) {
    result.candidatePath = path.join(root, "candidate");
    git(["worktree", "add", "--detach", result.candidatePath, candidateSha], repositoryPath);
  }
  return result;
}

async function main(argv = process.argv.slice(2)) {
  const result = prepareSources({
    repository: argValue(argv, "--repo"),
    baselineSha: argValue(argv, "--baseline-sha", false),
    candidateSha: argValue(argv, "--candidate-sha"),
    outputRoot: argValue(argv, "--output"),
  });
  console.log(JSON.stringify(result));
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
