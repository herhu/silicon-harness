import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const binPath =
  process.env.SILICON_HARNESS_BIN?.trim() ||
  path.join(os.homedir(), "projects", "harness-compact", "target", "release", "silicon-harness");
const stateRoot =
  process.env.SILICON_HARNESS_HOME?.trim() || path.join(os.homedir(), ".silicon-harness");

if (!fs.existsSync(binPath)) {
  console.error(`Rust binary not found at: ${binPath}`);
  process.exit(1);
}

const realBin = fs.realpathSync(binPath);
const stat = fs.statSync(realBin);
if (!stat.isFile()) {
  console.error(`Refusing to trust non-regular file: ${realBin}`);
  process.exit(1);
}
if ((stat.mode & 0o022) !== 0) {
  console.error(`Refusing to trust group/world-writable binary (mode ${stat.mode.toString(8)}): ${realBin}`);
  process.exit(1);
}
if (typeof process.getuid === "function" && stat.uid !== process.getuid() && stat.uid !== 0) {
  console.error(`Refusing to trust binary owned by uid ${stat.uid}: ${realBin}`);
  process.exit(1);
}

const sha = crypto.createHash("sha256").update(fs.readFileSync(realBin)).digest("hex").toLowerCase();
fs.mkdirSync(stateRoot, { recursive: true });
const lockFile = path.join(stateRoot, "trusted-binary.sha256");
const tmp = path.join(stateRoot, `.tmp-trust-${process.pid}-${Date.now()}`);
const fd = fs.openSync(tmp, "w", 0o600);
try {
  fs.writeFileSync(fd, `${sha}  ${realBin}\n`, "utf8");
  fs.fsyncSync(fd);
} finally {
  fs.closeSync(fd);
}
fs.renameSync(tmp, lockFile);
console.log(`TRUSTED_RUST_BINARY: ${sha}`);
console.log(`PINNED_AT: ${lockFile}`);
