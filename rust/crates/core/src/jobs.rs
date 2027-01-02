//! Process-group-isolated shell executor & persistent background job pool.
//! - Spawns every command in its own PGID (`process_group(0)`), so `job_kill` cleans up
//!   the entire process tree (`kill -TERM -<pgid>` -> `kill -KILL -<pgid>`) with zero orphans.
//! - Redirects stdout+stderr to `~/.harness-compact/logs/<job_id>.log` and records exit code
//!   to `~/.harness-compact/jobs/<job_id>.exit` so jobs survive across one-shot RPC calls.
//! - Auto-promotes commands running past `wait_ms` (default 20s, safely under LM Studio's
//!   60s MCP wall) to background jobs, returning partial output tail + `job_id`.

use crate::redact::redact_secrets;
use crate::safety::{check_hardline_floor, wrap_untrusted_tool_result};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

const DEFAULT_WAIT_MS: u64 = 20_000;
const MAX_WAIT_MS: u64 = 45_000;
const INLINE_OUTPUT_CAP: usize = 8_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub job_id: String,
    pub pid: u32,
    pub command: String,
    pub cwd: String,
    pub log_path: String,
    pub exit_path: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOutcome {
    pub status: String, // "completed" | "running"
    pub job_id: String,
    pub pid: u32,
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_note: Option<String>,
    #[serde(default)]
    pub is_semantic_error: bool,
    pub output: String,
    pub log_path: String,
}

/// Interprets Unix command exit codes semantically so expected `exit 1` results
/// (`grep` no matches, `diff` files differ, `pidof` not running, `test` false)
/// don't confuse local 35B models into false error-retry loops.
pub fn interpret_command_exit(command: &str, exit_code: i32) -> (bool, Option<&'static str>) {
    if exit_code == 0 {
        return (false, None);
    }
    // Extract the final non-empty segment across ;, |, &&, || (quote-aware, left-to-right)
    let mut seg = command.trim();
    let bytes = seg.as_bytes();
    let mut last_cut = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b';' if !in_single && !in_double => {
                if !seg[i + 1..].trim().is_empty() {
                    last_cut = i + 1;
                }
            }
            b'|' if !in_single && !in_double => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                    if !seg[i + 2..].trim().is_empty() {
                        last_cut = i + 2;
                    }
                    i += 1;
                } else if !seg[i + 1..].trim().is_empty() {
                    last_cut = i + 1;
                }
            }
            b'&' if !in_single && !in_double && i + 1 < bytes.len() && bytes[i + 1] == b'&' => {
                if !seg[i + 2..].trim().is_empty() {
                    last_cut = i + 2;
                }
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    seg = seg[last_cut..].trim();

    let mut base_cmd = "";
    for tok in seg.split_whitespace() {
        if tok.contains('=') && !tok.starts_with('=') && !tok.starts_with('-') && !tok.starts_with('[') {
            continue;
        }
        if matches!(tok, "sudo" | "env" | "command" | "nice" | "nohup") {
            continue;
        }
        base_cmd = tok.rsplit('/').next().unwrap_or(tok);
        break;
    }

    if exit_code == 1 {
        match base_cmd {
            "grep" | "egrep" | "fgrep" | "rg" => return (false, Some("no matches")),
            "diff" | "cmp" => return (false, Some("files differ")),
            "find" => return (false, Some("partial results (some dirs unreadable)")),
            "pidof" | "pgrep" => return (false, Some("process not running")),
            "test" | "[" | "[[" => return (false, Some("condition false")),
            _ => {}
        }
    }
    (true, None)
}

fn jobs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("jobs")
}

fn logs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("logs")
}

fn resolve_bin<'a>(candidates: &[&'a str], fallback: &'a str) -> &'a str {
    candidates
        .iter()
        .copied()
        .find(|p| Path::new(p).exists())
        .unwrap_or(fallback)
}

fn resolve_shell() -> &'static str {
    resolve_bin(&["/bin/zsh", "/bin/bash", "/bin/sh"], "/bin/sh")
}

fn is_pid_alive(pid: u32) -> bool {
    let ps = resolve_bin(&["/bin/ps", "/usr/bin/ps"], "ps");
    let Ok(out) = Command::new(ps)
        .args(["-o", "state=", "-p", &pid.to_string()])
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let state = String::from_utf8_lossy(&out.stdout).trim().to_string();
    !state.is_empty() && !state.starts_with('Z')
}

fn read_exit_code(exit_path: &Path) -> Option<i32> {
    fs::read_to_string(exit_path)
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
}

