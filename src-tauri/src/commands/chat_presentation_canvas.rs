use std::collections::HashMap;
use super::super::chat_presentation_graphics::{canvas_text_height, wrap_element_text};
use super::{
    canvas_photo_area, ChatPresentationSlide, PresentationElement, PresentationImage, PresentationImageFrame, EMU_PER_PT, SLIDE_H,
    SLIDE_W,
};

pub(super) struct CanvasPlan {
    pub elements: Vec<PresentationElement>,
    pub frames: Vec<PresentationImageFrame>,
    pub notes: Option<String>,
    pub change: Option<&'static str>,
}

fn fit(text: &str, width: f32, height: f32, preferred: f32) -> Option<(f32, f32)> {
    let mut pt = preferred.clamp(12.0, 72.0);
    loop {
        if let Some(h) = canvas_text_height(text, width, pt).filter(|h| *h <= height) {
            return Some((pt, h));
        }
        if pt == 12.0 {
            return None;
        }
        pt = (pt - 1.0).max(12.0);
    }
}

fn frame(e: &PresentationElement) -> PresentationImageFrame {
    PresentationImageFrame {
        x: e.x.into(),
        y: e.y.into(),
        width: e.width.into(),
        height: e.height.into(),
    }
}

fn crosses(a: &PresentationImageFrame, b: &PresentationImageFrame) -> bool {
    a.x + a.width > b.x + 0.1 && b.x + b.width > a.x + 0.1
        && a.y + a.height > b.y + 0.1 && b.y + b.height > a.y + 0.1
}

fn contains(outer: &PresentationImageFrame, inner: &PresentationImageFrame) -> bool {
    outer.x <= inner.x && outer.y <= inner.y
        && outer.x + outer.width >= inner.x + inner.width
        && outer.y + outer.height >= inner.y + inner.height
}

// Only consume empty space below the existing box. An enclosing panel or photo
// permits growth within its bounds; a neighbouring shape or line stops it.
fn height_limit(
    e: &PresentationElement,
    obstacles: impl Iterator<Item = (PresentationImageFrame, bool)>,
) -> f32 {
    let r = frame(e);
    let mut bottom = 100.0_f64;
    for (o, can_contain) in obstacles {
        if o.x > r.x + r.width || o.x + o.width < r.x || o.y + o.height < r.y + r.height {
            continue;
        }
        let edge = if o.y >= r.y + r.height {
            o.y
        } else if can_contain && o.x <= r.x && o.x + o.width >= r.x + r.width && o.y <= r.y {
            o.y + o.height
        } else {
            r.y + r.height
        };
        bottom = bottom.min(edge);
    }
    (bottom - r.y) as f32
}

