use super::{ChatWebSearchItem, Url};
use crate::public_page_source::page_url;
use std::collections::{HashMap, HashSet};

/// Original provider query and ranking hints derived from it.
#[derive(Default)]
pub(super) struct Focus {
    index_query: String,
    words: Vec<String>,
    pub(super) years: Vec<String>,
    sites: Vec<String>,
    pub(super) urls: Vec<Url>,
}

fn han(c: char) -> bool {
    ('\u{3400}'..='\u{9fff}').contains(&c)
}

fn bare_year(token: &str) -> Option<u16> {
    if token.len() != 4 {
        return None;
    }
    let year = token.parse().ok()?;
    (1800..=2199).contains(&year).then_some(year)
}

fn search_domain(value: &str) -> Result<String, String> {
    let value = value.trim().trim_end_matches('.');
    if value.is_empty() || value.contains(['/', ':', '@', '?', '#', '%', '\\']) {
        return Err("请使用公开来源的域名，例如 example.com".into());
    }
    let url = page_url(&format!("https://{value}/"), None)?;
    url.domain()
        .map(str::to_owned)
        .ok_or_else(|| "来源限定需要公开域名".into())
}

pub(super) fn search_request(
    query: &str,
    source_domain: Option<&str>,
) -> Result<(String, Focus), String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 500 {
        return Err("联网搜索词不能为空或超过 500 个字符".into());
    }
    let mut query = query.to_owned();
    if let Some((operator, rest)) = query.split_once(char::is_whitespace) {
        // On older conversations a model sometimes emitted a dot or a fullwidth colon
        // in place of the operator colon. Recover only a leading, bare scope token.
        let prefix = operator.to_ascii_lowercase();
        let mistaken_domain = prefix
            .strip_prefix("site.")
            .filter(|domain| domain.contains('.'))
            .or_else(|| prefix.strip_prefix("site："));
        if let Some(domain) = mistaken_domain {
            query = format!("site:{} {}", search_domain(domain)?, rest.trim_start());
        }
    }

    let mut focus = Focus::new(&query)?;
    if let Some(domain) = source_domain {
        let domain = search_domain(domain)?;
        if focus.sites.is_empty() {
            if focus.urls.is_empty() {
                query = format!("site:{domain} {query}");
                focus.index_query.clone_from(&query);
            }
            focus.set_site(domain);
        } else if focus.sites.iter().any(|site| site != &domain) {
            return Err("查询中的站点与指定来源域名不一致。".into());
        }
    }
    if focus.urls.iter().any(|url| !focus.permits(url)) {
        return Err("指定的网页链接超出来源域名范围。".into());
    }
    Ok((query, focus))
}

