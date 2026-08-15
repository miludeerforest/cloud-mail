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

export function updateLock(lock, { tag, sha, deployedAt = new Date().toISOString(), workerVersionId, deploymentId }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("tag must be a stable semver release tag");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("sha must be a full lowercase commit SHA");
  if (workerVersionId !== undefined && !/^[0-9a-f-]{36}$/.test(workerVersionId)) throw new Error("workerVersionId must be a UUID");
  if (deploymentId !== undefined && !/^[0-9a-f-]{36}$/.test(deploymentId)) throw new Error("deploymentId must be a UUID");
  const next = { ...lock, baselineTag: tag, baselineCommit: sha, lastDeployedAt: deployedAt };
  if (workerVersionId !== undefined) next.lastDeployedWorkerVersionId = workerVersionId;
  if (deploymentId !== undefined) next.lastDeployedDeploymentId = deploymentId;
  return next;
}

async function main(argv = process.argv.slice(2)) {
  const lockPath = path.resolve(argValue(argv, "--lock"));
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const next = updateLock(lock, {
    tag: argValue(argv, "--tag"),
    sha: argValue(argv, "--sha"),
    workerVersionId: argValue(argv, "--worker-version-id", false),
    deploymentId: argValue(argv, "--deployment-id", false),
  });
  fs.writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`lock-updated=${next.baselineTag} sha=${next.baselineCommit}`);
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
