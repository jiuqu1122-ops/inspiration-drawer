use super::chat_presentation::{ChatPresentation, PresentationImage};
use super::chat_presentation_assets::resolve_presentation_images;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const MAX_SOURCE_BYTES: usize = 2_000_000;
const MAX_OUTPUT_BYTES: u64 = 25_000_000;
const MAX_SHEETS: usize = 20;
const MAX_ROWS: usize = 20_000;
const MAX_COLUMNS: usize = 100;
const MAX_CELL_CHARS: usize = 32_000;

mod document;
pub use document::ChatDocumentImage;
pub mod preview;
mod native_delivery;

fn open_owned_chat(
    app: &tauri::AppHandle,
    conversation_id: &str,
    account: &str,
) -> Result<rusqlite::Connection, String> {
    let conn = rusqlite::Connection::open_with_flags(
        crate::db::connection::database_path(app),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ).map_err(|_| "无法读取当前会话。")?;
    if !crate::repositories::chat_repository::owns_chat(&conn, conversation_id)?
        || !crate::commands::license::cached_cloud_account_key_matches(account)
    {
        return Err("当前账号无法使用这条对话，请重新打开会话列表。".into());
    }
    Ok(conn)
}

/// Recognize only a current-account artifact with a completed Native delivery
/// receipt; callers must not treat the whole private Office tree as readable.
pub(crate) fn is_native_delivered_file(
    app: &tauri::AppHandle,
    conversation_id: &str,
    account: &str,
    path: &Path,
) -> Result<bool, String> {
    if !crate::commands::license::cached_cloud_account_key_matches(account) {
        return Err("钱包账户已切换，文件验收已停止".into());
    }
    let roots = crate::result_storage::chat_roots(app)?;
    let office = crate::get_user_data_dir(app).join("harness/local-features/office");
    let owned = native_delivery::authorized(app,path,account,conversation_id,&roots,&office)?.is_some();
    if !crate::commands::license::cached_cloud_account_key_matches(account) {
        return Err("钱包账户已切换，文件验收已停止".into());
    }
    Ok(owned)
}

mod xlsx_formula;
#[cfg(test)]
mod xlsx_tests;

// Scalars retain their JSON wire representation. The only object we deserialize
// as an active cell is this exact tagged variant (in particular, no cached value).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(try_from = "Value", tag = "type", rename_all = "lowercase")]
pub enum ChatSpreadsheetCell {
    Formula {
        formula: String,
    },
    #[serde(untagged)]
    Text(String),
    #[serde(untagged)]
    Number(serde_json::Number),
    #[serde(untagged)]
    Boolean(bool),
    #[serde(untagged)]
    Blank,
}

// Serde's derived tagged-struct deserializer also accepts positional JSON arrays.
// Gate on the JSON shape itself: ["formula", "=..."] is NOT a formula cell.
impl TryFrom<Value> for ChatSpreadsheetCell {
    type Error = &'static str;

