use super::*;
use serde_json::{json, Value};

fn readback(slide: Value, inferred: bool, photo: bool) -> (Plan, BTreeMap<String, Vec<u8>>) {
    let mut input = slide;
    input["title"] = json!("Release options");
    if !inferred { input["layout"] = json!("comparison"); }
    let mut images = HashMap::new();
    if photo {
        input["imageAttachmentId"] = json!("example");
        images.insert("example".into(), png());
    }
    let mut p = deck();
    p.slides = vec![super::slide("cover"), serde_json::from_value(input).unwrap()];
    archive(&p, &images)
}

// Read the native text runs in each separate shape of the emitted ZIP, not just the plan.
fn shapes(xml: &str, name: &str) -> Vec<String> {
    let needle = format!("name=\"{name}\"");
    xml.split("<p:sp>").skip(1).filter_map(|shape| {
        let (shape, _) = shape.split_once("</p:sp>").unwrap();
        shape.contains(&needle).then(|| shape.split("<a:t xml:space=\"preserve\">").skip(1)
            .map(|run| run.split_once("</a:t>").unwrap().0).collect())
    }).collect()
}

#[test]
fn named_years_own_their_amounts_and_bullets_remain_summaries() {
    for infer in [false, true] {
        let (plan, parts) = readback(json!({
            "subtitle":"百万美元", "leftTitle":"FY2023", "rightTitle":"FY2024",
            "leftBody":"产品 298,085\n服务 85,200\n合计 383,285",
            "rightBody":"产品 294,866\n服务 96,169\n合计 391,035",
            "bullets":["产品净销售额下降","服务净销售额上升"]
        }), infer, false);
        assert_eq!(plan.pages.len(), 2);
        assert!(plan.warnings.is_empty());
        let xml = part(&parts, "ppt/slides/slide2.xml");
        assert_eq!(shapes(xml, "Comparison heading"), ["FY2023", "FY2024"]);
        assert_eq!(shapes(xml, "Comparison detail"), ["产品 298,085服务 85,200合计 383,285", "产品 294,866服务 96,169合计 391,035"]);
        assert_eq!(shapes(xml, "Body"), ["产品净销售额下降服务净销售额上升"]);
        let page = &plan.pages[1];
        assert!(page.left_rect.y + page.left_rect.h < page.items[0].area.y);
    }
}

#[test]
fn promoted_headings_and_explicit_items_keep_detail_with_or_without_image_downgrade() {
    let promoted = json!({"bullets":["Window","Drop box"], "leftBody":"Receipt now", "rightBody":"Receipt later"});
    let explicit = json!({"items":[{"title":"Window","body":"Check card","value":"09:15"},
        {"title":"Drop box","body":"Scan return","value":"17:45"}],
        "leftTitle":"Front desk","rightTitle":"Night shift","leftBody":"Receipt now","rightBody":"Receipt later",
        "bullets":["Local handling"],"notes":"Keep the log"});
    let named = json!({"leftTitle":"Window","rightTitle":"Drop box", "leftBody":"Receipt now", "rightBody":"Receipt later",
        "bullets":["Local handling"]});
    for infer in [false, true] {
        for photo in [false, true] {
            for (input, explicit_items, has_summary) in [(&promoted,false,false),(&explicit,true,true),(&named,false,true)] {
                let (plan, parts) = readback(input.clone(), infer, photo);
                let visible: String = (1..plan.pages.len()).map(|i| {
                    let xml = part(&parts, &format!("ppt/slides/slide{}.xml", i+1));
                    ["Comparison heading","Comparison detail","Comparison value","Body"].iter()
                        .flat_map(|name| shapes(xml, name)).collect::<String>()
                }).collect();
                for text in ["Window","Drop box","Receipt now","Receipt later"] {
                    assert_eq!(visible.matches(text).count(), 1, "{text}: {visible}");
                }
                if explicit_items {
                    for text in ["Check card","Scan return","09:15","17:45","Front desk","Night shift"] {
                        assert_eq!(visible.matches(text).count(), 1, "{text}: {visible}");
                    }
                }
                if has_summary { assert_eq!(visible.matches("Local handling").count(), 1); }
                if photo {
                    assert!(plan.pages[1..].iter().all(|page| page.layout == Layout::ImageRight));
                    assert!(plan.warnings.iter().any(|w| w.contains("image-right")));
                    assert!(part(&parts, "ppt/slides/slide2.xml").contains("<p:pic>"));
                    // The flat image fallback must keep each heading ahead of its own detail.
                    let positions = ["Window","Receipt now","Drop box","Receipt later"].map(|s| visible.find(s).unwrap());
                    assert!(positions.windows(2).all(|p| p[0] < p[1]));
                } else {
                    assert_eq!(plan.pages.len(), 2);
                    let details = shapes(part(&parts, "ppt/slides/slide2.xml"), "Comparison detail");
                    assert!(details[0].ends_with("Receipt now") && details[1].ends_with("Receipt later"));
                }
            }
        }
    }
}

#[test]
fn ambiguous_sides_fail_even_with_an_image_and_dense_panels_report_the_notes_fallback() {
    for photo in [false, true] {
        for mut input in [json!({"leftTitle":"Orphan","leftBody":"Must not vanish","bullets":["A","B"]}),
            json!({"items":[{"title":"A"},{"title":"B"},{"title":"C"}]}), json!({"bullets":["A"," "]})] {
            input["title"] = json!("Alternatives"); input["layout"] = json!("comparison");
            if photo { input["imageAttachmentId"] = json!("img"); }
            let mut p = deck(); p.slides = vec![serde_json::from_value(input).unwrap()];
            let error = plan_presentation(&p, &HashMap::from([("img".into(), png())])).unwrap_err();
            assert!(error.contains("Slide 1: comparison"), "{error}");
        }
    }
    let full = format!("{}Final checkpoint", "Record the handoff and keep the original receipt. ".repeat(40));
    let (plan, parts) = readback(json!({"bullets":["Window","Drop box"], "leftBody":full,"notes":"Original notes"}),false,false);
    assert!(plan.warnings.iter().any(|w| w.contains("speaker notes")));
    let notes = part(&parts,"ppt/notesSlides/notesSlide2.xml");
    assert!(notes.contains(&full) && notes.contains("Original notes"));
}