pub fn read_log_tail(log_path: &Path, max_chars: usize) -> String {
    let Ok(mut f) = File::open(log_path) else {
        return String::new();
    };
    let Ok(meta) = f.metadata() else {
        return String::new();
    };
    let len = meta.len();
    let max_bytes = (max_chars as u64).saturating_mul(2).max(4096);
    if len > max_bytes {
        let _ = f.seek(SeekFrom::Start(len - max_bytes));
    }
    let mut buf = Vec::new();
    let _ = f.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    if text.len() <= max_chars {
        return text.into_owned();
    }
    let mut start = text.len() - max_chars;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("...[truncated earlier output — full log at {}]...\n{}", log_path.display(), &text[start..])
}

/// Executes `command` in `cwd` inside its own process group, waiting up to `wait_ms`
/// (clamped to 1s..=45s) before promoting it to a background job.
pub fn exec_with_auto_background(
    data_dir: &Path,
    command: &str,
    cwd: &Path,
    wait_ms: Option<u64>,
    extra_env: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<ExecOutcome> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(exec_with_auto_background_async(
        data_dir, command, cwd, wait_ms, extra_env, false,
    ))
}

/// Async event-driven executor powered by `tokio::process::Command` (`kqueue` `EVFILT_PROC` on macOS).
/// Wakes up in microseconds on process exit with zero polling sleep, and uses `zsh -c` by default
/// (or `zsh -lc` when `login_shell == true`).
pub async fn exec_with_auto_background_async(
    data_dir: &Path,
    command: &str,
    cwd: &Path,
    wait_ms: Option<u64>,
    extra_env: Option<&serde_json::Map<String, serde_json::Value>>,
    login_shell: bool,
) -> Result<ExecOutcome> {
    if let Err(reason) = check_hardline_floor(command) {
        bail!("{reason}");
    }
    if !cwd.is_dir() {
        bail!("Working directory does not exist: {}", cwd.display());
    }

    let abs_data_dir = if data_dir.is_absolute() {
        data_dir.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(data_dir)
    };
    let jdir = jobs_dir(&abs_data_dir);
    let ldir = logs_dir(&abs_data_dir);
    fs::create_dir_all(&jdir)?;
    fs::create_dir_all(&ldir)?;

    let job_id = format!(
        "job-{}-{}",
        chrono::Utc::now().timestamp_millis(),
        &uuid::Uuid::new_v4().simple().to_string()[..6]
    );
    let log_path = ldir.join(format!("{job_id}.log"));
    let exit_path = jdir.join(format!("{job_id}.exit"));
    let meta_path = jdir.join(format!("{job_id}.json"));

    let log_out = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
        .with_context(|| format!("failed to open log {}", log_path.display()))?;
    let log_err = log_out.try_clone()?;

    let wrapped_cmd = format!(
        "{{ {command} ; }}; __ec=$?; printf '%s\\n' \"$__ec\" > '{}'; exit \"$__ec\"",
        exit_path.display().to_string().replace('\'', "'\\''")
    );

    let shell = resolve_shell();
    let mut cmd = tokio::process::Command::new(shell);
    let flag = if login_shell && shell != "/bin/sh" {
        "-lc"
    } else {
        "-c"
    };
    cmd.arg(flag)
        .arg(&wrapped_cmd)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err))
        .process_group(0);

    if let Some(env_map) = extra_env {
        for (k, v) in env_map {
            if let Some(s) = v.as_str() {
                cmd.env(k, s);
            }
        }
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("failed to spawn {shell} process group"))?;
    let pid = child.id().unwrap_or(0);

    // Guard ensures that if this Tokio task is aborted via `op: "cancel"` while waiting inline,
    // the spawned process group is immediately terminated with zero orphan processes.
    struct CancelPgidGuard {
        pid: u32,
        armed: bool,
    }
    impl Drop for CancelPgidGuard {
        fn drop(&mut self) {
            if self.armed && self.pid > 0 {
                send_signal_to_pgid(self.pid, "KILL");
            }
        }
    }
    let mut cancel_guard = CancelPgidGuard { pid, armed: true };

    let rec = JobRecord {
        job_id: job_id.clone(),
        pid,
        command: command.to_string(),
        cwd: cwd.display().to_string(),
        log_path: log_path.display().to_string(),
        exit_path: exit_path.display().to_string(),
        started_at: chrono::Utc::now().to_rfc3339(),
    };
    fs::write(&meta_path, serde_json::to_string_pretty(&rec)?)?;

    let budget = Duration::from_millis(wait_ms.unwrap_or(DEFAULT_WAIT_MS).clamp(1_000, MAX_WAIT_MS));
    let finished_code: Option<i32> = match tokio::time::timeout(budget, child.wait()).await {
        Ok(Ok(status)) => read_exit_code(&exit_path).or_else(|| status.code()).or(Some(0)),
        Ok(Err(_)) => read_exit_code(&exit_path).or(Some(1)),
        Err(_) => None, // Timed out waiting inline -> stays alive in background PGID
    };
    // Disarm cancel guard once wait returns normally (either completed or intentionally promoted to background)
    cancel_guard.armed = false;

    let raw_tail = read_log_tail(&log_path, INLINE_OUTPUT_CAP);
    let scrubbed = redact_secrets(&raw_tail).redacted_text;
    let safe_tail = wrap_untrusted_tool_result("sh_exec", &scrubbed);

    if let Some(code) = finished_code {
        let (is_semantic_error, exit_note) = interpret_command_exit(command, code);
        Ok(ExecOutcome {
            status: "completed".to_string(),
            job_id,
            pid,
            exit_code: Some(code),
            exit_note: exit_note.map(ToString::to_string),
            is_semantic_error,
            output: safe_tail,
            log_path: log_path.display().to_string(),
        })
    } else {
        Ok(ExecOutcome {
            status: "running".to_string(),
            job_id,
            pid,
            exit_code: None,
            exit_note: None,
            is_semantic_error: false,
            output: safe_tail,
            log_path: log_path.display().to_string(),
        })
    }
}

