mod cli;
#[cfg(windows)]
mod win32;

use cli::{parse_args, CliCommand};

/// Map a child process exit code to the helper's process status.
/// Windows forwards the full 32-bit `DWORD` unchanged so NTSTATUS codes like
/// `0xC0000005` stay intact for Node `child_process`; non-Windows folds non-zero
/// values to 1..=255 so failures never collapse to `0`.
#[cfg(windows)]
fn exit_code_to_process_status(code: u32) -> i32 {
    code as i32
}

#[cfg(not(windows))]
fn exit_code_to_process_status(code: u32) -> i32 {
    if code == 0 {
        0
    } else {
        let low = (code & 0xff) as i32;
        if low == 0 {
            1
        } else {
            low
        }
    }
}

fn main() {
    let command = match parse_args(std::env::args().skip(1)) {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("taco-win-sandbox: {err}");
            std::process::exit(2);
        }
    };

    let code = match command {
        CliCommand::Probe => run_probe(),
        CliCommand::Run {
            policy,
            program,
            args,
        } => run_command(&policy, &program, &args),
    };
    std::process::exit(code);
}

#[cfg(windows)]
fn run_probe() -> i32 {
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
        0
    } else {
        1
    }
}

#[cfg(not(windows))]
fn run_probe() -> i32 {
    println!(r#"{{"available":false,"detail":"windows only"}}"#);
    1
}

#[cfg(windows)]
fn run_command(policy: &cli::SandboxPolicy, program: &str, args: &[String]) -> i32 {
    match win32::run_sandboxed(policy, program, args) {
        Ok(code) => exit_code_to_process_status(code),
        Err(err) => {
            eprintln!("taco-win-sandbox: {err}");
            1
        }
    }
}

#[cfg(not(windows))]
fn run_command(_policy: &cli::SandboxPolicy, _program: &str, _args: &[String]) -> i32 {
    eprintln!("taco-win-sandbox: windows only");
    1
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

#[cfg(test)]
mod tests {
    use super::exit_code_to_process_status;

    #[test]
    fn preserves_zero_and_nonzero_exit_codes() {
        assert_eq!(exit_code_to_process_status(0), 0);
        assert_eq!(exit_code_to_process_status(1), 1);
        assert_ne!(exit_code_to_process_status(256), 0);
        assert_ne!(exit_code_to_process_status(0xC000_0005), 0);
        assert_ne!(exit_code_to_process_status(0xFFFF_FFFF), 0);
        #[cfg(windows)]
        {
            assert_eq!(exit_code_to_process_status(0xC000_0005), 0xC000_0005u32 as i32);
            assert_eq!(exit_code_to_process_status(0xFFFF_FFFF), -1);
            assert_eq!(exit_code_to_process_status(256), 256);
        }
        #[cfg(not(windows))]
        {
            assert_eq!(exit_code_to_process_status(256), 1);
            assert_eq!(exit_code_to_process_status(0xC000_0005), 5);
            assert_eq!(exit_code_to_process_status(0xFFFF_FFFF), 255);
        }
    }
}