    fn try_from(value: Value) -> Result<Self, Self::Error> {
        match value {
            Value::Null => Ok(Self::Blank),
            Value::String(text) => Ok(Self::Text(text)),
            Value::Number(n) => Ok(Self::Number(n)),
            Value::Bool(b) => Ok(Self::Boolean(b)),
            Value::Object(mut fields)
                if fields.len() == 2
                    && fields.get("type").and_then(Value::as_str) == Some("formula") =>
            {
                match fields.remove("formula") {
                    Some(Value::String(formula)) => Ok(Self::Formula { formula }),
                    _ => Err("Excel 公式对象需要字符串 formula"),
                }
            }
            _ => Err("Excel 单元格必须是标量或仅含 type=\"formula\" 和字符串 formula 的对象"),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSpreadsheetSheet {
    pub name: String,
    pub rows: Vec<Vec<ChatSpreadsheetCell>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatCreateFileRequest {
    pub conversation_id: String,
    pub file_name: String,
    pub format: String,
    pub content: Option<String>,
    #[serde(default)]
    pub document_images: Option<Vec<ChatDocumentImage>>,
    pub sheets: Option<Vec<ChatSpreadsheetSheet>>,
    #[serde(default)]
    pub presentation: Option<ChatPresentation>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatGeneratedFile {
    id: String,
    name: String,
    path: String,
    format: String,
    mime_type: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    slide_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    embedded_image_count: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatGeneratedFileResult {
    files: Vec<ChatGeneratedFile>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GeneratedFormat {
    Text,
    Markdown,
    Html,
    Svg,
    Csv,
    Json,
    Docx,
    Xlsx,
    Pdf,
    Pptx,
}

impl GeneratedFormat {
    fn parse(value: &str) -> Result<Self, String> {
        match value
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .as_str()
        {
            "txt" | "text" => Ok(Self::Text),
            "md" | "markdown" => Ok(Self::Markdown),
            "html" | "htm" | "html5" => Ok(Self::Html),
            "svg" => Ok(Self::Svg),
            "csv" => Ok(Self::Csv),
            "json" => Ok(Self::Json),
            "docx" | "word" => Ok(Self::Docx),
            "xlsx" | "excel" => Ok(Self::Xlsx),
            "pdf" => Ok(Self::Pdf),
            "pptx" | "powerpoint" => Ok(Self::Pptx),
            _ => Err(
                "暂不支持该文件格式，可使用 TXT、Markdown、CSV、JSON、DOCX、XLSX、HTML、SVG、PDF 或 PPTX"
                    .to_string(),
            ),
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Text => "txt",
            Self::Markdown => "md",
            Self::Html => "html",
            Self::Svg => "svg",
            Self::Csv => "csv",
            Self::Json => "json",
            Self::Docx => "docx",
            Self::Xlsx => "xlsx",
            Self::Pdf => "pdf",
            Self::Pptx => "pptx",
        }
    }

    fn mime_type(self) -> &'static str {
        match self {
            Self::Text => "text/plain",
            Self::Markdown => "text/markdown",
            Self::Html => "text/html; charset=utf-8",
            Self::Svg => "image/svg+xml",
            Self::Csv => "text/csv",
            Self::Json => "application/json",
            Self::Docx => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            Self::Xlsx => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            Self::Pdf => "application/pdf",
            Self::Pptx => {
                "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            }
        }
    }
}

fn sanitize_component(value: &str, fallback: &str, max_chars: usize) -> String {
    let basename = Path::new(value)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(value);
    let mut sanitized = basename
        .chars()
        .filter(|character| !character.is_control())
        .map(|character| {
            if matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            ) {
                '_'
            } else {
                character
            }
        })
        .take(max_chars)
        .collect::<String>();
    sanitized = sanitized.trim().trim_matches('.').trim().to_string();
    if sanitized.is_empty() {
        fallback.to_string()
    } else {
        sanitized
    }
}

pub(super) fn conversation_directory(session: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    // The usual generated IDs keep their original readable path. Other identifiers
    // need an injective namespace on case-insensitive and sanitizing filesystems.
    if session.len() <= 80 && !session.is_empty()
        && session.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b,b'-'|b'_'))
        && !matches!(session,"office"|"forma"|"session-files")
        && preview::paths::relative(session).is_ok() {
        return PathBuf::from(session);
    }
    PathBuf::from("session-files").join(hex::encode(Sha256::digest(session.as_bytes())))
}

fn normalized_file_name(value: &str, format: GeneratedFormat) -> String {
    let fallback = format!("AI生成文件.{}", format.extension());
    let mut name = sanitize_component(value, &fallback, 96);
    let has_expected_extension = Path::new(&name)
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(format.extension()));
    if !has_expected_extension {
        let stem = Path::new(&name)
            .file_stem()
            .and_then(|value| value.to_str())
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("AI生成文件");
        name = format!("{stem}.{}", format.extension());
    }
    name
}

pub(crate) fn generated_root(app_handle: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::result_storage::chat_root(app_handle)
}

fn xml_escape(value: &str) -> String {
    value
        .chars()
        .filter(|character| matches!(*character, '\t' | '\n' | '\r') || (*character as u32) >= 0x20)
        .flat_map(|character| match character {
            '&' => "&amp;".chars().collect::<Vec<_>>(),
            '<' => "&lt;".chars().collect::<Vec<_>>(),
            '>' => "&gt;".chars().collect::<Vec<_>>(),
            '"' => "&quot;".chars().collect::<Vec<_>>(),
            '\'' => "&apos;".chars().collect::<Vec<_>>(),
            other => vec![other],
        })
        .collect()
}

fn strip_inline_markdown(value: &str) -> String {
    value
        .replace("**", "")
        .replace("__", "")
        .replace('`', "")
        .replace("~~", "")
}

fn zip_options() -> SimpleFileOptions {
    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)
}

fn add_zip_text(zip: &mut ZipWriter<File>, name: &str, content: &str) -> Result<(), String> {
    zip.start_file(name, zip_options())
        .map_err(|error| format!("创建文件内容失败：{error}"))?;
    zip.write_all(content.as_bytes())
        .map_err(|error| format!("写入文件内容失败：{error}"))
}

fn excel_column_name(mut index: usize) -> String {
    let mut name = String::new();
    index += 1;
    while index > 0 {
        let remainder = (index - 1) % 26;
        name.insert(0, (b'A' + remainder as u8) as char);
        index = (index - 1) / 26;
    }
    name
}

fn worksheet_xml(
    sheet: &ChatSpreadsheetSheet,
    name: &str,
    sheet_names: &[String],
) -> Result<String, String> {
    use std::fmt::Write as _;
    use ChatSpreadsheetCell::*;

    let rows = &sheet.rows;
    let column_count = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut widths = vec![10usize; column_count];
    let mut sheet_rows = String::new();
    for (row_index, row) in rows.iter().enumerate() {
        let row_number = row_index + 1;
        let style = if row_index == 0 { " s=\"1\"" } else { "" };
        write!(sheet_rows, "<row r=\"{row_number}\">").unwrap();
        for (column_index, value) in row.iter().enumerate() {
            let address = format!("{}{row_number}", excel_column_name(column_index));
            write!(sheet_rows, "<c r=\"{address}\"{style}").unwrap();
            let width = match value {
                Blank => {
                    sheet_rows.push_str("/>");
                    0
                }
                Boolean(b) => {
                    write!(sheet_rows, " t=\"b\"><v>{}</v></c>", u8::from(*b)).unwrap();
                    5
                }
                Number(n) => {
                    let text = n.to_string();
                    write!(sheet_rows, "><v>{text}</v></c>").unwrap();
                    text.len()
                }
                Text(text) => {
                    let text = text.chars().take(MAX_CELL_CHARS).collect::<String>();
                    write!(
                        sheet_rows,
                        " t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>",
                        xml_escape(&text)
                    )
                    .unwrap();
                    text.chars().take(40).count()
                }
                Formula { formula } => {
                    let expr = xlsx_formula::normalize(formula, sheet_names)
                        .map_err(|reason| format!("Excel {name}!{address} 公式无效：{reason}"))?;
                    // The reader calculates the result (including its type). Never invent <v>.
                    write!(sheet_rows, "><f>{}</f></c>", xml_escape(&expr)).unwrap();
                    14
                }
            };
            widths[column_index] = widths[column_index].max(width.clamp(4, 40) + 2);
        }
        sheet_rows.push_str("</row>");
    }
    let columns = widths
        .iter()
        .enumerate()
        .map(|(index, width)| {
            format!(
                "<col min=\"{}\" max=\"{}\" width=\"{}\" customWidth=\"1\"/>",
                index + 1,
                index + 1,
                width
            )
        })
        .collect::<String>();
    let frozen = if rows.len() > 1 {
        r#"<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>"#
    } else {
        r#"<sheetViews><sheetView workbookViewId="0"/></sheetViews>"#
    };
    let auto_filter = if rows.len() > 1 && column_count > 0 {
        format!(
            "<autoFilter ref=\"A1:{}{}\"/>",
            excel_column_name(column_count - 1),
            rows.len().min(MAX_ROWS)
        )
    } else {
        String::new()
    };
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">{frozen}<cols>{columns}</cols><sheetData>{sheet_rows}</sheetData>{auto_filter}</worksheet>"#
    ))
}

