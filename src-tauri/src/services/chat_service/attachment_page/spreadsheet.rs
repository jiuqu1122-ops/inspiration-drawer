use super::{AttachmentSection, ExtractedAttachment};
use calamine::{DataRef, Reader as _, SheetType, Xlsx, XlsxFormulaMetadata};
use spreadsheet_xml::{
    events::{BytesStart, Event},
    name::{Namespace, NamespaceResolver, ResolveResult},
    NsReader, Reader as XmlReader, XmlVersion,
};
use spreadsheet_zip::ZipArchive;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::{self, Write as _};
use std::fs::File;
use std::io::{Cursor, Read, Seek, Write as _};
use std::ops::Range;

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_UNPACKED_BYTES: u64 = 32 * 1024 * 1024;
const MAX_PART_BYTES: u64 = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 1_024;
const MAX_ZIP_ENTRIES: usize = 1_024;
const MAX_SHEETS: usize = 256;
const MAX_CELLS: usize = 200_000;
const MAX_XML_DEPTH: usize = 128;
const MAX_ROWS: u32 = 1_048_576;
const MAX_COLUMNS: u32 = 16_384;

const CELL_LIMIT: &str = "电子表格单元格过多";
const SHEET_LIMIT: &str = "电子表格工作表过多";
const INVALID_COORDINATE: &str = "电子表格单元格坐标无效或超出范围";
const INVALID_XLS: &str = "无法读取 XLS 工作簿结构";
const ZIP_LIMIT: &str = "电子表格解压后过大";
const OUTPUT_LIMIT: &str = "电子表格提取文本过大";

pub(super) fn extract(mut file: File, extension: &str) -> Result<ExtractedAttachment, String> {
    file.rewind().map_err(|_| "无法读取电子表格附件")?;
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取电子表格附件")?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("电子表格附件过大".into());
    }

    let mut output = Output::default();
    match extension
        .trim_start_matches('.')
        .to_ascii_lowercase()
        .as_str()
    {
        "xlsx" => {
            check_package(&bytes, true)?;
            extract_xlsx(&bytes, &mut output)?;
        }
        "xls" => extract_xls(&bytes, &mut output)?,
        "ods" => {
            let content = check_package(&bytes, false)?.ok_or("ODS 缺少 content.xml")?;
            extract_ods(&content, &mut output)?;
        }
        _ => return Err("不支持此电子表格格式".into()),
    }
    if output.sections.is_empty() {
        return Err("电子表格中没有工作表".into());
    }
    Ok(ExtractedAttachment {
        text: output.text,
        sections: output.sections,
        warnings: output.warnings,
        has_searchable_text: output.has_searchable_text,
    })
}

#[derive(Default)]
struct Output {
    text: String,
    sections: Vec<AttachmentSection>,
    warnings: Vec<String>,
    cells: usize,
    has_searchable_text: bool,
}

impl fmt::Write for Output {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        if text.len() > MAX_OUTPUT_BYTES - self.text.len() {
            return Err(fmt::Error);
        }
        self.text.push_str(text);
        Ok(())
    }
}

impl Output {
    fn sheet(&mut self, name: &str) -> Result<(), String> {
        if self.sections.len() == MAX_SHEETS {
            return Err(SHEET_LIMIT.into());
        }
        let offset = self.text.len() as u64;
        writeln!(self, "工作表 {name:?}").map_err(|_| OUTPUT_LIMIT)?;
        self.sections.push(AttachmentSection {
            label: name.into(),
            offset,
        });
        Ok(())
    }

    fn cell(
        &mut self,
        (row, column): (u32, u32),
        value: Option<Value<'_>>,
        formula: Option<&str>,
    ) -> Result<(), String> {
        if row >= MAX_ROWS || column >= MAX_COLUMNS {
            return Err(INVALID_COORDINATE.into());
        }
        if value.is_none() && formula.is_none() {
            return Ok(());
        }
        self.cells += 1;
        if self.cells > MAX_CELLS {
            return Err(CELL_LIMIT.into());
        }
        self.has_searchable_text |= formula.is_some_and(|text| !text.trim().is_empty())
            || match &value {
                Some(Value::Text(text)) => !text.trim().is_empty(),
                Some(Value::Literal(_)) => true,
                None => false,
            };

        let mut letters = [b'A'; 3];
        let mut index = letters.len();
        let mut column = column + 1;
        while column != 0 {
            column -= 1;
            index -= 1;
            letters[index] += (column % 26) as u8;
            column /= 26;
        }
        let column = std::str::from_utf8(&letters[index..]).expect("ASCII column letters");
        write!(self, "{column}{}", row + 1).map_err(|_| OUTPUT_LIMIT)?;
        if let Some(formula) = formula {
            write!(self, "\t公式 {formula:?}").map_err(|_| OUTPUT_LIMIT)?;
        }
        if let Some(value) = value {
            let label = if formula.is_some() { "缓存值 " } else { "" };
            write!(self, "\t{label}{value}").map_err(|_| OUTPUT_LIMIT)?;
        }
        self.write_char('\n').map_err(|_| OUTPUT_LIMIT.into())
    }
}

enum Value<'a> {
    Text(&'a str),
    Literal(&'a dyn fmt::Display),
}

impl fmt::Display for Value<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(text) => write!(formatter, "{text:?}"),
            Self::Literal(value) => value.fmt(formatter),
        }
    }
}

