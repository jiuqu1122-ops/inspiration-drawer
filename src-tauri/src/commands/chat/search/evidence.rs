use super::{
    rank::{self, Focus},
    ChatWebSearchItem, DocumentLink,
};
use crate::public_page_source::page_url;
use kuchikiki::{traits::TendrilSink, NodeRef};
use url::Url;
mod table;

const MAX_LINE: usize = 530;
const MAX_EXCERPT: usize = 1_360;
const MAX_PASSAGES: usize = 4096;

#[derive(Default, Debug)]
pub(super) struct Page {
    pub title: Option<String>,
    pub content: Option<String>,
    pub documents: Vec<DocumentLink>,
    pub note: Option<String>,
}
fn clean(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn visible(node: &NodeRef) -> String {
    clean(&node.text_contents())
}
fn tag(node: &NodeRef) -> &str {
    node.as_element().map_or("", |e| e.name.local.as_ref())
}
fn attr(node: &NodeRef, name: &str) -> Option<String> {
    node.as_element()?
        .attributes
        .borrow()
        .get(name)
        .map(str::to_owned)
}
fn enough_text(s: &str) -> bool {
    let letters = s.chars().filter(|c| c.is_alphabetic()).count();
    letters >= 12 || (letters >= 3 && s.chars().any(|c| c.is_ascii_digit()))
}
pub(super) fn document_url(url: &Url) -> bool {
    url.path().rsplit('.').next().is_some_and(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "ods" | "odt" | "zip"
        )
    })
}

fn publisher_section(title: &str, url: &Url) -> bool {
    let section = |label: &str| {
        matches!(
            label.trim().to_ascii_lowercase().as_str(),
            "research"
                | "publications"
                | "insights"
                | "reports"
                | "newsroom"
                | "documentation"
                | "library"
                | "研究"
                | "出版物"
                | "见解"
                | "报告"
                | "新闻中心"
                | "文档"
                | "研究資料"
                | "レポート"
        )
    };
    section(title)
        || url
            .path_segments()
            .and_then(|s| s.filter(|part| !part.is_empty()).last())
            .is_some_and(section)
}

pub(super) fn site_links(body: &str, base: &Url, focus: &Focus) -> Vec<ChatWebSearchItem> {
    let doc = kuchikiki::parse_html().one(body).document_node;
    let title = doc
        .select_first("title")
        .ok()
        .map(|node| visible(node.as_node()))
        .unwrap_or_default();
    if gate(&doc, &title) {
        return Vec::new();
    }
    let base_key = rank::key(base);
    let mut seen = std::collections::HashSet::new();
    let mut links: Vec<_> = doc
        .select("a[href]")
        .unwrap()
        .take(1600)
        .filter_map(|anchor| {
            let node = anchor.as_node();
            if node.ancestors().any(|parent| {
                matches!(tag(&parent), "noscript" | "template" | "script" | "footer")
                    || attr(&parent, "hidden").is_some()
                    || attr(&parent, "aria-hidden").as_deref() == Some("true")
            }) {
                return None;
            }
            let url = page_url(attr(node, "href")?.trim(), Some(base)).ok()?;
            if !focus.permits(&url) || url.as_str().len() > 1800 || rank::key(&url) == base_key {
                return None;
            }
            let title: String = visible(node).chars().take(160).collect();
            let description = format!("{} {}", title, url.path()).to_lowercase();
            let matches = focus.matches(&description);
            let section = publisher_section(&title, &url);
            if (matches == 0 && !section) || !seen.insert(rank::key(&url)) {
                return None;
            }
            let dates = focus.date_hits(&description);
            let title = if title.is_empty() {
                url.path().chars().take(160).collect()
            } else {
                title
            };
            Some((
                (matches, dates),
                ChatWebSearchItem {
                    title,
                    url: url.into(),
                    read_note: Some(
                        if matches == 0 {
                            "publisher_section"
                        } else {
                            "publisher_link"
                        }
                        .into(),
                    ),
                    ..Default::default()
                },
            ))
        })
        .collect();
    links.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    links.into_iter().map(|(_, link)| link).take(12).collect()
}