// Use the same comparison for de-duplication and formula reference resolution.
fn same_sheet_name(a: &str, b: &str) -> bool {
    a.chars()
        .flat_map(char::to_lowercase)
        .eq(b.chars().flat_map(char::to_lowercase))
}

fn invalid_sheet_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '[' | ']' | ':' | '*' | '?' | '/' | '\\' | '\u{fffe}' | '\u{ffff}'
        )
}

fn sheet_name_prefix(name: &str, max_utf16: usize) -> &str {
    let mut units = 0;
    for (i, c) in name.char_indices() {
        units += c.len_utf16();
        if units > max_utf16 {
            return &name[..i];
        }
    }
    name
}

fn unique_sheet_names(sheets: &[ChatSpreadsheetSheet]) -> Vec<String> {
    let mut used = Vec::<String>::new();
    sheets
        .iter()
        .take(MAX_SHEETS)
        .enumerate()
        .map(|(index, sheet)| {
            let clean: String = sheet
                .name
                .chars()
                .take(31)
                .map(|c| if invalid_sheet_char(c) { '_' } else { c })
                .collect();
            let base = sheet_name_prefix(&clean, 31)
                .trim_matches(|c: char| c == '\'' || c.is_whitespace());
            let base = if base.is_empty() {
                format!("Sheet{}", index + 1)
            } else {
                base.to_owned()
            };
            let mut candidate = base.clone();
            let mut suffix = 2usize;
            while used.iter().any(|value| same_sheet_name(value, &candidate)) {
                let suffix_text = format!(" ({suffix})");
                let keep = 31 - suffix_text.len(); // ASCII suffix
                candidate = format!("{}{suffix_text}", sheet_name_prefix(&base, keep));
                suffix += 1;
            }
            used.push(candidate.clone());
            candidate
        })
        .collect()
}

fn write_xlsx(path: &Path, sheets: &[ChatSpreadsheetSheet]) -> Result<(), String> {
    if sheets.is_empty() {
        return Err("Excel 文件至少需要一个工作表".to_string());
    }
    if sheets.len() > MAX_SHEETS {
        return Err(format!("Excel 文件最多支持 {MAX_SHEETS} 个工作表"));
    }
    let total_rows = sheets.iter().map(|sheet| sheet.rows.len()).sum::<usize>();
    if total_rows > MAX_ROWS {
        return Err(format!("Excel 文件合计最多支持 {MAX_ROWS} 行"));
    }
    if sheets
        .iter()
        .flat_map(|sheet| &sheet.rows)
        .any(|row| row.len() > MAX_COLUMNS)
    {
        return Err(format!("Excel 文件每行最多支持 {MAX_COLUMNS} 列"));
    }
    let sheet_names = unique_sheet_names(sheets);
    // Validate against the final sheet names (including forward references) before
    // touching the destination, so even an error on the last sheet leaves no XLSX.
    let worksheets = sheets
        .iter()
        .zip(&sheet_names)
        .map(|(sheet, name)| worksheet_xml(sheet, name, &sheet_names))
        .collect::<Result<Vec<_>, _>>()?;
    let file = File::create(path).map_err(|error| format!("创建 Excel 文件失败：{error}"))?;
    let mut zip = ZipWriter::new(file);
    let overrides = sheets
        .iter()
        .take(MAX_SHEETS)
        .enumerate()
        .map(|(index, _)| format!("<Override PartName=\"/xl/worksheets/sheet{}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>", index + 1))
        .collect::<String>();
    add_zip_text(
        &mut zip,
        "[Content_Types].xml",
        &format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>{overrides}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>"#
        ),
    )?;
    add_zip_text(
        &mut zip,
        "_rels/.rels",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>"#,
    )?;
    let workbook_sheets = sheet_names
        .iter()
        .enumerate()
        .map(|(index, name)| {
            format!(
                "<sheet name=\"{}\" sheetId=\"{}\" r:id=\"rId{}\"/>",
                xml_escape(name),
                index + 1,
                index + 1
            )
        })
        .collect::<String>();
    add_zip_text(
        &mut zip,
        "xl/workbook.xml",
        &format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>{workbook_sheets}</sheets><calcPr calcId="0" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>"#
        ),
    )?;
    let workbook_rels = sheets
        .iter()
        .take(MAX_SHEETS)
        .enumerate()
        .map(|(index, _)| format!("<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{}.xml\"/>", index + 1, index + 1))
        .collect::<String>();
    add_zip_text(
        &mut zip,
        "xl/_rels/workbook.xml.rels",
        &format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{workbook_rels}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>"#
        ),
    )?;
    add_zip_text(
        &mut zip,
        "xl/styles.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Aptos"/><family val="2"/></font><font><b/><sz val="11"/><name val="Aptos"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>"#,
    )?;
    for (index, xml) in worksheets.into_iter().enumerate() {
        add_zip_text(
            &mut zip,
            &format!("xl/worksheets/sheet{}.xml", index + 1),
            &xml,
        )?;
    }
    let now = chrono::Utc::now().to_rfc3339();
    add_zip_text(
        &mut zip,
        "docProps/core.xml",
        &format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Inspiration Drawer AI</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">{now}</dcterms:created></cp:coreProperties>"#
        ),
    )?;
    add_zip_text(
        &mut zip,
        "docProps/app.xml",
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Inspiration Drawer</Application></Properties>"#,
    )?;
    zip.finish()
        .map_err(|error| format!("完成 Excel 文件失败：{error}"))?;
    Ok(())
}

