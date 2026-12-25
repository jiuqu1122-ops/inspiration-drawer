//! Deterministic readback. A model cannot provide a passing verification receipt.
use super::{turn_command, turn_runtime};
use crate::agent::{desktop_harness, AgentRuntimeState};
use crate::commands::chat_files::preview::paths;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::io::AsyncWriteExt;

const MAX_BYTES: u64 = 128 * 1024 * 1024;

// The SDK echoes the relative argument in a local_project write receipt. Pin the
// host-selected root at dispatch so a later project/permission change cannot
// redirect verification to a different file with the same name and contents.
fn local_project_binding(conversation: &str, root: &Path, reference: &str) -> Result<String, String> {
    let relative = paths::relative(reference)?;
    let path = paths::absolute(root)?.join(relative);
    let identity = json!(["local_project", conversation, path]);
    Ok(hex::encode(Sha256::digest(identity.to_string().as_bytes())))
}

pub(crate) fn bind_local_project_receipt(receipt: &mut Value, conversation: &str, root: &Path) {
    if !receipt["version"].as_str().is_some_and(|s| !s.is_empty())
        || !receipt["error"].is_null() || receipt["outcomeUnknown"] == true
    {
        return;
    }
    let Some(reference) = receipt["path"].as_str() else { return };
    let reference = reference.replace('\\', "/");
    let reference = reference.strip_prefix("./").unwrap_or(&reference);
    if let Ok(binding) = local_project_binding(conversation, root, reference) {
        receipt["localProjectRevision"] = json!(binding);
    }
}

fn checked_local_project_root(
    conversation: &str,
    root: PathBuf,
    reference: &str,
    kind: &str,
    binding: &str,
) -> Result<PathBuf, String> {
    if kind != "file" || local_project_binding(conversation, &root, reference)? != binding {
        return Err("本地写入回执与当前工作目录不匹配".into());
    }
    Ok(root)
}

fn artifact_reference_path(reference: &str, project: Option<&Path>) -> Result<PathBuf, String> {
    let input = Path::new(reference);
    if input.is_absolute() {
        return paths::absolute(input);
    }
    let relative = paths::relative(reference)?;
    let project = project.ok_or("相对路径验收需要当前会话已绑定本地项目")?;
    paths::absolute(&paths::absolute(project)?.join(relative))
}

fn artifact_format(path: &Path, requested: Option<&str>) -> Result<String, String> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if extension.is_empty() && requested.is_some_and(|format| matches!(format.to_ascii_lowercase().as_str(),"txt"|"bin")) {
        return Ok(requested.unwrap().to_ascii_lowercase());
    }
    if requested.is_some_and(|format| !format.eq_ignore_ascii_case(&extension)) {
        return Err("产物扩展名与请求格式不符".into());
    }
    Ok(extension)
}

#[tauri::command]
pub async fn desktop_runtime_verification_scope(
    window: WebviewWindow,
    app: AppHandle,
    conversation_id: String,
) -> Result<Value, String> {
    desktop_harness::validate_session(&window, &conversation_id)?;
    Ok(
        json!({"accountId":desktop_harness::automation_account_key(&app).await?,"conversationId":conversation_id}),
    )
}

struct XmlElement {
    namespace: Vec<u8>,
    local: Vec<u8>,
    depth: usize,
    attrs: HashMap<String, String>,
}
fn xml_elements(bytes: &[u8]) -> Option<Vec<XmlElement>> {
    use quick_xml::{events::Event, name::ResolveResult};
    std::str::from_utf8(bytes).ok()?;
    let mut reader = quick_xml::NsReader::from_reader(bytes);
    let mut depth = 0usize;
    let mut root = false;
    let mut elements = Vec::new();
    loop {
        let (namespace, event) = reader.read_resolved_event().ok()?;
        match event {
            Event::Start(ref element) | Event::Empty(ref element) => {
                if depth == 0 {
                    if root {
                        return None;
                    }
                    root = true;
                }
                if elements.len() >= 200_000 || depth >= 128 {
                    return None;
                }
                let namespace = match namespace {
                    ResolveResult::Bound(namespace) => namespace.as_ref().to_vec(),
                    ResolveResult::Unbound => Vec::new(),
                    ResolveResult::Unknown(_) => return None,
                };
                let mut attrs = HashMap::new();
                for attr in element.attributes() {
                    let attr = attr.ok()?;
                    if attr.key.as_ref() == b"xmlns" || attr.key.as_ref().starts_with(b"xmlns:") {
                        continue;
                    }
                    let (namespace, local) = reader.resolve_attribute(attr.key);
                    let key = match namespace {
                        ResolveResult::Bound(namespace) => format!(
                            "{{{}}}{}",
                            std::str::from_utf8(namespace.as_ref()).ok()?,
                            std::str::from_utf8(local.as_ref()).ok()?
                        ),
                        ResolveResult::Unbound => {
                            std::str::from_utf8(local.as_ref()).ok()?.to_owned()
                        }
                        ResolveResult::Unknown(_) => return None,
                    };
                    if attrs
                        .insert(
                            key,
                            attr.decode_and_unescape_value(reader.decoder())
                                .ok()?
                                .into_owned(),
                        )
                        .is_some()
                    {
                        return None;
                    }
                }
                elements.push(XmlElement {
                    namespace,
                    local: element.local_name().as_ref().to_vec(),
                    depth,
                    attrs,
                });
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                }
            }
            Event::End(_) => {
                if depth == 0 {
                    return None;
                }
                depth -= 1;
            }
            Event::Text(text) => {
                let text =
                    quick_xml::escape::unescape(std::str::from_utf8(text.as_ref()).ok()?).ok()?;
                if depth == 0 && !text.trim().is_empty() {
                    return None;
                }
            }
            Event::CData(_) if depth == 0 => return None,
            Event::DocType(_) => return None,
            Event::GeneralRef(reference) => {
                if depth == 0 {
                    return None;
                }
                let entity = format!("&{};", std::str::from_utf8(reference.as_ref()).ok()?);
                quick_xml::escape::unescape(&entity).ok()?;
            }
            Event::Eof => return (root && depth == 0).then_some(elements),
            _ => {}
        }
    }
}
fn xml_valid(bytes: &[u8]) -> bool {
    xml_elements(bytes).is_some()
}

