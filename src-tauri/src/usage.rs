use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceUsage {
    app_mb: f64,
    webview_mb: f64,
    total_mb: f64,
    app_cpu_percent: f64,
    webview_cpu_percent: f64,
    cpu_total_percent: f64,
    cpu_core_percent: f64,
    processes: u32,
}

#[cfg(not(windows))]
#[tauri::command(async)]
pub fn resource_usage() -> Result<ResourceUsage, String> {
    Err("Замер доступен только в Windows".to_string())
}

#[cfg(windows)]
#[tauri::command(async)]
pub fn resource_usage() -> Result<ResourceUsage, String> {
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    let root = std::process::id();
    let first = sample(root);
    let started = Instant::now();
    std::thread::sleep(Duration::from_secs(2));
    let second = sample(root);
    let elapsed = started.elapsed().as_secs_f64().max(0.001);

    let mut app_bytes = 0u64;
    let mut web_bytes = 0u64;
    let mut app_ticks = 0u64;
    let mut web_ticks = 0u64;
    let before: HashMap<u32, u64> = first.iter().map(|p| (p.pid, p.cpu_ticks)).collect();
    for process in &second {
        if process.pid == root {
            app_bytes += process.private_bytes;
        } else {
            web_bytes += process.private_bytes;
        }
        if let Some(start) = before.get(&process.pid) {
            let spent = process.cpu_ticks.saturating_sub(*start);
            if process.pid == root {
                app_ticks += spent;
            } else {
                web_ticks += spent;
            }
        }
    }

    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let one_core = |ticks: u64| ticks as f64 / 1e7 / elapsed * 100.0;
    let core_percent = one_core(app_ticks + web_ticks);
    let mb = |bytes: u64| bytes as f64 / 1_048_576.0;
    Ok(ResourceUsage {
        app_mb: mb(app_bytes),
        webview_mb: mb(web_bytes),
        total_mb: mb(app_bytes + web_bytes),
        app_cpu_percent: one_core(app_ticks) / cores,
        webview_cpu_percent: one_core(web_ticks) / cores,
        cpu_total_percent: core_percent / cores,
        cpu_core_percent: core_percent,
        processes: second.len() as u32,
    })
}

#[cfg(windows)]
struct Sample {
    pid: u32,
    private_bytes: u64,
    cpu_ticks: u64,
}

#[cfg(windows)]
fn sample(root: u32) -> Vec<Sample> {
    use std::mem::{size_of, zeroed};

    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let mut all: Vec<(u32, u32)> = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Vec::new();
        }
        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        while ok != 0 {
            all.push((entry.th32ProcessID, entry.th32ParentProcessID));
            ok = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }

    let mut family = vec![root];
    let mut index = 0;
    while index < family.len() {
        let parent = family[index];
        for (pid, ppid) in &all {
            if *ppid == parent && !family.contains(pid) {
                family.push(*pid);
            }
        }
        index += 1;
    }

    let ticks = |time: FILETIME| ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;
    let mut result = Vec::new();
    for pid in family {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                continue;
            }

            let mut counters: PROCESS_MEMORY_COUNTERS_EX2 = zeroed();
            counters.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
            let private_bytes = if K32GetProcessMemoryInfo(
                handle,
                &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX2 as *mut PROCESS_MEMORY_COUNTERS,
                counters.cb,
            ) != 0
            {
                counters.PrivateWorkingSetSize as u64
            } else {
                0
            };

            let (mut created, mut exited, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) =
                (zeroed(), zeroed(), zeroed(), zeroed());
            let cpu_ticks = if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0 {
                ticks(kernel) + ticks(user)
            } else {
                0
            };

            CloseHandle(handle);
            result.push(Sample { pid, private_bytes, cpu_ticks });
        }
    }
    result
}