fn xlsx_value<'a>(value: &'a DataRef<'_>) -> Option<Value<'a>> {
    Some(match value {
        DataRef::Empty => return None,
        DataRef::String(text) | DataRef::DateTimeIso(text) | DataRef::DurationIso(text) => {
            Value::Text(text)
        }
        DataRef::SharedString(text) => Value::Text(text),
        DataRef::Bool(value) => Value::Literal(value),
        DataRef::Float(value) => Value::Literal(value),
        DataRef::Int(value) => Value::Literal(value),
        DataRef::DateTime(value) => Value::Literal(value),
        DataRef::Error(value) => Value::Literal(value),
    })
}

fn format_error(error: impl fmt::Display) -> String {
    let mut message = format!("无法读取电子表格：{error}");
    if message.len() > MAX_ERROR_BYTES {
        message.truncate(message.floor_char_boundary(MAX_ERROR_BYTES - '…'.len_utf8()));
        message.push('…');
    }
    message
}

// Verify actual decompressed bytes, not just the sizes declared in ZIP headers.
// The parser consumes the same immutable input via the same ZIP implementation.
fn check_package(bytes: &[u8], xlsx: bool) -> Result<Option<Vec<u8>>, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(format_error)?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err("电子表格压缩包文件过多".into());
    }
    if archive.has_duplicate_names() {
        return Err("电子表格压缩包包含重复文件名".into());
    }
    let mut remaining = MAX_UNPACKED_BYTES;
    let mut part = Vec::new();
    let mut content = None;
    let mut ods_mimetype = false;
    let mut cell_count = 0;
    let mut normalized_names = HashSet::new();
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(format_error)?;
        let limit = MAX_PART_BYTES.min(remaining);
        let size = entry.size();
        if size > limit {
            return Err(ZIP_LIMIT.into());
        }
        let name = entry.name().map_err(format_error)?.into_owned();
        part.clear();
        entry
            .take(limit + 1)
            .read_to_end(&mut part)
            .map_err(format_error)?;
        if part.len() as u64 > limit {
            return Err(ZIP_LIMIT.into());
        }
        if part.len() as u64 != size {
            return Err("电子表格压缩包大小无效".into());
        }
        remaining -= size;
        if xlsx {
            let normalized = name.replace('\\', "/").to_ascii_lowercase();
            let is_xml = normalized.ends_with(".xml") || normalized.ends_with(".rels");
            if !normalized_names.insert(normalized.clone()) {
                return Err("XLSX 压缩包包含冲突的文件名".into());
            }
            let xml = part.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&part);
            let has_utf16_bom = xml.starts_with(b"\xff\xfe") || xml.starts_with(b"\xfe\xff");
            let starts_with_utf16_tag = xml
                .get(2..4)
                .is_some_and(|tag| tag == b"<\0" || tag == b"\0<");
            if has_utf16_bom && (is_xml || starts_with_utf16_tag) {
                return Err("XLSX XML 必须使用 UTF-8".into());
            }
            if is_xml || xml.trim_ascii_start().starts_with(b"<") {
                std::str::from_utf8(xml).map_err(|_| "XLSX XML 必须使用 UTF-8")?;
                check_xlsx_xml(xml, &normalized, &mut cell_count)?;
            }
        } else if name == "content.xml" {
            content = Some(std::mem::take(&mut part));
        } else if name == "mimetype" {
            ods_mimetype = part == b"application/vnd.oasis.opendocument.spreadsheet";
        }
    }
    if !xlsx && !ods_mimetype {
        return Err("附件不是 ODS 工作簿".into());
    }
    Ok(content)
}

