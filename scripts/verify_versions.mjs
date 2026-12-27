import * as fs from "node:fs";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const bridge = fs.readFileSync("src/rustBridge.ts", "utf8");
const readme = fs.readFileSync("README.md", "utf8");

const pkgVersion = pkg.version;
const bridgeMatch = bridge.match(/EXPECTED_HARNESS_VERSION\s*=\s*"([^"]+)"/);
const bridgeVersion = bridgeMatch ? bridgeMatch[1] : null;

if (!pkgVersion || pkgVersion !== bridgeVersion) {
  console.error(`Version drift: package.json=${pkgVersion}, src/rustBridge.ts=${bridgeVersion}`);
  process.exit(1);
}
if (!readme.includes(`v${pkgVersion}`)) {
  console.error(`Version drift: README.md does not reference v${pkgVersion}`);
  process.exit(1);
}
console.log(`VERSION_LOCK_OK: v${pkgVersion}`);
