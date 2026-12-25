use super::content::{plain, text};
use super::*;
use proptest::prelude::*;

fn questions(html: &str) -> Vec<FormQuestion> {
    parse(html).questions
}

fn q(question: &str, options: &[&str]) -> FormQuestion {
    FormQuestion {
        question: question.into(),
        options: options.iter().map(|o| o.to_string()).collect(),
        recommended: None,
        multi: false,
    }
}

#[test]
fn a_radio_fieldset_is_one_single_choice_question() {
    let html = r#"<form><fieldset><legend>Pick a letter?</legend><label><input type="radio" name="letter" value="A"> A</label><label><input type="radio" name="letter" value="B"> B</label></fieldset></form>"#;
    assert_eq!(questions(html), vec![q("Pick a letter?", &["A", "B"])]);
}

#[test]
fn checkboxes_are_multi_and_a_checked_radio_is_the_recommendation() {
    let html = r#"<form>
        <fieldset><legend>Which &amp; where?</legend>
          <label><input type="checkbox" name="w" value="web"> Web</label>
          <label><input type="checkbox" name="w" value="api" checked> API</label>
        </fieldset>
        <fieldset><legend>Ship now?</legend>
          <label><input type="radio" name="s" value="y"> Yes</label>
          <label><input type="radio" name="s" value="n" checked> No</label>
        </fieldset></form>"#;
    let got = questions(html);
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].question, "Which & where?");
    assert!(got[0].multi);
    assert_eq!(got[0].recommended, None, "a checked box is not a pick");
    assert_eq!(got[1].options, ["Yes", "No"]);
    assert!(!got[1].multi);
    assert_eq!(got[1].recommended, Some(1));
}

#[test]
fn text_controls_and_selects_are_questions_named_by_their_label() {
    let html = r#"<form>
        <label>Branch name <input type="text" name="branch"></label>
        <label>Notes <textarea name="notes">prefilled text</textarea></label>
        <label>Region <select name="r"><option>au</option><option value="us">US</option></select></label>
        <input type="hidden" name="x" value="y"><input type="submit" value="Go">
        </form>"#;
    assert_eq!(
        questions(html),
        vec![
            q("Branch name", &[]),
            q("Notes", &[]),
            q("Region", &["au", "US"])
        ]
    );
}

#[test]
fn unwrapped_controls_use_following_text_the_legend_or_the_nearest_prompt() {
    let html = r#"<form>
        <p>Which database?</p>
        <input type="radio" name="db" value="sqlite"> SQLite
        <input type="radio" name="db" value="pg"> Postgres
        <fieldset><legend>About you</legend><input type="text" name="n" aria-label="Your name"></fieldset>
        </form>"#;
    assert_eq!(
        questions(html),
        vec![
            q("Which database?", &["SQLite", "Postgres"]),
            q("Your name", &[])
        ]
    );
}

#[test]
fn a_form_with_no_controls_asks_nothing() {
    assert!(questions("<form><p>Just reading</p></form>").is_empty());
    assert!(questions("").is_empty());
}

#[test]
fn forms_title_the_first_real_field_and_ignore_intro_and_outside_content() {
    for (html, expected) in [
        (
            "<input name=outside><form><p>Setup</p><label>Project &#110;ame <input name=n></label></form>",
            "Project name",
        ),
        (
            "<form><p>Setup</p><input id=a name=a><label for=a>Your name</label></form>",
            "Your name",
        ),
        (
            "<form><p>Which port?</p><input name=sentry_dsn></form>",
            "Which port?",
        ),
        (
            "<form><fieldset><legend>Settings</legend><input name=project_name><label><input name=rebuild type=checkbox> Rebuild</label></fieldset></form>",
            "project name",
        ),
        (
            "<form><fieldset><legend>Retry</legend><p>Which <b>failures?</b></p><label><input type=checkbox name=r value=a> 5xx</label><label><input type=checkbox name=r value=b> 4xx</label></fieldset></form>",
            "Which failures?",
        ),
        (
            "<form><section>Setup</section><section>Which store?</section><input name=s type=radio value=a><input name=s type=radio value=b></form>",
            "Which store?",
        ),
        (
            "<form><input type=submit><p>Skipped</p><input type=checkbox><p>Ship it?</p><input name=s type=radio value=y><input name=s type=radio value=n></form>",
            "Ship it?",
        ),
        (
            "<form><h2>Review</h2><pre>x</pre><label for=ok>I approve</label><input id=ok name=ok type=checkbox></form>",
            "I approve",
        ),
    ] {
        assert_eq!(questions(html)[0].question, expected);
    }
}