pub(super) fn plan_canvas(s: &ChatPresentationSlide, ink: &str, images: &HashMap<String, PresentationImage>) -> CanvasPlan {
    let mut plan = CanvasPlan {
        elements: s.elements.clone(),
        notes: s.notes.clone(),
        change: None,
        frames: s
            .image_frame
            .iter()
            .chain(s.canvas_images.iter().flatten().map(|i| &i.frame))
            .cloned()
            .collect(),
    };
    let photos = s.image_ids().zip(&plan.frames).enumerate().map(|(i, (id, frame))| {
        let image = &images[id];
        let r = canvas_photo_area(frame, image, i == 0 && s.image_attachment_id.is_some() && s.crop_main_photo);
        PresentationImageFrame {
            x: r.x as f64 * 100.0 / SLIDE_W as f64, y: r.y as f64 * 100.0 / SLIDE_H as f64,
            width: r.w as f64 * 100.0 / SLIDE_W as f64, height: r.h as f64 * 100.0 / SLIDE_H as f64,
        }
    }).collect::<Vec<_>>();
    // A text box can extend into the photo gutter even when its last glyph
    // fits comfortably. Trim that empty edge before reflowing the whole page.
    for text in plan.elements.iter_mut().filter(|e| e.kind == "text") {
        let area = frame(text);
        let right = area.x + area.width;
        let edge = photos.iter().filter(|photo| {
            crosses(&area, photo) && photo.x > area.x && right - photo.x <= 2.0
        }).map(|photo| photo.x).reduce(f64::min);
        if let Some(edge) = edge {
            let width = (edge - 1.0 - area.x) as f32;
            let pt = f64::from(text.font_size.unwrap_or(18.0));
            let content = text.text.as_deref().unwrap_or_default();
            let lines = |pct: f32| wrap_element_text(content, f64::from(pct) * SLIDE_W as f64 / 100.0, pt);
            if width > 0.0 && lines(width) == lines(text.width) {
                text.width = width;
                plan.change = Some("已调整图文间距，保留原有构图");
            }
        }
    }
    let artwork_bounds = |e: &PresentationElement| {
        let mut area = frame(e);
        if e.stroke.is_some() || e.kind == "line" {
            let half = f64::from(e.stroke_width.unwrap_or(1.0)) * EMU_PER_PT as f64 * 50.0;
            let (x, y) = (half / SLIDE_W as f64, half / SLIDE_H as f64);
            area.x -= x;
            area.y -= y;
            area.width += 2.0 * x;
            area.height += 2.0 * y;
        }
        area
    };
    // Full-contained overlays (a caption over a full-bleed image or a label
    // inside a panel) can be intentional. Crossing another lane is ambiguous.
    for (index, text) in plan.elements.iter().enumerate().filter(|(_, e)| e.kind == "text") {
        let area = frame(text);
        let photo_overlap = photos.iter().any(|photo| crosses(&area, photo) && !contains(photo, &area));
        let text_overlap = plan.elements[..index].iter().filter(|e| e.kind == "text")
            .any(|other| crosses(&area, &frame(other)));
        let artwork_overlap = plan.elements.iter().filter(|e| e.kind != "text" && (e.fill.is_some() || e.stroke.is_some() || e.kind == "line")).any(|element| {
            let artwork = artwork_bounds(element);
            crosses(&area, &artwork) && !(element.kind != "line" && contains(&frame(element), &area))
        });
        if photo_overlap || text_overlap || artwork_overlap {
            return reflow(s, plan.frames, &photos, ink);
        }
    }
    for index in 0..plan.elements.len() {
        let e = &plan.elements[index];
        if e.kind != "text" {
            continue;
        }
        let text = e.text.as_deref().unwrap_or_default();
        let preferred = e.font_size.unwrap_or(18.0);
        let other = plan
            .elements
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != index)
            .map(|(_, e)| (artwork_bounds(e), e.kind == "rect"));
        let photo_obstacles = photos.iter().cloned().map(|f| (f, true));
        let available_height = e.height.max(height_limit(e, other.chain(photo_obstacles)));
        let fitted = fit(text, e.width, available_height, preferred);
        let Some((pt, h)) = fitted else {
            return reflow(s, plan.frames, &photos, ink);
        };
        let e = &mut plan.elements[index];
        if pt != preferred || h > e.height {
            plan.change = Some("已适配画布文字框和字号");
        }
        e.height = e.height.max(h);
        e.font_size = Some(pt);
        e.color.get_or_insert_with(|| ink.to_owned());
    }
    plan
}

fn text_box(
    text: String,
    y: f32,
    width: f32,
    height: f32,
    pt: f32,
    ink: &str,
) -> PresentationElement {
    PresentationElement {
        kind: "text".into(),
        x: 4.0,
        y,
        width,
        height,
        text: Some(text),
        font_size: Some(pt),
        color: Some(ink.to_owned()),
        stroke: None,
        stroke_width: None,
        fill: None,
        opacity: None,
    }
}

const VISUAL_X: f32 = 51.0;
const VISUAL_Y: f32 = 27.0;
const VISUAL_SCALE: f32 = 0.46;

fn place_visual(element: &mut PresentationElement) {
    element.x = VISUAL_X + element.x * VISUAL_SCALE;
    element.y = VISUAL_Y + element.y * VISUAL_SCALE;
    element.width *= VISUAL_SCALE;
    element.height *= VISUAL_SCALE;
}

