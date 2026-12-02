use super::super::chat_presentation_graphics::{canvas_text_height, wrap_element_text};
use super::{
    ChatPresentationSlide, PresentationElement, PresentationImageFrame, EMU_PER_PT, SLIDE_H,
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

pub(super) fn plan_canvas(s: &ChatPresentationSlide, ink: &str) -> CanvasPlan {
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
            .map(|(_, e)| (frame(e), e.kind == "rect"));
        let photos = plan.frames.iter().cloned().map(|f| (f, true));
        let available_height = e.height.max(height_limit(e, other.chain(photos)));
        let fitted = fit(text, e.width, available_height, preferred);
        let Some((pt, h)) = fitted else {
            return reflow(s, plan.frames, ink);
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

// For a crowded canvas, give the text its own column and preserve the entire
// visual composition (including native editable shapes and every image) alongside it.
fn reflow(
    s: &ChatPresentationSlide,
    mut frames: Vec<PresentationImageFrame>,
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
        e.x = 51.0 + e.x * 0.46;
        e.y = 27.0 + e.y * 0.46;
        e.width *= 0.46;
        e.height *= 0.46;
    }
    for f in &mut frames {
        f.x = 51.0 + f.x * 0.46;
        f.y = 27.0 + f.y * 0.46;
        f.width *= 0.46;
        f.height *= 0.46;
    }
    let title = s.title.split_whitespace().collect::<Vec<_>>().join(" ");
    // Validated titles have at most 300 characters, which fit this area at 12 pt.
    let (pt, h) =
        fit(&title, width, 48.0, 32.0).expect("bounded canvas title fits the reading column");
    elements.push(text_box(title, 5.0, width, h, pt, ink));
    let body = s
        .elements
        .iter()
        .filter_map(|e| e.text.as_deref())
        .map(str::trim)
        .filter(|t| !t.is_empty() && *t != s.title.trim())
        .collect::<Vec<_>>()
        .join("\n");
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