#[derive(Default)]
struct FileWriteSummary {
    slide_count: Option<usize>,
    embedded_image_count: Option<usize>,
    warnings: Vec<String>,
}

fn write_generated_file(
    path: &Path,
    format: GeneratedFormat,
    request: &ChatCreateFileRequest,
    images: &HashMap<String, PresentationImage>,
) -> Result<FileWriteSummary, String> {
    let figures = request.document_images.as_deref().unwrap_or_default();
    if !figures.is_empty() && !matches!(format, GeneratedFormat::Docx | GeneratedFormat::Pdf) {
        return Err("documentImages 仅适用于 DOCX 和 PDF".into());
    }
    if format == GeneratedFormat::Pptx {
        let presentation = request.presentation.as_ref().ok_or_else(|| {
            "生成 PPT 需要 presentation 和 slides，不是将文本改成 .pptx 后缀".to_string()
        })?;
        if serde_json::to_vec(presentation)
            .map_err(|error| error.to_string())?
            .len()
            > MAX_SOURCE_BYTES
        {
            return Err("PPT 结构化内容不能超过 2MB".to_string());
        }
        return super::chat_presentation::write_pptx(path, presentation, images).map(|summary| {
            FileWriteSummary {
                slide_count: Some(summary.slide_count),
                warnings: summary.warnings,
                ..Default::default()
            }
        });
    }
    let content = request.content.as_deref().unwrap_or_default();
    if content.len() > MAX_SOURCE_BYTES {
        return Err(format!(
            "文件内容不能超过 {} MB",
            MAX_SOURCE_BYTES / 1_000_000
        ));
    }
    if format == GeneratedFormat::Html && (content.trim().is_empty() || content.trim_start().starts_with("```")) {
        return Err("HTML 需要完整的非空源代码，不要在 content 中包裹 Markdown 代码围栏".to_string());
    }
    if format == GeneratedFormat::Xlsx {
        let spreadsheet_bytes = serde_json::to_vec(request.sheets.as_deref().unwrap_or_default())
            .map_err(|error| format!("读取 Excel 数据失败：{error}"))?
            .len();
        if spreadsheet_bytes > MAX_SOURCE_BYTES {
            return Err(format!(
                "Excel 数据不能超过 {} MB",
                MAX_SOURCE_BYTES / 1_000_000
            ));
        }
    }
    if matches!(format, GeneratedFormat::Docx | GeneratedFormat::Pdf) {
        let count = document::write(path, format, &request.file_name, content, figures, images)?;
        return Ok(FileWriteSummary { embedded_image_count: Some(count), ..Default::default() });
    }
    match format {
        GeneratedFormat::Text | GeneratedFormat::Markdown | GeneratedFormat::Html => {
            fs::write(path, content).map_err(|error| format!("写入文本文件失败：{error}"))
        }
        GeneratedFormat::Svg => {
            super::chat_svg::validate_svg(content)?;
            fs::write(path,content).map_err(|e|format!("写入 SVG 文件失败：{e}"))
        }
        GeneratedFormat::Csv => {
            let mut bytes = vec![0xEF, 0xBB, 0xBF];
            bytes.extend_from_slice(content.as_bytes());
            fs::write(path, bytes).map_err(|error| format!("写入 CSV 文件失败：{error}"))
        }
        GeneratedFormat::Json => {
            let value: Value = serde_json::from_str(content)
                .map_err(|error| format!("JSON 内容格式无效：{error}"))?;
            let pretty = serde_json::to_vec_pretty(&value)
                .map_err(|error| format!("整理 JSON 内容失败：{error}"))?;
            fs::write(path, pretty).map_err(|error| format!("写入 JSON 文件失败：{error}"))
        }
        GeneratedFormat::Xlsx => write_xlsx(path, request.sheets.as_deref().unwrap_or_default()),
        GeneratedFormat::Docx | GeneratedFormat::Pdf | GeneratedFormat::Pptx => unreachable!("handled above"),
    }
    .map(|()| FileWriteSummary::default())
}

#[tauri::command]
pub async fn chat_create_file(
    app_handle: tauri::AppHandle,
    request: ChatCreateFileRequest,
) -> Result<ChatGeneratedFileResult, String> {
    let account = crate::commands::license::cached_cloud_account_key();
    tauri::async_runtime::spawn_blocking(move || {
        create_file_in(&generated_root(&app_handle)?, &request, || {
            let owner = account.as_deref().ok_or("请登录图片所属账号。")?;
            open_owned_chat(&app_handle, &request.conversation_id, owner)
        })
    })
    .await
    .map_err(|error| format!("文件生成任务失败：{error}"))?
}