// Calamine 0.38 uses the shared-string count as a capacity hint and performs
// unchecked coordinate arithmetic. Validate both before constructing Xlsx.
fn check_xlsx_xml(bytes: &[u8], part: &str, cells: &mut usize) -> Result<(), String> {
    let mut xml = XmlReader::from_reader(bytes);
    xml.config_mut().expand_empty_elements = true;
    let mut strings = 0;
    let mut sheets = 0;
    let mut depth = 0;
    let mut worksheet_targets = HashSet::new();
    let mut relationship_ids = HashSet::new();
    let mut sheet_ids = HashSet::new();
    loop {
        match xml.read_event().map_err(format_error)? {
            Event::Start(tag) => {
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err("电子表格 XML 嵌套过深".into());
                }
                let name = tag.local_name();
                match name.as_ref() {
                    "c" => {
                        *cells += 1;
                        if *cells > MAX_CELLS {
                            return Err(CELL_LIMIT.into());
                        }
                    }
                    "si" => {
                        strings += 1;
                        if strings > MAX_CELLS {
                            return Err(CELL_LIMIT.into());
                        }
                    }
                    "sheet" => {
                        sheets += 1;
                        if sheets > MAX_SHEETS {
                            return Err(SHEET_LIMIT.into());
                        }
                    }
                    _ => (),
                }
                let mut relationship = (None, None, None);
                for attr in tag.attributes() {
                    let attr = attr.map_err(format_error)?;
                    let raw = attr.value.as_bytes();
                    match (name.as_ref(), attr.key.as_ref()) {
                        ("c", "r") => {
                            xlsx_coordinate(raw)?;
                        }
                        ("row", "r") => {
                            xlsx_row(raw)?;
                        }
                        ("dimension", "ref") | ("f", "ref") => {
                            let mut refs = raw.splitn(2, |byte| *byte == b':');
                            let start = xlsx_coordinate(refs.next().unwrap_or_default())?;
                            if let Some(end) = refs.next() {
                                let end = xlsx_coordinate(end)?;
                                if end.0 < start.0 || end.1 < start.1 {
                                    return Err(INVALID_COORDINATE.into());
                                }
                            }
                        }
                        ("sst", "uniqueCount") => {
                            let count = std::str::from_utf8(raw)
                                .ok()
                                .and_then(|v| v.parse::<usize>().ok());
                            if count.is_none_or(|count| count > MAX_CELLS) {
                                return Err(CELL_LIMIT.into());
                            }
                        }
                        ("Relationship", "Type") => relationship.0 = Some(attr.value.into_owned()),
                        ("Relationship", "Target") => {
                            relationship.1 = Some(attr.value.into_owned())
                        }
                        ("Relationship", "TargetMode") => {
                            relationship.2 = Some(attr.value.into_owned())
                        }
                        ("Relationship", "Id") => {
                            if !relationship_ids.insert(attr.value.into_owned()) {
                                return Err("XLSX 包含重复的关系标识".into());
                            }
                        }
                        ("sheet", _) if attr.key.local_name().as_ref() == "id" => {
                            if !sheet_ids.insert(attr.value.into_owned()) {
                                return Err("XLSX 工作表引用了相同的内容".into());
                            }
                        }
                        _ => (),
                    }
                }
                if relationship
                    .0
                    .as_deref()
                    .is_some_and(|kind| kind.ends_with("/worksheet"))
                {
                    let target = relationship.1.ok_or("XLSX 缺少工作表内容位置")?;
                    if relationship.2.as_deref() == Some("External") {
                        return Err("XLSX 包含外部工作表引用".into());
                    }
                    // Absolute and relative forms can point at the same package part.
                    let key = match target.strip_prefix('/') {
                        Some(path) => path.to_ascii_lowercase(),
                        None => {
                            let base = part.rsplit_once("/_rels/").map_or("", |(base, _)| base);
                            if base.is_empty() {
                                target.to_ascii_lowercase()
                            } else {
                                format!("{base}/{}", target.to_ascii_lowercase())
                            }
                        }
                    };
                    if !worksheet_targets.insert(key) {
                        return Err("XLSX 工作表引用了相同的内容".into());
                    }
                }
            }
            Event::End(_) => depth -= 1,
            Event::DocType(_) => return Err("电子表格 XML 包含不支持的文档类型声明".into()),
            Event::Eof if depth == 0 => return Ok(()),
            Event::Eof => return Err("电子表格 XML 不完整".into()),
            _ => (),
        }
    }
}

fn xlsx_row(bytes: &[u8]) -> Result<u32, String> {
    std::str::from_utf8(bytes)
        .ok()
        .filter(|_| !bytes.is_empty() && bytes.len() <= 7 && bytes.iter().all(u8::is_ascii_digit))
        .and_then(|row| row.parse::<u32>().ok())
        .filter(|row| (1..=MAX_ROWS).contains(row))
        .ok_or_else(|| INVALID_COORDINATE.into())
}

fn xlsx_coordinate(bytes: &[u8]) -> Result<(u32, u32), String> {
    let split = bytes
        .iter()
        .take_while(|byte| byte.is_ascii_alphabetic())
        .count();
    if !(1..=3).contains(&split) {
        return Err(INVALID_COORDINATE.into());
    }
    let column = bytes[..split].iter().fold(0, |column, byte| {
        column * 26 + u32::from(byte.to_ascii_uppercase() - b'A' + 1)
    });
    if column > MAX_COLUMNS {
        return Err(INVALID_COORDINATE.into());
    }
    Ok((xlsx_row(&bytes[split..])?, column))
}

fn extract_xlsx(bytes: &[u8], output: &mut Output) -> Result<(), String> {
    let mut workbook = Xlsx::new(Cursor::new(bytes)).map_err(format_error)?;
    if workbook.sheets_metadata().len() > MAX_SHEETS {
        return Err(SHEET_LIMIT.into());
    }
    let sheets = workbook.sheets_metadata().to_vec();
    let mut names = HashSet::new();
    for sheet in sheets {
        if !names.insert(sheet.name.clone()) {
            return Err("XLSX 包含重复工作表名称".into());
        }
        output.sheet(&sheet.name)?;
        if sheet.typ != SheetType::WorkSheet {
            output.warnings.push(format!(
                "工作表 {:?} 的类型不包含可读取的表格单元格",
                sheet.name
            ));
            continue;
        }
        let mut cells = workbook
            .worksheet_cells_reader(&sheet.name)
            .map_err(format_error)?;
        let mut templates = HashMap::new();
        let mut unresolved = false;
        while let Some(cell) = cells
            .next_cell_with_formula_metadata()
            .map_err(format_error)?
        {
            let formula = match cell.formula {
                Some(XlsxFormulaMetadata::Normal { formula }) => Some(formula),
                Some(XlsxFormulaMetadata::Shared {
                    shared_index,
                    range,
                    formula,
                }) => {
                    let start = range.map_or(cell.pos, |range| range.start);
                    templates.insert(shared_index, (start, formula.clone()));
                    Some(formula)
                }
                Some(XlsxFormulaMetadata::SharedDerived { shared_index }) => {
                    match templates.get(&shared_index) {
                        Some((start, template)) => Some(
                            calamine::expand_shared_formula(template, *start, cell.pos)
                                .map_err(format_error)?,
                        ),
                        None => {
                            unresolved = true;
                            Some(format!("[共享公式 {shared_index}]"))
                        }
                    }
                }
                Some(_) => {
                    unresolved = true;
                    Some("[公式]".into())
                }
                None => None,
            };
            output.cell(cell.pos, xlsx_value(&cell.value), formula.as_deref())?;
        }
        if unresolved {
            output.warnings.push(format!(
                "工作表 {:?} 中有公式无法恢复，已保留可用的缓存值",
                sheet.name
            ));
        }
    }
    Ok(())
}