const CT_NS: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const PKG_REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC_REL_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const STRICT_REL_NS: &str = "http://purl.oclc.org/ooxml/officeDocument/relationships";
fn local_xml(elements: &[XmlElement], local: &str, namespaces: &[&str]) -> bool {
    elements.first().is_some_and(|root| {
        root.depth == 0
            && root.local == local.as_bytes()
            && namespaces
                .iter()
                .any(|namespace| root.namespace == namespace.as_bytes())
    })
}
fn package_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 1024
        && !name.contains(['\\', ':', '\0'])
        && !name.starts_with('/')
        && name
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}
fn resolve_part(source: &str, target: &str) -> Option<String> {
    let target = target.split('#').next()?;
    if target.is_empty() || target.contains(['\\', ':', '\0', '?', '%']) {
        return None;
    }
    let mut parts = if target.starts_with('/') {
        Vec::new()
    } else {
        source
            .rsplit_once('/')
            .map(|(base, _)| base.split('/').collect())
            .unwrap_or_default()
    };
    for part in target.trim_start_matches('/').split('/') {
        match part {
            "" => return None,
            "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    let name = parts.join("/");
    package_name(&name).then_some(name)
}
struct PackageRelationship {
    id: String,
    kind: String,
    target: String,
    external: bool,
}
fn relationships(
    bytes: &[u8],
    source: &str,
    parts: &HashMap<String, Vec<u8>>,
) -> Option<Vec<PackageRelationship>> {
    let elements = xml_elements(bytes)?;
    if !local_xml(&elements, "Relationships", &[PKG_REL_NS]) {
        return None;
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for element in elements.iter().skip(1) {
        if element.depth != 1
            || element.local != b"Relationship"
            || element.namespace != PKG_REL_NS.as_bytes()
        {
            return None;
        }
        let id = element.attrs.get("Id")?.clone();
        let kind = element.attrs.get("Type")?.clone();
        let raw = element.attrs.get("Target")?;
        if id.is_empty() || kind.is_empty() || !seen.insert(id.clone()) {
            return None;
        }
        let external = match element.attrs.get("TargetMode").map(String::as_str) {
            None | Some("Internal") => false,
            Some("External") => true,
            _ => return None,
        };
        let target = if external {
            raw.clone()
        } else {
            let target = resolve_part(source, raw)?;
            if !parts.contains_key(&target) {
                return None;
            }
            target
        };
        result.push(PackageRelationship {
            id,
            kind,
            target,
            external,
        });
    }
    Some(result)
}
fn relationship_source(name: &str) -> Option<String> {
    if name == "_rels/.rels" {
        return Some(String::new());
    }
    let (base, tail) = name.rsplit_once("_rels/")?;
    if !base.is_empty() && !base.ends_with('/') {
        return None;
    }
    Some(format!("{}{}", base, tail.strip_suffix(".rels")?))
}
fn related_id(element: &XmlElement) -> Option<&str> {
    [DOC_REL_NS, STRICT_REL_NS].iter().find_map(|namespace| {
        element
            .attrs
            .get(&format!("{{{namespace}}}id"))
            .map(String::as_str)
    })
}
fn office_valid(bytes: &[u8], format: &str) -> bool {
    office_package(bytes, format).is_some()
}
fn office_package(bytes: &[u8], format: &str) -> Option<()> {
    let (main, root, namespace, strict_namespace, mime) = match format {
        "docx" => (
            "word/document.xml",
            "document",
            "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
            "http://purl.oclc.org/ooxml/wordprocessingml/main",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        "pptx" => (
            "ppt/presentation.xml",
            "presentation",
            "http://schemas.openxmlformats.org/presentationml/2006/main",
            "http://purl.oclc.org/ooxml/presentationml/main",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        ),
        "xlsx" => (
            "xl/workbook.xml",
            "workbook",
            "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
            "http://purl.oclc.org/ooxml/spreadsheetml/main",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        ),
        _ => return None,
    };
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).ok()?;
    if archive.len() > 4096 {
        return None;
    }
    let mut parts = HashMap::new();
    let mut aliases = HashSet::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).ok()?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_owned();
        if !package_name(&name) || !aliases.insert(name.to_ascii_lowercase()) {
            return None;
        }
        total = total
            .checked_add(entry.size())
            .filter(|total| *total <= 64 * 1024 * 1024)?;
        let mut data = Vec::new();
        Read::by_ref(&mut entry)
            .take(64 * 1024 * 1024 + 1)
            .read_to_end(&mut data)
            .ok()?;
        if data.len() as u64 != entry.size() || data.len() > 64 * 1024 * 1024 {
            return None;
        }
        if (name.ends_with(".xml") || name.ends_with(".rels")) && !xml_valid(&data) {
            return None;
        }
        parts.insert(name, data);
    }
    let content_types = xml_elements(parts.get("[Content_Types].xml")?)?;
    if !local_xml(&content_types, "Types", &[CT_NS]) {
        return None;
    }
    let mut defaults = HashMap::new();
    let mut overrides = HashMap::new();
    for element in content_types.iter().skip(1) {
        if element.depth != 1 || element.namespace != CT_NS.as_bytes() {
            return None;
        }
        let content_type = element.attrs.get("ContentType")?;
        if content_type.is_empty() {
            return None;
        }
        match element.local.as_slice() {
            b"Default" => {
                let extension = element.attrs.get("Extension")?.to_ascii_lowercase();
                if extension.is_empty()
                    || extension.contains(['.', '/', '\\', ':'])
                    || defaults.insert(extension, content_type.clone()).is_some()
                {
                    return None;
                }
            }
            b"Override" => {
                let name = element.attrs.get("PartName")?.strip_prefix('/')?;
                if !package_name(name)
                    || !parts.contains_key(name)
                    || overrides
                        .insert(name.to_owned(), content_type.clone())
                        .is_some()
                {
                    return None;
                }
            }
            _ => return None,
        }
    }
    if overrides.get(main).map(String::as_str) != Some(mime) {
        return None;
    }
    for name in parts
        .keys()
        .filter(|name| name.as_str() != "[Content_Types].xml")
    {
        if !overrides.contains_key(name)
            && !name.rsplit_once('.').is_some_and(|(_, extension)| {
                defaults.contains_key(&extension.to_ascii_lowercase())
            })
        {
            return None;
        }
    }
    let root_relationships = relationships(parts.get("_rels/.rels")?, "", &parts)?;
    let main_relationships: Vec<_> = root_relationships
        .iter()
        .filter(|relationship| {
            [
                format!("{DOC_REL_NS}/officeDocument"),
                format!("{STRICT_REL_NS}/officeDocument"),
            ]
            .contains(&relationship.kind)
        })
        .collect();
    if main_relationships.len() != 1
        || main_relationships[0].external
        || main_relationships[0].target != main
    {
        return None;
    }
    for (name, data) in parts.iter().filter(|(name, _)| name.ends_with(".rels")) {
        let source = relationship_source(name)?;
        if !source.is_empty() && !parts.contains_key(&source) {
            return None;
        }
        relationships(data, &source, &parts)?;
    }
    let main_xml = xml_elements(parts.get(main)?)?;
    if !local_xml(&main_xml, root, &[namespace, strict_namespace]) {
        return None;
    }
    if format == "docx" {
        if main_xml
            .iter()
            .filter(|element| {
                element.depth == 1
                    && element.local == b"body"
                    && [namespace.as_bytes(), strict_namespace.as_bytes()]
                        .contains(&element.namespace.as_slice())
            })
            .count()
            != 1
        {
            return None;
        }
    } else {
        let entries: Vec<_> = main_xml
            .iter()
            .filter(|element| {
                element.depth == 2
                    && element.local
                        == if format == "pptx" {
                            b"sldId".as_slice()
                        } else {
                            b"sheet".as_slice()
                        }
                    && [namespace.as_bytes(), strict_namespace.as_bytes()]
                        .contains(&element.namespace.as_slice())
            })
            .collect();
        if entries.is_empty() {
            return None;
        }
        let (base, file) = main.rsplit_once('/')?;
        let rels = relationships(
            parts.get(&format!("{base}/_rels/{file}.rels"))?,
            main,
            &parts,
        )?;
        let mut seen = HashSet::new();
        for entry in entries {
            let id = related_id(entry)?;
            if !seen.insert(id) {
                return None;
            }
            let relation = rels
                .iter()
                .find(|relationship| relationship.id == id && !relationship.external)?;
            let related = xml_elements(parts.get(&relation.target)?)?;
            let suffix = if format == "pptx" {
                "slide"
            } else {
                "worksheet"
            };
            let document_root = if format == "pptx" { "sld" } else { "worksheet" };
            if ![
                format!("{DOC_REL_NS}/{suffix}"),
                format!("{STRICT_REL_NS}/{suffix}"),
            ]
            .contains(&relation.kind)
                || !local_xml(&related, document_root, &[namespace, strict_namespace])
            {
                return None;
            }
        }
    }
    Some(())
}

const MAX_IMAGE_SIDE: u32 = 8192;
const MAX_IMAGE_ALLOC: u64 = 64 * 1024 * 1024;

#[derive(Debug, PartialEq)]
enum ImageIssue {
    Invalid,
    Limit,
    Unsupported,
}

impl From<screenshots::image::ImageError> for ImageIssue {
    fn from(error: screenshots::image::ImageError) -> Self {
        use screenshots::image::ImageError;
        match error {
            ImageError::Limits(_) => Self::Limit,
            ImageError::Unsupported(_) => Self::Unsupported,
            _ => Self::Invalid,
        }
    }
}

impl From<png::DecodingError> for ImageIssue {
    fn from(error: png::DecodingError) -> Self {
        match error {
            png::DecodingError::LimitsExceeded => Self::Limit,
            _ => Self::Invalid,
        }
    }
}

fn image_dimensions((width, height): (u32, u32)) -> Result<(), ImageIssue> {
    if width == 0 || height == 0 {
        Err(ImageIssue::Invalid)
    } else if width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE {
        Err(ImageIssue::Limit)
    } else {
        Ok(())
    }
}

fn decode_image(bytes: &[u8]) -> Result<(), ImageIssue> {
    use screenshots::image::{self, ImageDecoder, ImageFormat};
    // The generator supports 8K. Decode the original stream without requiring
    // an 8K RGBA allocation or using the separately cached UI thumbnail.
    let format = image::guess_format(bytes).map_err(|_| match bytes.get(4..12) {
        Some(b"ftypavif" | b"ftypavis" | b"ftypheic" | b"ftypmif1") => ImageIssue::Unsupported,
        _ => ImageIssue::Invalid,
    })?;
    if format == ImageFormat::Png {
        let mut decoder = png::Decoder::new_with_limits(bytes, png::Limits { bytes: MAX_IMAGE_ALLOC as usize });
        decoder.set_ignore_text_chunk(true);
        decoder.set_ignore_iccp_chunk(true);
        decoder.set_transformations(png::Transformations::EXPAND);
        image_dimensions(decoder.read_header_info()?.size())?;
        let mut reader = decoder.read_info()?;
        while reader.next_row()?.is_some() {}
        reader.finish()?;
        return Ok(());
    }
    if format == ImageFormat::Jpeg {
        let mut decoder = image::codecs::jpeg::JpegDecoder::new(bytes)?;
        image_dimensions(decoder.dimensions())?;
        // Leave room for the decoder's own temporary pixel buffer.
        if decoder.total_bytes() > MAX_IMAGE_ALLOC / 2 {
            decoder.scale(1024, 1024)?;
        }
        if decoder.total_bytes() > MAX_IMAGE_ALLOC {
            return Err(ImageIssue::Limit);
        }
        image::DynamicImage::from_decoder(decoder)?;
        return Ok(());
    }
    let mut reader = image::io::Reader::with_format(std::io::Cursor::new(bytes), format);
    let mut limits = image::io::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_SIDE);
    limits.max_image_height = Some(MAX_IMAGE_SIDE);
    limits.max_alloc = Some(MAX_IMAGE_ALLOC);
    reader.limits(limits);
    let image = reader.decode()?;
    image_dimensions((image.width(), image.height()))
}
fn svg_valid(bytes: &[u8]) -> bool {
    render_svg(bytes, 4096.0).is_some_and(|png| decode_image(&png).is_ok())
}

