const FLAGS: [&str; 9] = [
    "--password",
    "--passwd",
    "--token",
    "--secret",
    "--api-key",
    "--apikey",
    "--auth",
    "--credential",
    "--cookie",
];
const FRAGMENTS: [&str; 8] = [
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "auth",
    "credential",
    "cookie",
];
const MARK: &str = "[redacted]";

fn secret_name(name: &str) -> bool {
    let lower: String = name
        .to_ascii_lowercase()
        .chars()
        .filter(|c| *c != '-' && *c != '_')
        .collect();
    FRAGMENTS.iter().any(|f| lower.contains(f))
}

fn long_secret(word: &str) -> bool {
    word.len() >= 32
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_=+/.".contains(c))
}

fn url_credentials(word: &str) -> String {
    let Some((scheme, rest)) = word.split_once("://") else {
        return word.to_string();
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    let authority = authority
        .rsplit_once('@')
        .map(|(_, host)| host)
        .unwrap_or(authority);
    let tail = tail.split(['?', '#']).next().unwrap_or(tail);
    format!("{scheme}://{authority}{tail}")
}

pub fn command(line: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut hide_next = false;
    for word in line.split_whitespace() {
        if hide_next {
            hide_next = false;
            out.push(MARK.to_string());
            continue;
        }
        let lower = word.to_ascii_lowercase();
        if lower == "bearer" || lower == "basic" {
            out.push(word.to_string());
            hide_next = true;
            continue;
        }
        if FLAGS.contains(&word) {
            out.push(word.to_string());
            hide_next = true;
            continue;
        }
        if let Some((name, _)) = word.split_once('=') {
            if secret_name(name.trim_start_matches('-')) {
                out.push(format!("{name}={MARK}"));
                continue;
            }
        }
        if long_secret(word) {
            out.push(MARK.to_string());
            continue;
        }
        out.push(url_credentials(word));
    }
    let joined = out.join(" ");
    if joined.chars().count() > 300 {
        let head: String = joined.chars().take(300).collect();
        format!("{head}…")
    } else {
        joined
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_flag_values_assignments_and_bearer_tokens() {
        assert_eq!(
            command("curl --token abc123 -H Authorization: Bearer xyz https://a.b/c"),
            "curl --token [redacted] -H Authorization: Bearer [redacted] https://a.b/c"
        );
        assert_eq!(
            command("run PASSWORD=hunter2 go"),
            "run PASSWORD=[redacted] go"
        );
        assert_eq!(command("tool --api-key=zzz"), "tool --api-key=[redacted]");
    }

    #[test]
    fn strips_url_credentials_and_queries() {
        assert_eq!(
            command("git clone https://me:pw@host.io/r.git?x=1"),
            "git clone https://host.io/r.git"
        );
    }

    #[test]
    fn hides_long_opaque_strings_and_keeps_normal_words() {
        let key = "a".repeat(40);
        assert_eq!(
            command(&format!("echo {key} hello")),
            "echo [redacted] hello"
        );
        assert_eq!(command("ls -la /tmp"), "ls -la /tmp");
    }
}
