//! Historical custom-kernel workpieces stay readable; new drafts use official MCP.

pub(super) const OFFICIAL_DRAFT_REQUIRED: &str = "RHINO_OFFICIAL_DRAFT_REQUIRED: 新 Rhino 草稿应通过官方 MCP 创建独立工作件；不会加载灵感抽屉插件或使用当前活动文档。";
pub(super) const LEGACY_READ_ONLY: &str = "RHINO_LEGACY_DRAFT_READ_ONLY: 这份旧草稿保留在原内核和工作目录，只支持检查、预览和导出。请新建官方 MCP 草稿继续建模；不会自动换内核或重放旧操作。";

pub(super) fn authorize(
    tool: &str,
    bound_major: Option<u8>,
    requested_major: Option<u8>,
) -> Result<u8, String> {
    let major = bound_major.ok_or(OFFICIAL_DRAFT_REQUIRED)?;
    if !matches!(major, 8 | 9) {
        return Err("RHINO_LEGACY_BINDING_INVALID: 旧 Rhino 工作件版本无效，原文件已保留。".into());
    }
    if requested_major.is_some_and(|requested| requested != major) {
        return Err("RHINO_LEGACY_BINDING_PINNED: 旧 Rhino 工作件不能切换版本或宿主；请从原工作件导出后新建官方 MCP 草稿。".into());
    }
    if !matches!(
        tool,
        "context" | "inspect" | "preview" | "export" | "revision"
    ) {
        return Err(LEGACY_READ_ONLY.into());
    }
    Ok(major)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unbound_requests_never_choose_an_existing_window_or_a_fallback_kernel() {
        for tool in ["context", "build", "inspect", "export", "revision"] {
            for requested in [None, Some(8), Some(9)] {
                assert_eq!(
                    authorize(tool, None, requested).unwrap_err(),
                    OFFICIAL_DRAFT_REQUIRED
                );
            }
        }
    }

    #[test]
    fn original_kernel_is_readable_but_never_writable_or_replaced() {
        for major in [8, 9] {
            for tool in ["context", "inspect", "preview", "export", "revision"] {
                assert_eq!(authorize(tool, Some(major), None).unwrap(), major);
                assert_eq!(authorize(tool, Some(major), Some(major)).unwrap(), major);
                assert!(
                    authorize(tool, Some(major), Some(if major == 8 { 9 } else { 8 })).is_err()
                );
            }
            for tool in ["build", "remove", "run_python", "open_doc", ""] {
                assert_eq!(
                    authorize(tool, Some(major), None).unwrap_err(),
                    LEGACY_READ_ONLY
                );
            }
        }
        assert!(authorize("context", Some(10), None).is_err());
    }
}
