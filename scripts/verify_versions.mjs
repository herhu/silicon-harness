import * as fs from "node:fs";
import * as path from "node:path";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = JSON.parse(fs.readFileSync("rust-engine.lock.json", "utf8"));
const bridge = fs.readFileSync("src/rustBridge.ts", "utf8");
const handler = fs.readFileSync("src/handler.ts", "utf8");
const readme = fs.readFileSync("README.md", "utf8");

const pkgVersion = pkg.version;
const bridgeVerMatch = bridge.match(/EXPECTED_HARNESS_VERSION\s*=\s*"([^"]+)"/);
const bridgeProtoMatch = bridge.match(/EXPECTED_DAEMON_PROTOCOL\s*=\s*(\d+)/);
const readmeH1Match = readme.match(/^#\s+Silicon Harness\s+`v(\d+\.\d+\.\d+)`/m);
const handlerVerMatch = handler.match(/Silicon Harness v(\d+\.\d+\.\d+)/);

const errors = [];

if (!pkgVersion || !/^\d+\.\d+\.\d+$/.test(pkgVersion)) {
  errors.push(`Invalid package.json version: ${pkgVersion}`);
}
if (!bridgeVerMatch || bridgeVerMatch[1] !== pkgVersion) {
  errors.push(`src/rustBridge.ts EXPECTED_HARNESS_VERSION=${bridgeVerMatch?.[1]} != ${pkgVersion}`);
}
if (!readmeH1Match || readmeH1Match[1] !== pkgVersion) {
  errors.push(`README.md H1 heading version=${readmeH1Match?.[1]} != ${pkgVersion}`);
}
if (!handlerVerMatch || handlerVerMatch[1] !== pkgVersion) {
  errors.push(`src/handler.ts version=${handlerVerMatch?.[1]} != ${pkgVersion}`);
}
if (lock.harnessVersion !== pkgVersion) {
  errors.push(`rust-engine.lock.json harnessVersion=${lock.harnessVersion} != ${pkgVersion}`);
}
if (!bridgeProtoMatch || Number(bridgeProtoMatch[1]) !== lock.protocolVersion) {
  errors.push(
    `Protocol drift: src/rustBridge.ts=${bridgeProtoMatch?.[1]} != rust-engine.lock.json=${lock.protocolVersion}`,
  );
}
if (!/^[0-9a-f]{40}$/.test(lock.commit || "")) {
  errors.push(`rust-engine.lock.json commit must be a 40-char lowercase SHA, got '${lock.commit}'`);
}

// Verify sibling / CI Rust source crate version & protocol when available
const rustRepoDir =
  process.env.HARNESS_COMPACT_DIR?.trim() ||
  path.resolve(process.cwd(), "..", "harness-compact");
const rustStateFile = path.join(rustRepoDir, "crates", "core", "src", "harness_state.rs");
let rustVerified = false;
if (fs.existsSync(rustStateFile)) {
  const rustSrc = fs.readFileSync(rustStateFile, "utf8");
  const rVer = rustSrc.match(/pub const HARNESS_VERSION:\s*&str\s*=\s*"([^"]+)"/)?.[1];
  const rProto = Number(
    rustSrc.match(/pub const HARNESS_PROTOCOL_VERSION:\s*u32\s*=\s*(\d+)/)?.[1],
  );
  if (rVer !== pkgVersion) {
    errors.push(`Rust harness_state.rs HARNESS_VERSION=${rVer} != ${pkgVersion}`);
  }
  if (rProto !== lock.protocolVersion) {
    errors.push(`Rust harness_state.rs HARNESS_PROTOCOL_VERSION=${rProto} != ${lock.protocolVersion}`);
  }
  rustVerified = true;
}

if (errors.length > 0) {
  for (const e of errors) console.error(`VERSION_LOCK_ERROR: ${e}`);
  process.exit(1);
}

console.log(
  `VERSION_LOCK_OK: v${pkgVersion} | protocol=${lock.protocolVersion} | rust_commit=${lock.commit.slice(0, 12)} | rust_source_checked=${rustVerified}`,
);
