//! Native-owned scratch roots; never change the redirected TEMP or a project ACL.
use crate::commands::chat_files::preview::paths;
use sha2::{Digest, Sha256};
use std::{fs::{self, File}, path::{Path, PathBuf}};

pub(super) struct PrivateScratch {
    path: PathBuf,
    scope: String,
    _guards: Vec<File>,
}

fn within(path: &Path, root: &Path) -> bool {
    let path = path.to_string_lossy().trim_end_matches(['\\','/']).replace('/',"\\").to_lowercase();
    let root = root.to_string_lossy().trim_end_matches(['\\','/']).replace('/',"\\").to_lowercase();
    path == root || path.starts_with(&(root + "\\"))
}

fn preparation_error(reason: String) -> String {
    if reason.starts_with("SANDBOX_INVALID_TEMP_ROOT:") || reason.starts_with("SANDBOX_PREPARATION_FAILED:") {
        reason
    } else {
        format!("SANDBOX_PREPARATION_FAILED: 原生沙箱临时目录准备失败，命令未运行：{reason}")
    }
}

impl PrivateScratch {
    pub(super) fn create(app_local: &Path, scope: &str, workspace: Option<&Path>) -> Result<Self,String> {
        Self::create_inner(app_local,scope,workspace).map_err(preparation_error)
    }
    fn create_inner(app_local: &Path, scope: &str, workspace: Option<&Path>) -> Result<Self,String> {
        if scope.is_empty() || scope.len() > 256 || scope.chars().any(char::is_control) {
            return Err("原生临时目录缺少可信作用域，操作未执行".into());
        }
        let app_local = paths::absolute(app_local)?;
        let workspace = workspace.map(|root| fs::canonicalize(root).map_err(|_| "无法确认工作区，操作未执行".to_owned())
            .and_then(|root| paths::absolute(&root))).transpose()?;
        if workspace.as_ref().is_some_and(|root| within(&app_local,root)) {
            return Err("SANDBOX_INVALID_TEMP_ROOT: 应用临时目录位于工作区内，请选择更具体的项目目录；命令未运行".into());
        }
        let key = hex::encode(Sha256::digest(format!("drawer-private-scratch-v2:{scope}").as_bytes()));
        let base = paths::absolute(&app_local.join("harness-scratch-v2").join(key))?;
        let mut guards = paths::lock_directories(&base,true)?;
        let path = paths::absolute(&base.join(format!("p-{:032x}",rand::random::<u128>())))?;
        create_private_directory(&path).map_err(|error| format!("无法创建原生私有临时目录，操作未执行：{error}"))?;
        guards.extend(paths::lock_directories(&path,false)?);
        let scratch = Self { path, scope:scope.to_owned(), _guards:guards };
        if let Some(root) = workspace { scratch.validate_workspace(&root)?; }
        Ok(scratch)
    }
    pub(super) fn path(&self) -> &Path { &self.path }
    pub(super) fn scope(&self) -> &str { &self.scope }
    pub(super) fn validate_workspace(&self, workspace: &Path) -> Result<(),String> {
        self.validate_workspace_inner(workspace).map_err(preparation_error)
    }
    fn validate_workspace_inner(&self, workspace: &Path) -> Result<(),String> {
        let workspace = paths::absolute(&fs::canonicalize(workspace).map_err(|_| "无法确认工作区，操作未执行")?)?;
        let actual = paths::absolute(&fs::canonicalize(&self.path).map_err(|_| "原生临时目录不可用，操作未执行")?)?;
        if within(&actual,&workspace) {
            return Err("SANDBOX_INVALID_TEMP_ROOT: 私有临时目录必须位于工作区外，命令未运行".into());
        }
        Ok(())
    }
}