// Give free-standing text its own column and keep labels with their photos.
fn reflow(
    s: &ChatPresentationSlide,
    mut frames: Vec<PresentationImageFrame>,
    photos: &[PresentationImageFrame],
    ink: &str,
) -> CanvasPlan {
    let mut elements: Vec<_> = s
        .elements
        .iter()
        .filter(|e| e.kind != "text")
        .cloned()
        .collect();
    let width = if elements.is_empty() && frames.is_empty() {
        92.0
    } else {
        45.0
    };
    for e in &mut elements {
        place_visual(e);
    }
    for f in &mut frames {
        f.x = f64::from(VISUAL_X) + f.x * f64::from(VISUAL_SCALE);
        f.y = f64::from(VISUAL_Y) + f.y * f64::from(VISUAL_SCALE);
        f.width *= f64::from(VISUAL_SCALE);
        f.height *= f64::from(VISUAL_SCALE);
    }
    let title = s.title.split_whitespace().collect::<Vec<_>>().join(" ");
    // Validated titles have at most 300 characters, which fit this area at 12 pt.
    let (pt, h) =
        fit(&title, width, 48.0, 32.0).expect("bounded canvas title fits the reading column");
    elements.push(text_box(title, 5.0, width, h, pt, ink));
    let mut body = Vec::new();
    let title_key: String = s.title.split_whitespace().collect();
    for original in &s.elements {
        let Some(text) = original.text.as_deref().map(str::trim)
            .filter(|text| !text.is_empty()) else { continue; };
        if text.split_whitespace().flat_map(str::chars).eq(title_key.chars()) {
            continue;
        }
        if original.kind == "text" && photos.iter().any(|photo| contains(photo, &frame(original))) {
            let mut label = original.clone();
            place_visual(&mut label);
            let available = !elements.iter().any(|e| e.kind == "text" && crosses(&frame(&label), &frame(e)));
            let preferred = label.font_size.unwrap_or(18.0) * VISUAL_SCALE;
            if let Some((pt, _)) = available.then(|| fit(text, label.width, label.height, preferred)).flatten() {
                label.font_size = Some(pt);
                label.color.get_or_insert_with(|| ink.to_owned());
                elements.push(label);
                continue;
            }
        }
        body.push(text);
    }
    let body = body.join("\n");
    let mut notes = s.notes.clone();
    let mut change = "已重排本页画布，保留原有图形、图片和文字";
    if !body.is_empty() {
        let y = (8.0 + h).max(16.0);
        let height = 95.0 - y;
        let (visible, pt) = match fit(&body, width, height, 20.0) {
            Some((pt, _)) if body.chars().count() <= 4000 => (body, pt),
            _ => {
                let pt = 18.0;
                let width_emu = f64::from(width) * SLIDE_W as f64 / 100.0;
                let available_pt =
                    f64::from(height) * SLIDE_H as f64 / 100.0 / EMU_PER_PT as f64 - 4.01;
                let max_lines = (available_pt / (pt * 1.3)).floor() as usize;
                let mut remaining = max_lines.saturating_sub(2).min(6);
                let mut excerpts = Vec::new();
                for sentence in body
                    .split_inclusive(['。', '！', '？', '!', '?', '\n'])
                    .map(str::trim)
                {
                    if sentence.is_empty() || excerpts.contains(&sentence) {
                        continue;
                    }
                    let lines = wrap_element_text(sentence, width_emu, pt).len();
                    if lines <= remaining {
                        excerpts.push(sentence);
                        remaining -= lines;
                        if remaining == 0 || excerpts.len() == 3 {
                            break;
                        }
                    }
                }
                let excerpt = if excerpts.is_empty() {
                    wrap_element_text(&body, width_emu, pt)
                        .into_iter()
                        .take(remaining)
                        .collect::<Vec<_>>()
                        .join("")
                } else {
                    excerpts.join("\n")
                };
                let out = format!("{excerpt}\n\n完整内容见演讲者备注");
                let full = format!("原页完整文案\n{body}");
                notes = Some(match notes {
                    Some(n) if !n.is_empty() => format!("{n}\n\n{full}"),
                    _ => full,
                });
                change = "已重排本页画布，完整文案保存在本页演讲者备注";
                (out, pt as f32)
            }
        };
        elements.push(text_box(visible, y, width, height, pt, ink));
    }
    CanvasPlan {
        elements,
        frames,
        notes,
        change: Some(change),
    }
}