#[test]
fn named_deck_cards_are_optional_boolean_verdicts() {
    let form = parse(
        "<form><booldeck no=Later><card><p>Unnamed</p></card>\
         <card name=ship yes=Deploy><p>Ship <b>v2?</b></p></card>\
         <card name=skip><p>Skip this</p></card>\
         <card name=archive><img alt='Archive v1?'></card></booldeck></form>",
    );
    assert_eq!(form.fallback_question.as_deref(), Some("Ship v2?"));
    assert!(
        form.questions.is_empty(),
        "file metadata uses the first deck title"
    );
    let data = form
        .data(&[
            answer(&["Deploy"], None),
            answer(&[], None),
            answer(&["Later"], None),
        ])
        .unwrap();
    assert_eq!(Value::Object(data), json!({"ship": true, "archive": false}));
}

fn answer<'a>(selected: &[&'a str], custom: Option<&'a str>) -> FormAnswer<'a> {
    FormAnswer {
        selected: selected.to_vec(),
        custom,
    }
}

#[test]
fn an_answer_submits_what_omps_own_dialog_would() {
    let form = parse(
        r#"<form>
        <input type="hidden" name="ticket" value="T-1">
        <fieldset><legend>Database?</legend>
          <label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
          <label><input type="radio" name="db" value="pg"> Postgres</label>
        </fieldset>
        <fieldset><legend>Extras?</legend>
          <label><input type="checkbox" name="extras" value="cache"> Cache</label>
          <label><input type="checkbox" name="extras" value="queue"> Queue</label>
        </fieldset>
        <label><input type="checkbox" name="tests"> Write tests</label>
        <label>Region <select name="region"><option value="au">Sydney</option><option>us</option></select></label>
        <label>Replicas <input type="number" name="replicas" min="1" max="5"></label>
        <label>Notes <textarea name="notes"></textarea></label>
        </form>"#,
    );
    let labels: Vec<&str> = form.questions.iter().map(|q| q.question.as_str()).collect();
    assert_eq!(
        labels,
        [
            "Database?",
            "Extras?",
            "Write tests",
            "Region",
            "Replicas",
            "Notes"
        ]
    );
    let data = form
        .data(&[
            answer(&["Postgres"], None),
            answer(&["Queue", "Cache"], Some(" search ")),
            answer(&["Write tests"], None),
            answer(&["Sydney"], None),
            answer(&[], Some("3")),
            answer(&[], None),
        ])
        .expect("valid answers");
    assert_eq!(
        Value::Object(data),
        json!({
            "ticket": "T-1",
            "db": "pg",
            "extras": ["cache", "queue", "search"],
            "tests": "on",
            "region": "au",
            "replicas": 3.0,
            "notes": "",
        })
    );

    let data = form
        .data(&[
            answer(&[], Some("DuckDB")),
            answer(&[], None),
            answer(&[], None),
            answer(&["us"], None),
            answer(&[], Some("1")),
            answer(&[], Some("ship it")),
        ])
        .expect("valid answers");
    assert_eq!(
        Value::Object(data),
        json!({
            "ticket": "T-1",
            "db": "DuckDB",
            "extras": [],
            "region": "us",
            "replicas": 1.0,
            "notes": "ship it",
        }),
        "typed text replaces a radio; an empty group is an empty list; an unticked box submits nothing"
    );
}