pub(crate) fn render_svg(bytes: &[u8], max_edge: f32) -> Option<Vec<u8>> {
    if bytes.len() > 8 * 1024 * 1024 {
        return None;
    }
    let elements = xml_elements(bytes)?;
    if elements.len() > 50_000 || !local_xml(&elements, "svg", &["http://www.w3.org/2000/svg"]) {
        return None;
    }
    // Do not silently certify an empty rendering after dropping an inaccessible
    // image. External/nested raster resources require their own scoped verifier.
    if elements.iter().any(|element| {
        element.local == b"image" || element.local == b"foreignObject" || element.local == b"script"
    }) {
        return None;
    }
    let mut options = resvg::usvg::Options::default();
    if elements.iter().any(|element| element.local == b"text") {
        options.fontdb_mut().load_system_fonts();
    }
    options.resources_dir = None;
    options.image_href_resolver.resolve_string = Box::new(|_, _| None);
    options.image_href_resolver.resolve_data = Box::new(|_, _, _| None);
    let tree = resvg::usvg::Tree::from_data(bytes, &options).ok()?;
    let size = tree.size();
    if !size.width().is_finite()
        || !size.height().is_finite()
        || size.width() <= 0.0
        || size.height() <= 0.0
        || size.width() > 8192.0
        || size.height() > 8192.0
    {
        return None;
    }
    let scale = (max_edge / size.width().max(size.height())).min(1.0);
    let width = (size.width() * scale).ceil().max(1.0) as u32;
    let height = (size.height() * scale).ceil().max(1.0) as u32;
    let mut pixmap = resvg::tiny_skia::Pixmap::new(width, height)?;
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    pixmap.encode_png().ok()
}

