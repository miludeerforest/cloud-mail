import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const SHA_PATTERN = /^[0-9a-f]{40}$/;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function decidePlan({
  changed,
  decision,
  requestedMode,
  workflowRef,
  requestedTag,
  requestedSha,
  candidateTag,
  candidateSha,
}) {
  assert(typeof changed === "boolean", "changed must be boolean");
  assert(["no_change", "requires_review", "hard_blocked"].includes(decision), `unknown classification decision: ${decision}`);
  assert(["check", "deploy"].includes(requestedMode), `unknown workflow mode: ${requestedMode}`);
  assert(SHA_PATTERN.test(candidateSha || ""), "candidate SHA must be a full lowercase commit SHA");

  const shouldBuild = changed && decision !== "hard_blocked";
  let shouldDeploy = false;
  let reason = decision;

  if (requestedMode === "deploy") {
    assert(workflowRef === "refs/heads/main", "deploy is allowed only from refs/heads/main");
    assert(/^v\d+\.\d+\.\d+$/.test(requestedTag || ""), "deploy requires a stable semver release tag");
    assert(SHA_PATTERN.test(requestedSha || ""), "deploy requires a full lowercase release SHA");
    assert(requestedTag === candidateTag, "requested release tag does not match the resolved candidate tag");
    assert(requestedSha === candidateSha, "requested release SHA does not match the resolved candidate SHA");
    assert(changed && decision === "requires_review", "only a changed requires_review release can be deployed");
    shouldDeploy = true;
    reason = "approved exact release is eligible for production deployment";
  } else if (decision === "requires_review") {
    reason = "changed upstream source requires production review";
  } else if (decision === "hard_blocked") {
    reason = "configuration, dependency, or schema changes are hard blocked";
  } else {
    reason = "candidate matches the deployed immutable release";
  }

  return { decision, shouldBuild, shouldDeploy, reason };
}

function argValue(argv, name) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function main(argv = process.argv.slice(2)) {
  const inputPath = path.resolve(argValue(argv, "--input"));
  const outputPath = path.resolve(argValue(argv, "--output"));
  const input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  const result = decidePlan(input);
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
