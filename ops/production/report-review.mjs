import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

function argValue(argv, name) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function githubJson(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "cloud-mail-production-automation",
      authorization: `Bearer ${token}`,
      ...(options.body ? { "content-type": "application/json" } : {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${body.message || "request failed"}`);
  return body;
}

async function main(argv = process.argv.slice(2)) {
  const classification = JSON.parse(fs.readFileSync(path.resolve(argValue(argv, "--classification")), "utf8"));
  const release = JSON.parse(fs.readFileSync(path.resolve(argValue(argv, "--release")), "utf8"));
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");

  const hardBlocked = classification.decision === "hard_blocked";
  const suffix = hardBlocked ? "blocked" : "review required";
  const title = `[cloud-mail automation ${suffix}] ${release.candidate.tag}`;
  const issues = await githubJson(`https://api.github.com/repos/${repository}/issues?state=open&per_page=100`, token);
  if (issues.some((issue) => issue.title === title)) {
    console.log(`issue-exists=${title}`);
    return;
  }

  const body = [
    hardBlocked
      ? "The scheduled cloud-mail production update was hard-blocked. No Cloudflare deployment was attempted."
      : "The scheduled cloud-mail release was built/classified but requires explicit production review and approval.",
    "",
    `- Upstream release: ${release.candidate.tag}`,
    `- Candidate commit: ${release.candidate.sha}`,
    `- Locked baseline: ${release.baseline.tag} (${release.baseline.sha})`,
    `- Decision: ${classification.decision}`,
    "",
    "Reasons:",
    ...classification.reasons.map((reason) => `- ${reason}`),
    "",
    "Changed files:",
    ...classification.changedFiles.slice(0, 250).map((file) => `- ${file}`),
    classification.changedFiles.length > 250 ? `- ...and ${classification.changedFiles.length - 250} more` : "",
    "",
    "To deploy a reviewed code-only release, run the workflow manually from main with mode=deploy and the exact tag/SHA. Schema, binding, dependency, and migration changes require a separate audited procedure.",
  ].join("\n");
  const issue = await githubJson(`https://api.github.com/repos/${repository}/issues`, token, {
    method: "POST",
    body: JSON.stringify({ title, body }),
  });
  console.log(`issue-created=${issue.number}`);
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
