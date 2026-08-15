import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { selectActiveDeployment } from "./select-active-deployment.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

function argValue(argv, name, fallback) {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (value === undefined && fallback === undefined) throw new Error(`Missing ${name}`);
  return value ?? fallback;
}

function requireEnv(name) {
  if (!process.env[name]) throw new Error(`Missing environment variable ${name}`);
  return process.env[name];
}

async function parseCloudflareResponse(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    throw new Error(`Cloudflare API ${response.status} failed`);
  }
  return body;
}

export async function cloudflareGet(url, token, fetchImpl = fetch) {
  return parseCloudflareResponse(await fetchImpl(url, {
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    },
  }));
}

export async function d1ReadQuery({ accountId, databaseId, token, sql, fetchImpl = fetch }) {
  const normalizedSql = sql.trim().replace(/;$/, "").trim();
  assert(/^(?:SELECT|PRAGMA)\b/i.test(normalizedSql) && !normalizedSql.includes(";"), "only a single read-only D1 statement is allowed");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  return parseCloudflareResponse(await fetchImpl(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({ sql: normalizedSql }),
  }));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function verifyActiveCandidate({ deployment, versions, expectedCommit, requireCandidate = true }) {
  const activeDeployment = selectActiveDeployment(deployment);
  const activeVersion = versions.find((item) => item.id === activeDeployment.versionId);
  assert(activeVersion, "active deployment version metadata missing");
  if (requireCandidate || expectedCommit) {
    assert(expectedCommit && /^[0-9a-f]{40}$/.test(expectedCommit), "candidate commit is required for active verification");
    const message = activeVersion.annotations?.["workers/message"] || "";
    assert(message.includes(expectedCommit), "active deployment does not identify the candidate commit");
  }
  return { activeDeployment, activeVersion };
}

async function d1Query({ accountId, databaseId, token, sql }) {
  const body = await d1ReadQuery({ accountId, databaseId, token, sql });
  return body.result?.[0]?.results || [];
}

async function httpJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // The caller only needs the status for HTML responses.
  }
  return { status: response.status, json, text };
}

