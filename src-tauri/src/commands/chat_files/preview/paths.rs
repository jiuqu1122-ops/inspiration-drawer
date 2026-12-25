use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

pub(super) const INVALID_PATH: &str = "预览仅支持当前会话中已生成的文件或所绑定项目内的普通文件";
const MAX_DEPTH: usize = 48;

fn safe_part(part: &str) -> bool {
    if part.is_empty()
        || part.encode_utf16().count() > 255
        || part.ends_with(['.', ' '])
        || part
            .chars()
            .any(|c| c.is_control() || "\\/:*?\"<>|".contains(c))
    {
        return false;
    }
    let base = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) {
        return false;
    }
    !["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix).is_some_and(|suffix| {
            suffix.chars().count() == 1
                && suffix
                    .chars()
                    .all(|c| c.is_ascii_digit() || "¹²³".contains(c))
        })
    })
}

pub(crate) fn relative(input: &str) -> Result<PathBuf, String> {
    if input.is_empty() || input.len() > 1_024 {
        return Err(INVALID_PATH.into());
    }
    let mut result = PathBuf::new();
    for (index, part) in input.split(['\\', '/']).enumerate() {
        if index >= MAX_DEPTH || !safe_part(part) {
            return Err(INVALID_PATH.into());
        }
        result.push(part);
    }
    Ok(result)
}

/// Accept a local drive path and Rust's exact verbatim-drive spelling. Expose
/// ordinary DOS spelling to the viewer and reject UNC, device paths and ADS.
#[cfg(windows)]
pub(crate) fn absolute(path: &Path) -> Result<PathBuf, String> {
    let input = path
        .to_str()
        .filter(|text| text.len() <= 3_072)
        .ok_or(INVALID_PATH)?;
    let input = input.strip_prefix(r"\\?\").unwrap_or(input);
    let prefix = input.as_bytes();
    if prefix.len() < 3
        || !prefix[0].is_ascii_alphabetic()
        || prefix[1] != b':'
        || !matches!(prefix[2], b'\\' | b'/')
    {
        return Err(INVALID_PATH.into());
    }
    let mut absolute = PathBuf::from(format!("{}:\\", char::from(prefix[0].to_ascii_uppercase())));
    let tail = input[3..].trim_end_matches(['\\', '/']);
    if !tail.is_empty() {
        for (index, part) in tail.split(['\\', '/']).enumerate() {
            if index >= MAX_DEPTH || !safe_part(part) {
                return Err(INVALID_PATH.into());
            }
            absolute.push(part);
        }
    }
    Ok(absolute)
}

#[cfg(not(windows))]
pub(super) fn absolute(_: &Path) -> Result<PathBuf, String> {
    Err("当前平台不支持此文档预览".into())
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::fs::OpenOptions;
    use std::mem::MaybeUninit;
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use winapi::um::fileapi::{
        GetDriveTypeW, GetFileInformationByHandle, GetFileType, GetFinalPathNameByHandleW,
        BY_HANDLE_FILE_INFORMATION,
    };
    use winapi::um::winbase::{
        DRIVE_FIXED, DRIVE_RAMDISK, DRIVE_REMOVABLE, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_TYPE_DISK,
    };
    use winapi::um::winnt::{FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE};

    fn open(path: &Path, directory: bool, publish_here: bool) -> std::io::Result<File> {
        // Always deny renames. A publisher needs write sharing on the immediate
        // parent for an atomic rename of a child. Opening the reparse point
        // itself ensures even a link installed immediately before this open fails.
        OpenOptions::new()
            .read(true)
            .share_mode(if publish_here { FILE_SHARE_READ | FILE_SHARE_WRITE } else { FILE_SHARE_READ })
            .custom_flags(
                FILE_FLAG_OPEN_REPARSE_POINT
                    | if directory {
                        FILE_FLAG_BACKUP_SEMANTICS
                    } else {
                        0
                    },
            )
            .open(path)
    }

    fn check(file: &File, directory: bool) -> Result<(), String> {
        let mut information = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        let handle = file.as_raw_handle().cast();
        if unsafe { GetFileType(handle) } != FILE_TYPE_DISK
            || unsafe { GetFileInformationByHandle(handle, information.as_mut_ptr()) } == 0
        {
            return Err(INVALID_PATH.into());
        }
        let info = unsafe { information.assume_init() };
        if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
            || file.metadata().map_err(|_| INVALID_PATH)?.is_dir() != directory
            || (!directory && info.nNumberOfLinks != 1)
        {
            return Err(INVALID_PATH.into());
        }
        Ok(())
    }

    fn check_drive(path: &Path, file: &File) -> Result<(), String> {
        let drive = path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        if !matches!(
            unsafe { GetDriveTypeW(drive.as_ptr()) },
            DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_RAMDISK
        ) {
            return Err(INVALID_PATH.into());
        }
        let mut actual = [0u16; 64];
        let count = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle().cast(),
                actual.as_mut_ptr(),
                actual.len() as u32,
                0,
            )
        } as usize;
        let expected = format!(r"\\?\{}", path.display());
        if count == 0
            || count >= actual.len()
            || !String::from_utf16_lossy(&actual[..count]).eq_ignore_ascii_case(&expected)
        {
            return Err(INVALID_PATH.into());
        }
        Ok(())
    }

    pub(super) fn open_directories(path: &Path, create: bool, publish_in: Option<&Path>) -> Result<Vec<File>, String> {
        let absolute = absolute(path)?;
        let mut handles = Vec::new();
        for directory in absolute.ancestors().collect::<Vec<_>>().into_iter().rev() {
            let file = match open(directory, true, publish_in == Some(directory)) {
                Ok(file) => file,
                Err(error)
                    if create
                        && !handles.is_empty()
                        && error.kind() == std::io::ErrorKind::NotFound =>
                {
                    match fs::create_dir(directory) {
                        Ok(()) => (),
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
                        Err(_) => return Err(INVALID_PATH.into()),
                    }
                    open(directory, true, publish_in == Some(directory)).map_err(|_| INVALID_PATH)?
                }
                Err(_) => return Err(INVALID_PATH.into()),
            };
            check(&file, true)?;
            if handles.is_empty() {
                check_drive(directory, &file)?;
            }
            handles.push(file);
        }
        Ok(handles)
    }

    pub(super) fn open_regular(path: &Path) -> Result<File, String> {
        let _parents = open_directories(path.parent().ok_or(INVALID_PATH)?, false, None)?;
        let file = open(path, false, false).map_err(|_| INVALID_PATH)?;
        check(&file, false)?;
        Ok(file)
    }

    // Explorer selection only needs the item's identity. Keep the name pinned
    // without reading the file or excluding a writer that already has it open.
    pub(super) fn pin_for_reveal(path: &Path) -> Result<File, String> {
        let file = OpenOptions::new()
            .access_mode(0)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
            .map_err(|_| INVALID_PATH)?;
        check(&file, file.metadata().map_err(|_| INVALID_PATH)?.is_dir())?;
        Ok(file)
    }

    pub(super) fn snapshot(
        path: &Path,
        limit: u64,
        allow: Option<&dyn Fn(&Path) -> bool>,
        publish_in: Option<&Path>,
    ) -> Result<Vec<u8>, String> {
        let path = absolute(path)?;
        let _directories = open_directories(path.parent().ok_or(INVALID_PATH)?, false, publish_in)?;
        let file = open(&path, false, false).map_err(|_| INVALID_PATH)?;
        check(&file, false)?;
        if let Some(allow) = allow {
            // All ancestors and the ordinary file are pinned against rename here.
            // Check the long path too, e.g. a DOS 8.3 alias inside a bound project.
            let resolved = absolute(&fs::canonicalize(&path).map_err(|_| INVALID_PATH)?)?;
            if !allow(&resolved) {
                return Err(INVALID_PATH.into());
            }
        }
        read_bounded(file, limit)
    }
}