fn glb_envelope(bytes: &[u8]) -> bool {
    if bytes.len() < 20
        || bytes.get(..4) != Some(b"glTF")
        || u32::from_le_bytes(bytes[4..8].try_into().unwrap()) != 2
        || u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize != bytes.len()
    {
        return false;
    }
    let mut offset = 12usize;
    let mut chunks = 0;
    while offset < bytes.len() {
        let Some(header) = bytes.get(offset..offset.saturating_add(8)) else {
            return false;
        };
        let length = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        if length == 0
            || length % 4 != 0
            || chunks > 1
            || &header[4..] != if chunks == 0 { b"JSON" } else { b"BIN\0" }
        {
            return false;
        }
        let Some(end) = offset
            .checked_add(8)
            .and_then(|start| start.checked_add(length))
            .filter(|end| *end <= bytes.len())
        else {
            return false;
        };
        offset = end;
        chunks += 1;
    }
    chunks >= 1 && offset == bytes.len()
}
fn gltf_valid(bytes: &[u8], format: &str) -> Option<bool> {
    if (format == "glb" && !glb_envelope(bytes)) || (format == "gltf" && bytes.starts_with(b"glTF"))
    {
        return Some(false);
    }
    let Ok(gltf) = gltf::Gltf::from_slice(bytes) else {
        return Some(false);
    };
    for buffer in gltf.buffers() {
        match buffer.source() {
            gltf::buffer::Source::Bin => {
                let Some(blob) = gltf.blob.as_ref() else {
                    return Some(false);
                };
                if buffer.length() > blob.len() || blob.len() - buffer.length() > 3 {
                    return Some(false);
                }
            }
            gltf::buffer::Source::Uri(uri) => {
                let Some((header, payload)) = uri
                    .strip_prefix("data:")
                    .and_then(|uri| uri.split_once(','))
                else {
                    return None;
                };
                if ![
                    "application/octet-stream;base64",
                    "application/gltf-buffer;base64",
                ]
                .contains(&header)
                {
                    return None;
                }
                use base64::Engine;
                let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload) else {
                    return Some(false);
                };
                if bytes.len() != buffer.length() {
                    return Some(false);
                }
            }
        }
    }
    for view in gltf.views() {
        if view
            .offset()
            .checked_add(view.length())
            .is_none_or(|end| end > view.buffer().length())
        {
            return Some(false);
        }
    }
    Some(true)
}

fn stream_artifact(kind: &str, format: &str, size: u64) -> Result<bool, String> {
    // Archives only need a nonempty, readable file and a revision. Do not
    // inflate members or treat a ZIP-based Office document as an archive.
    let archive = kind == "file" && matches!(format, "zip" | "7z" | "rar" | "tar" | "tgz" | "gz");
    if archive && size == 0 {
        return Err("归档文件为空".into());
    }
    // Decoder budgets never prevent us from verifying the file's bytes.
    Ok(size > MAX_BYTES || archive || (kind != "image" && media_format(format)))
}

fn file_evidence(reference: &str, file: &mut File, format: &str, kind: &str) -> Result<Value, String> {
    let info = file.metadata().map_err(|_| "无法读取产物状态")?;
    if !info.is_file() {
        return Err("产物不是常规文件".into());
    }
    let stream = stream_artifact(kind, format, info.len())?;
    file.seek(SeekFrom::Start(0)).map_err(|_| "无法读取产物")?;
    if stream {
        let mut hash = Sha256::new();
        let mut count = 0u64;
        let mut buffer = [0u8; 65_536];
        loop {
            let size = file.read(&mut buffer).map_err(|_| "产物读取未完成")?;
            if size == 0 {
                break;
            }
            count += size as u64;
            if count > info.len() {
                return Err("产物在验收中发生变化".into());
            }
            hash.update(&buffer[..size]);
        }
        if count != info.len() {
            return Err("产物在验收中发生变化".into());
        }
        return Ok(json!({"reference":reference,"observedRevision":hex::encode(hash.finalize()),"exists":true,"readable":true,"format":format}));
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "产物读取未完成")?;
    if bytes.len() as u64 != info.len() || bytes.len() as u64 > MAX_BYTES {
        return Err("产物在验收中发生变化".into());
    }
    if kind == "image" || (kind == "file" && matches!(format, "png" | "jpg" | "jpeg" | "gif" | "webp")) {
        // Hash and decode exactly the same bytes. A read error or unsupported
        // decoder is not a negative pixel check, and cannot authorize success.
        let mut evidence = json!({"reference":reference,"observedRevision":hex::encode(Sha256::digest(&bytes)),
            "exists":true,"readable":true,"format":format});
        let field = if kind == "image" { "decodable" } else { "parsed" };
        let decoded = if format == "svg" {
            svg_valid(&bytes).then_some(()).ok_or(ImageIssue::Invalid)
        } else {
            decode_image(&bytes)
        };
        evidence[field] = match decoded {
            Ok(()) => json!(true),
            Err(ImageIssue::Invalid) => json!(false),
            Err(issue) => {
                evidence["imageProbeCode"] = json!(match issue {
                    ImageIssue::Limit => "IMAGE_DECODE_LIMIT",
                    _ => "IMAGE_DECODER_UNSUPPORTED",
                });
                Value::Null
            }
        };
        return Ok(evidence);
    }
    let pdf = (format == "pdf").then(|| super::pdf::load(&bytes)).flatten();
    let parsed = match format {
        "pdf" => pdf.is_some(),
        "docx" | "pptx" | "xlsx" => office_valid(&bytes, format),
        "json" => serde_json::from_slice::<Value>(&bytes).is_ok(),
        "glb" | "gltf" => match gltf_valid(&bytes, format) {
            Some(valid) => valid,
            None => {
                return Ok(
                    json!({"reference":reference,"observedRevision":hex::encode(Sha256::digest(&bytes)),"exists":true,"readable":true,"format":format,"probeUnavailable":true}),
                )
            }
        },
        "xml" | "svg" => xml_valid(&bytes),
        "txt" | "md" | "mdx" | "csv" | "tsv" | "html" | "htm" | "css" | "scss" | "sass"
        | "less" | "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "py" | "pyi" | "rs" | "toml"
        | "yaml" | "yml" | "ini" | "cfg" | "conf" | "log" | "sh" | "ps1" | "bat" | "cmd" | "c"
        | "h" | "cpp" | "hpp" | "cs" | "java" | "kt" | "swift" | "go" | "rb" | "sql" | "vue"
        | "svelte" | "prisma" | "jsonc" => std::str::from_utf8(&bytes).is_ok(),
        _ => {
            return Ok(
                json!({"reference":reference,"observedRevision":hex::encode(Sha256::digest(&bytes)),"exists":true,"readable":true,"format":format}),
            )
        }
    };
    let mut evidence = json!({"reference":reference,"observedRevision":hex::encode(Sha256::digest(&bytes)),"exists":true,"readable":true,"format":format,"parsed":parsed});
    if let Some(count) = pdf.as_ref().and_then(super::pdf::image_count) {
        evidence["embeddedImageCount"] = json!(count);
    }
    Ok(evidence)
}

