use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Lang {
    #[default]
    En,
    Es,
}

impl Lang {
    pub const ALL: [Lang; 2] = [Lang::En, Lang::Es];

    pub fn code(self) -> &'static str {
        match self {
            Lang::En => "en",
            Lang::Es => "es",
        }
    }

    pub fn parse(code: &str) -> Option<Lang> {
        let base = code
            .trim()
            .split(['-', '_'])
            .next()
            .unwrap_or("")
            .to_lowercase();
        match base.as_str() {
            "en" => Some(Lang::En),
            "es" => Some(Lang::Es),
            _ => None,
        }
    }
}

const ENGLISH: &[&str] = &[
    "the", "and", "is", "to", "of", "in", "you", "that", "it", "for", "with", "are", "this",
    "have", "not", "was", "be", "on", "your", "can", "will", "what", "how", "hello", "thanks",
    "there", "from", "they", "but", "just", "here", "i'm", "it's", "do", "my", "yes", "please",
    "time", "turn", "off", "open", "remind", "call", "tell", "show", "who", "when", "where", "why",
    "an", "at", "or", "if", "so", "about", "would", "could", "should", "today", "tomorrow", "good",
    "morning", "evening", "night", "lights", "weather", "calendar", "mother", "play", "stop",
    "set", "check", "send", "read", "write", "find", "give", "i", "i'll", "don't", "can't",
    "what's", "is", "does", "did", "has", "had", "were", "been", "its", "our", "his", "her",
    "their", "some", "any", "all", "more", "than", "then", "now",
];

const SPANISH: &[&str] = &[
    "el",
    "la",
    "los",
    "las",
    "de",
    "que",
    "y",
    "en",
    "un",
    "una",
    "es",
    "por",
    "con",
    "para",
    "se",
    "lo",
    "como",
    "más",
    "pero",
    "su",
    "al",
    "está",
    "estoy",
    "hola",
    "gracias",
    "puedo",
    "tengo",
    "muy",
    "qué",
    "cómo",
    "sí",
    "tu",
    "mi",
    "del",
    "son",
    "hay",
    "esto",
    "esta",
    "hora",
    "apaga",
    "enciende",
    "abre",
    "cierra",
    "recuérdame",
    "recuerdame",
    "llama",
    "llamar",
    "dime",
    "muestra",
    "cuál",
    "cual",
    "quién",
    "quien",
    "cuándo",
    "cuando",
    "dónde",
    "donde",
    "favor",
    "hoy",
    "mañana",
    "ayer",
    "buenos",
    "buenas",
    "días",
    "dias",
    "tardes",
    "noches",
    "luces",
    "sala",
    "tiempo",
    "clima",
    "calendario",
    "madre",
    "ahora",
    "ya",
    "también",
    "tambien",
    "porque",
    "aquí",
    "aqui",
    "eso",
    "ese",
    "esa",
    "mis",
    "tus",
    "sus",
    "nos",
    "les",
    "le",
    "te",
    "ser",
    "estar",
    "tiene",
    "tienes",
    "puedes",
    "quiero",
    "necesito",
    "cuánto",
    "cuanto",
    "algo",
    "nada",
    "todo",
    "todos",
    "otra",
    "otro",
    "siempre",
    "nunca",
    "señor",
    "usted",
    "ustedes",
    "unos",
    "unas",
    "sobre",
    "entre",
    "hasta",
    "desde",
    "sin",
    "reproduce",
    "pon",
    "ponme",
    "busca",
    "envía",
    "envia",
    "lee",
    "escribe",
    "dame",
    "ten",
];

