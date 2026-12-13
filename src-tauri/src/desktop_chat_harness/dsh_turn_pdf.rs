//! Count images actually invoked by page content, including nested Form XObjects.
//! Unused resources and arbitrary object names are not illustrated-document proof.
use lopdf::{content::Content, Dictionary, Document, LoadOptions, Object, ObjectId, Stream};
use std::collections::HashSet;

const MAX_CONTENT: usize = 16 * 1024 * 1024;

pub(super) fn load(bytes: &[u8]) -> Option<Document> {
    let pdf = Document::load_mem_with_options(
        bytes,
        LoadOptions::with_max_decompressed_size(MAX_CONTENT),
    ).ok()?;
    (!pdf.is_encrypted() && !pdf.get_pages().is_empty()).then_some(pdf)
}

fn dictionary<'a>(pdf: &'a Document, value: &'a Object) -> Option<&'a Dictionary> {
    pdf.dereference(value).ok()?.1.as_dict().ok()
}

struct Reader<'a> {
    pdf: &'a Document,
    bytes_left: usize,
    operations_left: usize,
    stack: HashSet<ObjectId>,
    images: HashSet<ObjectId>,
}
impl Reader<'_> {
    fn content(&mut self, stream: &Stream) -> Option<Vec<u8>> {
        let bytes = stream.get_plain_content_with_limit(self.bytes_left).ok()?;
        self.bytes_left = self.bytes_left.checked_sub(bytes.len())?;
        Some(bytes)
    }
    fn walk(&mut self, bytes: &[u8], resources: &Dictionary, depth: usize) -> Option<()> {
        if depth > 16 { return None; }
        let content = Content::decode(bytes).ok()?;
        self.operations_left = self.operations_left.checked_sub(content.operations.len())?;
        for operation in content.operations {
            if operation.operator != "Do" { continue; }
            if operation.operands.len() != 1 { return None; }
            let name = operation.operands[0].as_name().ok()?;
            let objects = dictionary(self.pdf, resources.get(b"XObject").ok()?)?;
            let (id, object) = self.pdf.dereference(objects.get(name).ok()?).ok()?;
            let id = id?;
            let stream = object.as_stream().ok()?;
            match stream.dict.get(b"Subtype").ok()?.as_name().ok()? {
                b"Image" => {
                    let width = stream.dict.get(b"Width").ok()?.as_i64().ok()?;
                    let height = stream.dict.get(b"Height").ok()?.as_i64().ok()?;
                    if !(1..=8192).contains(&width) || !(1..=8192).contains(&height)
                        || stream.content.is_empty() { return None; }
                    self.images.insert(id);
                }
                b"Form" => {
                    if !self.stack.insert(id) { return None; }
                    let nested = match stream.dict.get(b"Resources") {
                        Ok(value) => dictionary(self.pdf, value)?,
                        Err(_) => resources,
                    };
                    let bytes = self.content(stream)?;
                    self.walk(&bytes, nested, depth + 1)?;
                    self.stack.remove(&id);
                }
                _ => return None,
            }
        }
        Some(())
    }
}

pub(super) fn image_count(pdf: &Document) -> Option<usize> {
    let pages = pdf.get_pages();
    if pages.is_empty() || pages.len() > 2048 { return None; }
    let mut reader = Reader { pdf, bytes_left: MAX_CONTENT, operations_left: 100_000,
        stack: HashSet::new(), images: HashSet::new() };
    for page in pages.values() {
        let empty = Dictionary::new();
        let mut node = pdf.get_dictionary(*page).ok()?;
        let mut parents = HashSet::new();
        let resources = loop {
            if let Ok(value) = node.get(b"Resources") { break dictionary(pdf, value)?; }
            let Ok(parent) = node.get(b"Parent") else { break &empty; };
            let (id, value) = pdf.dereference(parent).ok()?;
            if parents.len() >= 64 || !parents.insert(id?) { return None; }
            node = value.as_dict().ok()?;
        };
        let mut bytes = Vec::new();
        for id in pdf.get_page_contents(*page) {
            bytes.extend(reader.content(pdf.get_object(id).ok()?.as_stream().ok()?)?);
            bytes.push(b'\n');
            if bytes.len() > MAX_CONTENT { return None; }
        }
        reader.walk(&bytes, resources, 0)?;
    }
    Some(reader.images.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{dictionary, content::Operation};
    fn fixture(paint: bool, nested: bool) -> Vec<u8> {
        let mut pdf = Document::with_version("1.5");
        let pages = pdf.new_object_id();
        let image = pdf.add_object(Stream::new(dictionary! {
            "Type"=>"XObject", "Subtype"=>"Image", "Width"=>1, "Height"=>1,
            "ColorSpace"=>"DeviceRGB", "BitsPerComponent"=>8 }, vec![255,0,0]));
        let image_resources = dictionary! {"XObject"=>dictionary! {"Photo"=>image}};
        let image_content = Content { operations: vec![Operation::new("Do", vec![Object::Name(b"Photo".to_vec())])] }.encode().unwrap();
        let (resources, content) = if nested {
            let form = pdf.add_object(Stream::new(dictionary! {"Type"=>"XObject", "Subtype"=>"Form",
                "BBox"=>vec![0.into(),0.into(),1.into(),1.into()], "Resources"=>image_resources}, image_content));
            (dictionary! {"XObject"=>dictionary! {"Nested"=>form}}, Content {operations:vec![
                Operation::new("Do",vec![Object::Name(b"Nested".to_vec())]),
                Operation::new("Do",vec![Object::Name(b"Nested".to_vec())]) ]}.encode().unwrap())
        } else { (image_resources, image_content) };
        let contents = pdf.add_object(Stream::new(dictionary! {}, if paint {content} else {Vec::new()}));
        let page = pdf.add_object(dictionary! {"Type"=>"Page", "Parent"=>pages, "Contents"=>contents});
        pdf.objects.insert(pages, Object::Dictionary(dictionary! {"Type"=>"Pages", "Count"=>1,
            "Kids"=>vec![page.into()], "MediaBox"=>vec![0.into(),0.into(),100.into(),100.into()], "Resources"=>resources}));
        let catalog = pdf.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
        pdf.trailer.set("Root", catalog);
        let mut bytes = Vec::new(); pdf.save_to(&mut bytes).unwrap(); bytes
    }
    #[test]
    fn counts_painted_images_and_nested_forms_but_not_unused_resources() {
        for (paint, nested, count) in [(false,false,0),(true,false,1),(true,true,1)] {
            let pdf = load(&fixture(paint,nested)).unwrap();
            assert_eq!(image_count(&pdf), Some(count), "paint={paint}, nested={nested}");
        }
        assert!(load(b"%PDF-1.5\nnot a document").is_none());
    }
}
