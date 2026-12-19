use super::{distinct_ids, entry, open_owned, read_bounded, INVALID_STORAGE, TEXT};
use aho_corasick::AhoCorasick;
use serde::Serialize;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::Path;

const MAX_QUERY_CHARS: usize = 256;
const MAX_EXCERPT_CHARS: usize = 600;
const FRAGMENT_STEP: usize = MAX_EXCERPT_CHARS - MAX_QUERY_CHARS;
const MAX_RESULTS: usize = 6;
// Stable content ID, independent of the random IDs assigned to personal imports.
const DROWM_ID: &str = "8447d5123ccc284f9e6ffba1be649474";
const DROWM_TEXT: &str = include_str!("../../../../src/features/chat/skills/builtin/drowm/prompts.md");

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub(super) matches: Vec<KnowledgeMatch>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) unavailable_file_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct KnowledgeMatch {
    pub(super) file_id: String,
    pub(super) file_name: String,
    pub(super) excerpt: String,
    pub(super) line_start: usize,
    pub(super) line_end: usize,
}

struct Term {
    weight: usize,
    word_boundaries: bool,
}

struct Ranker {
    matcher: AhoCorasick,
    terms: Vec<Term>,
    seen: Vec<bool>,
}

fn normalize(text: &str) -> Cow<'_, str> {
    if text.is_ascii() {
        if text.bytes().any(|byte| byte.is_ascii_uppercase()) {
            return Cow::Owned(text.to_ascii_lowercase());
        }
        return Cow::Borrowed(text);
    }
    Cow::Owned(
        text.chars()
            .flat_map(|ch| {
                match ch {
                    '\u{ff01}'..='\u{ff5e}' => char::from_u32(u32::from(ch) - 0xfee0).unwrap_or(ch),
                    '\u{3000}' => ' ',
                    _ => ch,
                }
                .to_lowercase()
            })
            .collect(),
    )
}

fn han(ch: char) -> bool {
    matches!(ch, '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}')
}

fn word_char(ch: char) -> bool {
    ch.is_alphanumeric() && !han(ch)
}

fn is_stop_word(token: &str) -> bool {
    matches!(
        token,
        "a" | "an"
            | "and"
            | "about"
            | "for"
            | "from"
            | "in"
            | "is"
            | "of"
            | "on"
            | "or"
            | "the"
            | "this"
            | "to"
            | "what"
            | "where"
            | "with"
            | "please"
            | "show"
            | "find"
            | "search"
            | "summarize"
            | "如何"
            | "什么"
            | "一下"
            | "请问"
            | "帮我"
            | "根据"
            | "文件"
            | "内容"
            | "查找"
            | "总结"
            | "概述"
    )
}

impl Ranker {
    fn new(query: &str) -> Result<Option<Self>, String> {
        let normalized = normalize(query);
        let mut terms = BTreeMap::new();
        let mut insert = |text: &str, weight: usize| {
            if !text.is_empty() && !is_stop_word(text) {
                let term = terms.entry(text.to_owned()).or_insert(Term {
                    weight: 0,
                    word_boundaries: text.chars().next().is_some_and(word_char)
                        && text.chars().next_back().is_some_and(word_char),
                });
                term.weight = term.weight.max(weight);
            }
        };
        let mut start = None;
        for (offset, ch) in normalized.char_indices().chain([(normalized.len(), '\0')]) {
            if let Some((begin, is_han)) = start {
                if !ch.is_alphanumeric() || han(ch) != is_han {
                    let span = &normalized[begin..offset];
                    if is_han {
                        let count = span.chars().count();
                        insert(span, if count <= 2 { 9 } else { 18 + count.min(20) });
                        if count > 2 {
                            let starts = span.char_indices().map(|(index, _)| index);
                            let ends = span
                                .char_indices()
                                .skip(2)
                                .map(|(index, _)| index)
                                .chain([span.len()]);
                            for (left, right) in starts.zip(ends) {
                                insert(&span[left..right], 3);
                            }
                        }
                    } else {
                        insert(span, 7 + span.chars().count().min(12));
                    }
                    start = None;
                }
            }
            if start.is_none() && ch.is_alphanumeric() {
                start = Some((offset, han(ch)));
            }
        }
        if terms.is_empty() {
            return Ok(None);
        }
        // An exact multi-word phrase is stronger than a line containing its words separately.
        insert_phrase(&mut terms, &normalized);
        let (patterns, terms): (Vec<_>, Vec<_>) = terms.into_iter().unzip();
        let matcher = AhoCorasick::new(patterns).map_err(|_| "无法处理该知识库查询")?;
        Ok(Some(Self {
            matcher,
            seen: vec![false; terms.len()],
            terms,
        }))
    }

    fn score(&mut self, text: &str) -> usize {
        let normalized = normalize(text);
        self.seen.fill(false);
        let mut score = 0;
        for hit in self.matcher.find_overlapping_iter(normalized.as_bytes()) {
            let index = hit.pattern().as_usize();
            if self.seen[index] {
                continue;
            }
            let term = &self.terms[index];
            if term.word_boundaries
                && (normalized[..hit.start()]
                    .chars()
                    .next_back()
                    .is_some_and(word_char)
                    || normalized[hit.end()..]
                        .chars()
                        .next()
                        .is_some_and(word_char))
            {
                continue;
            }
            self.seen[index] = true;
            score += term.weight;
        }
        score
    }
}

