import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));

export function selectActiveDeployment(status) {
  const versions = status?.versions || [];
  if (versions.length !== 1 || Number(versions[0].percentage) !== 100 || !versions[0].version_id) {
    throw new Error("Production traffic is not a single 100% Worker version; refusing automatic rollback/deploy");
  }
  return {
    deploymentId: status.id,
    versionId: versions[0].version_id,
    percentage: 100,
  };
}

async function main(argv = process.argv.slice(2)) {
  const input = path.resolve(argv[argv.indexOf("--input") + 1]);
  const status = JSON.parse(fs.readFileSync(input, "utf8"));
  console.log(JSON.stringify(selectActiveDeployment(status)));
}

if (path.resolve(process.argv[1] || "") === THIS_FILE) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