pub fn job_status(data_dir: &Path, job_id: &str, tail_chars: usize) -> Result<ExecOutcome> {
    let meta_path = jobs_dir(data_dir).join(format!("{job_id}.json"));
    let raw = fs::read_to_string(&meta_path)
        .with_context(|| format!("Unknown job_id '{job_id}'"))?;
    let rec: JobRecord = serde_json::from_str(&raw)?;
    let exit_code = read_exit_code(Path::new(&rec.exit_path));
    let alive = exit_code.is_none() && is_pid_alive(rec.pid);
    let (is_semantic_error, exit_note) = match exit_code {
        Some(code) => interpret_command_exit(&rec.command, code),
        None => (false, None),
    };
    let output = wrap_untrusted_tool_result(
        "sh_job",
        &read_log_tail(Path::new(&rec.log_path), tail_chars.clamp(500, 16_000)),
    );

    Ok(ExecOutcome {
        status: if alive { "running" } else { "completed" }.to_string(),
        job_id: rec.job_id,
        pid: rec.pid,
        exit_code,
        exit_note: exit_note.map(ToString::to_string),
        is_semantic_error,
        output,
        log_path: rec.log_path,
    })
}

pub fn job_list(data_dir: &Path) -> Vec<serde_json::Value> {
    let jdir = jobs_dir(data_dir);
    let Ok(entries) = fs::read_dir(&jdir) else {
        return Vec::new();
    };
    let mut recs: Vec<JobRecord> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .filter_map(|p| fs::read_to_string(p).ok())
        .filter_map(|s| serde_json::from_str(&s).ok())
        .collect();
    recs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    recs.truncate(20);

    recs.into_iter()
        .map(|rec| {
            let exit_code = read_exit_code(Path::new(&rec.exit_path));
            let alive = exit_code.is_none() && is_pid_alive(rec.pid);
            serde_json::json!({
                "jobId": rec.job_id,
                "pid": rec.pid,
                "status": if alive { "running" } else { "completed" },
                "exitCode": exit_code,
                "command": rec.command,
                "cwd": rec.cwd,
                "startedAt": rec.started_at,
                "logPath": rec.log_path,
            })
        })
        .collect()
}