fn words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    for c in text.chars() {
        if c.is_alphabetic() || c == '\'' || c == '’' {
            if c == '’' {
                current.push('\'');
            } else {
                current.extend(c.to_lowercase());
            }
        } else if !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn markers(text: &str, lang: Lang) -> usize {
    match lang {
        Lang::Es => {
            text.chars()
                .filter(|c| matches!(c, '¿' | '¡' | 'ñ' | 'Ñ'))
                .count()
                * 3
                + text
                    .chars()
                    .filter(|c| {
                        matches!(
                            c,
                            'á' | 'é' | 'í' | 'ó' | 'ú' | 'ü' | 'Á' | 'É' | 'Í' | 'Ó' | 'Ú'
                        )
                    })
                    .count()
        }
        Lang::En => 0,
    }
}

pub fn score(text: &str, lang: Lang) -> usize {
    let list = match lang {
        Lang::En => ENGLISH,
        Lang::Es => SPANISH,
    };
    let hits = words(text)
        .iter()
        .filter(|word| {
            let other = match lang {
                Lang::En => SPANISH,
                Lang::Es => ENGLISH,
            };
            list.contains(&word.as_str()) && !other.contains(&word.as_str())
        })
        .count();
    hits * 2 + markers(text, lang)
}

pub fn detect(text: &str) -> Option<Lang> {
    let en = score(text, Lang::En);
    let es = score(text, Lang::Es);
    match en.cmp(&es) {
        std::cmp::Ordering::Greater => Some(Lang::En),
        std::cmp::Ordering::Less => Some(Lang::Es),
        std::cmp::Ordering::Equal => None,
    }
}

pub fn resolve(detected: Option<Lang>, previous: Lang) -> Lang {
    detected.unwrap_or(previous)
}

pub fn foreign_script(text: &str) -> bool {
    text.chars().any(|c| c.is_alphabetic() && !is_latin(c))
}

fn is_latin(c: char) -> bool {
    c.is_ascii_alphabetic() || ('\u{00C0}'..='\u{024F}').contains(&c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_language_codes_and_regions() {
        assert_eq!(Lang::parse("es"), Some(Lang::Es));
        assert_eq!(Lang::parse("ES-mx"), Some(Lang::Es));
        assert_eq!(Lang::parse("en_US"), Some(Lang::En));
        assert_eq!(Lang::parse("fr"), None);
        assert_eq!(Lang::parse(""), None);
        assert_eq!(Lang::En.code(), "en");
        assert_eq!(Lang::Es.code(), "es");
    }

    #[test]
    fn spots_english_and_spanish_sentences() {
        assert_eq!(detect("What time is it?"), Some(Lang::En));
        assert_eq!(
            detect("Turn off the lights in the living room."),
            Some(Lang::En)
        );
        assert_eq!(detect("¿Qué hora es?"), Some(Lang::Es));
        assert_eq!(detect("Apaga las luces de la sala."), Some(Lang::Es));
        assert_eq!(detect("Hola Jarvis, ¿cómo estás hoy?"), Some(Lang::Es));
        assert_eq!(
            detect("Recuérdame llamar a mi madre a las seis."),
            Some(Lang::Es)
        );
    }

    #[test]
    fn short_or_shared_words_stay_unsure() {
        assert_eq!(detect("ok"), None);
        assert_eq!(detect("Jarvis"), None);
        assert_eq!(detect(""), None);
        assert_eq!(detect("12345 !!!"), None);
        assert_eq!(detect("no"), None);
    }

    #[test]
    fn accents_and_inverted_marks_count_for_spanish() {
        assert_eq!(detect("sí"), Some(Lang::Es));
        assert_eq!(detect("¿sí?"), Some(Lang::Es));
        assert_eq!(detect("mañana"), Some(Lang::Es));
        assert_eq!(detect("yes"), Some(Lang::En));
    }

    #[test]
    fn mixed_sentences_follow_the_stronger_side() {
        assert_eq!(
            detect("Abre el calendario y muestra my meetings de hoy"),
            Some(Lang::Es)
        );
        assert_eq!(
            detect("Please open the file called informe final"),
            Some(Lang::En)
        );
    }

    #[test]
    fn unsure_falls_back_to_the_previous_language() {
        assert_eq!(resolve(None, Lang::Es), Lang::Es);
        assert_eq!(resolve(None, Lang::default()), Lang::En);
        assert_eq!(resolve(Some(Lang::En), Lang::Es), Lang::En);
    }

    #[test]
    fn detects_text_in_another_script() {
        assert!(foreign_script("ケーラーです"));
        assert!(foreign_script("Ясу."));
        assert!(!foreign_script("¿Qué hora es? Ñandú, café, naïve."));
        assert!(!foreign_script("12345 !!!"));
    }
}