/// Enrich only the actual Native Office receipt, never a model-authored pathname.
pub(crate) async fn document_receipts(result: &mut Value) {
    if result["source"] != "dsh-native" || !matches!(result["nativeTool"].as_str(), Some("present" | "document_convert")) { return; }
    let Some(files) = result["files"].as_array_mut() else { return; };
    for file in files {
        let Some(path) = file["path"].as_str().map(PathBuf::from).filter(|path| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))) else { continue; };
        // Reject links and pin the bytes throughout the parser readback.
        let evidence = tauri::async_runtime::spawn_blocking(move || {
            let _held = paths::lock_directories(path.parent()?, false).ok()?;
            let mut source = paths::open_result_file(&path).ok()?;
            file_evidence(path.to_str()?, &mut source, "pdf", "file").ok()
        }).await.ok().flatten();
        if let Some(count) = evidence.as_ref().and_then(|value| value["embeddedImageCount"].as_u64()) {
            file["embeddedImageCount"] = json!(count);
        }
    }
}

fn media_format(format: &str) -> bool { matches!(format,"mp4"|"m4v"|"mov"|"webm"|"mkv"|"avi"|"mp3"|"wav"|"m4a"|"aac"|"flac"|"ogg"|"opus") }

async fn file_probe(app: &AppHandle, path: &Path, kind: &str, revision: Option<&str>) -> Result<Value, String> {
    let runtime = turn_runtime(app).ok_or("原生文件验收组件不可用")?;
    let temporary = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位验收目录")?
        .join("dsh-verification");
    std::fs::create_dir_all(&temporary).map_err(|_| "无法准备验收目录")?;
    let mut child = turn_command(&runtime, &temporary)
        .arg(runtime.join("verify-artifact.mjs"))
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "无法启动只读文件验收")?;
    let mut request = json!({"kind":kind,"path":path});
    if let Some(revision)=revision {request["expectedSha256"]=json!(revision);}
    let input=serde_json::to_vec(&request).map_err(|_| "验收路径无效")?;
    let mut stdin = child.stdin.take().ok_or("验收通道不可用")?;
    let exchange = async {
        stdin
            .write_all(&input)
            .await
            .map_err(|_| "无法发送验收范围")?;
        stdin.shutdown().await.map_err(|_| "无法关闭验收输入")?;
        drop(stdin);
        let output = child
            .wait_with_output()
            .await
            .map_err(|_| "原生文件验收未完成")?;
        if output.stdout.len() > 16_384 {
            return Err("原生文件验收回执过大".to_owned());
        }
        serde_json::from_slice::<Value>(&output.stdout).map_err(|_| "原生文件验收回执无效".to_owned())
    };
    tokio::time::timeout(Duration::from_secs(55), exchange)
        .await
        .map_err(|_| "原生文件只读验收超时".to_owned())?
}