fn create_file_in(
    root: &Path,
    request: &ChatCreateFileRequest,
    open_connection: impl FnOnce() -> Result<rusqlite::Connection, String>,
) -> Result<ChatGeneratedFileResult, String> {
    let format = GeneratedFormat::parse(&request.format)?;
    let images: HashMap<String, PresentationImage> = if format == GeneratedFormat::Pptx {
        let presentation = request.presentation.as_ref().ok_or_else(|| {
            "生成 PPT 需要 presentation 和非空 slides，不能只提供大纲正文".to_string()
        })?;
        let bytes = serde_json::to_vec(presentation).map_err(|error| error.to_string())?;
        if bytes.len() > MAX_SOURCE_BYTES {
            return Err("PPT 结构化内容不能超过 2MB".to_string());
        }
        if presentation.slides.is_empty() || presentation.slides.len() > 40 {
            return Err("PPT 需要 1～40 个页面，请减少页数或拆分文件".to_string());
        }
        if presentation.slides.iter().any(|slide| slide.image_ids().next().is_some()) {
            let conn = open_connection()?;
            resolve_presentation_images(&conn, &request.conversation_id, presentation)?
        } else {
            HashMap::new()
        }
    } else if matches!(format, GeneratedFormat::Docx | GeneratedFormat::Pdf) {
        let figures = request.document_images.as_deref().unwrap_or_default();
        if figures.is_empty() {
            HashMap::new()
        } else {
            document::validate_inputs(request.content.as_deref().unwrap_or_default(), figures)?;
            document::resolve_images(&open_connection()?, &request.conversation_id, figures)?
        }
    } else {
        HashMap::new()
    };
    let file_name = normalized_file_name(&request.file_name, format);
    let conversation = conversation_directory(&request.conversation_id);
    let directory = root.join(conversation);
    fs::create_dir_all(&directory).map_err(|error| format!("创建文件目录失败：{error}"))?;
    let id = format!(
        "file-{}-{:08x}",
        chrono::Utc::now().timestamp_millis(),
        rand::random::<u32>()
    );
    let path = directory.join(format!("{}-{}", &id[5..], file_name));
    let summary = match write_generated_file(&path, format, request, &images) {
        Ok(summary) => summary,
        Err(error) => {
            let _ = fs::remove_file(&path);
            return Err(error);
        }
    };
    let size = fs::metadata(&path)
        .map_err(|error| format!("读取生成文件信息失败：{error}"))?
        .len();
    if size > MAX_OUTPUT_BYTES {
        let _ = fs::remove_file(&path);
        return Err(format!(
            "生成文件不能超过 {} MB",
            MAX_OUTPUT_BYTES / 1_000_000
        ));
    }
    Ok(ChatGeneratedFileResult {
        files: vec![ChatGeneratedFile {
            id,
            name: file_name,
            path: path.to_string_lossy().to_string(),
            format: format.extension().to_string(),
            mime_type: format.mime_type().to_string(),
            size,
            slide_count: summary.slide_count,
            embedded_image_count: summary.embedded_image_count,
        }],
        warnings: summary.warnings,
    })
}

#[tauri::command]
pub async fn chat_save_layered_psd(
    app_handle: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<ChatGeneratedFileResult, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("未收到 PSD 文件数据".into());
    };
    let header = request.headers().get("x-chat-output")
        .and_then(|value| value.to_str().ok()).ok_or("缺少对话文件信息")?;
    let fields: HashMap<_, _> = url::form_urlencoded::parse(header.as_bytes()).collect();
    let conversation = conversation_directory(fields.get("conversation").ok_or("缺少对话 ID")?);
    let name = sanitize_component(fields.get("name").ok_or("缺少 PSD 文件名")?, "图层组", 96);
    let directory = generated_root(&app_handle)?.join(conversation);
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || write_chat_psd(&directory, &name, &bytes))
        .await.map_err(|e| format!("保存 PSD 失败：{e}"))?
}

fn write_chat_psd(directory: &Path, name: &str, bytes: &[u8]) -> Result<ChatGeneratedFileResult, String> {
    if bytes.len() < 26 || !bytes.starts_with(b"8BPS\x00\x01") {
        return Err("无效的 PSD 文件".into());
    }
    let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).unwrap_or("图层组");
    let name = format!("{stem}.psd");
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let id = format!("file-{}-{:08x}", chrono::Utc::now().timestamp_millis(), rand::random::<u32>());
    let path = directory.join(format!("{id}-{name}"));
    let mut file = File::create_new(&path).map_err(|e| e.to_string())?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(format!("写入 PSD 失败：{error}"));
    }
    Ok(ChatGeneratedFileResult {
        files: vec![ChatGeneratedFile {
            id, name, path: path.to_string_lossy().into_owned(), format: "psd".into(),
            mime_type: "image/vnd.adobe.photoshop".into(), size: bytes.len() as u64, slide_count: None, embedded_image_count: None,
        }],
        warnings: vec![],
    })
}

pub mod copy;