#[derive(Default)]
struct BiffSheet {
    stream: Range<usize>,
    address_field: usize,
    values: BTreeMap<(u32, u32), bool>,
}

fn extract_xls(bytes: &[u8], output: &mut Output) -> Result<(), String> {
    let mut container = cfb::CompoundFile::open(Cursor::new(bytes)).map_err(format_error)?;
    let source = container
        .open_stream("/Workbook")
        .or_else(|_| container.open_stream("/Book"))
        .map_err(format_error)?;
    let length = source.len();
    if length > bytes.len() as u64 {
        return Err(INVALID_XLS.into());
    }
    let mut stream = Vec::new();
    source
        .take(length + 1)
        .read_to_end(&mut stream)
        .map_err(format_error)?;
    if stream.len() as u64 != length {
        return Err(INVALID_XLS.into());
    }
    let (globals, sheets) = check_biff(&stream)?;

    // rxls walks sheet substreams in physical order. Use BOUNDSHEET offsets to
    // put the substreams in workbook order even when a user has moved tabs.
    let mut canonical = cfb::CompoundFile::create(Cursor::new(Vec::new())).map_err(format_error)?;
    let mut workbook_stream = canonical.create_stream("/Workbook").map_err(format_error)?;
    let mut headers = stream[..globals].to_vec();
    let mut address = globals as u32;
    for sheet in &sheets {
        headers[sheet.address_field..sheet.address_field + 4]
            .copy_from_slice(&address.to_le_bytes());
        address += sheet.stream.len() as u32;
    }
    workbook_stream.write_all(&headers).map_err(format_error)?;
    for sheet in &sheets {
        workbook_stream
            .write_all(&stream[sheet.stream.clone()])
            .map_err(format_error)?;
    }
    workbook_stream.flush().map_err(format_error)?;
    drop(workbook_stream);
    let workbook =
        rxls::Workbook::open(&canonical.into_inner().into_inner()).map_err(format_error)?;
    if workbook.text_truncated {
        return Err(CELL_LIMIT.into());
    }
    if workbook.sheets.len() != sheets.len() {
        return Err(INVALID_XLS.into());
    }
    for (sheet, expected) in workbook.sheets.iter().zip(sheets) {
        output.sheet(&sheet.name)?;
        if !sheet.is_worksheet {
            output.warnings.push(format!(
                "工作表 {:?} 的类型不包含可读取的表格单元格",
                sheet.name
            ));
            continue;
        }
        let cells: BTreeMap<_, _> = sheet
            .cells()
            .map(|(row, column, value)| ((row, u32::from(column)), value))
            .collect();
        let mut unresolved = false;
        for (position, is_formula) in expected.values {
            match cells.get(&position) {
                Some(rxls::Cell::Formula { formula, cached }) => {
                    output.cell(position, Some(xls_value(cached)?), Some(formula))?;
                }
                cached if is_formula => {
                    unresolved = true;
                    let value = cached.map(|cell| xls_value(cell)).transpose()?;
                    output.cell(position, value, Some("[公式]"))?;
                }
                Some(value) => output.cell(position, Some(xls_value(value)?), None)?,
                None => return Err(INVALID_XLS.into()),
            }
        }
        if unresolved {
            output.warnings.push(format!(
                "工作表 {:?} 中有公式无法恢复，已保留可用的缓存值",
                sheet.name
            ));
        }
    }
    Ok(())
}

fn xls_value(value: &rxls::Cell) -> Result<Value<'_>, String> {
    Ok(match value {
        rxls::Cell::Text(text) => Value::Text(text),
        rxls::Cell::Error(value) => Value::Literal(value),
        rxls::Cell::Number(value) | rxls::Cell::Date(value) => Value::Literal(value),
        rxls::Cell::Bool(value) => Value::Literal(value),
        rxls::Cell::Formula { .. } => return Err(INVALID_XLS.into()),
    })
}