fn video_probe(path: &Path) -> Result<Value, String> {
    let ffprobe = crate::bundled_media_tool_path("ffprobe")?;
    let ffmpeg = crate::bundled_media_tool_path("ffmpeg")?;
    if !ffprobe.is_file() || !ffmpeg.is_file() {
        return Ok(json!({"probeUnavailable":true}));
    }
    let Some(demuxer) = video_demuxer(path) else {
        return Ok(json!({"probeUnavailable":true}));
    };
    let mut command = Command::new(ffprobe);
    video_input_options(&mut command, demuxer);
    command
        .args([
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height:format=duration",
            "-of",
            "json",
        ])
        .arg(path);
    let text = crate::run_hidden_command_with_timeout(
        &mut command,
        "视频只读信息验收",
        Duration::from_secs(10),
    )?;
    if text.len() > 65_536 {
        return Err("视频信息回执过大".into());
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| "视频信息无效")?;
    let width = value["streams"][0]["width"].as_u64().unwrap_or(0);
    let height = value["streams"][0]["height"].as_u64().unwrap_or(0);
    let valid = width > 0
        && height > 0
        && width <= 8192
        && height <= 8192
        && width
            .checked_mul(height)
            .is_some_and(|pixels| pixels <= 16 * 1024 * 1024);
    if !valid {
        return Ok(json!({"playable":false}));
    }
    let mut command = Command::new(ffmpeg);
    video_input_options(&mut command, demuxer);
    command.args(["-nostdin", "-i"]).arg(path).args([
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-an",
        "-f",
        "null",
        "-",
    ]);
    let playable = crate::run_hidden_command_with_timeout(
        &mut command,
        "视频首帧解码验收",
        Duration::from_secs(10),
    )
    .is_ok();
    Ok(json!({"playable":playable}))
}
fn video_demuxer(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" | "mov" => Some("mov"),
        "webm" | "mkv" => Some("matroska"),
        "avi" => Some("avi"),
        _ => None,
    }
}
fn video_input_options(command: &mut Command, demuxer: &str) {
    // Never autodetect a playlist/concat demuxer from attacker-controlled bytes.
    // MOV data references stay disabled, so a checked main file cannot cause
    // file-protocol reads of neighboring or absolute external payloads.
    command.args([
        "-v",
        "error",
        "-max_alloc",
        "67108864",
        "-threads",
        "1",
        "-probesize",
        "16777216",
        "-analyzeduration",
        "5000000",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        demuxer,
        "-f",
        demuxer,
    ]);
    if demuxer == "mov" {
        command.args(["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
}

// A workspace archive and a live scene export use the same independent decoder.
// A readable, empty 3DM is not evidence that a model was delivered.
fn apply_3dm_readback(evidence: &mut Value, readback: &Value) {
    let verified = readback["ok"] == true
        && readback["readbackVerified"] == true
        && readback["parsed"] == true
        && evidence["observedRevision"].is_string()
        && readback["observedRevision"] == evidence["observedRevision"];
    evidence["parsed"] = json!(verified);
    evidence["readbackVerified"] = json!(verified);
    if verified {
        evidence["readbackRevision"] = readback["observedRevision"].clone();
        evidence["geometryValid"] = json!(readback["geometryValid"] == true
            && readback["objectCount"].as_u64().is_some_and(|count| count > 0));
    }
}

#[tauri::command]
pub async fn desktop_runtime_verify_artifact(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AgentRuntimeState>,
    conversation_id: String,
    reference: String,
    kind: String,
    format: Option<String>,
    expected_revision: Option<String>,
    local_project_revision: Option<String>,
) -> Result<Value, String> {
    desktop_harness::validate_session(&window, &conversation_id)?;
    if !matches!(kind.as_str(), "file" | "image" | "video" | "rhino") {
        return Err("不支持的验收类型".into());
    }
    let account = desktop_harness::automation_account_key(&app).await?;
    let permission = desktop_harness::desktop_harness_permission(
        window.clone(),
        app.clone(),
        state.clone(),
        conversation_id.clone(),
        None,
    )?;
    let mut project =
        desktop_harness::desktop_harness_project(window, app.clone(), state, conversation_id.clone())?;
    if let Some(binding) = local_project_revision.as_deref() {
        let root = desktop_harness::local_project_root(&app, &conversation_id, permission, project)?;
        project = Some(checked_local_project_root(&conversation_id, root, &reference, &kind, binding)?);
    }
    let path = artifact_reference_path(&reference, project.as_deref())?;
    let mut roots = crate::result_storage::chat_roots(&app)?;
    roots.push(crate::get_user_data_dir(&app).join("generated"));
    if local_project_revision.is_none() {
        roots.push(super::authoring_directory(&app, &account, &conversation_id)?);
    }
    // Generated chat media uses the user's registered web-image/media cache
    // when a custom result directory has not been selected. This is an existing
    // host setting, never a root supplied by a model or verification request.
    if matches!(kind.as_str(), "image" | "video") {
        roots.push(crate::read_web_image_cache_dir(&app));
    }
    if let Some(custom) = crate::result_storage::custom(&app)? {
        roots.push(custom);
    }
    if let Some(project) = project {
        roots.push(project);
    }
    let _directories = paths::lock_directories(path.parent().ok_or("验收路径无效")?, false)?;
    let missing = std::fs::symlink_metadata(&path)
        .err()
        .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    let canonical = if missing {
        paths::absolute(
            &std::fs::canonicalize(path.parent().ok_or("验收路径无效")?)
                .map_err(|_| "无法解析产物父目录")?
                .join(path.file_name().ok_or("验收路径无效")?),
        )?
    } else {
        paths::absolute(&std::fs::canonicalize(&path).map_err(|_| "无法解析产物路径")?)?
    };
    let allowed = permission == desktop_harness::HarnessPermission::Full
        || roots.iter().any(|root| {
            std::fs::canonicalize(root)
                .ok()
                .and_then(|root| paths::absolute(&root).ok())
                .is_some_and(|root| canonical.starts_with(root))
        }) || crate::commands::chat_files::is_native_delivered_file(&app,&conversation_id,&account,&canonical)?;
    if !allowed {
        return Err("产物不在当前项目或已登记结果目录内".into());
    }
    let extension = artifact_format(&canonical, format.as_deref())?;
    if missing {
        return Ok(
            json!({"reference":reference,"observedRevision":"missing","exists":false,"readable":false,"format":extension,"parsed":false}),
        );
    }
    let mut file = paths::open_result_file(&path)?;
    let read_reference = reference.clone();
    let actual_format = extension.clone();
    let read_kind = kind.clone();
    let generation = (kind == "image" && expected_revision.is_none())
        .then(|| (app.clone(), account.clone(), conversation_id.clone(), canonical.clone()));
    let (mut evidence, _file_guard) = tauri::async_runtime::spawn_blocking(move || {
        let evidence = file_evidence(&read_reference, &mut file, &actual_format, &read_kind)?;
        // A missed optional review must never cause a paid generation to be replayed.
        if let Some((app, account, session, path)) = generation {
            let _ = super::generated::remember(&app, &account, &session, path, &evidence);
        }
        Ok::<_, String>((evidence, file))
    })
    .await
    .map_err(|_| "产物读取失败")??;
    if kind == "rhino" || (kind == "file" && extension == "3dm") {
        // A protected native delivery can have a different representation
        // in Rhino and in the desktop host. Reuse the native final-path
        // readback only for the exact public bytes pinned by this probe.
        #[cfg(windows)]
        let paired = if kind == "rhino" && extension == "3dm" {
            crate::rhino_official_draft::protected_delivery_evidence(
                &app, &account, &conversation_id, &canonical,
                _file_guard.metadata().map_err(|_| "无法读取 3DM 交付文件状态")?.len(),
                evidence["observedRevision"].as_str().ok_or("缺少 3DM 交付文件摘要")?,
            )?
        } else { None };
        #[cfg(not(windows))]
        let paired: Option<Value> = None;
        let readback = match paired {
            Some(proof) => proof,
            None => file_probe(&app, &canonical,"rhino",None).await?,
        };
        apply_3dm_readback(&mut evidence, &readback);
    } else if kind != "image" && (matches!(extension.as_str(),"step"|"stp") || media_format(&extension)) {
        let probe_kind=if matches!(extension.as_str(),"step"|"stp") {"cad"} else {"media"};
        let readback=file_probe(&app,&canonical,probe_kind,evidence["observedRevision"].as_str()).await?;
        if readback["ok"]==true && readback["observedRevision"]==evidence["observedRevision"] {
            evidence["parsed"]=json!(true);
            if probe_kind=="cad" {evidence["geometryValid"]=readback["valid"].clone();}
            else {evidence["playable"]=readback["playable"].clone();}
        } else {evidence["parsed"]=json!(false);evidence["playable"]=json!(false);}
    } else if kind == "video" {
        let path = canonical.clone();
        let video = tauri::async_runtime::spawn_blocking(move || video_probe(&path))
            .await
            .map_err(|_| "视频验收未完成")??;
        if let Some(playable) = video.get("playable") {
            evidence["playable"] = playable.clone();
        }
    }
    if expected_revision
        .as_deref()
        .is_some_and(|expected| evidence["observedRevision"] != expected)
    {
        evidence["revisionMismatch"] = json!(true);
    }
    if !crate::commands::license::cached_cloud_account_key_matches(&account) {
        return Err("钱包账户已切换，验收已停止".into());
    }
    Ok(evidence)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn local_project_write_without_a_selected_project_uses_only_the_receipted_root() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let workspace = temp.path().join("session");
        for root in [&home, &workspace] {
            std::fs::create_dir_all(root.join("Desktop")).unwrap();
            for extension in ["pyw", "bat"] {
                let reference = format!("Desktop/notes.{extension}");
                let bytes = b"synthetic fixture only";
                std::fs::write(root.join(&reference), bytes).unwrap();
                let mut receipt = json!({"path":format!(r".\Desktop\notes.{extension}"),"version":"v1"});
                bind_local_project_receipt(&mut receipt, "session-A", root);
                let binding = receipt["localProjectRevision"].as_str().unwrap();
                let check = |session, root: &Path, path, kind| {
                    checked_local_project_root(session, root.to_owned(), path, kind, binding)
                };
                let base = check("session-A", root, &reference, "file").unwrap();
                let path = artifact_reference_path(&reference, Some(&base)).unwrap();
                let mut file = paths::open_result_file(&path).unwrap();
                let read = file_evidence(&reference, &mut file, extension, "file").unwrap();
                assert_eq!(read["reference"], reference);
                assert_eq!(read["observedRevision"], hex::encode(Sha256::digest(bytes)));
                assert!(check("session-B", root, &reference, "file").is_err());
                assert!(check("session-A", temp.path(), &reference, "file").is_err());
                assert!(check("session-A", root, "Desktop/other.pyw", "file").is_err());
                assert!(check("session-A", root, &reference, "image").is_err());
                assert!(artifact_reference_path(&reference, None).is_err());
            }
        }
        for mut receipt in [
            json!({"path":"../outside.pyw","version":"v1"}),
            json!({"path":"C:/outside.pyw","version":"v1"}),
            json!({"path":"Desktop/notes.bat:stream","version":"v1"}),
            json!({"path":"Desktop/notes.pyw","version":"v1","outcomeUnknown":true}),
            json!({"path":"Desktop/notes.pyw","version":"v1","error":"failed"}),
            json!({"path":"Desktop/notes.pyw"}),
        ] {
            bind_local_project_receipt(&mut receipt, "session-A", &home);
            assert!(receipt.get("localProjectRevision").is_none());
        }
    }

    #[cfg(windows)]
    #[test]
    fn relative_artifacts_are_bound_to_the_project_and_cannot_escape_or_change_format() {
        let project = Path::new(r"E:\bound-project");
        assert_eq!(
            artifact_reference_path("src/main.ts", Some(project)).unwrap(),
            project.join(r"src\main.ts")
        );
        assert!(artifact_reference_path("src/main.ts", None).is_err());
        for reference in [
            "../private.txt",
            r"..\private.txt",
            "src/../../private.txt",
            r"C:private.txt",
            r"\\server\share\file.txt",
            "src/file.txt:secret",
        ] {
            assert!(
                artifact_reference_path(reference, Some(project)).is_err(),
                "{reference}"
            );
        }
        assert_eq!(
            artifact_format(Path::new("Dockerfile"), Some("txt")).unwrap(),
            "txt"
        );
        assert!(artifact_format(Path::new("output.json"), Some("txt")).is_err());
        assert!(artifact_format(Path::new("output"), Some("pdf")).is_err());
    }
    #[test]
    fn large_deliveries_stream_without_raising_decoder_limits() {
        let limit = 512 * 1024 * 1024;
        for name in ["A.ZIP", "A.7Z", "A.rar", "A.tar", "A.TgZ", "A.tar.gz"] {
            let format = artifact_format(Path::new(name), None).unwrap();
            assert!(stream_artifact("file", &format, MAX_BYTES + 1).unwrap());
            assert!(stream_artifact("file", &format, limit).unwrap());
            assert!(stream_artifact("file", &format, limit + 1).unwrap());
            assert!(stream_artifact("file", &format, 0).is_err());
            assert!(stream_artifact("image", &format, MAX_BYTES + 1).unwrap());
        }
        for format in ["xlsx", "pptx", "docx", "pdf", "png", "json", "bin"] {
            assert!(!stream_artifact("file", format, MAX_BYTES).unwrap());
            assert!(stream_artifact("file", format, MAX_BYTES + 1).unwrap());
            assert!(stream_artifact("file", format, 5_u64 << 30).unwrap());
        }
        assert!(stream_artifact("video", "mp4", limit).unwrap());
        assert!(stream_artifact("video", "mp4", limit + 1).unwrap());
    }

    #[test]
    fn archive_evidence_hashes_all_chunks_without_claiming_member_validation() {
        use std::io::Write;
        let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        archive.start_file("example.bin", options).unwrap();
        archive.write_all(&vec![7; 150_000]).unwrap();
        let bytes = archive.finish().unwrap().into_inner();
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(&bytes).unwrap();
        let actual = file_evidence("example.zip", &mut file, "zip", "file").unwrap();
        assert_eq!(actual["observedRevision"], hex::encode(Sha256::digest(&bytes)));
        assert_eq!(actual["readable"], true);
        assert!(actual.get("parsed").is_none());
    }

    #[test]
    fn parser_rejects_malformed_artifacts_and_hashes_actual_bytes() {
        assert!(!xml_valid(b"<root><unclosed>"));
        assert!(!xml_valid(b"<one/><two/>"));
        assert!(xml_valid(b"<root><child/></root>"));
        assert!(!office_valid(b"not-a-zip", "pptx"));
        let mut file = tempfile::tempfile().unwrap();
        use std::io::Write;
        file.write_all(br#"{"real":true}"#).unwrap();
        let result = file_evidence("output.json", &mut file, "json", "file").unwrap();
        assert_eq!(result["parsed"], true);
        assert_eq!(
            result["observedRevision"],
            hex::encode(Sha256::digest(br#"{"real":true}"#))
        );
    }

    fn office_fixture(format: &str) -> Vec<(String, Vec<u8>)> {
        let (main,ns,mime,document)=match format{
            "docx"=>("word/document.xml","http://schemas.openxmlformats.org/wordprocessingml/2006/main","application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml","<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>Actual document</w:t></w:r></w:p></w:body></w:document>".to_owned()),
            "pptx"=>("ppt/presentation.xml","http://schemas.openxmlformats.org/presentationml/2006/main","application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",format!("<p:presentation xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" xmlns:r=\"{DOC_REL_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>")),
            _=>("xl/workbook.xml","http://schemas.openxmlformats.org/spreadsheetml/2006/main","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",format!("<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"{DOC_REL_NS}\"><sheets><sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>")),
        };
        let mut entries=vec![("[Content_Types].xml".to_owned(),format!("<Types xmlns=\"{CT_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/{main}\" ContentType=\"{mime}\"/></Types>").into_bytes()),("_rels/.rels".into(),format!("<Relationships xmlns=\"{PKG_REL_NS}\"><Relationship Id=\"root\" Type=\"{DOC_REL_NS}/officeDocument\" Target=\"{main}\"/></Relationships>").into_bytes()),(main.into(),document.into_bytes())];
        if format != "docx" {
            let (base, file) = main.rsplit_once('/').unwrap();
            let (target, kind, root) = if format == "pptx" {
                ("slides/slide1.xml", "slide", "sld")
            } else {
                ("worksheets/sheet1.xml", "worksheet", "worksheet")
            };
            entries.push((format!("{base}/_rels/{file}.rels"),format!("<Relationships xmlns=\"{PKG_REL_NS}\"><Relationship Id=\"rId1\" Type=\"{DOC_REL_NS}/{kind}\" Target=\"{target}\"/></Relationships>").into_bytes()));
            entries.push((
                format!("{base}/{target}"),
                format!("<{root} xmlns=\"{ns}\"/>").into_bytes(),
            ));
        }
        entries
    }
    fn package(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
        use std::io::Write;
        let mut archive = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, bytes) in entries {
            archive
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(bytes).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }
    #[test]
    fn genuine_office_roots_content_types_and_relationship_targets_are_required() {
        for format in ["docx", "pptx", "xlsx"] {
            let entries = office_fixture(format);
            assert!(office_valid(&package(&entries), format), "{format}");
            let mut wrong = entries.clone();
            wrong[2].1 = b"<root/>".to_vec();
            assert!(!office_valid(&package(&wrong), format));
            let mut missing = entries.clone();
            missing.remove(1);
            assert!(!office_valid(&package(&missing), format));
            let mut bad_type = entries.clone();
            bad_type[0].1 = String::from_utf8(bad_type[0].1.clone())
                .unwrap()
                .replace("main+xml", "wrong+xml")
                .into_bytes();
            assert!(!office_valid(&package(&bad_type), format));
            let mut fake = vec![
                ("[Content_Types].xml".into(), b"<root/>".to_vec()),
                (entries[2].0.clone(), b"<root/>".to_vec()),
            ];
            assert!(!office_valid(&package(&fake), format));
            fake.clear();
            if format != "docx" {
                let mut broken = entries.clone();
                broken.pop();
                assert!(!office_valid(&package(&broken), format));
            }
        }
        assert!(!xml_valid(
            br#"<!DOCTYPE root SYSTEM "file:///private.xml"><root/>"#
        ));
        assert!(!xml_valid(b"<root>&unknown;</root>"));
    }
    #[test]
    fn archive_requires_matching_readback_and_nonempty_valid_geometry() {
        let mut readback = json!({"ok":true,"parsed":true,"observedRevision":"pinned",
            "readbackVerified":true,"geometryValid":true,"objectCount":2});
        let check = |probe: &Value| {
            let mut evidence = json!({"observedRevision":"pinned"});
            apply_3dm_readback(&mut evidence, probe);
            evidence
        };
        assert_eq!(check(&readback)["geometryValid"], true);
        assert_eq!(check(&readback)["readbackRevision"], "pinned");
        readback["objectCount"] = json!(0);
        assert_eq!(check(&readback)["geometryValid"], false);
        readback["objectCount"] = json!(2);
        readback["geometryValid"] = json!(false);
        assert_eq!(check(&readback)["geometryValid"], false);
        readback["observedRevision"] = json!("changed");
        assert_eq!(check(&readback)["readbackVerified"], false);
        assert_eq!(check(&readback)["parsed"], false);
    }
    #[test]
    fn image_validation_really_decodes_pixels_and_bounds_svg_resources() {
        use screenshots::image;
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(2, 2)
            .write_to(&mut png, image::ImageOutputFormat::Png)
            .unwrap();
        assert_eq!(decode_image(png.get_ref()), Ok(()));
        assert_eq!(decode_image(b"not-a-png"), Err(ImageIssue::Invalid));
        for cut in [png.get_ref().len() / 2, png.get_ref().len() - 8] {
            assert_eq!(decode_image(&png.get_ref()[..cut]), Err(ImageIssue::Invalid));
        }
        assert!(svg_valid(br#"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="red"/></svg>"#));
        assert!(!svg_valid(br#"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><image href="file:///private.png"/></svg>"#));
        assert!(!svg_valid(br#"<svg xmlns="http://www.w3.org/2000/svg" width="999999999" height="999999999"/>"#));
    }

    #[test]
    fn generated_image_readback_checks_the_original_pixels_and_revision_through_8k() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("生成图片 01.png");
        for side in [1024u32, 2048, 4096, 8192, 8200] {
            let mut bytes = Vec::new();
            let mut encoder = png::Encoder::new(&mut bytes, side, side);
            encoder.set_depth(png::BitDepth::One);
            encoder.set_compression(png::Compression::Fast);
            encoder.write_header().unwrap()
                .write_image_data(&vec![0x55; (side * side / 8) as usize]).unwrap();
            std::fs::write(&path, &bytes).unwrap();
            let mut file = paths::open_result_file(&path).unwrap();
            let evidence = file_evidence(path.to_str().unwrap(), &mut file, "png", "image").unwrap();
            assert_eq!(evidence["reference"], path.to_str().unwrap());
            assert_eq!(evidence["observedRevision"], hex::encode(Sha256::digest(&bytes)));
            if side <= 8192 {
                assert_eq!(evidence["decodable"], true, "{side}");
            } else {
                assert!(evidence["decodable"].is_null());
                assert_eq!(evidence["imageProbeCode"], "IMAGE_DECODE_LIMIT");
            }
        }
    }

    #[test]
    fn image_probe_distinguishes_invalid_bytes_from_unavailable_decoders() {
        use screenshots::image::{DynamicImage, ImageOutputFormat};
        let mut file = tempfile::tempfile().unwrap();
        for format in [ImageOutputFormat::Jpeg(85), ImageOutputFormat::WebP, ImageOutputFormat::Gif] {
            let mut bytes = std::io::Cursor::new(Vec::new());
            DynamicImage::new_rgb8(256, 128).write_to(&mut bytes, format).unwrap();
            assert_eq!(decode_image(bytes.get_ref()), Ok(()));
        }
        for (bytes, invalid) in [(b"invalid image".as_slice(), true), (b"0000ftypavif".as_slice(), false)] {
            file.set_len(0).unwrap();
            file.rewind().unwrap();
            std::io::Write::write_all(&mut file, bytes).unwrap();
            for (kind, field) in [("file", "parsed"), ("image", "decodable")] {
                let evidence = file_evidence("image.png", &mut file, "png", kind).unwrap();
                if invalid {
                    assert_eq!(evidence[field], false);
                } else {
                    assert!(evidence.get(field).unwrap().is_null());
                    assert_eq!(evidence["imageProbeCode"], "IMAGE_DECODER_UNSUPPORTED");
                }
            }
        }
    }
    #[test]
    fn videos_cannot_autodetect_playlists_or_enable_external_mov_tracks() {
        assert_eq!(video_demuxer(Path::new("result.MP4")), Some("mov"));
        assert_eq!(video_demuxer(Path::new("list.m3u8")), None);
        assert_eq!(video_demuxer(Path::new("list.ffconcat")), None);
        let mut command = Command::new("not-executed");
        video_input_options(&mut command, "mov");
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        for pair in [
            ["-f", "mov"],
            ["-format_whitelist", "mov"],
            ["-protocol_whitelist", "file"],
            ["-enable_drefs", "0"],
            ["-use_absolute_path", "0"],
        ] {
            assert!(args.windows(2).any(|window| window == pair));
        }
    }
    #[test]
    fn glb_checks_the_actual_envelope_json_and_buffer_bounds() {
        let mut json = br#"{"asset":{"version":"2.0"}}"#.to_vec();
        while json.len() % 4 != 0 {
            json.push(b' ');
        }
        let mut glb = b"glTF".to_vec();
        glb.extend(2u32.to_le_bytes());
        glb.extend(((20 + json.len()) as u32).to_le_bytes());
        glb.extend((json.len() as u32).to_le_bytes());
        glb.extend(b"JSON");
        glb.extend(json);
        assert_eq!(gltf_valid(&glb, "glb"), Some(true));
        let mut broken = glb.clone();
        broken[8..12].copy_from_slice(&1u32.to_le_bytes());
        assert_eq!(gltf_valid(&broken, "glb"), Some(false));
        assert_eq!(gltf_valid(b"{}", "gltf"), Some(false));
        assert_eq!(
            gltf_valid(
                br#"{"asset":{"version":"2.0"},"buffers":[{"byteLength":4,"uri":"missing.bin"}]}"#,
                "gltf"
            ),
            None
        );
    }
}
