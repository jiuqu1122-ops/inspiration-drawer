use super::{
    write_generated_file, xlsx_formula, ChatCreateFileRequest, ChatSpreadsheetCell, GeneratedFormat,
};
use quick_xml::{escape::unescape, events::Event, Reader};
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Read,
    path::PathBuf,
};
use zip::ZipArchive;

const INVENTORY: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../src/features/chat/office/fixtures/stock-replenishment.json"
));
const ASSESSMENTS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../src/features/chat/office/fixtures/assessment-summary.json"
));

fn request(json: &str) -> ChatCreateFileRequest {
    let mut args: serde_json::Value = serde_json::from_str(json).unwrap();
    args["conversationId"] = json!("xlsx-fixture");
    serde_json::from_value(args).unwrap()
}

#[test]
fn cell_wire_contract_is_disjoint_and_has_no_cached_result_field() {
    for value in [
        json!(null),
        json!(true),
        json!(-3.125),
        json!(7),
        json!("=B2*3"),
        json!({"type":"formula","formula":"=B2*3"}),
    ] {
        let cell = serde_json::from_value::<ChatSpreadsheetCell>(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(cell).unwrap(), value);
    }
    for invalid in [
        json!({}),
        json!([]),
        json!(["formula", "=1"]),
        json!({"formula":"=A2"}),
        json!({"type":"text", "formula":"=A2"}),
        json!({"type":"formula"}),
        json!({"type":"formula","formula":15}),
        json!({"type":"formula","formula":"=A2","value":0}),
        json!({"type":"formula","formula":"=A2","cachedValue":"pretend"}),
    ] {
        assert!(
            serde_json::from_value::<ChatSpreadsheetCell>(invalid.clone()).is_err(),
            "accepted {invalid}"
        );
    }
}

#[test]
fn recognizes_only_complete_internal_expressions() {
    let sheets = [
        "Data".into(),
        "Q1 O'Brien".into(),
        "汇总".into(),
        "a|b".into(),
    ];
    for (input, expected) in [
        (" =  ( -a2 + $aa3 ) * b$9 ^ 2% ", "(-A2+$AA3)*B$9^2%"),
        (
            "sum('Q1 O''Brien'!B$2:$b7, data!a2, 汇总!B1)",
            "SUM('Q1 O''Brien'!B$2:$B7,'Data'!A2,'汇总'!B1)",
        ),
        (
            "=IF(AND(A2<>B2, TRUE), LEFT(A2,3) & \" & \"\"OK\"\"\", \"\")",
            "IF(AND(A2<>B2,TRUE),LEFT(A2,3)&\" & \"\"OK\"\"\",\"\")",
        ),
        (
            "=SUMIF(A2:A5,\">=1\",$D2:D5)",
            "SUMIF(A2:A5,\">=1\",$D2:D5)",
        ),
        ("=ROUND(PI()*1.5E-2,2)", "ROUND(PI()*1.5E-2,2)"),
        (
            "=LEN(\"[book] x | https://example.invalid/\")",
            "LEN(\"[book] x | https://example.invalid/\")",
        ),
        ("=XFD1048576", "XFD1048576"),
    ] {
        assert_eq!(xlsx_formula::normalize(input, &sheets).unwrap(), expected);
    }
    for invalid in [
        "",
        "=",
        "==1",
        "1+",
        "SUM(A2",
        "IF(A1,,2)",
        "A1 B2",
        "2(3)",
        "1E+",
        "1.2.3",
        "1e999",
        "=\"open",
        "A0",
        "$A$",
        "XFE1",
        "B1048577",
        "B2:C",
        "A:A",
        "1:3",
        "SUM(A1;A2)",
        "SUM(,B2)",
        "SUM(B2,)",
        "ROUND(1)",
        "PI(1)",
        "IF(A1,1,2,3)",
        "COUNTIF(2,3)",
        "SUMIF(A2,2,2*B2)",
        "missing!A1",
        "A1:B2:C3",
        "[book.xlsx]Data!A1",
        "'[book.xlsx]Data'!B2",
        "'C:\\book'!A1",
        "a|b!A1",
        "'a|b'!A1",
        "Data:汇总!A1",
        "HYPERLINK(A1)",
        "WEBSERVICE(A1)",
        "RTD(A1,A2,A3)",
        "EXEC(A1)",
        "CALL(A1)",
        "INDIRECT(A1)",
        "_xlfn.SUM(A1)",
        "NamedCell",
        "Table1[A]",
        "A1#",
        "SUM(1)extra",
        "=1\u{000b}+2",
        "=\"_x0022_\"",
        "=\"\u{ffff}\"",
    ] {
        assert!(
            xlsx_formula::normalize(invalid, &sheets).is_err(),
            "accepted {invalid:?}"
        );
    }
}

#[test]
fn rejects_overlong_or_deep_expressions_rather_than_truncating() {
    for invalid in [
        "1".repeat(8193),
        format!("{}1{}", "(".repeat(65), ")".repeat(65)),
        format!("{}PI(){}", "ABS(".repeat(64), ")".repeat(64)),
        format!("\"{}\"", "x".repeat(256)),
        format!("SUM({})", vec!["1"; 256].join(",")),
    ] {
        assert!(xlsx_formula::normalize(&invalid, &[]).is_err());
    }
}