#[cfg(test)]
mod tests {
    #[test]
    fn svg_receipt_points_to_the_selected_directory_after_a_preference_change() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path();
        let request: super::ChatCreateFileRequest = serde_json::from_value(serde_json::json!({
            "conversationId":"chat-result-dir", "format":"svg", "fileName":"花卉卷草纹理.svg",
            "content":"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>"
        })).unwrap();
        let make = || {
            let dir = crate::result_storage::chat_root_in(profile).unwrap();
            super::create_file_in(&dir, &request, || panic!("SVG does not need a database")).unwrap().files.remove(0).path
        };
        let old = std::path::PathBuf::from(make());
        let chosen = profile.join("个人 作品");
        std::fs::write(profile.join("result-directories.json"), serde_json::to_vec(
            &serde_json::json!({ "current": chosen, "previous": [] })).unwrap()).unwrap();
        let new = std::path::PathBuf::from(make());
        assert!(old.starts_with(profile.join("generated/chat/chat-result-dir")));
        assert!(new.starts_with(chosen.join("chat/chat-result-dir")));
        assert_eq!(std::fs::read(new).unwrap(), std::fs::read(old).unwrap());
    }

    #[test]
    fn psd_file_card_points_to_saved_binary() {
        let dir = std::env::temp_dir().join(format!("chat-psd-test-{:016x}", rand::random::<u64>()));
        assert!(super::write_chat_psd(&dir, "图层", b"png").is_err());
        assert!(!dir.exists());
        let mut bytes = vec![0; 43];
        bytes[..6].copy_from_slice(b"8BPS\x00\x01");
        let result = super::write_chat_psd(&dir, "音箱.psd", &bytes).unwrap();
        let file = &result.files[0];
        assert_eq!(file.name, "音箱.psd");
        assert_eq!(file.format, "psd");
        assert_eq!(file.size, bytes.len() as u64);
        assert_eq!(std::fs::read(&file.path).unwrap(), bytes);
        std::fs::remove_file(&file.path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    use super::{
        normalized_file_name, write_xlsx, write_generated_file, ChatCreateFileRequest, ChatSpreadsheetSheet,
        GeneratedFormat,
    };
    use serde_json::json;
    use std::fs;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use zip::ZipArchive;

    pub(super) fn temp_path(extension: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "inspiration-chat-file-{}-{}.{}",
            std::process::id(),
            rand::random::<u32>(),
            extension
        ))
    }

    #[test]
    fn sanitizes_generated_file_names() {
        assert_eq!(
            normalized_file_name("../季度:报告.exe", GeneratedFormat::Docx),
            "季度_报告.docx"
        );
        assert_eq!(
            normalized_file_name("数据", GeneratedFormat::Xlsx),
            "数据.xlsx"
        );
    }

    #[test]
    fn svg_format_writes_real_vectors_and_refuses_active_content(){
        let source="<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 100\"><title>矢量小猫</title><path d=\"M10 80L20 10L50 35L80 10L90 80Z\" fill=\"#e5bd96\"/></svg>";
        let mut request:ChatCreateFileRequest=serde_json::from_value(serde_json::json!({"conversationId":"svg-fixture","fileName":"../cat.exe","format":"svg","content":source})).unwrap();
        assert_eq!(GeneratedFormat::parse("SVG").unwrap(),GeneratedFormat::Svg);assert_eq!(GeneratedFormat::Svg.mime_type(),"image/svg+xml");assert_eq!(normalized_file_name(&request.file_name,GeneratedFormat::Svg),"cat.svg");
        let path=temp_path("svg");write_generated_file(&path,GeneratedFormat::Svg,&request,&HashMap::new()).unwrap();assert_eq!(fs::read_to_string(&path).unwrap(),source);fs::remove_file(&path).unwrap();
        request.content=Some("<svg onload=\"alert(1)\"/>".into());assert!(write_generated_file(&path,GeneratedFormat::Svg,&request,&HashMap::new()).is_err());assert!(!path.exists());
    }
    #[test]
    fn svg_reference_lettering_writes_exact_source_with_effects_and_editable_text() {
        let source=include_str!("../../../src/features/chat/tools/fixtures/reference-lettering.svg");
        let request:ChatCreateFileRequest=serde_json::from_value(serde_json::json!({"conversationId":"svg-reference-fixture","fileName":"reference-lettering.svg","format":"svg","content":source})).unwrap();
        let path=temp_path("svg");
        write_generated_file(&path,GeneratedFormat::Svg,&request,&HashMap::new()).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(),source);
        fs::remove_file(&path).unwrap();
    }
    #[test]
    fn html_format_writes_exact_interactive_source_with_safe_name() {
        let source = "<!DOCTYPE html><html><meta charset=\"utf-8\"><title>中文交互</title><button onclick=\"this.textContent++\">0</button></html>";
        let request: super::ChatCreateFileRequest = serde_json::from_value(json!({
            "conversationId": "synthetic-html", "fileName": "../原型.exe", "format": "html", "content": source
        })).unwrap();
        for alias in ["html", ".HTM", "HTML5"] {
            assert_eq!(GeneratedFormat::parse(alias).unwrap(), GeneratedFormat::Html);
        }
        assert_eq!(GeneratedFormat::Html.mime_type(), "text/html; charset=utf-8");
        assert_eq!(normalized_file_name(&request.file_name, GeneratedFormat::Html), "原型.html");
        let path = temp_path("html");
        super::write_generated_file(&path, GeneratedFormat::Html, &request, &std::collections::HashMap::new()).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), source);
        let mut oversized = request;
        oversized.content = Some("中".repeat(700_000));
        assert!(super::write_generated_file(&path, GeneratedFormat::Html, &oversized, &std::collections::HashMap::new()).err().unwrap().contains("2 MB"));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn creates_valid_docx_package() {
        let path = temp_path("docx");
        let req = serde_json::from_value(json!({"conversationId":"plain","format":"docx","fileName":"测试报告","content":"# 标题\n\n- 第一项\n正文"})).unwrap();
        assert_eq!(write_generated_file(&path, GeneratedFormat::Docx, &req, &HashMap::new()).unwrap().embedded_image_count, Some(0));
        let file = fs::File::open(&path).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        assert!(archive.by_name("word/document.xml").is_ok());
        assert!(archive.by_name("word/styles.xml").is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn creates_valid_xlsx_package() {
        let path = temp_path("xlsx");
        write_xlsx(
            &path,
            &[serde_json::from_value::<ChatSpreadsheetSheet>(json!({
                "name": "数据", "rows": [["名称", "数量"], ["示例", 3]]
            }))
            .unwrap()],
        )
        .unwrap();
        let file = fs::File::open(&path).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        assert!(archive.by_name("xl/workbook.xml").is_ok());
        assert!(archive.by_name("xl/worksheets/sheet1.xml").is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn creates_pdf_with_chinese_text() {
        let path = temp_path("pdf");
        let req = serde_json::from_value(json!({"conversationId":"plain","format":"pdf","fileName":"测试报告","content":"# 中文报告\n\n这是一段用于验证中文字体嵌入的正文。"})).unwrap();
        assert_eq!(write_generated_file(&path, GeneratedFormat::Pdf, &req, &HashMap::new()).unwrap().embedded_image_count, Some(0));
        let bytes = fs::read(&path).unwrap();
        assert!(bytes.starts_with(b"%PDF-"));
        assert!(bytes.len() > 1_000);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn pptx_format_and_real_file_delivery_contract() {
        use super::{write_generated_file, ChatCreateFileRequest};
        use std::collections::HashMap;
        use std::io::Read;
        assert_eq!(
            GeneratedFormat::parse("PPTX").unwrap(),
            GeneratedFormat::Pptx
        );
        assert_eq!(
            GeneratedFormat::parse("powerpoint").unwrap(),
            GeneratedFormat::Pptx
        );
        assert_eq!(
            normalized_file_name("../方案.exe", GeneratedFormat::Pptx),
            "方案.pptx"
        );
        assert!(GeneratedFormat::Pptx
            .mime_type()
            .ends_with("presentationml.presentation"));
        let request: ChatCreateFileRequest = serde_json::from_value(json!({
            "conversationId":"synthetic","fileName":"可编辑设计方案.pptx","format":"pptx",
            "presentation":{"title":"产品设计方案","slides":[{"layout":"cover","title":"产品设计方案","subtitle":"可编辑文字与形状"},{"title":"设计目标","bullets":["保持产品结构","明确使用场景"]}]}
        })).unwrap();
        let path = temp_path("pptx");
        let summary =
            write_generated_file(&path, GeneratedFormat::Pptx, &request, &HashMap::new()).unwrap();
        assert_eq!(summary.slide_count, Some(2));
        let mut archive = ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
        let mut xml = String::new();
        archive
            .by_name("ppt/slides/slide2.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        assert!(xml.contains("保持产品结构"));
        assert!(xml.contains("<a:t"));
        drop(archive);
        fs::remove_file(&path).unwrap();
        let mut invalid = request.clone();
        invalid.presentation = None;
        assert!(
            write_generated_file(&path, GeneratedFormat::Pptx, &invalid, &HashMap::new()).is_err()
        );
        assert!(!path.exists());
    }

    #[test]
    fn pptx_verification_fixture_uses_the_production_file_writer_and_safe_image_resolver() {
        use super::{resolve_presentation_images, write_generated_file, ChatCreateFileRequest};
        use rusqlite::Connection;
        use screenshots::image::{DynamicImage, Rgba, RgbaImage};
        let retained = std::env::var_os("PPTX_VALIDATION_DIR").map(PathBuf::from);
        let root = retained.clone().unwrap_or_else(|| {
            std::env::temp_dir().join(format!(
                "pptx-fixture-{}-{}",
                std::process::id(),
                rand::random::<u32>()
            ))
        });
        assert!(root.is_absolute());
        fs::create_dir_all(&root).unwrap();
        let picture_path = root.join("synthetic-reference.png");
        // A deliberately synthetic steering-wheel diagram, not a product photo.
        let pixels = RgbaImage::from_fn(960, 600, |x, y| {
            let dx = x as f64 - 480.0;
            let dy = y as f64 - 275.0;
            let radius = (dx * dx + dy * dy).sqrt();
            if (155.0..=190.0).contains(&radius) {
                Rgba([40, 52, 68, 255])
            } else if radius < 48.0 {
                Rgba([217, 103, 56, 255])
            } else if radius < 160.0 && (dy.abs() < 18.0 || (dx.abs() < 18.0 && dy > 0.0)) {
                Rgba([103, 120, 141, 255])
            } else if y > 520 && y < 540 && x > 275 && x < 685 {
                match (x - 275) / 137 {
                    0 => Rgba([40, 52, 68, 255]),
                    1 => Rgba([217, 103, 56, 255]),
                    _ => Rgba([185, 177, 160, 255]),
                }
            } else {
                Rgba([237, 239, 240, 255])
            }
        });
        DynamicImage::ImageRgba8(pixels)
            .save(&picture_path)
            .unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE chat_messages(id TEXT, conversation_id TEXT); CREATE TABLE chat_attachments(id TEXT, message_id TEXT, type TEXT, path TEXT); CREATE TABLE chat_tool_calls(message_id TEXT, tool_name TEXT, status TEXT, result_json TEXT, created_at INTEGER); INSERT INTO chat_messages VALUES ('fixture-message','fixture-conversation');").unwrap();
        conn.execute(
            "INSERT INTO chat_attachments VALUES ('fixture-image','fixture-message','image',?1)",
            [picture_path.to_string_lossy().to_string()],
        )
        .unwrap();
        for theme in ["light", "dark", "warm"] {
            let request: ChatCreateFileRequest = serde_json::from_value(json!({
                "conversationId":"fixture-conversation","fileName":format!("{theme}-sample.pptx"),"format":"pptx",
                "presentation":{"title":"欧卡方向盘的人机设计调研","subtitle":"功能、交互与长途驾驶体验","theme":theme,"designStyle":"editorial","accentColor":"#D96738","slides":[
                    {"layout":"cover","title":"面向长途驾驶的\n方向盘设计研究","subtitle":"人机交互 · 功能编排 · CMF 方向","body":"概念示意 · 研究结论待实测","notes":"合成验证样例。所有视觉均为可编辑的结构示意，并非真实竞品或测量证据。","elements":[{"kind":"ellipse","x":60,"y":22,"width":30,"height":53.33,"stroke":"#71839A","strokeWidth":5},{"kind":"ellipse","x":62,"y":25.56,"width":26,"height":46.22,"stroke":"#D96738","strokeWidth":2},{"kind":"rect","x":63,"y":47,"width":24,"height":5,"fill":"#71839A"},{"kind":"rect","x":73.5,"y":50,"width":3,"height":20,"fill":"#71839A"},{"kind":"ellipse","x":71,"y":41,"width":8,"height":14.22,"fill":"#D96738"},{"kind":"rect","x":65.3,"y":47.8,"width":4,"height":3,"fill":"#E8DDD1"},{"kind":"rect","x":80.7,"y":47.8,"width":4,"height":3,"fill":"#E8DDD1"},{"kind":"text","x":62,"y":80,"width":30,"height":6,"text":"结构示意 · 非真实产品","fontSize":14,"color":"#ADB9C8"}]},
                    {"layout":"insight","title":"研究的核心张力不是功能数量，而是触达效率","eyebrow":"01 · 关键洞察","subtitle":"高频操作需要足够顺手，同时避免把握持区变成密集的控制面板","takeaway":"先按驾驶场景和触达频率组织功能，再决定按钮数量。","body":"常用操作靠近拇指活动区，握持区减少局部干扰。"},
                    {"layout":"comparison","title":"两种布局方向的权衡","eyebrow":"02 · 方向比较","items":[{"title":"轴辐集中式","value":"更紧凑","body":"控件更集中；验证拥挤感与误触。"},{"title":"分区渐进式","value":"更清晰","body":"主次分区清晰；验证高频触达距离。"}],"takeaway":"先做可用性原型验证，再确定控件的最终密度。"},
                    {"layout":"grid","title":"把界面拆成四个可验证的设计维度","eyebrow":"03 · 研究框架","items":[{"title":"握持","body":"轮圈截面、摩擦与手掌支撑。"},{"title":"触达","body":"按键位置与拇指路径。"},{"title":"反馈","body":"触觉反馈与误触恢复。"},{"title":"材质","body":"触感、耐磨与清洁。"}],"takeaway":"每个维度都要有对应的原型检查项。"},
                    {"layout":"process","title":"用低成本原型逐步验证交互假设","eyebrow":"04 · 验证流程","items":[{"title":"观察","body":"记录场景与高频任务。"},{"title":"布置","body":"制作不同控件布局模型。"},{"title":"试用","body":"模拟单手触达和持续握持。"},{"title":"校准","body":"根据错误率与主观反馈调整。"}],"takeaway":"先验证任务流程，不用过早锁定硬件细节。"},
                    {"layout":"image-right","title":"概念视觉应与真实研究证据分开","eyebrow":"05 · 概念示意","subtitle":"合成图片位置验证","imageAttachmentId":"fixture-image","imageCaption":"合成概念图，不代表任何真实品牌产品","body":"用留白保持主视觉可读。
左侧说明文字保持可编辑。
真实竞品比较需要另外附上已核实的产品来源。","takeaway":"图片表达设计氛围，事实仍由来源和测量支撑。"},
                    {"layout":"two-column","title":"下一步：把研究变成可执行的验证计划","eyebrow":"06 · 行动建议","leftTitle":"先验证体验","leftBody":"招募目标用户。
观察触达与握持任务。
记录主观不适和误触。","rightTitle":"再收敛方案","rightBody":"对比布局模型。
明确CMF样片标准。
将未决项标为待确认。","takeaway":"验证结果应决定下一轮设计，而不是视觉偏好替代数据。"},
                    {"layout":"statement","title":"设计原则","eyebrow":"07 · 总结","body":"让高频功能更容易触达；让长时间握持更舒适。","takeaway":"用任务证据筛选功能，用真实试用校准形态和材质。"}
                ]}
            })).unwrap();
            let images = resolve_presentation_images(
                &conn,
                &request.conversation_id,
                request.presentation.as_ref().unwrap(),
            )
            .unwrap();
            let path = root.join(format!("{theme}-sample.pptx"));
            let summary =
                write_generated_file(&path, GeneratedFormat::Pptx, &request, &images).unwrap();
            assert_eq!(
                summary.slide_count,
                Some(8),
                "Concise visual fixtures should not spill onto accidental continuation slides"
            );
            assert!(fs::metadata(&path).unwrap().len() > 5000);
            println!(
                "PPTX_FIXTURE theme={theme} slides={} path={}",
                summary.slide_count.unwrap(),
                path.display()
            );
        }
        // Only remove explicitly created fixture files, never recursively delete a computed directory.
        if retained.is_none() {
            for file in [
                "light-sample.pptx",
                "dark-sample.pptx",
                "warm-sample.pptx",
                "synthetic-reference.png",
            ] {
                fs::remove_file(root.join(file)).unwrap();
            }
            fs::remove_dir(root).unwrap();
        }
    }
}
