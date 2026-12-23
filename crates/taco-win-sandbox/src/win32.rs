#[cfg(windows)]
use std::ffi::OsStr;
#[cfg(windows)]
use std::mem::{size_of, zeroed};
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::ptr::{null, null_mut};

#[cfg(windows)]
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, FALSE, HANDLE, INVALID_HANDLE_VALUE, TRUE,
};
#[cfg(windows)]
use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
#[cfg(windows)]
use windows_sys::Win32::Security::{
    CreateRestrictedToken, GetLengthSid, GetTokenInformation, SetTokenInformation, TokenIntegrityLevel,
    TokenUser, DISABLE_MAX_PRIVILEGE, PSID, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT,
    TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
#[cfg(windows)]
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicUIRestrictions,
    JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_BASIC_UI_RESTRICTIONS,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_UILIMIT_DESKTOP,
    JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS,
    JOB_OBJECT_UILIMIT_GLOBALATOMS, JOB_OBJECT_UILIMIT_HANDLES, JOB_OBJECT_UILIMIT_READCLIPBOARD,
    JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS, JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
};
#[cfg(windows)]
use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken, ResumeThread,
    TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, INFINITE,
    PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
};

#[cfg(windows)]
use crate::cli::{build_windows_command_line, SandboxPolicy};

#[cfg(windows)]
struct OwnedHandle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
struct LocalSid(PSID);

#[cfg(windows)]
impl Drop for LocalSid {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn to_wide_null(value: &str) -> Vec<u16> {
    OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn win_err(op: &str) -> String {
    let code = unsafe { GetLastError() };
    format!("{op} failed (Win32 error {code})")
}

#[cfg(windows)]
fn create_sandbox_job(max_processes: u32) -> Result<OwnedHandle, String> {
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(win_err("CreateJobObjectW"));
    }
    let handle = OwnedHandle(job);

    let mut extended: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    extended.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    extended.BasicLimitInformation.ActiveProcessLimit = max_processes;
    let ok = unsafe {
        SetInformationJobObject(
            handle.0,
            JobObjectExtendedLimitInformation,
            (&extended as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == FALSE {
        return Err(win_err("SetInformationJobObject(ExtendedLimit)"));
    }

    let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
        UIRestrictionsClass: JOB_OBJECT_UILIMIT_DESKTOP
            | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
            | JOB_OBJECT_UILIMIT_EXITWINDOWS
            | JOB_OBJECT_UILIMIT_GLOBALATOMS
            | JOB_OBJECT_UILIMIT_HANDLES
            | JOB_OBJECT_UILIMIT_READCLIPBOARD
            | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
            | JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
    };
    let ui_ok = unsafe {
        SetInformationJobObject(
            handle.0,
            JobObjectBasicUIRestrictions,
            (&ui as *const JOBOBJECT_BASIC_UI_RESTRICTIONS).cast(),
            size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
        )
    };
    if ui_ok == FALSE {
        return Err(win_err("SetInformationJobObject(BasicUIRestrictions)"));
    }

    Ok(handle)
}

#[cfg(windows)]
fn create_restricted_token(read_only: bool) -> Result<OwnedHandle, String> {
    let mut raw_current: HANDLE = null_mut();
    let opened = unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
            &mut raw_current,
        )
    };
    if opened == FALSE {
        return Err(win_err("OpenProcessToken"));
    }
    let current = OwnedHandle(raw_current);

    // Avoid LUA_TOKEN: it creates a filtered LSA logon session that fails CSRSS
    // registration (0xC0000142) when spawned via CreateProcessAsUserW.
    // Restricting by the user's own SID keeps private ACL checks (e.g. user temp
    // dirs without an Everyone ACE) consistent with the unrestricted user check.
    let mut user_len: u32 = 0;
    unsafe {
        GetTokenInformation(current.0, TokenUser, null_mut(), 0, &mut user_len);
    }
    if (user_len as usize) < size_of::<TOKEN_USER>() {
        return Err(win_err("GetTokenInformation(TokenUser size)"));
    }
    let mut user_buf = vec![0usize; (user_len as usize).div_ceil(size_of::<usize>())];
    let buf_bytes = (user_buf.len() * size_of::<usize>()) as u32;
    if unsafe {
        GetTokenInformation(current.0, TokenUser, user_buf.as_mut_ptr().cast(), buf_bytes, &mut user_len)
    } == FALSE
    {
        return Err(win_err("GetTokenInformation(TokenUser)"));
    }
    let user_sid = unsafe { (*(user_buf.as_ptr() as *const TOKEN_USER)).User.Sid };
    let mut restrict_sids = [SID_AND_ATTRIBUTES { Sid: user_sid, Attributes: 0 }];

    let mut raw_restricted: HANDLE = null_mut();
    let created = unsafe {
        CreateRestrictedToken(
            current.0,
            DISABLE_MAX_PRIVILEGE,
            0,
            null(),
            0,
            null(),
            1,
            restrict_sids.as_mut_ptr(),
            &mut raw_restricted,
        )
    };
    if created == FALSE {
        return Err(win_err("CreateRestrictedToken"));
    }
    let restricted = OwnedHandle(raw_restricted);