// Scan BIFF record headers before the eager reader allocates its cell model.
// Value decoding, formula decompilation and continued records belong to rxls.
fn check_biff(stream: &[u8]) -> Result<(usize, Vec<BiffSheet>), String> {
    const BOF: u16 = 0x0809;
    const EOF: u16 = 0x000a;
    let mut offset = 0;
    let mut depth = 0;
    let mut offsets = Vec::new();
    let mut physical = HashMap::new();
    let mut globals = None;
    let mut sheet = BiffSheet::default();
    let mut cells = 0;
    while offset < stream.len() {
        if depth == 0
            && globals.is_some()
            && stream[offset] == 0
            && stream[offset..].iter().all(|&byte| byte == 0)
        {
            break;
        }
        let header = stream.get(offset..offset + 4).ok_or(INVALID_XLS)?;
        let kind = u16::from_le_bytes([header[0], header[1]]);
        let start = offset + 4;
        let end = start + usize::from(u16::from_le_bytes([header[2], header[3]]));
        let data = stream.get(start..end).ok_or(INVALID_XLS)?;
        match kind {
            BOF => {
                if depth == 0 {
                    sheet.stream.start = offset;
                }
                depth += 1;
            }
            EOF if depth != 0 => {
                depth -= 1;
                if depth == 0 {
                    sheet.stream.end = end;
                    if globals.is_none() {
                        globals = Some(end);
                    } else {
                        if physical.len() == MAX_SHEETS {
                            return Err(SHEET_LIMIT.into());
                        }
                        physical.insert(sheet.stream.start, std::mem::take(&mut sheet));
                    }
                }
            }
            _ if depth == 0 => return Err(INVALID_XLS.into()),
            0x002f if globals.is_none() => return Err("无法读取加密的 XLS 工作簿".into()),
            0x0085 if globals.is_none() && depth == 1 => {
                if offsets.len() == MAX_SHEETS {
                    return Err(SHEET_LIMIT.into());
                }
                let address = data.get(..4).ok_or(INVALID_XLS)?;
                offsets.push((
                    u32::from_le_bytes(address.try_into().map_err(|_| INVALID_XLS)?) as usize,
                    start,
                ));
            }
            // NUMBER, RK, MULRK, LABEL(SST), RSTRING, BOOLERR and FORMULA.
            0x0203 | 0x027e | 0x00bd | 0x0204 | 0x00fd | 0x00d6 | 0x0205 | 0x0006 | 0x0406
                if globals.is_some() && depth == 1 =>
            {
                let header = data.get(..4).ok_or(INVALID_XLS)?;
                let row = u32::from(u16::from_le_bytes([header[0], header[1]]));
                let column = u32::from(u16::from_le_bytes([header[2], header[3]]));
                let mut last = column;
                if kind == 0x00bd {
                    let tail = data.get(data.len() - 2..).ok_or(INVALID_XLS)?;
                    last = u32::from(u16::from_le_bytes([tail[0], tail[1]]));
                    if last < column || data.len() != 6 + 6 * (last - column + 1) as usize {
                        return Err(INVALID_XLS.into());
                    }
                }
                if last >= 256 {
                    return Err(INVALID_COORDINATE.into());
                }
                cells += (last - column + 1) as usize;
                if cells > MAX_CELLS {
                    return Err(CELL_LIMIT.into());
                }
                for column in column..=last {
                    sheet
                        .values
                        .insert((row, column), matches!(kind, 0x0006 | 0x0406));
                }
            }
            _ => (),
        }
        offset = end;
    }
    if depth != 0 || offsets.len() != physical.len() {
        return Err(INVALID_XLS.into());
    }
    let sheets = offsets
        .into_iter()
        .map(|(offset, address_field)| {
            let mut sheet = physical.remove(&offset).ok_or(INVALID_XLS)?;
            sheet.address_field = address_field;
            Ok::<_, &str>(sheet)
        })
        .collect::<Result<_, _>>()?;
    Ok((globals.ok_or(INVALID_XLS)?, sheets))
}

const OFFICE_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const TABLE_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const TEXT_NS: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const INVALID_ODS: &str = "无法读取 ODS 工作簿结构";

struct OdsCell {
    columns: Range<u32>,
    text_limit: usize,
    scalar: Option<String>,
    text: String,
    formula: Option<String>,
    is_string: bool,
    paragraphs: usize,
}

impl OdsCell {
    fn value(&self) -> Option<Value<'_>> {
        if self.is_string {
            return Some(Value::Text(self.scalar.as_deref().unwrap_or(&self.text)));
        }
        if let Some(value) = &self.scalar {
            return Some(Value::Literal(value));
        }
        (self.paragraphs > 0).then_some(Value::Text(&self.text))
    }

    fn append(&mut self, text: &str) -> Result<(), String> {
        if text.len() > self.text_limit - self.text.len() {
            return Err(OUTPUT_LIMIT.into());
        }
        self.text.push_str(text);
        Ok(())
    }
}

fn ods_attributes(
    tag: &BytesStart<'_>,
    resolver: &NamespaceResolver,
    namespace: &'static str,
    mut visit: impl FnMut(&str, String) -> Result<(), String>,
) -> Result<(), String> {
    for attr in tag.attributes() {
        let attr = attr.map_err(format_error)?;
        let (resolved, local) = resolver.resolve_attribute(attr.key);
        if resolved == ResolveResult::Bound(Namespace(namespace)) {
            let text = attr
                .normalized_value(XmlVersion::Implicit1_0)
                .map_err(format_error)?;
            visit(local.as_ref(), text.into_owned())?;
        }
    }
    Ok(())
}

fn ods_repeat(value: &str, max: u32) -> Result<u32, String> {
    value
        .parse::<u32>()
        .ok()
        .filter(|&count| count != 0 && count <= max)
        .ok_or_else(|| INVALID_COORDINATE.into())
}