#[test]
fn resolves_only_final_sheet_names_after_cleanup_and_deduplication() {
    let long = "🧪".repeat(17);
    let sheets = [
        "  '客户（Q1）'  ",
        "Été",
        "été",
        "bad/\u{1}name",
        &long,
        &long,
    ]
    .map(|name| super::ChatSpreadsheetSheet {
        name: name.into(),
        rows: vec![],
    });
    let names = super::unique_sheet_names(&sheets);
    assert_eq!(&names[..4], &["客户（Q1）", "Été", "été (2)", "bad__name"]);
    assert_ne!(names[4], names[5]);
    assert!(names.iter().all(|name| name.encode_utf16().count() <= 31));
    for (input, expected) in [
        ("='客户（Q1）'!a2", "'客户（Q1）'!A2"),
        ("='ÉTÉ (2)'!$a1", "'été (2)'!$A1"),
    ] {
        assert_eq!(xlsx_formula::normalize(input, &names).unwrap(), expected);
    }
    assert!(xlsx_formula::normalize("='  ''客户（Q1）''  '!A2", &names).is_err());
}

#[test]
fn reports_the_actual_bad_cell_before_creating_an_xlsx() {
    let path = super::tests::temp_path("xlsx");
    let req = request(&json!({ "format":"xlsx", "fileName":"reject.xlsx", "sheets":[
        {"name":"First","rows":[[1]]},
        {"name":"Last","rows":[["label"],["=literal",{"type":"formula","formula":"=IF(A1,WEBSERVICE(A2),0)"}]]}
    ] }).to_string());
    let err = write_generated_file(&path, GeneratedFormat::Xlsx, &req, &HashMap::new())
        .err()
        .expect("must reject nested disallowed function");
    assert!(
        err.contains("Last!B2") && err.contains("WEBSERVICE"),
        "{err}"
    );
    assert!(!path.exists());
}

fn read_part(zip: &mut ZipArchive<fs::File>, part: &str) -> String {
    let mut text = String::new();
    zip.by_name(part)
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    text
}

// Inspect cells from the actual zipped worksheet, not the writer's in-memory model.
fn formulas(xml: &str) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    let mut reader = Reader::from_str(xml);
    loop {
        match reader.read_event().unwrap() {
            Event::Start(c) if c.name().as_ref() == b"c" => {
                let body = reader.read_text(c.name()).unwrap();
                if let Some(f) = body.strip_prefix("<f>") {
                    assert!(
                        c.try_get_attribute("t").unwrap().is_none(),
                        "unexpected cached type"
                    );
                    let expr = f
                        .strip_suffix("</f>")
                        .expect("formula cells must have no <v> or inline string");
                    assert!(!expr.contains('<'), "nested markup in formula");
                    let r = c.try_get_attribute("r").unwrap().unwrap();
                    let address = std::str::from_utf8(r.value.as_ref()).unwrap().to_owned();
                    result.insert(address, unescape(expr).unwrap().into_owned());
                }
            }
            Event::Eof => break,
            _ => (),
        }
    }
    result
}

#[test]
fn reopens_xlsx_fixtures_from_the_create_file_writer() {
    let retain = std::env::var_os("CHAT_XLSX_FIXTURE_DIR").map(PathBuf::from);
    for fixture in [INVENTORY, ASSESSMENTS] {
        let req = request(fixture);
        let path = match &retain {
            Some(root) => {
                fs::create_dir_all(root).unwrap();
                root.join(&req.file_name)
            }
            None => super::tests::temp_path("xlsx"),
        };
        write_generated_file(&path, GeneratedFormat::Xlsx, &req, &HashMap::new()).unwrap();
        let mut zip = ZipArchive::new(fs::File::open(&path).unwrap()).unwrap();
        let workbook = read_part(&mut zip, "xl/workbook.xml");
        for attr in [
            "calcMode=\"auto\"",
            "fullCalcOnLoad=\"1\"",
            "forceFullCalc=\"1\"",
        ] {
            assert!(workbook.contains(attr));
        }
        assert!(!zip.file_names().any(|name| name.contains("externalLinks")
            || name.ends_with(".bin")
            || name.contains("calcChain")));
        let first = read_part(&mut zip, "xl/worksheets/sheet1.xml");
        let cells = formulas(&first);
        if fixture == INVENTORY {
            assert_eq!(cells.len(), 8);
            assert_eq!(cells["D2"], "MAX(0,C2-B2)");
            assert_eq!(cells["F3"], "ROUND(D3*E3,2)");
            assert_eq!(cells["G2"], "IF(D2>0,\"需补货\",\"充足\")");
            assert_eq!(cells["F4"], "SUM(F2:F3)");
            assert!(
                first.contains("<c r=\"E2\"><v>1.25</v></c>") && first.contains("<c r=\"E4\"/>")
            );
        } else {
            assert_eq!(cells.len(), 3);
            assert_eq!(cells["B2"], "ROUND(AVERAGE('测验 Data''s'!$B$2:B4),1)");
            assert_eq!(cells["B3"], "COUNTIF('测验 Data''s'!C2:C4,\"达标\")");
            assert_eq!(cells["B4"], "'测验 Data''s'!A2&\"：\"&'测验 Data''s'!C2");
            assert!(first.contains(
                "<c r=\"B5\" t=\"inlineStr\"><is><t xml:space=\"preserve\">=SUM(1,2)</t></is></c>"
            ));
            let second = read_part(&mut zip, "xl/worksheets/sheet2.xml");
            assert!(second.contains("<c r=\"D2\" t=\"b\"><v>0</v></c>"));
            let scores = formulas(&second);
            assert_eq!(scores.len(), 3);
            for i in 2..=4 {
                assert_eq!(
                    scores[&format!("C{i}")],
                    format!("IF(B{i}>='汇总'!$B$6,\"达标\",\"待复核\")")
                );
            }
        }
        drop(zip);
        if retain.is_none() {
            fs::remove_file(path).unwrap();
        }
    }
}