    if read_only {
        // Low Integrity Level (S-1-16-4096) blocks writes to standard Medium-IL
        // user directories without modifying any NTFS ACLs.
        let low_il = to_wide_null("S-1-16-4096");
        let mut raw_sid: PSID = null_mut();
        let converted = unsafe { ConvertStringSidToSidW(low_il.as_ptr(), &mut raw_sid) };
        if converted == FALSE {
            return Err(win_err("ConvertStringSidToSidW(LowIL)"));
        }
        let sid = LocalSid(raw_sid);

        let mut label: TOKEN_MANDATORY_LABEL = unsafe { zeroed() };
        label.Label.Attributes = SE_GROUP_INTEGRITY as u32;
        label.Label.Sid = sid.0;
        // Win32 requires the buffer length to cover both TOKEN_MANDATORY_LABEL and the SID body.
        let info_len = size_of::<TOKEN_MANDATORY_LABEL>() as u32 + unsafe { GetLengthSid(sid.0) };
        let set_ok = unsafe {
            SetTokenInformation(
                restricted.0,
                TokenIntegrityLevel,
                (&label as *const TOKEN_MANDATORY_LABEL).cast(),
                info_len,
            )
        };
        if set_ok == FALSE {
            return Err(win_err("SetTokenInformation(TokenIntegrityLevel)"));
        }
    }

    Ok(restricted)
}

#[cfg(windows)]
pub struct ProbeOutcome {
    pub available: bool,
    pub isolation_level: &'static str,
    pub detail: Option<String>,
}

#[cfg(windows)]
fn probe_cmd_path() -> String {
    if let Some(root) = std::env::var_os("SystemRoot") {
        let candidate = std::path::PathBuf::from(root)
            .join("System32")
            .join("cmd.exe");
        if candidate.exists() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    "cmd.exe".to_string()
}

#[cfg(windows)]
pub fn probe() -> ProbeOutcome {
    let policy = SandboxPolicy {
        read_only: true,
        max_processes: 16,
    };
    let args = ["/d", "/c", "exit", "0"]
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>();
    match run_sandboxed(&policy, &probe_cmd_path(), &args) {
        Ok(0) => ProbeOutcome {
            available: true,
            isolation_level: "basic",
            detail: None,
        },
        Ok(code) => ProbeOutcome {
            available: false,
            isolation_level: "basic",
            detail: Some(format!("probe command exited with code {code}")),
        },
        Err(detail) => ProbeOutcome {
            available: false,
            isolation_level: "basic",
            detail: Some(detail),
        },
    }
}

#[cfg(windows)]
pub fn run_sandboxed(
    policy: &SandboxPolicy,
    program: &str,
    args: &[String],
) -> Result<u32, String> {
    let job = create_sandbox_job(policy.max_processes)?;
    let token = create_restricted_token(policy.read_only)?;
    let mut cmd_line = to_wide_null(&build_windows_command_line(program, args));

    let mut startup: STARTUPINFOW = unsafe { zeroed() };
    startup.cb = size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
    startup.hStdOutput = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    startup.hStdError = unsafe { GetStdHandle(STD_ERROR_HANDLE) };

    let mut proc_info: PROCESS_INFORMATION = unsafe { zeroed() };
    let spawned = unsafe {
        CreateProcessAsUserW(
            token.0,
            null(),
            cmd_line.as_mut_ptr(),
            null(),
            null(),
            TRUE,
            CREATE_SUSPENDED | CREATE_NO_WINDOW,
            null(),
            null(),
            &startup,
            &mut proc_info,
        )
    };
    if spawned == FALSE {
        return Err(win_err("CreateProcessAsUserW"));
    }
    let child_proc = OwnedHandle(proc_info.hProcess);
    let child_thread = OwnedHandle(proc_info.hThread);

    // Assign before resuming so the child cannot spawn escaped descendants.
    let assigned = unsafe { AssignProcessToJobObject(job.0, child_proc.0) };
    if assigned == FALSE {
        let err = win_err("AssignProcessToJobObject");
        unsafe {
            TerminateProcess(child_proc.0, 1);
        }
        return Err(err);
    }

    if unsafe { ResumeThread(child_thread.0) } == u32::MAX {
        let err = win_err("ResumeThread");
        unsafe {
            TerminateProcess(child_proc.0, 1);
        }
        return Err(err);
    }

    unsafe {
        WaitForSingleObject(child_proc.0, INFINITE);
    }
    let mut exit_code: u32 = 1;
    let got_code = unsafe { GetExitCodeProcess(child_proc.0, &mut exit_code) };
    if got_code == FALSE {
        return Err(win_err("GetExitCodeProcess"));
    }
    Ok(exit_code)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("taco-win-sandbox-{tag}-{stamp}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn probe_reports_basic_isolation() {
        let result = probe();
        assert!(result.available, "probe failed: {:?}", result.detail);
        assert_eq!(result.isolation_level, "basic");
    }

    #[test]
    fn read_only_low_il_blocks_writes_to_temp_dir() {
        let dir = temp_dir("ro");
        let target = dir.join("blocked.txt");
        let ok_code = run_sandboxed(
            &SandboxPolicy {
                read_only: true,
                max_processes: 32,
            },
            "cmd.exe",
            &["/C".to_string(), "echo ok".to_string()],
        )
        .unwrap();
        assert_eq!(ok_code, 0);

        let cmd = format!("echo bad > \"{}\"", target.display());
        let write_code = run_sandboxed(
            &SandboxPolicy {
                read_only: true,
                max_processes: 32,
            },
            "cmd.exe",
            &["/C".to_string(), cmd],
        )
        .unwrap();
        assert_ne!(write_code, 0);
        assert!(!target.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restricted_non_readonly_allows_temp_dir_writes() {
        let dir = temp_dir("rw");
        let target = dir.join("allowed.txt");
        let cmd = format!("echo ok > \"{}\"", target.display());
        let write_code = run_sandboxed(
            &SandboxPolicy {
                read_only: false,
                max_processes: 32,
            },
            "cmd.exe",
            &["/C".to_string(), cmd],
        )
        .unwrap();
        assert_eq!(write_code, 0);
        assert!(target.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