fn send_signal_to_pgid(pid: u32, sig: &str) {
    let kill_bin = resolve_bin(&["/bin/kill", "/usr/bin/kill"], "kill");
    let pgid_arg = format!("-{pid}");
    let pid_arg = pid.to_string();
    #[cfg(target_os = "linux")]
    let pgid_args = ["-s", sig, "--", pgid_arg.as_str()];
    #[cfg(not(target_os = "linux"))]
    let pgid_args = ["-s", sig, pgid_arg.as_str()];

    let _ = Command::new(kill_bin)
        .args(pgid_args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = Command::new(kill_bin)
        .args(["-s", sig, &pid_arg])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn job_kill(data_dir: &Path, job_id: &str) -> Result<serde_json::Value> {
    let meta_path = jobs_dir(data_dir).join(format!("{job_id}.json"));
    let raw = fs::read_to_string(&meta_path)
        .with_context(|| format!("Unknown job_id '{job_id}'"))?;
    let rec: JobRecord = serde_json::from_str(&raw)?;

    send_signal_to_pgid(rec.pid, "TERM");

    std::thread::sleep(Duration::from_millis(250));
    if is_pid_alive(rec.pid) {
        send_signal_to_pgid(rec.pid, "KILL");
        for _ in 0..6 {
            std::thread::sleep(Duration::from_millis(50));
            if !is_pid_alive(rec.pid) {
                break;
            }
        }
    }

    Ok(serde_json::json!({
        "killed": true,
        "jobId": rec.job_id,
        "pgid": rec.pid,
        "aliveAfterKill": is_pid_alive(rec.pid),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_command_completes_inline() {
        let tmp = std::env::temp_dir().join(format!("silicon-jobs-fast-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let res = exec_with_auto_background(&tmp, "echo hello_rust_job", &tmp, Some(5000), None)
            .unwrap();
        assert_eq!(res.status, "completed");
        assert_eq!(res.exit_code, Some(0));
        assert!(res.output.contains("hello_rust_job"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn long_command_promotes_to_background_and_kills_pgid_cleanly() {
        let tmp = std::env::temp_dir().join(format!("silicon-jobs-bg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let res =
            exec_with_auto_background(&tmp, "sleep 30", &tmp, Some(1000), None).unwrap();
        assert_eq!(res.status, "running");
        assert!(res.exit_code.is_none());

        let st = job_status(&tmp, &res.job_id, 2000).unwrap();
        assert_eq!(st.status, "running");

        let killed = job_kill(&tmp, &res.job_id).unwrap();
        assert_eq!(killed["killed"], true);
        assert_eq!(killed["aliveAfterKill"], false);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn hardline_floor_blocks_before_spawning() {
        let tmp = std::env::temp_dir().join(format!("silicon-jobs-safe-{}", std::process::id()));
        fs::create_dir_all(&tmp).unwrap();
        let res = exec_with_auto_background(&tmp, "rm -rf /", &tmp, Some(1000), None);
        assert!(res.is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn failing_command_reports_real_nonzero_exit_code() {
        let tmp = std::env::temp_dir().join(format!("silicon-jobs-exit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let r_false = exec_with_auto_background(&tmp, "false", &tmp, Some(5000), None).unwrap();
        assert_eq!(r_false.status, "completed");
        assert_eq!(r_false.exit_code, Some(1));

        let r_42 = exec_with_auto_background(&tmp, "exit 42", &tmp, Some(5000), None).unwrap();
        assert_eq!(r_42.status, "completed");
        assert_eq!(r_42.exit_code, Some(42));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cd_command_with_relative_data_dir_reports_zero_exit_code() {
        let rel_name = format!("silicon-jobs-rel-{}", std::process::id());
        let abs_dir = std::env::current_dir().unwrap().join(&rel_name);
        let _ = fs::remove_dir_all(&abs_dir);
        fs::create_dir_all(&abs_dir).unwrap();

        let res = exec_with_auto_background(
            Path::new(&rel_name),
            "cd /tmp && echo cd_ok",
            &abs_dir,
            Some(5000),
            None,
        )
        .unwrap();
        assert_eq!(res.status, "completed");
        assert_eq!(res.exit_code, Some(0));
        assert!(res.output.contains("cd_ok"));
        let _ = fs::remove_dir_all(&abs_dir);
    }

    #[test]
    fn command_exit_semantics_treats_grep_diff_pidof_exit1_as_non_error() {
        assert_eq!(interpret_command_exit("echo hi | grep NO_MATCH", 1), (false, Some("no matches")));
        assert_eq!(interpret_command_exit("rg foo src/", 1), (false, Some("no matches")));
        assert_eq!(interpret_command_exit("grep foo bar", 2), (true, None));
        assert_eq!(interpret_command_exit("diff a.txt b.txt", 1), (false, Some("files differ")));
        assert_eq!(interpret_command_exit("pidof nonexistent_proc", 1), (false, Some("process not running")));
        assert_eq!(interpret_command_exit("test -f missing.txt", 1), (false, Some("condition false")));
        assert_eq!(interpret_command_exit("false", 1), (true, None));
        assert_eq!(interpret_command_exit("echo ok && grep foo bar", 0), (false, None));

        let tmp = std::env::temp_dir().join(format!("silicon-jobs-sem-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let res = exec_with_auto_background(&tmp, "echo hi | grep NO_MATCH_XYZ", &tmp, Some(5000), None).unwrap();
        assert_eq!(res.exit_code, Some(1));
        assert_eq!(res.is_semantic_error, false);
        assert_eq!(res.exit_note.as_deref(), Some("no matches"));
        let _ = fs::remove_dir_all(&tmp);
    }
}
