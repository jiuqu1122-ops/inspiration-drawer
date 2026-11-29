//! The create_file formula dialect is deliberately smaller than Excel's. This is a
//! recognizer, not a calculation engine. Emit only recognized tokens; never pass an
//! unchecked formula, name, external reference or function through to the workbook.

const MAX_FORMULA: usize = 8192;
const MAX_DEPTH: usize = 64;

pub(super) fn normalize(source: &str, sheets: &[String]) -> Result<String, String> {
    if source.encode_utf16().count() > MAX_FORMULA {
        return Err(format!("公式不能超过 {MAX_FORMULA} 个字符"));
    }
    if source
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}'))
        || source.as_bytes().windows(7).any(|s| {
            s[0] == b'_'
                && s[1].eq_ignore_ascii_case(&b'x')
                && s[2..6].iter().all(u8::is_ascii_hexdigit)
                && s[6] == b'_'
        })
    {
        return Err("公式不支持控制字符或 OOXML 转义序列".into());
    }
    let source = source.trim_matches(' ');
    let mut parser = Parser {
        rest: source.strip_prefix('=').unwrap_or(source),
        sheets,
        output: String::with_capacity(source.len()),
    };
    parser.expression(0)?;
    if !parser.rest.trim_matches(' ').is_empty() {
        return Err("存在多余或不支持的公式语法（不能使用外部引用、DDE 或名称）".into());
    }
    if parser.output.encode_utf16().count() > MAX_FORMULA {
        return Err("补全工作表引用后的公式过长".into());
    }
    Ok(parser.output)
}

// A closed set of built-in, workbook-local functions. No add-ins, XLM functions,
// string-to-reference/evaluation, hyperlinks, data connections or future functions.
fn arity(name: &str) -> Option<(usize, usize)> {
    Some(match name {
        "SUM" | "PRODUCT" | "AVERAGE" | "MIN" | "MAX" | "COUNT" | "COUNTA" | "AND" | "OR"
        | "CONCATENATE" => (1, 255),
        "ABS" | "INT" | "LEN" | "TRIM" | "UPPER" | "LOWER" | "NOT" | "YEAR" | "MONTH" | "DAY" => {
            (1, 1)
        }
        "ROUND" | "ROUNDUP" | "ROUNDDOWN" | "MOD" | "POWER" | "IFERROR" | "COUNTIF" => (2, 2),
        "SUMIF" | "IF" => (2, 3),
        "LEFT" | "RIGHT" => (1, 2),
        "MID" | "DATE" => (3, 3),
        "TRUE" | "FALSE" | "PI" => (0, 0),
        _ => return None,
    })
}

// Validate relative, mixed and absolute A1 coordinates. Bare names, row/column-only
// ranges and coordinates beyond XFD1048576 must not be reinterpreted as names.
fn valid_cell(word: &str) -> bool {
    let word = word.strip_prefix('$').unwrap_or(word);
    let col_len = word.bytes().take_while(u8::is_ascii_alphabetic).count();
    if !(1..=3).contains(&col_len) {
        return false;
    }
    let (column, row) = word.split_at(col_len);
    let column = column.bytes().fold(0u32, |n, c| {
        n * 26 + u32::from(c.to_ascii_uppercase() - b'A' + 1)
    });
    let row = row.strip_prefix('$').unwrap_or(row);
    column <= 16_384
        && !row.starts_with('0')
        && row.bytes().all(|c| c.is_ascii_digit())
        && row
            .parse::<u32>()
            .is_ok_and(|n| (1..=1_048_576).contains(&n))
}

struct Parser<'a, 's> {
    rest: &'a str,
    sheets: &'s [String],
    output: String,
}