impl Focus {
    pub(super) fn new(query: &str) -> Result<Self, String> {
        let mut f = Self {
            index_query: query.to_owned(),
            ..Self::default()
        };
        let mut seen = HashSet::new();
        // Only follow complete public URLs actually present, never construct a report URL/year.
        for raw in query.split(|c: char| c.is_whitespace() || "<>\"`()[]【】（），；。".contains(c))
        {
            let token = raw.trim_end_matches([',', ';']);
            if token.to_ascii_lowercase().starts_with("https://")
                || token.to_ascii_lowercase().starts_with("http://")
            {
                let url = page_url(token, None)?;
                if !f.urls.contains(&url) {
                    f.urls.push(url);
                }
                continue;
            }
            let lower = token.to_lowercase();
            if let Some(site) = lower.strip_prefix("site:") {
                let site = search_domain(site.split('/').next().unwrap_or(""))?;
                if !f.sites.contains(&site) {
                    f.sites.push(site);
                }
                continue;
            }
            for word in lower
                .split(|c: char| !c.is_alphanumeric() || han(c))
                .filter(|s| s.len() >= 2)
            {
                if bare_year(word).is_some() {
                    if !f.years.contains(&word.to_string()) {
                        f.years.push(word.into());
                    }
                } else if !matches!(
                    word,
                    "the"
                        | "and"
                        | "for"
                        | "of"
                        | "in"
                        | "is"
                        | "to"
                        | "on"
                        | "with"
                        | "from"
                        | "report"
                        | "official"
                        | "data"
                        | "table"
                        | "documentation"
                        | "docs"
                        | "site"
                ) && seen.insert(word.to_string())
                {
                    f.words.push(word.into());
                }
            }
            for run in lower.split(|c: char| !han(c)) {
                let chars: Vec<_> = run.chars().collect();
                for pair in chars.windows(2) {
                    let word: String = pair.iter().collect();
                    if !matches!(
                        word.as_str(),
                        "官方"
                            | "数据"
                            | "报告"
                            | "年份"
                            | "调研"
                            | "研究"
                            | "年报"
                            | "统计"
                            | "资料"
                            | "公开"
                            | "文档"
                    ) && seen.insert(word.clone())
                    {
                        f.words.push(word);
                    }
                }
            }
        }
        f.remove_domain_words();
        f.words.truncate(64);
        Ok(f)
    }
    fn set_site(&mut self, domain: String) {
        self.sites.push(domain);
        self.remove_domain_words();
    }
    fn remove_domain_words(&mut self) {
        self.words.retain(|word| {
            !self
                .sites
                .iter()
                .any(|site| site.split('.').any(|label| label == word))
        });
    }
    pub(super) fn permits(&self, url: &Url) -> bool {
        let host = url.host_str().unwrap_or("").trim_end_matches('.');
        self.sites.is_empty()
            || self.sites.iter().any(|s| {
                host == s
                    || host
                        .strip_suffix(s.as_str())
                        .is_some_and(|p| p.ends_with('.'))
            })
    }
    pub(super) fn site_hosts(&self) -> &[String] {
        &self.sites
    }
    pub(super) fn concise_index_query(&self, current_year: u16) -> Option<String> {
        if self.sites.len() != 1 || !self.urls.is_empty() {
            return None;
        }
        // Replace only a single list of bare years in an otherwise plain scoped query.
        // Ranking still uses every requested year.
        let query = &self.index_query;
        let mut scope_seen = false;
        let mut has_topic = false;
        let mut years = Vec::new();
        let mut year_start = 0;
        let mut year_end = 0;
        let mut offset = 0;
        for part in query.split_inclusive(char::is_whitespace) {
            let start = offset;
            offset += part.len();
            let token = part.trim_end();
            if token.is_empty() {
                continue;
            }
            if let Some((name, domain)) = token.split_once(':') {
                if scope_seen
                    || !name.eq_ignore_ascii_case("site")
                    || !domain
                        .chars()
                        .all(|c| c.is_alphanumeric() || ".-".contains(c))
                {
                    return None;
                }
                scope_seen = true;
            } else if let Some(year) = bare_year(token) {
                if years.is_empty() {
                    year_start = start;
                } else if !query[year_end..start].chars().all(char::is_whitespace) {
                    return None;
                }
                years.push(year);
                year_end = start + token.len();
            } else {
                if matches!(
                    token.to_ascii_uppercase().as_str(),
                    "AND" | "OR" | "NOT" | "NEAR" | "AROUND"
                ) || !token
                    .chars()
                    .all(|c| c.is_alphanumeric() || "，、。？！".contains(c))
                {
                    return None;
                }
                has_topic |= token.chars().any(char::is_alphabetic);
            }
        }
        if !scope_seen || !has_topic || years.len() < 3 {
            return None;
        }
        let year = years
            .iter()
            .copied()
            .filter(|year| *year > current_year)
            .min()
            .or_else(|| years.into_iter().max())?;
        Some(format!(
            "{}{year}{}",
            &query[..year_start],
            &query[year_end..]
        ))
    }
    pub(super) fn matches(&self, lower: &str) -> usize {
        self.words
            .iter()
            .filter(|w| lower.contains(w.as_str()))
            .count()
    }
    pub(super) fn has_topic_overlap(&self, lower: &str) -> bool {
        if self.words.is_empty() || !self.urls.is_empty() {
            return true;
        }
        self.matches(lower) >= if self.words.len() >= 3 { 2 } else { 1 }
    }
    pub(super) fn candidate_url(&self, item: &ChatWebSearchItem) -> Option<Url> {
        let url = page_url(&item.url, None).ok()?;
        let text = format!("{} {} {}", item.title, item.snippet, url.as_str()).to_lowercase();
        (self.permits(&url) && self.has_topic_overlap(&text)).then_some(url)
    }
    pub(super) fn date_hits(&self, lower: &str) -> usize {
        self.years
            .iter()
            .filter(|y| lower.contains(y.as_str()))
            .count()
    }
    fn discovery_score(&self, item: &ChatWebSearchItem, url: &Url) -> usize {
        let title = item.title.to_lowercase();
        let description = format!(
            "{title} {} {}",
            item.snippet.to_lowercase(),
            url.as_str().to_lowercase()
        );
        let relevance = self.matches(&description);
        let host = url.host_str().unwrap_or("");
        // Institutional suffix is at most a tie-breaker, not a claim of authority.
        5 * relevance
            + 3 * self.matches(&title)
            + 2 * self.date_hits(&description)
            + usize::from(
                relevance > 0
                    && (host.ends_with(".gov")
                        || host.contains(".gov.")
                        || host.ends_with(".edu")
                        || host.ends_with(".int")),
            )
    }
}

pub(super) fn key(url: &Url) -> String {
    let mut key = url.clone();
    key.set_fragment(None);
    let params: Vec<_> = url
        .query_pairs()
        .filter(|(k, _)| {
            let k = k.to_ascii_lowercase();
            !k.starts_with("utm_") && !matches!(k.as_str(), "fbclid" | "gclid")
        })
        .collect();
    if params.len() != url.query_pairs().count() {
        key.set_query(None);
        if !params.is_empty() {
            key.query_pairs_mut().extend_pairs(params);
        }
    }
    key.into()
}

pub(super) fn candidates(items: Vec<ChatWebSearchItem>, focus: &Focus) -> Vec<ChatWebSearchItem> {
    let mut seen = HashSet::new();
    let mut ranked: Vec<_> = items
        .into_iter()
        .filter_map(|item| {
            let url = focus.candidate_url(&item)?;
            if !seen.insert(key(&url)) {
                return None;
            }
            let host = url.host_str()?.trim_start_matches("www.").to_owned();
            let score = focus.discovery_score(&item, &url);
            Some((score, host, item))
        })
        .collect();
    ranked.sort_by_key(|r| std::cmp::Reverse(r.0));
    let mut rounds = HashMap::new();
    let mut ordered: Vec<_> = ranked
        .into_iter()
        .map(|(_, host, item)| {
            let round = rounds.entry(host).or_insert(0usize);
            *round += 1;
            (*round, item)
        })
        .collect();
    ordered.sort_by_key(|r| r.0); // stable: match strength/provider rank breaks ties
    ordered.into_iter().map(|(_, item)| item).collect()
}
