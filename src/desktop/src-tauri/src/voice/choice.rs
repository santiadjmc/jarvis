use super::lang::Lang;
use super::models::{self, MULTI_TTS};
use super::settings::VoiceSettings;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub model: String,
    pub voice: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pick {
    Ready(Choice),
    Missing(Choice),
}

fn multi_voice(name: &str) -> i32 {
    models::spec(MULTI_TTS)
        .and_then(|spec| models::voice_sid(spec, name))
        .unwrap_or(0)
}

pub fn pick(settings: &VoiceSettings, lang: Lang, installed: impl Fn(&str) -> bool) -> Pick {
    let current = Choice {
        model: settings.local_tts.clone(),
        voice: settings.local_tts_voice,
    };
    match lang {
        Lang::Es if installed(MULTI_TTS) => Pick::Ready(Choice {
            model: MULTI_TTS.into(),
            voice: multi_voice(&settings.spanish_voice),
        }),
        Lang::Es => Pick::Missing(current),
        Lang::En if settings.local_tts == MULTI_TTS => Pick::Ready(Choice {
            model: MULTI_TTS.into(),
            voice: multi_voice(&settings.english_voice),
        }),
        Lang::En => Pick::Ready(current),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(tts: &str) -> VoiceSettings {
        VoiceSettings {
            local_tts: tts.into(),
            local_tts_voice: 9,
            ..VoiceSettings::default()
        }
    }

    #[test]
    fn spanish_uses_the_spanish_voice_of_the_multilingual_model() {
        let picked = pick(&settings("kokoro-en-fp32"), Lang::Es, |_| true);
        assert_eq!(
            picked,
            Pick::Ready(Choice {
                model: MULTI_TTS.into(),
                voice: 29
            })
        );
    }

    #[test]
    fn spanish_without_the_multilingual_model_falls_back_to_the_current_voice() {
        let picked = pick(&settings("kokoro-en-fp32"), Lang::Es, |id| id != MULTI_TTS);
        assert_eq!(
            picked,
            Pick::Missing(Choice {
                model: "kokoro-en-fp32".into(),
                voice: 9
            })
        );
    }

    #[test]
    fn english_keeps_the_chosen_voice_model() {
        let picked = pick(&settings("kokoro-en-fp32"), Lang::En, |_| true);
        assert_eq!(
            picked,
            Pick::Ready(Choice {
                model: "kokoro-en-fp32".into(),
                voice: 9
            })
        );
    }

    #[test]
    fn english_on_the_multilingual_model_uses_the_english_voice_setting() {
        let mut chosen = settings(MULTI_TTS);
        assert_eq!(
            pick(&chosen, Lang::En, |_| true),
            Pick::Ready(Choice {
                model: MULTI_TTS.into(),
                voice: 26
            })
        );
        chosen.english_voice = "am_adam".into();
        chosen.spanish_voice = "ef_dora".into();
        assert_eq!(
            pick(&chosen, Lang::En, |_| true),
            Pick::Ready(Choice {
                model: MULTI_TTS.into(),
                voice: 11
            })
        );
        assert_eq!(
            pick(&chosen, Lang::Es, |_| true),
            Pick::Ready(Choice {
                model: MULTI_TTS.into(),
                voice: 28
            })
        );
    }
}
