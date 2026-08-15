import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

function argValue(argv, name, required = true) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (required && !value) throw new Error(`Missing ${name}`);
  return value;
}

async function githubJson(url, token) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "cloud-mail-production-automation",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status}: ${body.message || "request failed"}`);
  }
  return body;
}

export async function resolveLatestRelease({ repository, token, tag, shaOverride }) {
  const releaseEndpoint = tag
    ? `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repository}/releases/latest`;
  const release = await githubJson(releaseEndpoint, token);
  if (release.draft || release.prerelease) {
    throw new Error("GitHub latest release is draft/prerelease");
  }
  if (!/^v\d+\.\d+\.\d+$/.test(release.tag_name || "")) {
    throw new Error(`Latest release tag is not a stable semver tag: ${release.tag_name}`);
  }

  const commit = await githubJson(
    `https://api.github.com/repos/${repository}/commits/${encodeURIComponent(release.tag_name)}`,
    token,
  );
  if (!/^[0-9a-f]{40}$/.test(commit.sha || "")) {
    throw new Error("GitHub did not resolve the release tag to a full commit SHA");
  }
  if (shaOverride && shaOverride !== commit.sha) {
    throw new Error("The requested release tag does not resolve to the requested commit SHA");
  }

  return {
    tag: release.tag_name,
    sha: commit.sha,
    name: release.name || release.tag_name,
    publishedAt: release.published_at || null,
    url: release.html_url || null,
  };
}

export function resolveFromLock(lock, candidate) {
  if (!/^[0-9a-f]{40}$/.test(lock.baselineCommit || "")) {
    throw new Error("upstream.lock.json must contain a full lowercase baselineCommit");
  }
  return {
    repository: lock.upstreamRepository,
    baseline: {
      tag: lock.baselineTag,
      sha: lock.baselineCommit,
    },
    candidate,
    changed: candidate.sha !== lock.baselineCommit,
  };
}

async function main(argv = process.argv.slice(2)) {
  const lockPath = path.resolve(argValue(argv, "--lock"));
  const outputPath = path.resolve(argValue(argv, "--output"));
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const candidate = await resolveLatestRelease({
    repository: lock.upstreamRepository,
    token: process.env.GITHUB_TOKEN,
    tag: argValue(argv, "--tag", false),
    shaOverride: argValue(argv, "--sha", false),
  });
  const result = resolveFromLock(lock, candidate);
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `candidate=${candidate.tag} sha=${candidate.sha} changed=${result.changed}`,
  );
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