struct Passage {
    line: String,
    score: usize,
}
struct Passages<'a> {
    focus: &'a Focus,
    rows: Vec<Passage>,
}
impl<'a> Passages<'a> {
    fn new(focus: &'a Focus) -> Self {
        Self {
            focus,
            rows: Vec::new(),
        }
    }
    fn add(&mut self, context: &str, fact: &str, table: bool) {
        if self.rows.len() >= MAX_PASSAGES || (!table && !enough_text(fact)) {
            return;
        }
        let line = if context.is_empty() {
            fact.to_owned()
        } else {
            format!("{context} — {fact}")
        };
        if line.chars().count() > MAX_LINE {
            return;
        } // never cut a value, row or its labels
        let fact = fact.to_lowercase();
        let context = context.to_lowercase();
        let score = 12 * self.focus.matches(&fact)
            + 4 * self.focus.matches(&context)
            + 6 * self.focus.date_hits(&fact)
            + 3 * self.focus.date_hits(&context)
            + 2 * usize::from(table)
            + usize::from(fact.chars().any(|c| c.is_ascii_digit()));
        self.rows.push(Passage { line, score });
    }
    fn prose(&mut self, section: &str, s: &str) {
        let s = clean(s);
        if s.is_empty() {
            return;
        }
        // Whole sentences only, including decimal numbers. Use a bounded window of sentences
        // from the *body*, not a character prefix of the entire document.
        for part in s.split_inclusive(['。', '；', '！', '？', ';', '!', '?']) {
            if part.chars().count() <= MAX_LINE.saturating_sub(section.chars().count() + 3) {
                self.add(section, part.trim(), false);
            } else {
                for sentence in part.split_inclusive(". ") {
                    self.add(section, sentence.trim(), false);
                }
            }
        }
    }
    fn excerpt(mut self) -> Option<String> {
        let mut lines = Vec::new();
        let mut used = 0;
        let mut missing: Vec<_> = self.focus.years.iter().collect();
        // Prefer a different actually observed requested year on successive picks. A year in
        // a URL, index title or search timestamp is never inserted into the excerpt.
        while lines.len() < 5 {
            let best = self
                .rows
                .iter()
                .enumerate()
                .filter(|(_, r)| {
                    used + r.line.chars().count() + 1 <= MAX_EXCERPT && !lines.contains(&r.line)
                })
                .max_by_key(|(i, r)| {
                    (
                        r.score
                            + 8 * missing
                                .iter()
                                .filter(|y| r.line.contains(y.as_str()))
                                .count(),
                        std::cmp::Reverse(*i),
                    )
                })
                .map(|(i, _)| i);
            let Some(i) = best else { break };
            let row = self.rows.remove(i);
            used += row.line.chars().count() + 1;
            missing.retain(|y| !row.line.contains(y.as_str()));
            lines.push(row.line);
        }
        (!lines.is_empty()).then(|| lines.join("\n"))
    }
}

pub(super) fn text(body: &str, focus: &Focus) -> Page {
    let mut p = Passages::new(focus);
    for line in body.lines().take(MAX_PASSAGES) {
        p.prose("", line);
    }
    Page {
        content: p.excerpt(),
        ..Default::default()
    }
}
fn gate(doc: &NodeRef, title: &str) -> bool {
    let h1 = doc
        .select_first("h1")
        .map(|x| visible(x.as_node()))
        .unwrap_or_default();
    let heading = format!("{title} {h1}").to_lowercase();
    ["just a moment", "access denied", "verify you are human", "verify you are a human", "captcha", "checking your browser", "sign in to continue", "subscribe to continue", "安全验证", "访问验证", "人机验证", "访问受限", "请登录后", "订阅后阅读"].iter().any(|s| heading.contains(s))
        || doc.select_first("input[type=password], #challenge-form, #cf-challenge-running, [data-sitekey], [itemprop=isAccessibleForFree][content=false]").is_ok()
        || doc.select("script[type='application/ld+json']").is_ok_and(|mut xs| xs.any(|e| {
            let s:String=e.text_contents().chars().filter(|c| !c.is_ascii_whitespace()).flat_map(char::to_lowercase).collect();
            s.contains("\"isaccessibleforfree\":false") || s.contains("\"isaccessibleforfree\":\"false\"")
        }))
}
fn is_document_anchor(n: &NodeRef, base: &Url) -> Option<Url> {
    let href = attr(n, "href")?;
    let url = page_url(href.trim(), Some(base)).ok()?;
    (document_url(&url) || attr(n, "download").is_some()).then_some(url)
}
fn short_context(value: &str) -> &str {
    if value.chars().count() <= 125 {
        value
    } else {
        ""
    }
}

