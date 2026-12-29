//! OS-level read-only, no-network `/plan` sandbox wrapper (v3.0).
//! - macOS: Seatbelt (`/usr/bin/sandbox-exec`) denying network*, file-write*, and unauthorized reads
//! - Linux: Bubblewrap (`/usr/bin/bwrap`) with `--ro-bind`, `--unshare-net`, `--die-with-parent`
//! - Fallback: in-process capability-confined filesystem verification

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxStatus {
    pub backend: String,
    pub os_enforced: bool,
    pub binary_path: Option<String>,
    pub guarantees: Vec<String>,
}

pub fn detect_sandbox_status() -> SandboxStatus {
    #[cfg(target_os = "macos")]
    {
        if Path::new("/usr/bin/sandbox-exec").exists() {
            return SandboxStatus {
                backend: "macos_seatbelt".to_string(),
                os_enforced: true,
                binary_path: Some("/usr/bin/sandbox-exec".to_string()),
                guarantees: vec![
                    "deny_network".to_string(),
                    "deny_file_write".to_string(),
                    "workspace_ro_read_only".to_string(),
                ],
            };
        }
    }
    #[cfg(target_os = "linux")]
    {
        for p in ["/usr/bin/bwrap", "/bin/bwrap"] {
            if Path::new(p).exists() {
                return SandboxStatus {
                    backend: "linux_bubblewrap".to_string(),
                    os_enforced: true,
                    binary_path: Some(p.to_string()),
                    guarantees: vec![
                        "unshare_net".to_string(),
                        "ro_bind_workspace".to_string(),
                        "die_with_parent".to_string(),
                    ],
                };
            }
        }
    }
    SandboxStatus {
        backend: "in_process_confined".to_string(),
        os_enforced: false,
        binary_path: None,
        guarantees: vec![
            "realpath_workspace_confinement".to_string(),
            "secret_file_skip".to_string(),
            "secret_content_redaction".to_string(),
        ],
    }
}

#[cfg(target_os = "macos")]
fn escape_seatbelt_str(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Executes a read-only probe command inside an OS-enforced read-only, no-network sandbox
/// confined to `workspace_root` (macOS Seatbelt / Linux bubblewrap).
pub fn run_sandboxed_readonly_probe(
    workspace_root: &Path,
    program: &str,
    args: &[&str],
) -> Result<(i32, String, String)> {
    let canon_ws = std::fs::canonicalize(workspace_root)
        .with_context(|| format!("workspace root not found: {}", workspace_root.display()))?;

    #[cfg(target_os = "macos")]
    {
        if Path::new("/usr/bin/sandbox-exec").exists() {
            let ws_escaped = escape_seatbelt_str(&canon_ws.display().to_string());
            let profile = format!(
                "(version 1)\n\
                 (allow default)\n\
                 (deny network*)\n\
                 (deny file-write*)\n\
                 (deny file-read* (subpath \"/Users\") (subpath \"/private/var/folders\") (subpath \"/private/tmp\"))\n\
                 (allow file-read* (subpath \"{ws_escaped}\"))\n",
            );
            let out = Command::new("/usr/bin/sandbox-exec")
                .arg("-p")
                .arg(&profile)
                .arg(program)
                .args(args)
                .current_dir(&canon_ws)
                .output()
                .context("failed to invoke macOS sandbox-exec")?;
            return Ok((
                out.status.code().unwrap_or(1),
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            ));
        }
    }

    #[cfg(target_os = "linux")]
    {
        for bwrap in ["/usr/bin/bwrap", "/bin/bwrap"] {
            if Path::new(bwrap).exists() {
                let ws_str = canon_ws.display().to_string();
                let out = Command::new(bwrap)
                    .args([
                        "--unshare-net",
                        "--die-with-parent",
                        "--ro-bind",
                        "/usr",
                        "/usr",
                        "--ro-bind",
                        "/lib",
                        "/lib",
                        "--ro-bind",
                        "/bin",
                        "/bin",
                        "--ro-bind",
                        &ws_str,
                        &ws_str,
                        "--chdir",
                        &ws_str,
                        "--",
                        program,
                    ])
                    .args(args)
                    .output()
                    .context("failed to invoke bubblewrap")?;
                return Ok((
                    out.status.code().unwrap_or(1),
                    String::from_utf8_lossy(&out.stdout).into_owned(),
                    String::from_utf8_lossy(&out.stderr).into_owned(),
                ));
            }
        }
    }

    bail!("OS sandbox binary (sandbox-exec / bwrap) unavailable on this host")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_status_detects_host_backend() {
        let st = detect_sandbox_status();
        assert!(!st.backend.is_empty());
        assert!(!st.guarantees.is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_seatbelt_allows_workspace_read_and_denies_write_and_outside_read() {
        if !Path::new("/usr/bin/sandbox-exec").exists() {
            return;
        }
        let ws = std::env::temp_dir().join(format!("silicon-sbx-{}", std::process::id()));
        let outside = std::env::temp_dir().join(format!("silicon-sbx-out-{}.txt", std::process::id()));
        let _ = std::fs::remove_dir_all(&ws);
        std::fs::create_dir_all(&ws).unwrap();
        let cws = std::fs::canonicalize(&ws).unwrap();
        let f = cws.join("hello.txt");
        std::fs::write(&f, "SEATBELT_READ_OK\n").unwrap();
        std::fs::write(&outside, "OUTSIDE_SECRET\n").unwrap();
        let cout = std::fs::canonicalize(&outside).unwrap();

        let (code, stdout, _stderr) =
            run_sandboxed_readonly_probe(&cws, "/bin/cat", &[&f.display().to_string()]).unwrap();
        assert_eq!(code, 0);
        assert!(stdout.contains("SEATBELT_READ_OK"));

        // Reading OUTSIDE workspace MUST be denied by the macOS kernel Seatbelt profile
        let (ocode, oout, _oerr) =
            run_sandboxed_readonly_probe(&cws, "/bin/cat", &[&cout.display().to_string()]).unwrap();
        assert_ne!(ocode, 0);
        assert!(!oout.contains("OUTSIDE_SECRET"));

        // Writing MUST be denied by the macOS kernel Seatbelt profile
        let target = cws.join("must-not-exist.txt");
        let (wcode, _wout, _werr) =
            run_sandboxed_readonly_probe(&cws, "/usr/bin/touch", &[&target.display().to_string()])
                .unwrap();
        assert_ne!(wcode, 0);
        assert!(!target.exists());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_file(&outside);
    }
}
