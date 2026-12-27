use std::fs::File;
use std::path::Path;

// NSIS holds this file with no sharing until all resources are installed.
// Windows drops the handle even if setup crashes. A leftover file is harmless.
pub fn installation_in_progress(exe: &Path) -> bool {
    const ERROR_SHARING_VIOLATION: i32 = 32;
    let Some(dir) = exe.parent() else {
        return false;
    };
    File::open(dir.join(".inspiration-drawer-install.lock"))
        .is_err_and(|err| err.raw_os_error() == Some(ERROR_SHARING_VIOLATION))
}