#[test]
fn answers_the_terminal_dialog_would_refuse_are_refused() {
    let form = parse(
        r#"<form>
        <label>Region <select name="region"><option>au</option><option>us</option></select></label>
        <fieldset><legend>Mode?</legend>
          <label><input type="radio" name="mode" value="a" required> Fast</label>
          <label><input type="radio" name="mode" value="b"> Other (say which)</label>
        </fieldset>
        <label>Replicas <input type="number" name="replicas" min="1" max="5" required></label>
        <label>Contact <input type="email" name="contact" maxlength="12"></label>
        </form>"#,
    );
    let fields: Vec<_> = form.live_questions().collect();
    assert!(
        !fields[1].allow_custom,
        "an explicit Other choice is not free text"
    );
    assert!(fields[2].required);
    assert!(!fields[3].required);
    let try_with = |region: FormAnswer<'_>,
                    mode: FormAnswer<'_>,
                    replicas: Option<&str>,
                    contact: Option<&str>| {
        form.data(&[region, mode, answer(&[], replicas), answer(&[], contact)])
            .map(Value::Object)
    };
    let ok = try_with(
        answer(&["au"], None),
        answer(&["Fast"], None),
        Some("2"),
        Some("a@b.c"),
    );
    assert_eq!(
        ok,
        Ok(json!({"region": "au", "mode": "a", "replicas": 2.0, "contact": "a@b.c"}))
    );
    for (why, got) in [
        (
            "a select offers no free text",
            try_with(
                answer(&[], Some("eu")),
                answer(&["Fast"], None),
                Some("2"),
                None,
            ),
        ),
        (
            "a group with its own Other option takes no free text",
            try_with(
                answer(&["au"], None),
                answer(&[], Some("slow")),
                Some("2"),
                None,
            ),
        ),
        (
            "a required group needs a pick",
            try_with(answer(&["au"], None), answer(&[], None), Some("2"), None),
        ),
        (
            "a required field needs text",
            try_with(answer(&["au"], None), answer(&["Fast"], None), None, None),
        ),
        (
            "a number field takes a number",
            try_with(
                answer(&["au"], None),
                answer(&["Fast"], None),
                Some("two"),
                None,
            ),
        ),
        (
            "a number above its maximum",
            try_with(
                answer(&["au"], None),
                answer(&["Fast"], None),
                Some("9"),
                None,
            ),
        ),
        (
            "an email field takes an address",
            try_with(
                answer(&["au"], None),
                answer(&["Fast"], None),
                Some("2"),
                Some("nope"),
            ),
        ),
        (
            "text over its maximum length",
            try_with(
                answer(&["au"], None),
                answer(&["Fast"], None),
                Some("2"),
                Some("someone@example.com"),
            ),
        ),
        (
            "a label that was never offered",
            try_with(
                answer(&["eu"], None),
                answer(&["Fast"], None),
                Some("2"),
                None,
            ),
        ),
    ] {
        assert!(got.is_err(), "{why}: {got:?}");
    }
    assert!(form.data(&[]).is_err(), "every question needs an answer");
}

#[test]
fn a_disabled_option_is_not_offered_but_still_shapes_its_group() {
    let form = parse(
        r#"<form><fieldset><legend>Targets?</legend>
          <label><input type="checkbox" name="t" value="linux"> Linux</label>
          <label><input type="checkbox" name="t" value="plan9" disabled> Plan 9</label>
        </fieldset></form>"#,
    );
    assert_eq!(form.questions[0].options, ["Linux"]);
    let data = form.data(&[answer(&["Linux"], None)]).expect("valid");
    assert_eq!(Value::Object(data), json!({"t": ["linux"]}));
    assert_eq!(
        form.data(&[answer(&["Linux"], Some("plan9"))]).unwrap()["t"],
        json!(["linux"]),
        "typing the value of a disabled option cannot bypass the disabled state",
    );
}

const CHART: &str = r##"<svg viewBox="0 0 10 10" aria-label="Latency by region"><title>ignored</title><rect width="4" height="4"/></svg>"##;

/// Every block of the form, in the order the phone draws it.
fn blocks(form: &Form) -> Vec<Block> {
    let mut all = Vec::new();
    for live in form.live_questions() {
        all.extend(live.content.before.clone());
        all.extend(live.content.blocks.clone());
        for choice in live.choices {
            all.extend(choice.before.clone());
            all.extend(choice.blocks.clone());
        }
        all.extend(live.content.after.clone());
    }
    all.extend(form.after.clone());
    all
}

