import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { classifyChangedFiles } from "../classify-update.mjs";
import { decidePlan } from "../plan-release.mjs";
import { resolveFromLock } from "../resolve-release.mjs";
import { selectActiveDeployment } from "../select-active-deployment.mjs";
import { assertSnapshotUnchanged, snapshotFromApi } from "../snapshot-production.mjs";
import { cloudflareGet, d1ReadQuery, verifyActiveCandidate } from "../verify-production.mjs";
import { updateLock } from "../update-lock.mjs";

test("unchanged source has no deployment decision", () => {
  const result = classifyChangedFiles([]);
  assert.equal(result.decision, "no_change");
  assert.equal(result.blocked, false);
});

const planFixture = {
  candidateTag: "v3.1.0",
  candidateSha: "a".repeat(40),
  requestedTag: "",
  requestedSha: "",
  workflowRef: "refs/heads/main",
};

test("release planner handles no-change check mode", () => {
  assert.deepEqual(decidePlan({ ...planFixture, changed: false, decision: "no_change", requestedMode: "check" }), {
    decision: "no_change",
    shouldBuild: false,
    shouldDeploy: false,
    reason: "candidate matches the deployed immutable release",
  });
});

test("release planner hard-blocks configuration changes", () => {
  const result = decidePlan({ ...planFixture, changed: true, decision: "hard_blocked", requestedMode: "check" });
  assert.equal(result.shouldBuild, false);
  assert.equal(result.shouldDeploy, false);
  assert.match(result.reason, /hard blocked/);
});

test("release planner builds but does not deploy review-mode source changes", () => {
  const result = decidePlan({ ...planFixture, changed: true, decision: "requires_review", requestedMode: "check" });
  assert.equal(result.shouldBuild, true);
  assert.equal(result.shouldDeploy, false);
});

test("release planner permits only the exact reviewed release on main", () => {
  const result = decidePlan({
    ...planFixture,
    changed: true,
    decision: "requires_review",
    requestedMode: "deploy",
    requestedTag: "v3.1.0",
    requestedSha: "a".repeat(40),
  });
  assert.equal(result.shouldBuild, true);
  assert.equal(result.shouldDeploy, true);
});

test("release planner rejects wrong ref and missing or mismatched release identity", () => {
  const base = { ...planFixture, changed: true, decision: "requires_review", requestedMode: "deploy", requestedTag: "v3.1.0", requestedSha: "a".repeat(40) };
  assert.throws(() => decidePlan({ ...base, workflowRef: "refs/heads/feature" }), /refs\/heads\/main/);
  assert.throws(() => decidePlan({ ...base, requestedTag: "" }), /stable semver/);
  assert.throws(() => decidePlan({ ...base, requestedSha: "b".repeat(40) }), /does not match/);
});

test("production verification requests are read-only", async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  await cloudflareGet("https://api.cloudflare.com/client/v4/accounts/a/workers/scripts/w/settings", "token", fakeFetch);
  await d1ReadQuery({ accountId: "a", databaseId: "d", token: "token", sql: "SELECT 1", fetchImpl: fakeFetch });
  assert.equal(calls[0].options.method, "GET");
  assert.equal(calls[1].options.method, "POST");
  assert.match(calls[1].options.body, /SELECT 1/);
  await assert.rejects(
    () => d1ReadQuery({ accountId: "a", databaseId: "d", token: "token", sql: "DELETE FROM email", fetchImpl: fakeFetch }),
    /read-only D1/,
  );

  const source = fs.readFileSync(new URL("../verify-production.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /child_process|spawn\(|execFile|wrangler\s+deploy/);
});

test("production snapshot normalizes active traffic and schedule order", () => {
  const snapshot = snapshotFromApi({
    workerName: "ainima-mail",
    deploymentsBody: { result: { deployments: [{ id: "deployment", versions: [{ version_id: "version", percentage: 100 }] }] } },
    schedulesBody: { result: { schedules: [{ cron: "0 16 * * *" }, { cron: "*/30 * * * *" }] } },
  });
  assert.deepEqual(snapshot, {
    worker: "ainima-mail",
    deploymentId: "deployment",
    versionId: "version",
    traffic: 100,
    schedules: ["*/30 * * * *", "0 16 * * *"],
  });
  assert.equal(assertSnapshotUnchanged(snapshot, { ...snapshot, schedules: [...snapshot.schedules] }), true);
  assert.throws(() => assertSnapshotUnchanged(snapshot, { ...snapshot, versionId: "other" }), /snapshot changed/);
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
    {
      tag: "v3.1.0",
      sha: "b".repeat(40),
      deployedAt: "2026-08-15T00:00:00.000Z",
      workerVersionId: "7349c83a-a72b-4cc0-88ad-0d471676e39e",
      deploymentId: "63517a82-1678-4c9a-b37f-f5a0ce88a040",
    },
  );
  assert.equal(result.baselineTag, "v3.1.0");
  assert.equal(result.baselineCommit, "b".repeat(40));
  assert.equal(result.lastDeployedAt, "2026-08-15T00:00:00.000Z");
  assert.equal(result.lastDeployedWorkerVersionId, "7349c83a-a72b-4cc0-88ad-0d471676e39e");
  assert.equal(result.lastDeployedDeploymentId, "63517a82-1678-4c9a-b37f-f5a0ce88a040");
});
