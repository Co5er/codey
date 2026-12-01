#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    if let Err(error) = run() {
        let error = format!("{error:#}");
        codey_lib::record_process_failure(
            "process_failed",
            "run_codey",
            error.clone(),
            "runtime.codey",
        );
        eprintln!("Codey 运行失败：{error}");
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    let first_arg = std::env::args_os().nth(1);
    let command = first_arg.as_deref().and_then(std::ffi::OsStr::to_str);
    if command == Some("--codey-plugin-logs") {
        if let Err(error) = codey_lib::run_plugin_log_terminal_if_requested() {
            eprintln!("插件日志终端运行失败：{error:#}");
            std::process::exit(1);
        }
        return Ok(());
    }

    codey_lib::install_crash_log_hook("codey", "runtime.codey");
    match command {
        Some("--codey-fastctx-route-hook") => codey_lib::run_fastctx_route_hook_if_requested(),
        Some("--codey-subagent-gate-hook" | "--codey-subagent-gate-hook-with-fastctx") => {
            codey_lib::run_subagent_gate_hook_if_requested()
        }
        Some("--codey-scope-guard-hook") => codey_lib::run_scope_guard_hook_if_requested(),
        Some("--codey-record-error") => codey_lib::run_error_log_helper_if_requested(),
        _ => {
            if codey_lib::run_update_helper_if_requested()?
                || codey_lib::run_codex_cli_wrapper_if_requested()?
            {
                return Ok(());
            }
            return codey_lib::run_desktop_application();
        }
    }
    .map(|_| ())
}
