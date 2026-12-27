import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = JSON.parse(fs.readFileSync("rust-engine.lock.json", "utf8"));
const npmLock = fs.existsSync("package-lock.json")
  ? JSON.parse(fs.readFileSync("package-lock.json", "utf8"))
  : { packages: {} };

const components = [];
const seen = new Set();

for (const [pkgPath, meta] of Object.entries(npmLock.packages || {})) {
  if (!pkgPath || !meta || typeof meta !== "object") continue;
  const name = meta.name || pkgPath.replace(/^node_modules\//, "");
  const version = meta.version || "0.0.0";
  const key = `npm:${name}@${version}`;
  if (seen.has(key)) continue;
  seen.add(key);
  components.push({
    type: "library",
    name,
    version,
    purl: `pkg:npm/${name.startsWith("@") ? name.replace("@", "%40") : name}@${version}`,
    ...(meta.integrity ? { hashes: [{ alg: "SHA-512", content: String(meta.integrity) }] } : {}),
  });
}

components.push({
  type: "application",
  name: "herhu/harness-compact",
  version: lock.harnessVersion,
  purl: `pkg:github/herhu/harness-compact@${lock.commit}`,
  properties: [
    { name: "protocolVersion", value: String(lock.protocolVersion) },
    { name: "pinnedCommit", value: lock.commit },
  ],
});

const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  serialNumber: `urn:uuid:${crypto.randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: {
      type: "application",
      name: pkg.name,
      version: pkg.version,
      licenses: [{ license: { id: pkg.license || "MIT" } }],
    },
  },
  components,
};

const outPath = path.join(process.cwd(), "sbom.cdx.json");
fs.writeFileSync(outPath, JSON.stringify(sbom, null, 2) + "\n", "utf8");
console.log(`SBOM_GENERATED: ${outPath} (${components.length} components)`);
