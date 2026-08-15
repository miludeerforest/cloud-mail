import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { updateLock } from "./update-lock.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

function argValue(argv, name, required = true) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (required && !value) throw new Error(`Missing ${name}`);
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
  const lockPath = path.resolve(argValue(argv, "--lock"));
  const tag = argValue(argv, "--tag");
  const sha = argValue(argv, "--sha");
  const workerVersionId = argValue(argv, "--worker-version-id", false);
  const deploymentId = argValue(argv, "--deployment-id", false);
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");

  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const next = updateLock(lock, { tag, sha, workerVersionId, deploymentId });
  const filePath = "ops/production/upstream.lock.json";
  const api = `https://api.github.com/repos/${repository}/contents/${filePath}`;
  const current = await githubJson(`${api}?ref=main`, token);
  const content = Buffer.from(`${JSON.stringify(next, null, 2)}\n`).toString("base64");
  const result = await githubJson(api, token, {
    method: "PUT",
    body: JSON.stringify({
      message: `chore: record deployed cloud-mail ${tag}`,
      content,
      sha: current.sha,
      branch: "main",
    }),
  });
  fs.writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`deployment-lock-commit=${result.commit?.sha || "updated"} tag=${tag} sha=${sha}`);
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