#[cfg(windows)]
pub(crate) fn lock_revision_parent(path: &Path, create: bool) -> Result<Vec<File>, String> {
    let dir = absolute(path)?;
    windows::open_directories(&dir, create, Some(&dir))
}

#[cfg(windows)]
pub(crate) fn revision_snapshot(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let path = absolute(path)?;
    let parent = path.parent().and_then(Path::parent).ok_or(INVALID_PATH)?;
    windows::snapshot(&path, limit, None, Some(parent))
}

pub(crate) fn open_result_file(path: &Path) -> Result<File, String> {
    #[cfg(windows)]
    return windows::open_regular(&absolute(path)?);
    #[cfg(not(windows))]
    return File::open(path).map_err(|e| e.to_string());
}

pub(super) fn pin_for_reveal(path: &Path) -> Result<Vec<File>, String> {
    #[cfg(windows)]
    {
        let path = absolute(path)?;
        let mut held = windows::open_directories(path.parent().ok_or(INVALID_PATH)?, false, None)?;
        held.push(windows::pin_for_reveal(&path)?);
        Ok(held)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err(INVALID_PATH.into())
    }
}

pub(crate) fn lock_directories(path: &Path, create: bool) -> Result<Vec<File>, String> {
    #[cfg(windows)]
    return windows::open_directories(path, create, None);
    #[cfg(not(windows))]
    {
        let _ = (path, create);
        Err(INVALID_PATH.into())
    }
}

pub(crate) fn snapshot(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    return windows::snapshot(path, limit, None, None);
    #[cfg(not(windows))]
    {
        let _ = (path, limit);
        Err(INVALID_PATH.into())
    }
}

#[cfg(windows)]
pub(super) fn snapshot_where(
    path: &Path,
    limit: u64,
    allow: &dyn Fn(&Path) -> bool,
) -> Result<Vec<u8>, String> {
    windows::snapshot(path, limit, Some(allow), None)
}

#[cfg(windows)]
fn read_bounded(file: File, limit: u64) -> Result<Vec<u8>, String> {
    let size = file.metadata().map_err(|_| INVALID_PATH)?.len();
    if size > limit {
        return Err("文件超过文档预览大小限制".into());
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| INVALID_PATH)?;
    if bytes.len() as u64 != size {
        return Err("文件在读取时发生变化，请重试".into());
    }
    Ok(bytes)
}