export async function verifyProduction({
  token,
  accountId,
  workerName,
  domain,
  databaseId,
  kvNamespaceId,
  expectedCommit,
  activeDeploymentPath,
}) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const [settingsBody, versionsBody, domainsBody, schedulesBody, deploymentsBody] = await Promise.all([
    cloudflareGet(`${base}/workers/scripts/${workerName}/settings`, token),
    cloudflareGet(`${base}/workers/scripts/${workerName}/versions`, token),
    cloudflareGet(`${base}/workers/domains`, token),
    cloudflareGet(`${base}/workers/scripts/${workerName}/schedules`, token),
    cloudflareGet(`${base}/workers/scripts/${workerName}/deployments`, token),
  ]);
  const settings = settingsBody.result || {};
  let bindings = settings.bindings || [];
  const versions = versionsBody.result?.items || [];
  const latest = [...versions].sort((a, b) => (a.number || 0) - (b.number || 0)).at(-1);
  let activeDeployment = null;
  let activeVersion = null;
  const deploymentPayload = activeDeploymentPath
    ? JSON.parse(fs.readFileSync(activeDeploymentPath, "utf8"))
    : deploymentsBody.result?.deployments?.[0];
  if (deploymentPayload) {
    const activeResult = verifyActiveCandidate({
      deployment: deploymentPayload,
      versions,
      expectedCommit,
      requireCandidate: Boolean(activeDeploymentPath),
    });
    activeDeployment = activeResult.activeDeployment;
    activeVersion = activeResult.activeVersion;
    const activeVersionBody = await cloudflareGet(
      `${base}/workers/scripts/${workerName}/versions/${activeVersion.id}`,
      token,
    );
    bindings = activeVersionBody.result?.resources?.bindings || [];
    assert(bindings.length > 0, "active version binding metadata missing");
  }
  const domains = domainsBody.result || [];
  const schedules = (schedulesBody.result?.schedules || [])
    .map((item) => item.cron || item.schedule || item)
    .sort();

  const d1Binding = bindings.find((item) => item.name === "db");
  const kvBinding = bindings.find((item) => item.name === "kv");
  assert(d1Binding?.type === "d1" && d1Binding.database_id === databaseId, "D1 binding mismatch");
  assert(kvBinding?.type === "kv_namespace" && kvBinding.namespace_id === kvNamespaceId, "KV binding mismatch");
  assert(bindings.some((item) => item.name === "ai" && item.type === "ai"), "AI binding missing");
  assert(bindings.some((item) => item.name === "assets" && item.type === "assets"), "assets binding missing");
  assert(domains.some((item) => item.hostname === domain && item.service === workerName), "production domain missing");
  assert(schedules.includes("*/30 * * * *") && schedules.includes("0 16 * * *"), "scheduled triggers mismatch");

  const schemaRows = await d1Query({
    accountId,
    databaseId,
    token,
    sql: "SELECT name, type FROM pragma_table_info('email') WHERE name='code' UNION ALL SELECT name, type FROM pragma_table_info('setting') WHERE name IN ('ai_code','ai_code_filter','black_subject','black_content','black_from') ORDER BY name",
  });
  const requiredColumns = ["code", "ai_code", "ai_code_filter", "black_subject", "black_content", "black_from"];
  const schemaNames = new Set(schemaRows.map((row) => row.name));
  for (const column of requiredColumns) assert(schemaNames.has(column), `required column missing: ${column}`);
  const quickCheck = await d1Query({ accountId, databaseId, token, sql: "PRAGMA quick_check" });
  assert(quickCheck.length > 0 && Object.values(quickCheck[0]).some((value) => String(value).toLowerCase() === "ok"), "D1 quick_check failed");
  const rowCounts = {};
  for (const table of ["email", "account", "setting"]) {
    const rows = await d1Query({ accountId, databaseId, token, sql: `SELECT COUNT(*) AS row_count FROM "${table}"` });
    rowCounts[table] = Number(rows[0]?.row_count ?? -1);
  }

  const root = await httpJson(`https://${domain}/`);
  assert(root.status === 200, `production site returned HTTP ${root.status}`);
  const assetPath = root.text.match(/assets\/index-[^"']+\.js/)?.[0];
  assert(assetPath, "frontend asset not found");
  const asset = await httpJson(`https://${domain}/${assetPath}`);
  assert(asset.status === 200, `frontend asset returned HTTP ${asset.status}`);
  assert(asset.text.includes("blackSubject") || asset.text.includes("黑名单"), "v3 frontend feature marker missing");
  const websiteConfig = await httpJson(`https://${domain}/api/setting/websiteConfig`);
  assert(websiteConfig.status === 200 && websiteConfig.json?.code === 200, "websiteConfig smoke test failed");
  const protectedEndpoint = await httpJson(`https://${domain}/api/setting/query`);
  assert(
    protectedEndpoint.status === 401 || protectedEndpoint.json?.code === 401,
    "protected endpoint did not reject unauthenticated access",
  );

  return {
    verified_at: new Date().toISOString(),
    worker: workerName,
    domain,
    latest_version: latest ? { id: latest.id, number: latest.number, annotations: latest.annotations || {} } : null,
    active_version: activeVersion ? { id: activeVersion.id, number: activeVersion.number, annotations: activeVersion.annotations || {} } : null,
    active_deployment: activeDeployment,
    bindings: bindings.map((item) => ({ name: item.name, type: item.type, id: item.id, database_id: item.database_id, namespace_id: item.namespace_id })),
    schedules,
    schema_columns: schemaRows,
    quick_check: quickCheck,
    row_counts: rowCounts,
    smoke: { site_status: root.status, asset: assetPath, website_config_status: websiteConfig.status, protected_endpoint_code: protectedEndpoint.json?.code ?? protectedEndpoint.status },
  };
}

async function main(argv = process.argv.slice(2)) {
  const output = path.resolve(argValue(argv, "--output"));
  const result = await verifyProduction({
    token: requireEnv("CLOUDFLARE_API_TOKEN"),
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || requireEnv("CLOUDFLARE_ACCOUNT_ID"),
    workerName: process.env.WORKER_NAME || "ainima-mail",
    domain: process.env.PRODUCTION_DOMAIN || "ainima.de",
    databaseId: process.env.D1_DATABASE_ID || "b9df50ec-3b09-444e-9d69-4939b723cd91",
    kvNamespaceId: process.env.KV_NAMESPACE_ID || "518725da9f1c440abe89ef14cff20b9f",
    expectedCommit: process.env.EXPECTED_COMMIT,
    activeDeploymentPath: process.env.ACTIVE_DEPLOYMENT_FILE,
  });
  fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ worker: result.worker, version: result.active_version?.number ?? result.latest_version?.number, domain: result.domain, rows: result.row_counts, smoke: result.smoke }));
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