fn pictures(html: &str) -> Vec<(String, String)> {
    blocks(&parse(html))
        .into_iter()
        .filter_map(|block| match block {
            Block::Svg(picture) => Some((picture.svg, picture.label)),
            _ => None,
        })
        .collect()
}

#[test]
fn an_inline_svg_stays_where_it_was_drawn() {
    let html = format!(
        r#"<form><p>Intro</p>{CHART}<fieldset><legend>Which?</legend>
        <label><input type="radio" name="a" value="x"> X</label>
        <label><input type="radio" name="a" value="y"> Y</label></fieldset>
        <label>Why <input name="why"></label><svg><title>Closing &amp; notes</title></svg></form>"#
    );
    let form = parse(&html);
    assert_eq!(form.questions.len(), 2, "pictures are not questions");
    assert!(
        matches!(&form.controls[0].content.before[1], Block::Svg(picture)
        if picture.svg == CHART && picture.label == "Latency by region")
    );
    assert!(matches!(&form.after[0], Block::Svg(picture) if picture.label == "Closing & notes"));
}

#[test]
fn an_svg_data_url_is_drawn_and_any_other_picture_goes_by_its_address() {
    let svg =
        r#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>"#;
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD.encode(svg);
    let pct =
        "data:image/svg+xml;charset=utf-8,%3Csvg%20viewBox%3D%220%200%202%202%22%3E%3C%2Fsvg%3E";
    let html = format!(
        r#"<form><img src="data:image/svg+xml;base64,{b64}" alt="Block &lt;diagram&gt;">
        <label>One <input name="one"></label>
        <img src='{pct}'><img src="https://example.test/a.png" alt="remote">
        <img src="data:image/png;base64,AAAA" alt="png"><img src="shots/a b.png" alt="local">
        <label>Two <input name="two"></label></form>"#
    );
    let got = pictures(&html);
    assert_eq!(got[0], (svg.to_owned(), "Block <diagram>".to_owned()));
    assert!(got[1].0.starts_with("<svg viewBox=\"0 0 2 2\">"));
    assert_eq!(
        image_sources(&html),
        [
            "https://example.test/a.png",
            "data:image/png;base64,AAAA",
            "shots/a b.png"
        ]
    );
}

