#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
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
