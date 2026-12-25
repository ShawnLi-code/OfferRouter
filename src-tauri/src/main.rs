#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // Fail closed on any smoke-prefixed mode argument unless the exact
    // `--tray-smoke` mode flag is present; never fall through to the normal app.
    if args.iter().any(|a| a.starts_with("--tray-smoke")) {
        if !args.iter().any(|a| a == "--tray-smoke") {
            let bad = args
                .iter()
                .find(|a| a.starts_with("--tray-smoke"))
                .map(String::as_str)
                .unwrap_or("--tray-smoke-*");
            eprintln!(
                "[tray-smoke] refused: argument '{bad}' starts with --tray-smoke but the exact --tray-smoke flag is missing; not starting normal app"
            );
            std::process::exit(2);
        }
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            if a == "--tray-smoke-out" {
                i += 2;
                continue;
            }
            if a.starts_with("--tray-smoke") && a != "--tray-smoke" && a != "--tray-smoke-fail-tray" {
                eprintln!("[tray-smoke] refused: unknown tray smoke option '{a}'");
                std::process::exit(2);
            }
            i += 1;
        }
        std::process::exit(boss_ai_router_lib::run_tray_smoke(&args));
    }
    if args.iter().any(|a| a == "--self-test" || a == "--check") {
        match boss_ai_router_lib::run_self_test() {
            Ok(()) => std::process::exit(0),
            Err(e) => {
                eprintln!("[FAIL] Self-test failed: {e}");
                std::process::exit(1);
            }
        }
    }
    if args.iter().any(|a| a == "--verify-db-smoke") {
        match boss_ai_router_lib::run_verify_db_smoke() {
            Ok(()) => std::process::exit(0),
            Err(e) => {
                eprintln!("[FAIL] DB smoke check failed: {e}");
                std::process::exit(1);
            }
        }
    }
    if let Some(pos) = args.iter().position(|a| a == "--cli") {
        let cli_args = &args[pos + 1..];
        let code = boss_ai_router_lib::run_cli(cli_args);
        std::process::exit(code);
    }
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("OfferRouter v{}", env!("CARGO_PKG_VERSION"));
        return;
    }
    boss_ai_router_lib::run();
}
