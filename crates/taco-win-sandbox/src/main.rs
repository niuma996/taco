mod cli;
#[cfg(windows)]
mod win32;

use std::process::ExitCode;

use cli::{parse_args, CliCommand};

fn main() -> ExitCode {
    let command = match parse_args(std::env::args().skip(1)) {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("taco-win-sandbox: {err}");
            return ExitCode::from(2);
        }
    };

    match command {
        CliCommand::Probe => run_probe(),
        CliCommand::Run {
            policy,
            program,
            args,
        } => run_command(&policy, &program, &args),
    }
}

#[cfg(windows)]
fn run_probe() -> ExitCode {
    let outcome = win32::probe();
    match outcome.detail {
        Some(detail) => {
            let escaped = escape_json(&detail);
            println!(
                r#"{{"available":{},"isolationLevel":"{}","detail":"{}"}}"#,
                outcome.available, outcome.isolation_level, escaped
            );
        }
        None => {
            println!(
                r#"{{"available":{},"isolationLevel":"{}"}}"#,
                outcome.available, outcome.isolation_level
            );
        }
    }
    if outcome.available {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

#[cfg(not(windows))]
fn run_probe() -> ExitCode {
    println!(r#"{{"available":false,"detail":"windows only"}}"#);
    ExitCode::from(1)
}

#[cfg(windows)]
fn run_command(policy: &cli::SandboxPolicy, program: &str, args: &[String]) -> ExitCode {
    match win32::run_sandboxed(policy, program, args) {
        Ok(code) => ExitCode::from((code.clamp(0, 255)) as u8),
        Err(err) => {
            eprintln!("taco-win-sandbox: {err}");
            ExitCode::from(1)
        }
    }
}

#[cfg(not(windows))]
fn run_command(_policy: &cli::SandboxPolicy, _program: &str, _args: &[String]) -> ExitCode {
    eprintln!("taco-win-sandbox: windows only");
    ExitCode::from(1)
}

#[cfg(windows)]
fn escape_json(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push(' '),
            c => out.push(c),
        }
    }
    out
}