impl<'a> Parser<'a, '_> {
    fn skip_spaces(&mut self) {
        self.rest = self.rest.trim_start_matches(' ');
    }

    fn punctuation(&mut self, token: &str) -> bool {
        self.skip_spaces();
        if let Some(rest) = self.rest.strip_prefix(token) {
            self.rest = rest;
            self.output.push_str(token);
            true
        } else {
            false
        }
    }

    fn require(&mut self, token: &str) -> Result<(), String> {
        if self.punctuation(token) {
            Ok(())
        } else {
            Err(format!("公式中缺少 {token}"))
        }
    }

    // expression := operand (binary-operator operand)*. Keep operators and
    // parentheses in their original order: precedence belongs to the spreadsheet.
    // The return value distinguishes a reference from a computed function argument.
    fn expression(&mut self, depth: usize) -> Result<bool, String> {
        let mut reference = self.operand(depth)?;
        while [
            "<=", ">=", "<>", "<", ">", "=", "+", "-", "*", "/", "^", "&",
        ]
        .iter()
        .any(|op| self.punctuation(op))
        {
            self.operand(depth)?;
            reference = false;
        }
        Ok(reference)
    }

    fn nested(depth: usize) -> Result<usize, String> {
        if depth < MAX_DEPTH {
            Ok(depth + 1)
        } else {
            Err("公式嵌套过深".into())
        }
    }

    fn operand(&mut self, depth: usize) -> Result<bool, String> {
        let mut signed = false;
        while self.punctuation("-") || self.punctuation("+") {
            signed = true;
        }
        let reference = match self.rest.chars().next() {
            Some('(') => {
                self.punctuation("(");
                let reference = self.expression(Self::nested(depth)?)?;
                self.require(")")?;
                reference
            }
            Some('"') => {
                let literal = self.quoted('"')?;
                if literal[1..literal.len() - 1]
                    .replace("\"\"", "\"")
                    .encode_utf16()
                    .count()
                    > 255
                {
                    return Err("单个公式文本常量不能超过 255 个字符".into());
                }
                self.output.push_str(literal);
                false
            }
            Some('\'') => {
                let token = self.quoted('\'')?;
                self.sheet_reference(&token[1..token.len() - 1].replace("''", "'"))?;
                true
            }
            Some('0'..='9' | '.') => {
                self.number()?;
                false
            }
            _ => {
                let word = self.word();
                if word.is_empty() {
                    return Err("需要数值、文本、A1 引用或受支持的函数".into());
                }
                self.skip_spaces();
                if self.rest.starts_with('!') {
                    self.sheet_reference(word)?;
                    true
                } else if self.rest.starts_with('(') {
                    self.function(&word.to_ascii_uppercase(), Self::nested(depth)?)?;
                    false
                } else if word.eq_ignore_ascii_case("TRUE") || word.eq_ignore_ascii_case("FALSE") {
                    self.output.push_str(&word.to_ascii_uppercase());
                    false
                } else {
                    self.reference(word)?;
                    true
                }
            }
        };
        let percent = self.punctuation("%");
        Ok(reference && !signed && !percent)
    }

    fn word(&mut self) -> &'a str {
        self.skip_spaces();
        let end = self
            .rest
            .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | '$')))
            .unwrap_or(self.rest.len());
        let (word, rest) = self.rest.split_at(end);
        self.rest = rest;
        word
    }

    // Both Excel text literals and quoted sheet names escape a delimiter by doubling it.
    fn quoted(&mut self, quote: char) -> Result<&'a str, String> {
        let start = self.rest;
        let mut chars = start.char_indices().skip(1).peekable();
        while let Some((i, c)) = chars.next() {
            if c == quote {
                if chars.next_if(|&(_, next)| next == quote).is_some() {
                    continue;
                }
                self.rest = &start[i + 1..];
                return Ok(&start[..i + 1]);
            }
        }
        Err("公式中的引号未闭合".into())
    }

    fn number(&mut self) -> Result<(), String> {
        let bytes = self.rest.as_bytes();
        let digits = |i: usize| bytes[i..].iter().take_while(|b| b.is_ascii_digit()).count();
        let mut i = digits(0);
        if bytes.get(i) == Some(&b'.') {
            i += 1;
            i += digits(i);
        }
        if matches!(bytes.get(i), Some(b'e' | b'E')) {
            i += 1;
            if matches!(bytes.get(i), Some(b'+' | b'-')) {
                i += 1;
            }
            i += digits(i);
        }
        let (literal, rest) = self.rest.split_at(i);
        if !literal.parse::<f64>().is_ok_and(f64::is_finite) {
            return Err("公式中的数值无效".into());
        }
        self.output.push_str(literal);
        self.rest = rest;
        Ok(())
    }

    fn reference(&mut self, first: &str) -> Result<(), String> {
        self.cell(first)?;
        if self.punctuation(":") {
            let last = self.word();
            self.cell(last)?;
        }
        Ok(())
    }

    fn cell(&mut self, word: &str) -> Result<(), String> {
        if !valid_cell(word) {
            return Err(format!("无效的 A1 引用或不支持的名称：{word}"));
        }
        self.output.push_str(&word.to_ascii_uppercase());
        Ok(())
    }

    fn sheet_reference(&mut self, name: &str) -> Result<(), String> {
        // Excel permits punctuation in a quoted local title. Resolve the title first,
        // then emit it quoted; never let workbook/path or DDE syntax into a qualifier.
        if name
            .chars()
            .any(|c| c == '|' || super::invalid_sheet_char(c))
        {
            return Err("仅支持安全的本工作簿工作表名称，禁止外部或 DDE 引用".into());
        }
        let sheet = self
            .sheets
            .iter()
            .find(|s| super::same_sheet_name(s, name))
            .ok_or_else(|| format!("引用的工作表不在本工作簿中：{name}"))?;
        self.output.push('\'');
        self.output.push_str(&sheet.replace('\'', "''"));
        self.output.push('\'');
        self.require("!")?;
        let first = self.word();
        self.reference(first)
    }

    fn function(&mut self, name: &str, depth: usize) -> Result<(), String> {
        let (min, max) = arity(name).ok_or_else(|| format!("不支持的公式函数：{name}"))?;
        self.output.push_str(name);
        self.require("(")?;
        let mut count = 0;
        if !self.punctuation(")") {
            loop {
                count += 1;
                if count > max {
                    return Err(format!("{name} 的参数过多"));
                }
                let reference = self.expression(depth)?;
                if !reference && matches!((name, count), ("COUNTIF" | "SUMIF", 1) | ("SUMIF", 3)) {
                    return Err(format!("{name} 的第 {count} 个参数必须是单元格或区域引用"));
                }
                if !self.punctuation(",") {
                    break;
                }
            }
            self.require(")")?;
        }
        if count < min {
            return Err(format!("{name} 的参数不足"));
        }
        Ok(())
    }
}
