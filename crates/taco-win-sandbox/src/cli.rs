use std::fs;

const DEFAULT_MAX_PROCESSES: u32 = 512;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPolicy {
    pub read_only: bool,
    pub max_processes: u32,
}

impl Default for SandboxPolicy {
    fn default() -> Self {
        Self {
            read_only: false,
            max_processes: DEFAULT_MAX_PROCESSES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliCommand {
    Probe,
    Run {
        policy: SandboxPolicy,
        program: String,
        args: Vec<String>,
    },
}

pub fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<CliCommand, String> {
    let mut iter = args.into_iter();
    let mut policy = SandboxPolicy::default();
    let mut policy_file: Option<String> = None;
    let mut read_only_flag = false;
    let mut max_processes_flag: Option<u32> = None;
    let mut probe = false;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--probe" => probe = true,
            "--read-only" => read_only_flag = true,
            "--max-processes" => {
                let raw = iter
                    .next()
                    .ok_or_else(|| "missing value for --max-processes".to_string())?;
                let parsed: u32 = raw
                    .parse()
                    .map_err(|_| format!("invalid --max-processes value: {raw}"))?;
                if parsed == 0 {
                    return Err("--max-processes must be greater than 0".to_string());
                }
                max_processes_flag = Some(parsed);
            }
            "--policy-file" => {
                let path = iter
                    .next()
                    .ok_or_else(|| "missing value for --policy-file".to_string())?;
                policy_file = Some(path);
            }
            "--" => {
                let program = iter
                    .next()
                    .ok_or_else(|| "missing command after '--'".to_string())?;
                let rest: Vec<String> = iter.collect();
                if let Some(path) = policy_file {
                    let contents = fs::read_to_string(&path)
                        .map_err(|err| format!("failed to read policy file '{path}': {err}"))?;
                    policy = parse_policy_json(&contents)?;
                }
                if read_only_flag {
                    policy.read_only = true;
                }
                if let Some(limit) = max_processes_flag {
                    policy.max_processes = limit;
                }
                return Ok(CliCommand::Run {
                    policy,
                    program,
                    args: rest,
                });
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    if probe {
        return Ok(CliCommand::Probe);
    }
    Err("expected --probe or '-- <program> [args...]'".to_string())
}

/// Minimal zero-dependency parser for the subset of policy JSON keys this helper enforces.
/// Unknown keys (such as future AppContainer fields) are intentionally ignored.
pub fn parse_policy_json(input: &str) -> Result<SandboxPolicy, String> {
    let trimmed = input.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return Err("policy JSON must be an object".to_string());
    }
    let mut policy = SandboxPolicy::default();
    if let Some(value) = extract_json_bool(trimmed, "readOnly")? {
        policy.read_only = value;
    }
    if let Some(value) = extract_json_u32(trimmed, "maxProcesses")? {
        if value == 0 {
            return Err("policy maxProcesses must be greater than 0".to_string());
        }
        policy.max_processes = value;
    }
    Ok(policy)
}

fn find_json_value<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\"");
    let mut search = json;
    while let Some(pos) = search.find(&needle) {
        let after_key = search[pos + needle.len()..].trim_start();
        if let Some(rest) = after_key.strip_prefix(':') {
            return Some(rest.trim_start());
        }
        search = &search[pos + needle.len()..];
    }
    None
}

fn is_value_delim(ch: char) -> bool {
    ch.is_whitespace() || ch == ',' || ch == '}'
}

fn extract_json_bool(json: &str, key: &str) -> Result<Option<bool>, String> {
    let Some(rest) = find_json_value(json, key) else {
        return Ok(None);
    };
    if let Some(after) = rest.strip_prefix("true") {
        if after.is_empty() || after.starts_with(is_value_delim) {
            return Ok(Some(true));
        }
    }
    if let Some(after) = rest.strip_prefix("false") {
        if after.is_empty() || after.starts_with(is_value_delim) {
            return Ok(Some(false));
        }
    }
    Err(format!("policy field '{key}' must be a boolean"))
}

fn extract_json_u32(json: &str, key: &str) -> Result<Option<u32>, String> {
    let Some(rest) = find_json_value(json, key) else {
        return Ok(None);
    };
    let end = rest.find(is_value_delim).unwrap_or(rest.len());
    let token = &rest[..end];
    let parsed: u32 = token
        .parse()
        .map_err(|_| format!("policy field '{key}' must be a positive integer"))?;
    Ok(Some(parsed))
}

/// Quote a single argument according to Microsoft's `CommandLineToArgvW` rules.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .chars()
            .any(|c| c == ' ' || c == '\t' || c == '\n' || c == '\x0b' || c == '"')
    {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_windows_command_line(program: &str, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_windows_arg(program));
    for arg in args {
        parts.push(quote_windows_arg(arg));
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn parses_probe_and_run_flags() {
        assert_eq!(parse_args(args(&["--probe"])).unwrap(), CliCommand::Probe);
        assert_eq!(
            parse_args(args(&[
                "--read-only",
                "--max-processes",
                "16",
                "--",
                "powershell.exe",
                "-NoProfile",
                "-Command",
                "echo hi",
            ]))
            .unwrap(),
            CliCommand::Run {
                policy: SandboxPolicy {
                    read_only: true,
                    max_processes: 16,
                },
                program: "powershell.exe".to_string(),
                args: args(&["-NoProfile", "-Command", "echo hi"]),
            }
        );
    }

    #[test]
    fn rejects_invalid_arguments() {
        assert!(parse_args(args(&[])).is_err());
        assert!(parse_args(args(&["--unknown"])).is_err());
        assert!(parse_args(args(&["--max-processes", "0", "--", "cmd"])).is_err());
        assert!(parse_args(args(&["--"])).is_err());
    }

    #[test]
    fn parses_policy_json_and_ignores_unknown_keys() {
        let p = parse_policy_json(
            r#"{"readOnly": true, "maxProcesses": 32, "network": "deny", "writableRoots": ["C:\\ws"]}"#,
        )
        .unwrap();
        assert_eq!(
            p,
            SandboxPolicy {
                read_only: true,
                max_processes: 32,
            }
        );
        assert!(parse_policy_json(r#"{"readOnly": "yes"}"#).is_err());
        assert!(parse_policy_json(r#"{"maxProcesses": 0}"#).is_err());
        assert!(parse_policy_json("not json").is_err());
    }

    #[test]
    fn reads_policy_file_and_applies_flag_overrides() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("taco-win-sandbox-policy-{stamp}.json"));
        fs::write(&path, r#"{"readOnly": false, "maxProcesses": 12}"#).unwrap();
        let parsed = parse_args(args(&[
            "--policy-file",
            path.to_str().unwrap(),
            "--read-only",
            "--",
            "cmd.exe",
            "/C",
            "echo ok",
        ]))
        .unwrap();
        let _ = fs::remove_file(&path);
        assert_eq!(
            parsed,
            CliCommand::Run {
                policy: SandboxPolicy {
                    read_only: true,
                    max_processes: 12,
                },
                program: "cmd.exe".to_string(),
                args: args(&["/C", "echo ok"]),
            }
        );
    }

    #[test]
    fn quotes_windows_arguments_for_command_line_to_argv_w() {
        assert_eq!(quote_windows_arg("simple"), "simple");
        assert_eq!(quote_windows_arg(""), "\"\"");
        assert_eq!(quote_windows_arg("a b"), "\"a b\"");
        assert_eq!(quote_windows_arg(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quote_windows_arg(r"C:\path with space\"), r#""C:\path with space\\""#);
        assert_eq!(quote_windows_arg(r#"a\"b"#), r#""a\\\"b""#);

        let cmd = build_windows_command_line(
            "powershell.exe",
            &args(&[
                "-NoProfile",
                "-Command",
                "$OutputEncoding = [System.Text.Encoding]::UTF8; echo 你好",
            ]),
        );
        assert_eq!(
            cmd,
            "powershell.exe -NoProfile -Command \"$OutputEncoding = [System.Text.Encoding]::UTF8; echo 你好\""
        );
    }
}
