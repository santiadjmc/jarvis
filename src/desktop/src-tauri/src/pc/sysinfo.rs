use serde_json::{json, Value};
use sysinfo::{Disks, System};

use super::env::Env;
use super::{Outcome, Params};

const PSEUDO: [&str; 9] = [
    "tmpfs", "devtmpfs", "overlay", "squashfs", "proc", "sysfs", "efivarfs", "ramfs", "cgroup2",
];

fn gb(bytes: u64) -> f64 {
    ((bytes as f64) / 1_073_741_824.0 * 10.0).round() / 10.0
}

pub fn run(env: &Env<'_>, _params: &Params) -> Outcome {
    let mut system = System::new();
    system.refresh_cpu_usage();
    std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
    system.refresh_cpu_usage();
    system.refresh_memory();
    let load = System::load_average();
    let disks = Disks::new_with_refreshed_list();
    let mounts: Vec<Value> = disks
        .list()
        .iter()
        .filter(|d| {
            let fs = d.file_system().to_string_lossy().to_lowercase();
            !PSEUDO.contains(&fs.as_str()) && d.total_space() > 0
        })
        .map(|d| {
            json!({
                "mount": d.mount_point().display().to_string(),
                "fs": d.file_system().to_string_lossy(),
                "totalGb": gb(d.total_space()),
                "freeGb": gb(d.available_space()),
                "usedPercent": ((1.0 - d.available_space() as f64 / d.total_space() as f64) * 100.0).round(),
            })
        })
        .collect();
    let cpus = system.cpus();
    Outcome::ok(json!({
        "host": System::host_name(),
        "os": System::long_os_version(),
        "kernel": System::kernel_version(),
        "uptimeSeconds": System::uptime(),
        "cpu": {
            "model": cpus.first().map(|c| c.brand().to_string()),
            "threads": cpus.len(),
            "usagePercent": (system.global_cpu_usage() * 10.0).round() / 10.0,
            "load": [load.one, load.five, load.fifteen],
        },
        "memory": {
            "totalGb": gb(system.total_memory()),
            "usedGb": gb(system.used_memory()),
            "availableGb": gb(system.available_memory()),
            "swapTotalGb": gb(system.total_swap()),
            "swapUsedGb": gb(system.used_swap()),
        },
        "disks": mounts,
        "gpus": gpus(env),
    }))
}

fn gpus(env: &Env<'_>) -> Vec<Value> {
    let mut out = Vec::new();
    if env.runner.exists("nvidia-smi") {
        if let Ok(result) = env.runner.run(
            "nvidia-smi",
            &[
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
        ) {
            if result.code == 0 {
                out.extend(result.stdout.lines().filter_map(parse_nvidia));
            }
        }
    }
    out.extend(amd_cards());
    out
}

pub fn parse_nvidia(line: &str) -> Option<Value> {
    let parts: Vec<&str> = line.split(',').map(str::trim).collect();
    if parts.len() < 5 {
        return None;
    }
    Some(json!({
        "vendor": "nvidia",
        "name": parts[0],
        "usagePercent": parts[1].parse::<f64>().ok(),
        "vramUsedMb": parts[2].parse::<f64>().ok(),
        "vramTotalMb": parts[3].parse::<f64>().ok(),
        "temperatureC": parts[4].parse::<f64>().ok(),
    }))
}

fn amd_cards() -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return Vec::new();
    };
    let mut cards: Vec<_> = entries
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with("card") && name[4..].chars().all(|c| c.is_ascii_digit())
        })
        .collect();
    cards.sort_by_key(|e| e.file_name());
    cards
        .into_iter()
        .filter_map(|entry| {
            let dir = entry.path().join("device");
            let driver = std::fs::read_to_string(dir.join("uevent"))
                .ok()?
                .lines()
                .find_map(|l| l.strip_prefix("DRIVER=").map(str::to_string))?;
            if driver != "amdgpu" {
                return None;
            }
            let read = |file: &str| {
                std::fs::read_to_string(dir.join(file))
                    .ok()
                    .and_then(|t| t.trim().parse::<f64>().ok())
            };
            Some(json!({
                "vendor": "amd",
                "name": entry.file_name().to_string_lossy(),
                "usagePercent": read("gpu_busy_percent"),
                "vramUsedMb": read("mem_info_vram_used").map(|b| (b / 1_048_576.0).round()),
                "vramTotalMb": read("mem_info_vram_total").map(|b| (b / 1_048_576.0).round()),
            }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::env::fake::Fakes;
    use super::*;

    #[test]
    fn reports_cpu_memory_and_disks() {
        let fakes = Fakes::default();
        let out = run(&fakes.env(), &Params::new());
        let data = out.data.unwrap();
        assert!(data["cpu"]["threads"].as_u64().unwrap() >= 1);
        assert!(data["memory"]["totalGb"].as_f64().unwrap() > 0.0);
        assert!(data["disks"].is_array());
    }

    #[test]
    fn nvidia_rows_are_parsed() {
        let row = parse_nvidia("NVIDIA GeForce RTX 4070, 12, 1024, 12282, 45").unwrap();
        assert_eq!(row["name"], "NVIDIA GeForce RTX 4070");
        assert_eq!(row["vramTotalMb"], 12282.0);
        assert!(parse_nvidia("nonsense").is_none());
    }

    #[test]
    fn a_gpu_query_failure_is_not_fatal() {
        let fakes = Fakes::default();
        fakes
            .runner
            .replies
            .lock()
            .unwrap()
            .insert("nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits".into(), Err("boom".into()));
        assert!(run(&fakes.env(), &Params::new()).success);
    }
}
