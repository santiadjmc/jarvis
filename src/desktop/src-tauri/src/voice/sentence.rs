pub fn split(text: &str, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        current.push(c);
        let boundary = c == '\n'
            || (matches!(c, '.' | '!' | '?' | '…' | ';' | '。' | '！' | '？')
                && chars
                    .get(index + 1)
                    .map(|next| next.is_whitespace())
                    .unwrap_or(true));
        if boundary || current.chars().count() >= max {
            push(&mut out, &mut current);
        }
        index += 1;
    }
    push(&mut out, &mut current);
    out
}

const LEAD_MIN: usize = 20;
const LEAD_TAIL_MIN: usize = 12;

pub fn pieces(text: &str, max: usize) -> Vec<String> {
    let mut all = split(text, max);
    if all.is_empty() {
        return all;
    }
    let first = all.remove(0);
    let mut out = Vec::with_capacity(all.len() + 2);
    match lead(&first) {
        Some((head, tail)) => {
            out.push(head);
            out.push(tail);
        }
        None => out.push(first),
    }
    out.extend(all);
    out
}

fn lead(sentence: &str) -> Option<(String, String)> {
    let chars: Vec<char> = sentence.chars().collect();
    for index in (LEAD_MIN - 1)..chars.len() {
        if !matches!(chars[index], ',' | ';' | ':' | '—' | '、' | '，') {
            continue;
        }
        let spaced = chars
            .get(index + 1)
            .map(|next| next.is_whitespace())
            .unwrap_or(false);
        if !spaced {
            continue;
        }
        let head: String = chars[..=index].iter().collect();
        let tail: String = chars[index + 1..].iter().collect();
        let tail = tail.trim();
        if tail.chars().filter(|c| c.is_alphanumeric()).count() >= LEAD_TAIL_MIN {
            return Some((head.trim().to_string(), tail.to_string()));
        }
        return None;
    }
    None
}

fn push(out: &mut Vec<String>, current: &mut String) {
    let trimmed = current.trim();
    if trimmed.chars().any(|c| c.is_alphanumeric()) {
        out.push(trimmed.to_string());
    }
    current.clear();
}

pub fn spoken(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut fence = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fence = !fence;
            continue;
        }
        if fence {
            continue;
        }
        let line = line.trim_start_matches(['#', '>', '-', '*', ' ']);
        out.push_str(&drop_urls(&strip_links(line)));
        out.push('\n');
    }
    out.chars()
        .filter(|c| !matches!(c, '*' | '_' | '`' | '~'))
        .collect::<String>()
        .trim()
        .to_string()
}

fn drop_urls(line: &str) -> String {
    line.split(' ')
        .filter(|word| {
            let lower = word
                .trim_start_matches(['(', '<', '"', '\''])
                .to_lowercase();
            !(lower.starts_with("http://")
                || lower.starts_with("https://")
                || lower.starts_with("www."))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn find(chars: &[char], target: char, from: usize) -> Option<usize> {
    chars[from..]
        .iter()
        .position(|c| *c == target)
        .map(|offset| from + offset)
}

fn strip_links(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == '[' {
            if let Some(close) = find(&chars, ']', index) {
                if chars.get(close + 1) == Some(&'(') {
                    if let Some(end) = find(&chars, ')', close + 1) {
                        out.extend(&chars[index + 1..close]);
                        index = end + 1;
                        continue;
                    }
                }
            }
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_sentence_is_cut_at_its_first_comma_past_twenty_characters() {
        assert_eq!(
            pieces(
                "Good evening, sir, I have checked your calendar, and you have two meetings. Shall I read them?",
                220
            ),
            vec![
                "Good evening, sir, I have checked your calendar,",
                "and you have two meetings.",
                "Shall I read them?"
            ]
        );
    }

    #[test]
    fn short_leads_and_decimal_commas_are_left_whole() {
        assert_eq!(pieces("Yes, sir. Done.", 220), vec!["Yes, sir.", "Done."]);
        assert_eq!(
            pieces("The total is 1,000 euros today.", 220),
            vec!["The total is 1,000 euros today."]
        );
        assert_eq!(
            pieces("Checking that for you now, ok.", 220),
            vec!["Checking that for you now, ok."]
        );
        assert!(pieces("   ", 220).is_empty());
    }

    #[test]
    fn later_pieces_stay_sentence_sized() {
        let pieces = pieces(
            "One short. Two is a bit longer, with a comma in it. Three.",
            220,
        );
        assert_eq!(
            pieces,
            vec![
                "One short.",
                "Two is a bit longer, with a comma in it.",
                "Three."
            ]
        );
    }

    #[test]
    fn bare_links_are_not_read_out() {
        assert_eq!(
            spoken("See https://example.com/a?b=1 for more, or www.example.org now."),
            "See for more, or now."
        );
        assert_eq!(
            spoken("Docs: [the guide](https://x.test/g) here"),
            "Docs: the guide here"
        );
    }

    #[test]
    fn splits_on_sentence_ends() {
        assert_eq!(
            split("It is noon. Want lunch? Yes!", 200),
            vec!["It is noon.", "Want lunch?", "Yes!"]
        );
    }

    #[test]
    fn keeps_decimals_and_abbreviations_in_one_piece_when_no_space_follows() {
        assert_eq!(split("Pi is 3.14 today.", 200), vec!["Pi is 3.14 today."]);
    }

    #[test]
    fn long_runs_are_cut_at_the_limit() {
        let text = "a".repeat(25);
        let parts = split(&text, 10);
        assert_eq!(parts.len(), 3);
        assert!(parts.iter().all(|p| p.len() <= 10));
    }

    #[test]
    fn drops_pieces_without_words() {
        assert_eq!(split("... ?! Hello there", 200), vec!["Hello there"]);
        assert!(split("   ", 10).is_empty());
    }

    #[test]
    fn newlines_end_a_sentence() {
        assert_eq!(split("one\ntwo", 50), vec!["one", "two"]);
    }

    #[test]
    fn spoken_text_drops_markdown_noise_and_code_blocks() {
        let text = "# Title\n**Bold** and `code`\n```\nlet x = 1;\n```\n- item";
        let out = spoken(text);
        assert!(!out.contains('*'));
        assert!(!out.contains("let x"));
        assert!(out.contains("Title"));
        assert!(out.contains("Bold and code"));
        assert!(out.contains("item"));
    }

    #[test]
    fn links_read_as_their_text() {
        assert_eq!(
            spoken("See [the docs](https://example.com/x) now"),
            "See the docs now"
        );
        assert_eq!(spoken("odd [bracket only"), "odd [bracket only");
    }
}