pub(super) fn html(body: &str, base: &Url, focus: &Focus) -> Page {
    let doc = kuchikiki::parse_html().one(body).document_node;
    let title = doc
        .select_first("title")
        .ok()
        .map(|n| visible(n.as_node()))
        .filter(|s| !s.is_empty());
    if gate(&doc, title.as_deref().unwrap_or("")) {
        return Page {
            note: Some("access_limited".into()),
            ..Default::default()
        };
    }
    let ignored="head, script, style, nav, footer, aside, form, button, svg, template, noscript, iframe, dialog, [hidden], [inert], [aria-hidden=true], [style]";
    for n in doc.select(ignored).unwrap().collect::<Vec<_>>() {
        let node = n.as_node();
        if let Some(style) = attr(node, "style") {
            let inline = style
                .to_ascii_lowercase()
                .replace([' ', '\t', '\r', '\n'], "");
            if !inline.contains("display:none")
                && !inline.contains("visibility:hidden")
                && !inline.contains("opacity:0;")
                && !matches!(
                    tag(node),
                    "head"
                        | "script"
                        | "style"
                        | "nav"
                        | "footer"
                        | "aside"
                        | "form"
                        | "button"
                        | "svg"
                        | "template"
                        | "noscript"
                        | "iframe"
                        | "dialog"
                )
                && attr(node, "hidden").is_none()
                && attr(node, "inert").is_none()
                && !attr(node, "aria-hidden").is_some_and(|v| v.eq_ignore_ascii_case("true"))
            {
                continue;
            }
        }
        node.detach();
    }
    let root = doc
        .select_first("main, [role=main]")
        .or_else(|_| doc.select_first("body"))
        .map(|n| n.as_node().clone())
        .unwrap_or(doc);
    let mut docs: Vec<_> = root
        .select("a[href]")
        .unwrap()
        .filter_map(|n| {
            let url = is_document_anchor(n.as_node(), base)?;
            let label = visible(n.as_node());
            if label.is_empty() || url.as_str().len() > 1800 {
                return None;
            }
            Some(DocumentLink {
                title: label.chars().take(140).collect(),
                url: url.into(),
            })
        })
        .take(128)
        .collect();
    docs.sort_by_key(|d| {
        std::cmp::Reverse(focus.matches(&d.title.to_lowercase()) + focus.date_hits(&d.title))
    });
    let mut seen = std::collections::HashSet::new();
    docs.retain(|d| seen.insert(d.url.clone()));
    docs.truncate(3);
    // A file name/listing is evidence that a link exists, not that the target was read.
    // Never mine embedded JSON, hidden text or alternative copies of gated documents.
    for a in root.select("a").unwrap().collect::<Vec<_>>() {
        if is_document_anchor(a.as_node(), base).is_some() {
            a.as_node().detach();
        }
    }
    let mut p = Passages::new(focus);
    let mut section = String::new();
    let mut preceding = String::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        let name = tag(&node);
        match name {
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                section = short_context(&visible(&node)).to_owned();
                preceding.clear();
            }
            "table" if node.select_first("table").is_err() => {
                table::collect(&node, &section, &preceding, &mut p);
                preceding.clear();
            }
            "a" => {} // An anchor alone is navigation, not prose from the target.
            "p" | "li" | "blockquote" | "pre" | "dd"
                if node.select_first("table, p, li").is_err() =>
            {
                let s = visible(&node);
                p.prose(&section, &s);
                preceding = short_context(&s).to_owned();
            }
            _ if node.as_text().is_some() => {
                let s = visible(&node);
                if !s.is_empty() {
                    p.prose(&section, &s);
                    preceding = short_context(&s).to_owned();
                }
            }
            _ => {
                stack.extend(node.children().rev());
            }
        }
    }
    let content = p.excerpt();
    let note = (content.is_none() && !docs.is_empty()).then(|| "document_links_only".into());
    Page {
        title,
        content,
        documents: docs,
        note,
    }
}