fn extract_ods(content: &[u8], output: &mut Output) -> Result<(), String> {
    std::str::from_utf8(content).map_err(|_| "ODS XML 必须使用 UTF-8")?;
    let mut xml = NsReader::from_reader(content);
    xml.config_mut().expand_empty_elements = true;
    let mut depth = 0;
    let (mut spreadsheet, mut table, mut row, mut cell, mut paragraph) =
        (None, None, None, None, None);
    let (mut row_index, mut row_repeat, mut column_index) = (0, 1, 0);
    let mut row_cells: Vec<OdsCell> = Vec::new();
    let mut row_text_bytes = 0;
    let mut current: Option<OdsCell> = None;
    loop {
        let (namespace, event) = xml.read_resolved_event().map_err(format_error)?;
        match event {
            Event::Start(tag) => {
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err("电子表格 XML 嵌套过深".into());
                }
                let name = tag.local_name();
                let namespace = match namespace {
                    ResolveResult::Bound(namespace) => namespace,
                    ResolveResult::Unbound => continue,
                    ResolveResult::Unknown(_) => return Err(INVALID_ODS.into()),
                };
                match (namespace.as_ref(), name.as_ref()) {
                    (OFFICE_NS, "spreadsheet") if spreadsheet.is_none() => {
                        spreadsheet = Some(depth)
                    }
                    (TABLE_NS, "table") if spreadsheet == Some(depth - 1) => {
                        let mut name = None;
                        ods_attributes(&tag, xml.resolver(), TABLE_NS, |key, value| {
                            if key == "name" {
                                name = Some(value);
                            }
                            Ok(())
                        })?;
                        output.sheet(&name.ok_or(INVALID_ODS)?)?;
                        table = Some(depth);
                        row_index = 0;
                    }
                    (TABLE_NS, "table-row") if table.is_some() && row.is_none() => {
                        row = Some(depth);
                        row_repeat = 1;
                        column_index = 0;
                        ods_attributes(&tag, xml.resolver(), TABLE_NS, |key, value| {
                            if key == "number-rows-repeated" {
                                row_repeat = ods_repeat(&value, MAX_ROWS)?;
                            }
                            Ok(())
                        })?;
                        if row_repeat > MAX_ROWS - row_index {
                            return Err(INVALID_COORDINATE.into());
                        }
                    }
                    (TABLE_NS, "table-cell" | "covered-table-cell") if row == Some(depth - 1) => {
                        let mut repeat = 1;
                        let mut entry = OdsCell {
                            columns: 0..0,
                            text_limit: MAX_OUTPUT_BYTES - row_text_bytes,
                            scalar: None,
                            text: String::new(),
                            formula: None,
                            is_string: false,
                            paragraphs: 0,
                        };
                        ods_attributes(&tag, xml.resolver(), TABLE_NS, |key, value| {
                            match key {
                                "formula" => entry.formula = Some(value),
                                "number-columns-repeated" => {
                                    repeat = ods_repeat(&value, MAX_COLUMNS)?
                                }
                                _ => (),
                            }
                            Ok(())
                        })?;
                        ods_attributes(&tag, xml.resolver(), OFFICE_NS, |key, value| {
                            match key {
                                "string-value" => {
                                    entry.is_string = true;
                                    entry.scalar = Some(value);
                                }
                                "value-type" if value == "string" => entry.is_string = true,
                                "value" if value.parse::<f64>().is_ok() => {
                                    entry.scalar = Some(value)
                                }
                                "boolean-value"
                                    if matches!(value.as_str(), "0" | "1" | "true" | "false") =>
                                {
                                    entry.scalar = Some(
                                        if matches!(value.as_str(), "1" | "true") {
                                            "true"
                                        } else {
                                            "false"
                                        }
                                        .into(),
                                    );
                                }
                                "date-value" | "time-value" => {
                                    entry.is_string = true;
                                    entry.scalar = Some(value);
                                }
                                "value" | "boolean-value" => return Err(INVALID_ODS.into()),
                                _ => (),
                            }
                            Ok(())
                        })?;
                        if repeat > MAX_COLUMNS - column_index {
                            return Err(INVALID_COORDINATE.into());
                        }
                        entry.columns = column_index..column_index + repeat;
                        column_index += repeat;
                        current = Some(entry);
                        cell = Some(depth);
                    }
                    (TEXT_NS, "p") if cell == Some(depth - 1) => {
                        let entry = current.as_mut().ok_or(INVALID_ODS)?;
                        if entry.paragraphs != 0 {
                            entry.append("\n")?;
                        }
                        entry.paragraphs += 1;
                        paragraph = Some(depth);
                    }
                    (TEXT_NS, "s" | "tab" | "line-break") if paragraph.is_some() => {
                        let entry = current.as_mut().ok_or(INVALID_ODS)?;
                        match name.as_ref() {
                            "tab" => entry.append("\t")?,
                            "line-break" => entry.append("\n")?,
                            _ => {
                                let mut count = 1;
                                ods_attributes(&tag, xml.resolver(), TEXT_NS, |key, value| {
                                    if key == "c" {
                                        count =
                                            ods_repeat(&value, MAX_OUTPUT_BYTES as u32)? as usize;
                                    }
                                    Ok(())
                                })?;
                                if count > entry.text_limit - entry.text.len() {
                                    return Err(OUTPUT_LIMIT.into());
                                }
                                entry.text.extend(std::iter::repeat_n(' ', count));
                            }
                        }
                    }
                    _ => (),
                }
            }
            Event::Text(text) if paragraph.is_some() => current
                .as_mut()
                .ok_or(INVALID_ODS)?
                .append(&text.xml10_content())?,
            Event::CData(text) if paragraph.is_some() => current
                .as_mut()
                .ok_or(INVALID_ODS)?
                .append(&text.xml10_content())?,
            Event::GeneralRef(entity) if paragraph.is_some() => {
                let entry = current.as_mut().ok_or(INVALID_ODS)?;
                if let Some(character) = entity.resolve_char_ref().map_err(format_error)? {
                    entry.append(character.encode_utf8(&mut [0; 4]))?;
                } else {
                    let text = spreadsheet_xml::escape::resolve_xml_entity(entity.as_ref())
                        .ok_or(INVALID_ODS)?;
                    entry.append(text)?;
                }
            }
            Event::End(_) => {
                if paragraph == Some(depth) {
                    paragraph = None;
                }
                if cell == Some(depth) {
                    let entry = current.take().ok_or(INVALID_ODS)?;
                    if entry.value().is_some() || entry.formula.is_some() {
                        row_text_bytes += entry.text.len();
                        row_cells.push(entry);
                    }
                    cell = None;
                }
                if row == Some(depth) {
                    if !row_cells.is_empty() {
                        for row in row_index..row_index + row_repeat {
                            for entry in &row_cells {
                                for column in entry.columns.clone() {
                                    output.cell(
                                        (row, column),
                                        entry.value(),
                                        entry.formula.as_deref(),
                                    )?;
                                }
                            }
                        }
                        row_cells.clear();
                    }
                    row_text_bytes = 0;
                    row_index += row_repeat;
                    row = None;
                }
                if table == Some(depth) {
                    table = None;
                }
                if spreadsheet == Some(depth) {
                    spreadsheet = None;
                }
                depth -= 1;
            }
            Event::DocType(_) => return Err("电子表格 XML 包含不支持的文档类型声明".into()),
            Event::Eof if depth == 0 => return Ok(()),
            Event::Eof => return Err(INVALID_ODS.into()),
            _ => (),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use spreadsheet_zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};
    use std::fs::{self, OpenOptions};
    use std::sync::atomic::{AtomicU64, Ordering};

    fn extract_fixture(bytes: &[u8], extension: &str) -> Result<ExtractedAttachment, String> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "drawer-sheet-{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        file.write_all(bytes).unwrap();
        let result = extract(file, extension);
        fs::remove_file(path).unwrap();
        result
    }

    fn package(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, contents) in parts {
            zip.start_file(*name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn xlsx(worksheet: &str) -> Vec<u8> {
        package(&[
            (
                "[Content_Types].xml",
                r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/main.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/empty.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>"#,
            ),
            (
                "_rels/.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId0" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="订单 &amp; 价格" sheetId="1" r:id="rId1"/><sheet name="空表" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/main.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/empty.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" uniqueCount="1"><si><r><t>你好</t></r><r><t xml:space="preserve"> &amp; 原价</t></r></si></sst>"#,
            ),
            ("xl/worksheets/main.xml", worksheet),
            (
                "xl/worksheets/empty.xml",
                r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>"#,
            ),
        ])
    }

    fn section<'a>(result: &'a ExtractedAttachment, index: usize, name: &str) -> &'a str {
        let section = &result.sections[index];
        assert_eq!(section.label, name);
        let end = result
            .sections
            .get(index + 1)
            .map_or(result.text.len(), |section| section.offset as usize);
        let text = &result.text[section.offset as usize..end];
        assert!(text.starts_with(&format!("工作表 {name:?}\n")));
        text
    }

    #[test]
    fn xlsx_preserves_sparse_coordinates_shared_strings_formulas_and_sheet_offsets() {
        let workbook = xlsx(
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
            <dimension ref="B3:XFD1048576"/><sheetData>
            <row r="3"><c r="B3" t="s"><v>0</v></c><c r="D3"><v>12.5</v></c>
            <c r="E3"><f t="shared" si="999999999" ref="E3:E4">D3*2</f><v>999</v></c>
            <c r="F3"><f>10+1</f></c><c r="G3" t="inlineStr"><is><t>a&#xA;b</t></is></c></row>
            <row r="4"><c r="E4"><f t="shared" si="999999999"/><v>32</v></c></row>
            <row r="1048576"><c r="XFD1048576" t="b"><v>1</v></c></row></sheetData></worksheet>"#,
        );
        let result = extract_fixture(&workbook, ".XLSX").unwrap();
        assert_eq!(result.sections.len(), 2);
        assert_eq!(result.sections[0].offset, 0);
        let main = section(&result, 0, "订单 & 价格");
        assert!(main.contains("B3\t\"你好 & 原价\"\nD3\t12.5\n"), "{main}");
        assert!(main.contains("E3\t公式 \"D3*2\"\t缓存值 999\nF3\t公式 \"10+1\"\n"));
        assert!(main.contains("G3\t\"a\\nb\"\nE4\t公式 \"D4*2\"\t缓存值 32\n"));
        assert!(main.ends_with("XFD1048576\ttrue\n"));
        assert_eq!(section(&result, 1, "空表"), "工作表 \"空表\"\n");
        assert!(result.warnings.is_empty());
    }

    fn biff_record(bytes: &mut Vec<u8>, kind: u16, data: &[u8]) {
        bytes.extend(kind.to_le_bytes());
        bytes.extend((data.len() as u16).to_le_bytes());
        bytes.extend(data);
    }

    fn biff_bof(bytes: &mut Vec<u8>, kind: u16) {
        let mut record = [0; 16];
        record[..2].copy_from_slice(&0x0600u16.to_le_bytes());
        record[2..4].copy_from_slice(&kind.to_le_bytes());
        biff_record(bytes, 0x0809, &record);
    }

    fn biff_boundsheet(bytes: &mut Vec<u8>, name: &str, hidden: bool) -> usize {
        let address = bytes.len() + 4;
        let mut record = vec![
            0,
            0,
            0,
            0,
            u8::from(hidden),
            0,
            name.encode_utf16().count() as u8,
            1,
        ];
        record.extend(name.encode_utf16().flat_map(u16::to_le_bytes));
        biff_record(bytes, 0x0085, &record);
        address
    }

    #[test]
    fn xls_uses_tab_order_and_keeps_legacy_formula_caches() {
        let mut biff = Vec::new();
        biff_bof(&mut biff, 5);
        let main_pointer = biff_boundsheet(&mut biff, "旧表", false);
        let empty_pointer = biff_boundsheet(&mut biff, "Hidden", true);
        biff_record(&mut biff, 0x000a, &[]);
        let empty_address = biff.len() as u32;
        biff_bof(&mut biff, 0x10);
        biff_record(&mut biff, 0x000a, &[]);
        let main_address = biff.len() as u32;
        biff_bof(&mut biff, 0x10);
        let mut label = vec![3, 0, 2, 0, 0, 0, 2, 0, 1];
        label.extend("中文".encode_utf16().flat_map(u16::to_le_bytes));
        biff_record(&mut biff, 0x0204, &label);
        let mut formula = vec![3, 0, 3, 0, 0, 0];
        formula.extend(8.25f64.to_le_bytes());
        formula.extend([0; 6]);
        formula.extend([7, 0, 0x1e, 1, 0, 0x1e, 2, 0, 0x03]);
        biff_record(&mut biff, 0x0006, &formula);
        biff_record(&mut biff, 0x000a, &[]);
        biff[main_pointer..main_pointer + 4].copy_from_slice(&main_address.to_le_bytes());
        biff[empty_pointer..empty_pointer + 4].copy_from_slice(&empty_address.to_le_bytes());

        let mut cfb = cfb::CompoundFile::create(Cursor::new(Vec::new())).unwrap();
        cfb.create_stream("/Workbook")
            .unwrap()
            .write_all(&biff)
            .unwrap();
        let result = extract_fixture(&cfb.into_inner().into_inner(), "xls").unwrap();
        assert_eq!(result.sections.len(), 2);
        assert_eq!(
            section(&result, 0, "旧表"),
            "工作表 \"旧表\"\nC4\t\"中文\"\nD4\t公式 \"1+2\"\t缓存值 8.25\n"
        );
        assert_eq!(section(&result, 1, "Hidden"), "工作表 \"Hidden\"\n");
        assert!(result.warnings.is_empty());
    }

    fn ods(body: &str) -> Vec<u8> {
        let content = format!(
            r#"<o:document-content xmlns:o="{OFFICE_NS}" xmlns:t="{TABLE_NS}" xmlns:x="{TEXT_NS}"><o:body><o:spreadsheet>{body}</o:spreadsheet></o:body></o:document-content>"#
        );
        package(&[
            ("mimetype", "application/vnd.oasis.opendocument.spreadsheet"),
            ("content.xml", &content),
        ])
    }

    #[test]
    fn ods_expands_repeats_at_their_original_coordinates() {
        let result = extract_fixture(&ods(r#"<t:table t:name="资料 &amp; 数据">
            <t:table-row t:number-rows-repeated="3"/>
            <t:table-row t:number-rows-repeated="2">
                <t:covered-table-cell/><t:table-cell t:number-columns-repeated="2"/>
                <t:table-cell o:value-type="string"><x:p>甲<x:s x:c="2"/><x:span>&amp;乙</x:span></x:p><x:p>尾</x:p></t:table-cell>
                <t:table-cell t:number-columns-repeated="2" o:value-type="float" o:value="7.50" t:formula="of:=1+2"/>
            </t:table-row></t:table><t:table t:name="空"/>"#), "ods").unwrap();
        assert_eq!(result.sections.len(), 2);
        let sheet = section(&result, 0, "资料 & 数据");
        assert!(sheet.contains("D4\t\"甲  &乙\\n尾\"\nE4\t公式 \"of:=1+2\"\t缓存值 7.50\nF4\t公式"));
        assert!(sheet.contains("D5\t\"甲  &乙\\n尾\"\n"));
        assert_eq!(section(&result, 1, "空"), "工作表 \"空\"\n");
    }

    #[test]
    fn rejects_oversized_or_malformed_workbooks_explicitly() {
        let invalid = xlsx(r#"<worksheet><dimension ref="B2:A1"/><sheetData/></worksheet>"#);
        assert_eq!(
            extract_fixture(&invalid, "xlsx").err().unwrap(),
            INVALID_COORDINATE
        );
        let xlsx_part = "x".repeat(MAX_PART_BYTES as usize + 1);
        let large = package(&[("large.dat", &xlsx_part)]);
        assert_eq!(extract_fixture(&large, "xlsx").err().unwrap(), ZIP_LIMIT);
        assert!(
            extract_fixture(&vec![0; MAX_FILE_BYTES as usize + 1], "xls")
                .err()
                .unwrap()
                .contains("过大")
        );
        let repeated = ods(
            r#"<t:table t:name="Many"><t:table-row t:number-rows-repeated="200001"><t:table-cell o:value="1"/></t:table-row></t:table>"#,
        );
        assert_eq!(extract_fixture(&repeated, "ods").err().unwrap(), CELL_LIMIT);
        let spaces = ods(
            r#"<t:table t:name="Text"><t:table-row><t:table-cell><x:p><x:s x:c="3000000"/></x:p></t:table-cell><t:table-cell><x:p><x:s x:c="3000000"/></x:p></t:table-cell></t:table-row></t:table>"#,
        );
        assert_eq!(extract_fixture(&spaces, "ods").err().unwrap(), OUTPUT_LIMIT);
    }
}
