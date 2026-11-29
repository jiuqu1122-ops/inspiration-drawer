use super::{attr, tag, visible, NodeRef, Passages, MAX_LINE};

const MAX_COLS: usize = 48;
fn span(cell: &NodeRef, name: &str) -> Option<usize> {
    match attr(cell, name) {
        None => Some(1),
        Some(v) => v
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| (1..=MAX_COLS).contains(n)),
    }
}
fn label_like(s: &str) -> bool {
    let s = s.to_lowercase();
    s.chars().any(char::is_alphabetic) && !s.chars().any(|c| c.is_ascii_digit())
        || s.trim_end_matches('年')
            .parse::<u16>()
            .is_ok_and(|y| (1800..=2199).contains(&y))
}
fn combine<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    let mut unique = Vec::new();
    for s in parts {
        if !s.is_empty() && !unique.contains(&s) {
            unique.push(s);
        }
    }
    unique.join(" / ")
}

/// Expand only spans with a known, bounded rectangular layout. Each emitted passage repeats
/// its local caption/section, row key and applicable column labels (including header groups).
/// Never zip flattened numbers from different rows or borrow labels from another table.
pub(super) fn collect(node: &NodeRef, section: &str, preceding: &str, out: &mut Passages<'_>) {
    let caption = node
        .select_first("caption")
        .map(|n| visible(n.as_node()))
        .unwrap_or_default();
    let prior = preceding.to_lowercase();
    let near = if prior.starts_with("表")
        || prior.starts_with("table ")
        || prior.contains("单位")
        || prior.contains("unit:")
        || prior.contains("units:")
    {
        preceding
    } else {
        ""
    };
    let mut local = combine([section, near, caption.as_str()]);
    let mut headers: Vec<String> = Vec::new();
    let mut carry: Vec<Option<(usize, String)>> = vec![None; MAX_COLS];
    let mut data_started = false;
    for row in node.select("tr").unwrap().take(2048) {
        let cells: Vec<_> = row
            .as_node()
            .children()
            .filter(|c| matches!(tag(c), "td" | "th"))
            .collect();
        if cells.is_empty() {
            continue;
        }
        let spans: Option<Vec<_>> = cells
            .iter()
            .map(|c| Some((span(c, "colspan")?, span(c, "rowspan")?)))
            .collect();
        let Some(spans) = spans else { return };
        if cells.len() == 1 && spans[0].0 > 1 {
            // A merged section label changes the population/period. Don't retain earlier
            // headers across such a boundary or promote a long footnote into data.
            let s = visible(&cells[0]);
            if s.chars().count() > 100 {
                return;
            }
            local = combine([section, near, caption.as_str(), &s]);
            headers.clear();
            carry.fill(None);
            data_started = false;
            continue;
        }
        let mut grid = vec![None; MAX_COLS];
        for (i, v) in carry.iter_mut().enumerate() {
            if let Some((left, s)) = v {
                grid[i] = Some(s.clone());
                *left -= 1;
                if *left == 0 {
                    *v = None;
                }
            }
        }
        let mut column = 0;
        for (cell, &(cols, rows)) in cells.iter().zip(&spans) {
            while column < MAX_COLS && grid[column].is_some() {
                column += 1;
            }
            if column + cols > MAX_COLS || grid[column..column + cols].iter().any(Option::is_some) {
                return;
            }
            let s = visible(cell);
            for j in column..column + cols {
                grid[j] = Some(s.clone());
                if rows > 1 {
                    carry[j] = Some((rows - 1, s.clone()));
                }
            }
            column += cols;
        }
        let width = grid.iter().rposition(Option::is_some).map_or(0, |i| i + 1);
        let Some(values) = grid.into_iter().take(width).collect::<Option<Vec<_>>>() else {
            return;
        };
        if width < 2 {
            continue;
        }
        let th = cells
            .iter()
            .all(|c| tag(c) == "th" && attr(c, "scope").as_deref() != Some("row"));
        let head = th
            || row.as_node().ancestors().any(|n| tag(&n) == "thead")
            || (!data_started
                && headers.is_empty()
                && values
                    .iter()
                    .skip(1)
                    .filter(|s| !s.is_empty())
                    .all(|s| label_like(s))
                && values.iter().skip(1).any(|s| !s.is_empty()));
        if head {
            if data_started {
                headers.clear();
                data_started = false;
            }
            if headers.is_empty() {
                headers.resize(width, String::new());
            }
            if headers.len() != width {
                return;
            }
            for (h, v) in headers.iter_mut().zip(&values) {
                *h = combine([h.as_str(), v]);
            }
            continue;
        }
        data_started = true;
        if spans.iter().any(|&(n, _)| n != 1) {
            continue;
        } // don't assign a merged data value to several measures
        if headers.is_empty() {
            // A label/value datasheet has no year/column dimension to infer.
            if width == 2 && values[0].chars().any(char::is_alphabetic) && !values[1].is_empty() {
                out.add(&local, &values.join(" | "), true);
            }
            continue;
        }
        if headers.len() != width || values.iter().all(String::is_empty) {
            continue;
        }
        let pairs: Vec<_> = headers
            .iter()
            .zip(&values)
            .filter(|(_, v)| !v.is_empty())
            .map(|(h, v)| {
                if h.is_empty() {
                    v.clone()
                } else {
                    format!("{h}: {v}")
                }
            })
            .collect();
        let line = pairs.join(" | ");
        if line.chars().count() + local.chars().count() + 3 <= MAX_LINE {
            out.add(&local, &line, true);
        } else if !values[0].is_empty() {
            // wide historical series: keep complete (row label, dated column, value) tuples
            for (h, v) in headers.iter().zip(&values).skip(1) {
                if !h.is_empty() && !v.is_empty() {
                    out.add(&local, &format!("{} | {h}: {v}", pairs[0]), true);
                }
            }
        }
    }
}
