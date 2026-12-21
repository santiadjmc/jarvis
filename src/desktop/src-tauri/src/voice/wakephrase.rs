fn normal(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    for (i, left) in a.iter().enumerate() {
        let mut row = vec![i + 1];
        for (j, right) in b.iter().enumerate() {
            let cost = usize::from(left != right);
            row.push(
                (previous[j] + cost)
                    .min(previous[j + 1] + 1)
                    .min(row[j] + 1),
            );
        }
        previous = row;
    }
    previous[b.len()]
}

fn close(heard: &str, wanted: &str) -> bool {
    if heard.is_empty() || wanted.is_empty() {
        return false;
    }
    heard == wanted || distance(heard, wanted) <= (wanted.chars().count() / 4).max(1)
}

fn capitalise(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

pub fn strip(text: &str, phrase: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    let phrase_words = phrase.split_whitespace().count();
    let Some(last) = phrase.split_whitespace().last().map(normal) else {
        return text.trim().to_string();
    };
    let limit = (phrase_words + 2).min(words.len());
    for (index, word) in words.iter().take(limit).enumerate() {
        if close(&normal(word), &last) {
            let rest = words[index + 1..].join(" ");
            let rest = rest.trim_start_matches([',', '.', '!', '?', ':', ';', '-', ' ']);
            return capitalise(rest);
        }
    }
    text.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_the_phrase_the_recogniser_heard() {
        assert_eq!(
            strip("Hey Jarvis, what time is it?", "Hey Jarvis"),
            "What time is it?"
        );
        assert_eq!(
            strip("Y jarvis what time is it", "Hey Jarvis"),
            "What time is it"
        );
        assert_eq!(
            strip("hey jarvis what's the weather", "hey jarvis"),
            "What's the weather"
        );
    }

    #[test]
    fn tolerates_a_slightly_wrong_spelling_of_the_name() {
        assert_eq!(
            strip("Hey Jarvas open the door", "Hey Jarvis"),
            "Open the door"
        );
        assert_eq!(
            strip("a jarvus tell me a joke", "hey jarvis"),
            "Tell me a joke"
        );
    }

    #[test]
    fn works_for_other_phrases() {
        assert_eq!(strip("computer lights on", "computer"), "Lights on");
        assert_eq!(strip("ok computer lights on", "ok computer"), "Lights on");
    }

    #[test]
    fn leaves_text_without_the_phrase_alone() {
        assert_eq!(strip("What time is it", "Hey Jarvis"), "What time is it");
        assert_eq!(strip("", "Hey Jarvis"), "");
        assert_eq!(strip("  open it  ", "Hey Jarvis"), "open it");
    }

    #[test]
    fn only_looks_near_the_start() {
        assert_eq!(
            strip(
                "please tell me about the book jarvis by someone",
                "Hey Jarvis"
            ),
            "please tell me about the book jarvis by someone"
        );
    }

    #[test]
    fn a_phrase_alone_leaves_nothing() {
        assert_eq!(strip("hey jarvis", "Hey Jarvis"), "");
    }
}
