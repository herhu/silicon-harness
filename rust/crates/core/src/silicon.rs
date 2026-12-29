use anyhow::{Result, bail};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadedModelInfo {
    pub identifier: String,
    pub model: String,
    pub status: String,
    pub size_gb: Option<f64>,
    pub context_length: Option<usize>,
    pub parallel_slots: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SwapStats {
    pub total_mb: f64,
    pub used_mb: f64,
    pub free_mb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SiliconSnapshot {
    pub chip: String,
    pub total_ram_gb: f64,
    pub swap: Option<SwapStats>,
    pub loaded_models: Vec<LoadedModelInfo>,
    pub advisories: Vec<String>,
}

fn run_cmd(bin: &str, args: &[&str]) -> Option<String> {
    Command::new(bin)
        .args(args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
}

pub fn read_swap_stats() -> Option<SwapStats> {
    let raw = run_cmd("sysctl", &["-n", "vm.swapusage"])?;
    // Example: "total = 2048.00M  used = 123.50M  free = 1924.50M  (encrypted)"
    let re = Regex::new(r"total\s*=\s*([0-9.]+)M\s+used\s*=\s*([0-9.]+)M\s+free\s*=\s*([0-9.]+)M")
        .ok()?;
    let caps = re.captures(&raw)?;
    Some(SwapStats {
        total_mb: caps[1].parse().ok()?,
        used_mb: caps[2].parse().ok()?,
        free_mb: caps[3].parse().ok()?,
    })
}

pub fn parse_lms_ps(stdout: &str) -> Vec<LoadedModelInfo> {
    let mut out = Vec::new();
    let re = Regex::new(
        r"^(\S+)\s+(\S+)\s+(IDLE|BUSY|LOADING)\s+([0-9.]+)\s+GB\s+([0-9]+)\s+([0-9]+)",
    )
    .unwrap();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(c) = re.captures(trimmed) {
            out.push(LoadedModelInfo {
                identifier: c[1].to_string(),
                model: c[2].to_string(),
                status: c[3].to_string(),
                size_gb: c[4].parse().ok(),
                context_length: c[5].parse().ok(),
                parallel_slots: c[6].parse().ok(),
            });
        }
    }
    out
}

pub fn query_lms_ps() -> Vec<LoadedModelInfo> {
    let lms_bin = std::env::var("LMS_BIN").unwrap_or_else(|_| "lms".to_string());
    let stdout = run_cmd(&lms_bin, &["ps"])
        .or_else(|| run_cmd("/Users/hernan/.lmstudio/bin/lms", &["ps"]))
        .unwrap_or_default();
    parse_lms_ps(&stdout)
}

pub fn capture_silicon_snapshot() -> SiliconSnapshot {
    let chip = run_cmd("sysctl", &["-n", "machdep.cpu.brand_string"])
        .unwrap_or_else(|| "Unknown".to_string());
    let mem_bytes: f64 = run_cmd("sysctl", &["-n", "hw.memsize"])
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0) as f64;
    let total_ram_gb = mem_bytes / (1024.0 * 1024.0 * 1024.0);
    let swap = read_swap_stats();
    let loaded_models = query_lms_ps();

    let mut advisories = Vec::new();
    for m in &loaded_models {
        if let Some(p) = m.parallel_slots
            && p > 1
            && total_ram_gb <= 36.0
        {
            advisories.push(format!(
                "Model '{}' has parallel={} slots on {:.0} GB unified memory — lowering to parallel=1 reduces KV-cache RAM by ~{}x.",
                m.identifier, p, total_ram_gb, p
            ));
        }
        if let Some(sz) = m.size_gb
            && sz > total_ram_gb * 0.85
        {
            advisories.push(format!(
                "Model '{}' weight size ({:.2} GB) is near/above {:.0} GB unified memory — Zero-Swap Governor will forbid secondary model loads.",
                m.identifier, sz, total_ram_gb
            ));
        }
    }
    if let Some(sw) = &swap
        && sw.used_mb > 1024.0
    {
        advisories.push(format!(
            "macOS swap currently at {:.0} MB used — watch for prompt prefill latency spikes.",
            sw.used_mb
        ));
    }

    SiliconSnapshot {
        chip,
        total_ram_gb,
        swap,
        loaded_models,
        advisories,
    }
}

/// Zero-Swap Residency Governor: prevents accidental secondary model loads
/// that would evict the resident model on 32 GB Apple Silicon.
pub fn enforce_resident_model(requested_model: &str, snapshot: &SiliconSnapshot) -> Result<()> {
    if snapshot.loaded_models.is_empty() {
        return Ok(());
    }
    let is_resident = snapshot
        .loaded_models
        .iter()
        .any(|m| m.identifier == requested_model || m.model == requested_model);
    if !is_resident {
        let resident: Vec<&str> = snapshot
            .loaded_models
            .iter()
            .map(|m| m.identifier.as_str())
            .collect();
        bail!(
            "Zero-Swap Governor blocked non-resident model '{}' (resident: {:?}). Pass --allow-swap to override.",
            requested_model,
            resident
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_lms_ps_output() {
        let sample = "\
IDENTIFIER                             MODEL                                  STATUS    SIZE        CONTEXT    PARALLEL    LOAD CONFIG    DEVICE    TTL
qwen4-35b-a3b-uncensored-heretic-v3    qwen4-35b-a3b-uncensored-heretic-v3    IDLE      37.14 GB    145920     4           LM Studio      Local        
";
        let models = parse_lms_ps(sample);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].identifier, "qwen4-35b-a3b-uncensored-heretic-v3");
        assert_eq!(models[0].context_length, Some(145_920));
        assert_eq!(models[0].parallel_slots, Some(4));
        assert_eq!(models[0].size_gb, Some(37.14));
    }
}
