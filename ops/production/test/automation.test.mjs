import assert from "node:assert/strict";
import test from "node:test";
import { classifyChangedFiles } from "../classify-update.mjs";
import { resolveFromLock } from "../resolve-release.mjs";
import { selectActiveDeployment } from "../select-active-deployment.mjs";
import { verifyActiveCandidate } from "../verify-production.mjs";
import { updateLock } from "../update-lock.mjs";

test("unchanged source has no deployment decision", () => {
  const result = classifyChangedFiles([]);
  assert.equal(result.decision, "no_change");
  assert.equal(result.blocked, false);
});

test("arbitrary Worker source changes require production review", () => {
  const result = classifyChangedFiles(["mail-worker/src/service/email-service.js"], new Map([
    ["mail-worker/src/service/email-service.js", "export function send() {}"],
  ]));
  assert.equal(result.decision, "requires_review");
  assert.equal(result.blocked, false);
  assert.equal(result.safeCodeOnly, false);
});

test("database initialization changes are hard blocked", () => {
  const result = classifyChangedFiles(["mail-worker/src/init/init.js"], new Map([
    ["mail-worker/src/init/init.js", "ALTER TABLE email ADD COLUMN code TEXT"],
  ]));
  assert.equal(result.decision, "hard_blocked");
  assert.equal(result.blocked, true);
  assert.match(result.reasons.join("\n"), /schema|migration|configuration/i);
});

test("binding and dependency configuration changes are hard blocked", () => {
  const result = classifyChangedFiles([
    "mail-worker/wrangler.toml",
    "mail-worker/pnpm-lock.yaml",
  ]);
  assert.equal(result.decision, "hard_blocked");
  assert.equal(result.blocked, true);
  assert.equal(result.reasons.length, 2);
});

test("split traffic is refused for automatic rollback", () => {
  assert.throws(
    () => selectActiveDeployment({ id: "deployment", versions: [{ version_id: "a", percentage: 80 }, { version_id: "b", percentage: 20 }] }),
    /single 100%/,
  );
});

test("single 100% traffic returns the exact active version", () => {
  assert.deepEqual(
    selectActiveDeployment({ id: "deployment", versions: [{ version_id: "a", percentage: 100 }] }),
    { deploymentId: "deployment", versionId: "a", percentage: 100 },
  );
});

const candidateCommit = "a".repeat(40);

test("active candidate verification accepts the exact active version and commit", () => {
  const result = verifyActiveCandidate({
    deployment: { id: "deployment", versions: [{ version_id: "v1", percentage: 100 }] },
    versions: [{ id: "v1", annotations: { "workers/message": `reviewed ${candidateCommit}` } }],
    expectedCommit: candidateCommit,
  });
  assert.equal(result.activeDeployment.versionId, "v1");
});

test("active candidate verification rejects a wrong commit", () => {
  assert.throws(
    () => verifyActiveCandidate({
      deployment: { id: "deployment", versions: [{ version_id: "v1", percentage: 100 }] },
      versions: [{ id: "v1", annotations: { "workers/message": `reviewed ${candidateCommit}` } }],
      expectedCommit: "b".repeat(40),
    }),
    /candidate commit/,
  );
});

test("active candidate verification rejects missing version metadata", () => {
  assert.throws(
    () => verifyActiveCandidate({
      deployment: { id: "deployment", versions: [{ version_id: "v1", percentage: 100 }] },
      versions: [],
      expectedCommit: candidateCommit,
    }),
    /metadata missing/,
  );
});

test("active candidate verification rejects split traffic", () => {
  assert.throws(
    () => verifyActiveCandidate({
      deployment: { id: "deployment", versions: [{ version_id: "v1", percentage: 80 }, { version_id: "v2", percentage: 20 }] },
      versions: [{ id: "v1", annotations: { "workers/message": `reviewed ${candidateCommit}` } }],
      expectedCommit: candidateCommit,
    }),
    /single 100%/,
  );
});

test("release resolution compares immutable commits", () => {
  const result = resolveFromLock(
    { upstreamRepository: "maillab/cloud-mail", baselineTag: "v3.0.0", baselineCommit: "a".repeat(40) },
    { tag: "v3.0.0", sha: "a".repeat(40) },
  );
  assert.equal(result.changed, false);
});

test("lock advancement requires a stable tag and full SHA", () => {
  const result = updateLock(
    { baselineTag: "v3.0.0", baselineCommit: "a".repeat(40) },
    { tag: "v3.1.0", sha: "b".repeat(40), deployedAt: "2026-08-15T00:00:00.000Z" },
  );
  assert.equal(result.baselineTag, "v3.1.0");
  assert.equal(result.baselineCommit, "b".repeat(40));
  assert.equal(result.lastDeployedAt, "2026-08-15T00:00:00.000Z");
});