#[cfg(windows)]
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    use std::{ffi::c_void, mem::{size_of,zeroed}, os::windows::ffi::OsStrExt, ptr};
    #[repr(C)] struct SecurityAttributes { length:u32, descriptor:*mut c_void, inherit:i32 }
    #[repr(C)] struct SidAndAttributes { sid:*mut c_void, attributes:u32 }
    #[repr(C)] struct TokenUser { user:SidAndAttributes }
    #[link(name="advapi32")]
    extern "system" {
        fn OpenProcessToken(process:*mut c_void, access:u32, token:*mut *mut c_void)->i32;
        fn GetTokenInformation(token:*mut c_void, class:u32, info:*mut c_void, length:u32, needed:*mut u32)->i32;
        fn ConvertSidToStringSidW(sid:*mut c_void, text:*mut *mut u16)->i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(text:*const u16, revision:u32, descriptor:*mut *mut c_void, length:*mut u32)->i32;
    }
    #[link(name="kernel32")]
    extern "system" {
        fn GetCurrentProcess()->*mut c_void;
        fn CloseHandle(handle:*mut c_void)->i32;
        fn LocalFree(memory:*mut c_void)->*mut c_void;
        fn CreateDirectoryW(path:*const u16, attributes:*const SecurityAttributes)->i32;
    }
    struct Token(*mut c_void);
    impl Drop for Token { fn drop(&mut self) { unsafe { CloseHandle(self.0); } } }
    struct Local(*mut c_void);
    impl Drop for Local { fn drop(&mut self) { unsafe { LocalFree(self.0); } } }
    unsafe {
        let mut raw=ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(),0x0008,&mut raw)==0 {return Err(std::io::Error::last_os_error());}
        let token=Token(raw);let mut needed=0;
        GetTokenInformation(token.0,1,ptr::null_mut(),0,&mut needed);
        if needed < size_of::<TokenUser>() as u32 || needed > 65536 {return Err(std::io::Error::other("invalid current-user token"));}
        let mut buffer=vec![0usize;(needed as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(token.0,1,buffer.as_mut_ptr().cast(),needed,&mut needed)==0 {return Err(std::io::Error::last_os_error());}
        let user=&*buffer.as_ptr().cast::<TokenUser>();let mut sid_text=ptr::null_mut();
        if ConvertSidToStringSidW(user.user.sid,&mut sid_text)==0 {return Err(std::io::Error::last_os_error());}
        let sid_memory=Local(sid_text.cast());let mut count=0;
        while count<256 && *sid_text.add(count)!=0 {count+=1;}
        if count==256 {return Err(std::io::Error::other("invalid current-user SID"));}
        let sid=String::from_utf16(std::slice::from_raw_parts(sid_text,count)).map_err(std::io::Error::other)?;
        if !sid.starts_with("S-1-") || !sid.bytes().all(|byte|byte.is_ascii_digit()||byte==b'-'||byte==b'S') {return Err(std::io::Error::other("invalid current-user SID"));}
        drop(sid_memory);
        // The leaf is brand new: protect its DACL from a Modify-only parent.
        // This grants the actual user SID, not only the filtered Administrators group.
        let sddl=format!("O:{sid}D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
        let wide:Vec<u16>=sddl.encode_utf16().chain([0]).collect();let mut descriptor=ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(wide.as_ptr(),1,&mut descriptor,ptr::null_mut())==0 {return Err(std::io::Error::last_os_error());}
        let descriptor=Local(descriptor);
        let mut attributes:SecurityAttributes=zeroed();attributes.length=size_of::<SecurityAttributes>() as u32;attributes.descriptor=descriptor.0;
        let extended=PathBuf::from(format!(r"\\?\{}",path.display()));
        let path:Vec<u16>=extended.as_os_str().encode_wide().chain([0]).collect();
        if CreateDirectoryW(path.as_ptr(),&attributes)==0 {return Err(std::io::Error::last_os_error());}
    }
    Ok(())
}

#[cfg(not(windows))]
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    fs::create_dir(path)
}

#[cfg(all(test,windows))]
mod tests {
    use super::*;
    #[test]
    fn private_scratch_is_outside_workspace_unique_and_does_not_reuse_redirected_temp() {
        let root=tempfile::tempdir().unwrap();let app=root.path().join("app-local");let workspace=root.path().join("workspace");fs::create_dir(&workspace).unwrap();
        let one=PrivateScratch::create(&app,"account-a",Some(&workspace)).unwrap();
        let two=PrivateScratch::create(&app,"account-b",Some(&workspace)).unwrap();
        assert_ne!(one.path(),two.path());assert_ne!(one.path().parent(),two.path().parent());
        assert!(one.validate_workspace(&workspace).is_ok());
        assert!(one.validate_workspace(root.path()).unwrap_err().starts_with("SANDBOX_INVALID_TEMP_ROOT:"));
        assert!(PrivateScratch::create(&workspace.join("nested-app"),"account-a",Some(&workspace)).err().unwrap().starts_with("SANDBOX_INVALID_TEMP_ROOT:"));
        assert!(!workspace.join("nested-app").exists());
        fs::write(one.path().join("native-owner.txt"),"ready").unwrap();
    }

    #[test]
    fn private_scratch_rejects_a_redirected_managed_parent() {
        use std::os::windows::fs::symlink_dir;
        let root=tempfile::tempdir().unwrap();let app=root.path().join("app");let outside=root.path().join("outside");fs::create_dir(&app).unwrap();fs::create_dir(&outside).unwrap();
        let redirect=app.join("harness-scratch-v2");
        if let Err(error)=symlink_dir(&outside,&redirect) {
            assert_eq!(error.raw_os_error(),Some(1314),"{error}");
            let status=std::process::Command::new("powershell.exe")
                .args(["-NoProfile","-NonInteractive","-Command",
                    "New-Item -Type Junction -Path $env:DRAWER_TEST_JUNCTION -Target $env:DRAWER_TEST_OUTSIDE | Out-Null"])
                .env("DRAWER_TEST_JUNCTION",&redirect).env("DRAWER_TEST_OUTSIDE",&outside)
                .status().unwrap();
            assert!(status.success());
        }
        assert!(PrivateScratch::create(&app,"account-a",None).err().unwrap().starts_with("SANDBOX_PREPARATION_FAILED:"));
        assert!(fs::read_dir(&outside).unwrap().next().is_none());
        fs::remove_dir(redirect).unwrap();
    }

    #[test]
    fn private_scratch_native_sdk_fixture_roots() {
        let Some(base)=std::env::var_os("DRAWER_SCRATCH_FIXTURE_BASE").map(PathBuf::from) else {return;};
        assert!(base.is_absolute()&&!base.exists(),"fixture base must be fresh");
        fs::create_dir_all(&base).unwrap();
        let one=PrivateScratch::create(&base.join("app-local"),"fixture-account-a",None).unwrap();
        let two=PrivateScratch::create(&base.join("app-local"),"fixture-account-b",None).unwrap();
        fs::write(base.join("scratch-test-roots.json"),serde_json::to_vec_pretty(&serde_json::json!({"version":1,"roots":[one.path(),two.path()]})).unwrap()).unwrap();
    }
}