#[test]
fn a_picture_that_cannot_be_sent_is_said_to_be_missing() {
    for hostile in [
        r#"<svg aria-label="Plan"><script>alert(1)</script></svg>"#,
        r#"<svg aria-label="Plan" onload="x()"></svg>"#,
        r#"<svg aria-label="Plan"><foreignObject><div>hi</div></foreignObject></svg>"#,
        r#"<svg aria-label="Plan"><image href="https://example.test/p.png"/></svg>"#,
        r#"<svg aria-label="Plan"><use xlink:href="https://example.test/s.svg#a"/></svg>"#,
        r#"<svg aria-label="Plan"><rect style="fill:url(https://example.test/p)"/></svg>"#,
        r#"<svg aria-label="Plan"><style>@import url(x.css);</style></svg>"#,
        r#"<svg aria-label="Plan"><a href="javascript:x()"><text>t</text></a></svg>"#,
        r#"<img alt="Plan">"#,
    ] {
        let form = parse(&format!(
            r#"<form>{hostile}<label>Name <input name="n"></label></form>"#
        ));
        assert_eq!(form.questions.len(), 1, "{hostile}");
        assert_eq!(
            form.controls[0].content.before,
            [Block::Missing {
                label: "Plan".into()
            }],
            "{hostile}"
        );
    }
    // The safe forms of the same constructs are kept.
    let safe = r##"<svg><defs><linearGradient id="g"/></defs><use href="#g"/><rect fill="url(#g)"/></svg>"##;
    assert_eq!(
        pictures(&format!(r#"<form>{safe}<input name="n"></form>"#)).len(),
        1
    );
}

#[test]
fn a_self_closing_or_unclosed_svg_does_not_swallow_the_rest_of_the_form() {
    for svg in [r#"<svg width="1"/>"#, "<svg><rect/>"] {
        let html = format!(r#"<form>{svg}<label>Name <input name="n"></label></form>"#);
        assert_eq!(questions(&html)[0].question, "Name", "{svg}");
        assert!(pictures(&html).is_empty());
    }
}

#[test]
fn pictures_are_bounded_by_their_bytes_never_silently() {
    let of = |bytes: usize| format!("<svg><desc>{}</desc></svg>", "x".repeat(bytes));
    let missing = |html: &str| {
        blocks(&parse(html))
            .iter()
            .filter(|block| matches!(block, Block::Missing { .. }))
            .count()
    };
    let html =
        |pictures: &str| format!(r#"<form>{pictures}<label>Name <input name="n"></label></form>"#);
    assert_eq!(missing(&html(&of(svg::MAX_SVG_BYTES))), 1);
    let bulky = html(&of(svg::MAX_SVG_BYTES - 64).repeat(4));
    assert_eq!(
        pictures(&bulky).len(),
        svg::MAX_FORM_BYTES / svg::MAX_SVG_BYTES
    );
    assert_eq!(missing(&bulky), 1, "the form's byte budget holds");
    assert_eq!(pictures(&html(&"<svg><rect/></svg>".repeat(20))).len(), 20);
}

#[test]
fn a_picture_inside_a_deck_card_belongs_to_that_card() {
    let form = parse(
        r#"<form><p>Pick the ones to ship.</p><booldeck><card name="c1"><svg aria-label="Logo"><rect/></svg><p>Ship it?</p><p>It is new.</p></card>
        <card name="c2">Skip it?</card></booldeck></form>"#,
    );
    let cards: Vec<_> = form.live_questions().collect();
    assert_eq!(cards.len(), 2);
    assert!(cards.iter().all(|card| card.is_card));
    assert_eq!(cards[0].question.question, "Ship it?");
    assert_eq!(
        text(&cards[0].content.before),
        "Pick the ones to ship.\n[Picture: Logo]"
    );
    assert_eq!(text(&cards[0].content.blocks), "It is new.");
    assert!(cards[1].content.before.is_empty());
}

fn said(html: &str) -> Vec<(String, String, String, String)> {
    parse(html)
        .live_questions()
        .map(|live| {
            (
                text(&live.content.before),
                plain(&live.content.title),
                text(&live.content.blocks),
                text(&live.content.after),
            )
        })
        .collect()
}

fn row(before: &str, title: &str, blocks: &str, after: &str) -> (String, String, String, String) {
    (before.into(), title.into(), blocks.into(), after.into())
}

/// The report this module was rewritten for: the phone showed "Is it on?" and
/// two answers, and not a word of what "it" was.
#[test]
fn what_an_agent_writes_around_its_questions_stays_with_them() {
    let html = r#"<form><p>This computer is paired, but <b>Wireless debugging is off</b>.</p>
        <p>On the phone: <b>Settings → On</b>.</p>
        <fieldset><legend>Is it on?</legend>
          <label><input type="radio" name="d" value="on" checked> It's on now</label>
          <label><input type="radio" name="d" value="later"> I can't right now</label></fieldset>
        <p>One more thing.</p>
        <fieldset><legend>May I send test questions?</legend><p>They are harmless.</p>
          <label><input type="radio" name="t" value="y"> Yes</label>
          <label><input type="radio" name="t" value="n"> No</label>
          <p>You can change this later.</p></fieldset>
        <p>Thank you.</p></form>"#;
    assert_eq!(
        said(html),
        [
            row(
                "This computer is paired, but Wireless debugging is off.\nOn the phone: Settings → On.",
                "Is it on?",
                "",
                ""
            ),
            row(
                "One more thing.",
                "May I send test questions?",
                "They are harmless.",
                "You can change this later."
            ),
        ]
    );
    let form = parse(html);
    assert_eq!(text(&form.after), "Thank you.");
    let spans = form.controls[0].content.before[0].spans().unwrap();
    assert!(spans[1].style.bold && spans[1].text == "Wireless debugging is off");
}

#[test]
fn a_question_without_a_legend_is_titled_by_the_words_that_ask() {
    let radios = "<label><input type=radio name=a value=y> Yes</label><label><input type=radio name=a value=n> No</label>";
    let long = "The server will not start until it has an administrator, and nobody else can choose the pass phrase for you or see it.";
    for (lead, expected) in [
        (
            format!("<p><b>1. Create the login.</b> {long}</p>"),
            row("", "1. Create the login.", long, ""),
        ),
        (
            format!("<p>{long} Have you done it?</p>"),
            row(long, "Have you done it?", "", ""),
        ),
        (
            "<h3>Which database?</h3><p>Both work.</p><ul><li>One</li><li>Two</li></ul>".into(),
            row("", "Which database?", "Both work.\n• One\n• Two", ""),
        ),
        (
            "<p>Intro.</p><p>Which design?</p><img src=a.png alt=Both>".into(),
            row("Intro.", "Which design?", "[Picture: Both]", ""),
        ),
    ] {
        assert_eq!(
            said(&format!("<form>{lead}{radios}</form>")),
            [expected],
            "{lead}"
        );
    }
}

#[test]
fn a_fieldset_of_several_controls_is_headed_by_its_legend() {
    let html = "<form><fieldset><legend>Extras</legend>\
        <label><input type=checkbox name=auth> Auth</label><label><input type=checkbox name=cache> Cache</label>\
        <label>Notes <textarea name=n></textarea></label></fieldset></form>";
    assert_eq!(
        said(html),
        [
            row("Extras", "Auth", "", ""),
            row("", "Cache", "", ""),
            row("", "Notes", "", ""),
        ]
    );
}

#[test]
fn a_choice_keeps_everything_its_label_says() {
    let form = parse(
        r#"<form><p>Which look?</p>
        <label><input type=radio name=l value=a> <b>A</b>: faithful<br>Closest to the original <img src="a.png" alt="Look A"></label>
        <h4>Bolder</h4>
        <label><input type=radio name=l value=b><img src="b.png" alt="Look B"></label>
        <label><input type=radio name=l value=c disabled> C</label>
        <label><input type=radio name=l value=a2> C</label></form>"#,
    );
    let choices = form.live_questions().next().unwrap().choices.to_vec();
    assert_eq!(choices[0].label, "A: faithful");
    assert!(choices[0].spans[0].style.bold);
    assert_eq!(
        text(&choices[0].blocks),
        "Closest to the original\n[Picture: Look A]"
    );
    assert_eq!(
        text(&choices[1].before),
        "Bolder",
        "between the choices it was written between"
    );
    assert_eq!(choices[1].label, "Look B");
    assert!(choices[2].disabled);
    assert_eq!(choices[3].label, "C (a2)", "an answer names one choice");
    assert_eq!(
        form.questions[0].options,
        ["A: faithful", "Look B", "C (a2)"]
    );
    assert_eq!(
        form.data(&[answer(&["C (a2)"], None)]).unwrap()["l"],
        json!("a2")
    );
}

#[test]
fn tables_lists_code_and_diagrams_keep_their_shape() {
    let form = parse(
        r#"<form><table><caption>Costs</caption><thead><tr><th>Plan<th>Price</thead>
        <tr><td>A<td colspan=2><code>$5</code></table>
        <ol start=3><li>One<ul><li>Nested</ul><li>Two</ol>
        <pre><code class="language-diff">
- old
+ new &lt;b&gt;
</code></pre><pre class="mermaid">flowchart LR
  a --> b</pre><blockquote>Said so</blockquote><hr>
        <p>H<sub>2</sub>O costs <s>$5</s> <a href="https://example.test/p?a=1&amp;b=2">more</a><a href="javascript:x()">x</a> &rarr; ok&hellip;</p>
        <label>Go <input name=g></label></form>"#,
    );
    let before = &form.controls[0].content.before;
    assert_eq!(text(&before[..1]), "Costs");
    let Block::Table { rows } = &before[1] else {
        panic!("{before:?}")
    };
    assert!(rows[0].iter().all(|cell| cell.head) && !rows[1][0].head);
    assert_eq!(rows[1][1].columns, 2);
    let Block::List {
        items,
        ordered,
        start,
    } = &before[2]
    else {
        panic!("{before:?}")
    };
    assert!(*ordered && *start == Some(3));
    assert!(matches!(&items[0][1], Block::List { items, .. } if items.len() == 1));
    assert_eq!(
        before[3],
        Block::Code {
            text: "- old\n+ new <b>".into(),
            lang: Some("diff".into())
        }
    );
    assert_eq!(
        before[4],
        Block::Mermaid {
            source: "flowchart LR\n  a --> b".into()
        }
    );
    assert!(matches!(&before[5], Block::Text { quote: true, .. }));
    assert_eq!(before[6], Block::Rule);
    let spans = before[7].spans().unwrap();
    assert_eq!(plain(spans), "H2O costs $5 morex → ok…");
    assert!(
        spans
            .iter()
            .any(|span| span.style.strike && span.text == "$5")
    );
    let links: Vec<_> = spans
        .iter()
        .filter_map(|span| span.style.href.as_deref())
        .collect();
    assert_eq!(
        links,
        ["https://example.test/p?a=1&b=2"],
        "no script is a link"
    );
}

#[test]
fn a_table_of_controls_is_its_questions() {
    // A radio in every row: the rows are the choices.
    let plans = "<form><p>Which plan?</p><table><tr><th></th><th>Plan</th><th>Price</th></tr>\
        <tr><td><input type=radio name=p value=a></td><td>Small</td><td>$5</td></tr>\
        <tr><td><input type=radio name=p value=b></td><td>Large</td><td>$9</td></tr></table></form>";
    let form = parse(plans);
    assert_eq!(form.questions.len(), 1);
    assert_eq!(form.questions[0].question, "Which plan?");
    assert_eq!(form.questions[0].options, ["Small", "Large"]);
    let choices = &form.controls[0].choices;
    assert_eq!(text(&choices[0].blocks), "Price: $5");
    assert!(drawn(&form).contains("Plan"), "{}", drawn(&form));
    // A choice in every column: every row is a question.
    let matrix = "<form><table><tr><th>Check</th><th>Keep</th><th>Drop</th></tr>\
        <tr><td>Lint</td><td><input type=radio name=lint value=k></td><td><input type=radio name=lint value=d></td></tr>\
        <tr><td>Types</td><td><input type=radio name=types value=k></td><td><input type=radio name=types value=d></td></tr></table></form>";
    let form = parse(matrix);
    let titles: Vec<_> = form.questions.iter().map(|q| q.question.as_str()).collect();
    assert_eq!(titles, ["Lint", "Types"]);
    assert_eq!(form.questions[1].options, ["Keep", "Drop"]);
    // The heading over the names of the rows is over the table.
    assert_eq!(text(&form.controls[0].content.before), "Check");
    // A box to fill in is named by its row and column.
    let boxes = "<form><table><tr><th>Setting</th><th>Value</th></tr><tr><td>Timeout</td><td><input name=t></td></tr></table></form>";
    assert_eq!(questions(boxes)[0].question, "Timeout · Value");
}

#[test]
fn hints_disabled_options_and_groups_of_a_control_are_kept() {
    let form = parse(
        r#"<form><label>When <input type=date name=d min=2026-01-01 placeholder="Any day"></label>
        <label>Zone <select name=z><optgroup label=Asia><option value=jp>Tokyo</optgroup><option disabled>Mars<option value=au selected>Sydney</select></label></form>"#,
    );
    let live: Vec<_> = form.live_questions().collect();
    let field = live[0].text.unwrap();
    assert_eq!(
        (field.kind.as_str(), field.placeholder.as_str()),
        ("date", "Any day")
    );
    assert_eq!(field.range[0], "2026-01-01");
    assert_eq!(live[1].choices[0].group.as_deref(), Some("Asia"));
    assert!(live[1].choices[1].disabled);
    assert_eq!(
        live[1].initial_options,
        [1],
        "among those that can be picked"
    );
}

#[test]
fn text_outside_the_form_and_of_unnamed_controls_is_not_lost() {
    let form = parse(
        "<p>Before</p><input name=outside><form><label>Unnamed <input></label>\
         <label>Name <input name=n></label></form><p>Behind</p>",
    );
    assert_eq!(form.questions.len(), 1);
    assert_eq!(text(&form.controls[0].content.before), "Before\nUnnamed");
    assert_eq!(text(&form.after), "Behind");
}

#[test]
fn nesting_without_end_is_read_without_end() {
    let deep = format!(
        "<form>{}Deep<label>N <input name=n></label></form>",
        "<div><b>".repeat(20_000)
    );
    let form = parse(&deep);
    assert_eq!(form.questions.len(), 1);
    assert!(drawn(&form).contains("Deep"));
}

/// Every word on the phone, in the order it is drawn.
fn drawn(form: &Form) -> String {
    let mut out = String::new();
    let mut add = |text: &str| {
        out.push(' ');
        out.push_str(text);
    };
    for live in form.live_questions() {
        add(&text(&live.content.before));
        add(&plain(&live.content.title));
        add(&text(&live.content.blocks));
        for choice in live.choices {
            add(&text(&choice.before));
            add(&choice.label);
            add(&text(&choice.blocks));
        }
        add(&text(&live.content.after));
    }
    add(&text(&form.after));
    out
}

fn piece() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec![
        "<p>W</p>",
        "<p>W <b>W</b> W?</p>",
        "<h3>W</h3>",
        "<ul><li>W<li>W</ul>",
        "<pre>W</pre>",
        "<img src=a.png alt=W>",
        "W",
        "<div>W<br>W</div>",
        "<blockquote>W</blockquote>",
        "<table><tr><th>W<td>W</table>",
        "<table><tr><th>W<th>W<tr><td>W<td><input name=gN></table>",
        "<table><tr><th>W<th>W<th>W<tr><td>W<td><input type=radio name=mN value=1><td><input type=radio name=mN value=2></table>",
        "<table><tr><th>W<th>W<th>W<tr><td><input type=radio name=zN value=1><td>W<td>W<tr><td><input type=radio name=zN value=2><td>W<td></table>",
        "<fieldset><legend>W</legend>",
        "</fieldset>",
        "<label><input type=radio name=a value=N>W</label>",
        "<label><input type=radio name=b value=N> <b>W</b><br>W</label>",
        "<label><input type=checkbox name=c value=N>W</label>",
        "<label><input type=checkbox name=xN>W</label>",
        "<input type=radio name=d value=N> W <i>W</i><br>",
        "<input type=checkbox name=yN> W<p>W</p>",
        "<label>W <input name=tN></label>",
        "<label>W <input></label>",
        "<label>W <textarea name=uN></textarea></label>",
        "<div>",
        "</div>",
        "<b>",
        "</b>",
        "</p>",
        "<hr>",
    ])
}

proptest! {
    /// The promise of `read`: whatever is written where, every word is drawn, once.
    #[test]
    fn every_word_of_a_form_is_drawn_once(pieces in prop::collection::vec(piece(), 1..14)) {
        let mut count = 0;
        let mut html = String::from("<form>");
        for (at, piece) in pieces.iter().enumerate() {
            for (index, part) in piece.split('W').enumerate() {
                if index > 0 {
                    html.push_str(&format!("w{count}."));
                    count += 1;
                }
                html.push_str(&part.replace('N', &at.to_string()));
            }
        }
        html.push_str("<label><input type=radio name=last value=1>end.</label></form>");
        let drawn = drawn(&parse(&html));
        for word in (0..count).map(|word| format!("w{word}.")) {
            let seen = drawn.matches(&word).count();
            // One checkbox alone is a question and its own answer.
            prop_assert!(seen == 1 || seen == 2 && html.contains("type=checkbox"),
                "{word} drawn {seen} times\n{html}\n{drawn}");
        }
    }
}