fn insert_phrase(terms: &mut BTreeMap<String, Term>, query: &str) {
    if query.split_whitespace().count() > 1 {
        terms.insert(
            query.to_owned(),
            Term {
                weight: 60,
                word_boundaries: query.chars().next().is_some_and(word_char)
                    && query.chars().next_back().is_some_and(word_char),
            },
        );
    }
}

fn first_excerpt(line: &str) -> &str {
    let end = line
        .char_indices()
        .nth(MAX_EXCERPT_CHARS)
        .map_or(line.len(), |(end, _)| end);
    line[..end].trim()
}

fn best_excerpt<'a>(ranker: &mut Ranker, mut line: &'a str) -> Option<(usize, &'a str)> {
    let mut best = None;
    loop {
        let excerpt = first_excerpt(line);
        let score = ranker.score(excerpt);
        if score > 0 && best.is_none_or(|(previous, _)| score > previous) {
            best = Some((score, excerpt));
        }
        if line.len() <= MAX_EXCERPT_CHARS || line.char_indices().nth(MAX_EXCERPT_CHARS).is_none() {
            return best;
        }
        let (next, _) = line
            .char_indices()
            .nth(FRAGMENT_STEP)
            .expect("fragment has a successor");
        line = &line[next..];
    }
}

struct Candidate {
    score: usize,
    evidence: KnowledgeMatch,
}

fn keep_candidate(
    ranked: &mut Vec<Candidate>,
    limit: usize,
    score: usize,
    evidence: impl FnOnce() -> KnowledgeMatch,
) {
    let at = ranked.partition_point(|candidate| candidate.score >= score);
    if at < limit {
        if ranked.len() == limit {
            ranked.pop();
        }
        ranked.insert(
            at,
            Candidate {
                score,
                evidence: evidence(),
            },
        );
    }
}

pub(super) fn search(
    root: &Path,
    ids: &[String],
    query: &str,
    limit: Option<usize>,
) -> Result<SearchResult, String> {
    let ids = distinct_ids(ids)?;
    let limit = limit.unwrap_or(MAX_RESULTS).min(MAX_RESULTS);
    let mut result = SearchResult {
        matches: Vec::new(),
        unavailable_file_ids: Vec::new(),
    };
    let query = query.trim();
    if query.chars().take(MAX_QUERY_CHARS + 1).count() > MAX_QUERY_CHARS {
        return Err(format!("知识库搜索词最多 {MAX_QUERY_CHARS} 字符"));
    }
    let Some(mut ranker) = Ranker::new(query)? else {
        return Ok(result);
    };
    if limit == 0 {
        return Ok(result);
    }
    let mut ranked = Vec::with_capacity(limit);
    for id in ids {
        let source = (|| {
            if id == DROWM_ID {
                return Ok(("43套产品设计提示词库(1).md".to_owned(), Cow::Borrowed(DROWM_TEXT)));
            }
            let (directory, metadata, _) = entry(root, id)?.ok_or(INVALID_STORAGE)?;
            let bytes = read_bounded(
                open_owned(&directory.join(TEXT), metadata.text_bytes)?,
                metadata.text_bytes,
                INVALID_STORAGE,
            )?;
            if bytes.len() as u64 != metadata.text_bytes {
                return Err(INVALID_STORAGE.into());
            }
            let text = String::from_utf8(bytes).map_err(|_| INVALID_STORAGE)?;
            if text.trim().is_empty() {
                return Err(INVALID_STORAGE.into());
            }
            Ok::<_, String>((metadata.name, Cow::Owned(text)))
        })();
        let Ok((name, text)) = source else {
            result.unavailable_file_ids.push(id.to_owned());
            continue;
        };
        let stem = Path::new(&name)
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or(&name);
        let name_score = ranker.score(stem);
        let make_match = |index, excerpt: &str| KnowledgeMatch {
            file_id: id.to_owned(),
            file_name: name.clone(),
            excerpt: excerpt.to_owned(),
            line_start: index + 1,
            line_end: index + 1,
        };
        let mut body_match = false;
        let mut first_line = None;
        for (index, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            first_line.get_or_insert((index, line));
            if let Some((score, excerpt)) = best_excerpt(&mut ranker, line) {
                body_match = true;
                keep_candidate(&mut ranked, limit, 32 + score + name_score.min(8), || {
                    make_match(index, excerpt)
                });
            }
        }
        if !body_match && name_score > 0 {
            if let Some((index, line)) = first_line {
                keep_candidate(&mut ranked, limit, name_score.min(24), || {
                    make_match(index, first_excerpt(line))
                });
            }
        }
    }
    result.matches = ranked
        .into_iter()
        .map(|candidate| candidate.evidence)
        .collect();
    Ok(result)
}
