import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareGet } from "./verify-production.mjs";
import { selectActiveDeployment } from "./select-active-deployment.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

function argValue(argv, name) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export function snapshotFromApi({ workerName, deploymentsBody, schedulesBody }) {
  const deployment = deploymentsBody.result?.deployments?.[0];
  const active = selectActiveDeployment(deployment);
  const schedules = (schedulesBody.result?.schedules || [])
    .map((item) => item.cron || item.schedule || item)
    .sort();
  return {
    worker: workerName,
    deploymentId: active.deploymentId,
    versionId: active.versionId,
    traffic: active.percentage,
    schedules,
  };
}

export function assertSnapshotUnchanged(before, after) {
  const beforeState = JSON.stringify(before);
  const afterState = JSON.stringify(after);
  if (beforeState !== afterState) {
    throw new Error(`production snapshot changed: before=${beforeState} after=${afterState}`);
  }
  return true;
}

async function main(argv = process.argv.slice(2)) {
  const output = path.resolve(argValue(argv, "--output"));
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  const workerName = process.env.WORKER_NAME || "ainima-mail";
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const [deploymentsBody, schedulesBody] = await Promise.all([
    cloudflareGet(`${base}/workers/scripts/${workerName}/deployments`, token),
    cloudflareGet(`${base}/workers/scripts/${workerName}/schedules`, token),
  ]);
  const snapshot = snapshotFromApi({ workerName, deploymentsBody, schedulesBody });
  fs.writeFileSync(output, `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(JSON.stringify(snapshot));
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
