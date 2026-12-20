import { existsSync, readdirSync, statSync } from "fs";
import { isAbsolute, join } from "path";
import { dataDir } from "../config/jarvisConfig";

export type ModelKind = "stt" | "tts";
export type ModelFamily = "transducer" | "whisper" | "vits" | "kokoro";

export interface CatalogVoice {
    id: string;
    sid: number;
    language: string;
}

export interface ModelSpec {
    name: string;
    kind: ModelKind;
    family: ModelFamily;
    archive: string;
    url: string;
    languages: string[];
    sizeMb: number;
    streaming: boolean;
    license: string;
    recommended: boolean;
    description: string;
}

const ASR_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
const TTS_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models";

export const ANY_LANGUAGE = "*";

const WHISPER_LANGUAGES = [ANY_LANGUAGE];
const KOKORO_LANGUAGES = ["en", "es", "fr", "it", "pt", "ja", "zh", "hi"];

interface SpecInput {
    name: string;
    kind: ModelKind;
    family: ModelFamily;
    archive: string;
    languages: string[];
    sizeMb: number;
    streaming: boolean;
    license: string;
    description: string;
    recommended?: boolean;
}

function spec(input: SpecInput): ModelSpec {
    return {
        ...input,
        recommended: input.recommended === true,
        url: `${input.kind === "stt" ? ASR_BASE : TTS_BASE}/${input.archive}.tar.bz2`,
    };
}

export const MODEL_CATALOG: ModelSpec[] = [
    spec({ name: "whisper-base", kind: "stt", family: "whisper", archive: "sherpa-onnx-whisper-base", languages: WHISPER_LANGUAGES, sizeMb: 198, streaming: false, license: "MIT", recommended: true, description: "Multilingual Whisper (Spanish, English and ~97 more, auto-detected), final text only (recommended)" }),
    spec({ name: "whisper-tiny", kind: "stt", family: "whisper", archive: "sherpa-onnx-whisper-tiny", languages: WHISPER_LANGUAGES, sizeMb: 111, streaming: false, license: "MIT", description: "Smallest multilingual Whisper, fastest and least accurate, final text only" }),
    spec({ name: "whisper-small", kind: "stt", family: "whisper", archive: "sherpa-onnx-whisper-small", languages: WHISPER_LANGUAGES, sizeMb: 610, streaming: false, license: "MIT", description: "More accurate multilingual Whisper, needs a stronger CPU, final text only" }),
    spec({ name: "streaming-zipformer-en-20m", kind: "stt", family: "transducer", archive: "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17", languages: ["en"], sizeMb: 128, streaming: true, license: "Apache-2.0", description: "Fast, English only, live partial results" }),
    spec({ name: "streaming-zipformer-small-bilingual-zh-en", kind: "stt", family: "transducer", archive: "sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16", languages: ["zh", "en"], sizeMb: 458, streaming: true, license: "Apache-2.0", description: "Streaming Chinese and English recognizer" }),
    spec({ name: "kokoro-int8-multi-lang-v1_0", kind: "tts", family: "kokoro", archive: "kokoro-int8-multi-lang-v1_0", languages: KOKORO_LANGUAGES, sizeMb: 126, streaming: true, license: "Apache-2.0", recommended: true, description: "Kokoro 82M, 54 voices incl. English, Spanish, French, Italian, Portuguese (recommended)" }),
    spec({ name: "vits-piper-es_MX-claude-high", kind: "tts", family: "vits", archive: "vits-piper-es_MX-claude-high", languages: ["es"], sizeMb: 64, streaming: true, license: "Apache-2.0", description: "Mexican Spanish voice, high quality" }),
    spec({ name: "vits-piper-es_MX-ald-medium", kind: "tts", family: "vits", archive: "vits-piper-es_MX-ald-medium", languages: ["es"], sizeMb: 64, streaming: true, license: "Unlicense", description: "Mexican Spanish voice, medium quality" }),
    spec({ name: "vits-piper-es_ES-davefx-medium", kind: "tts", family: "vits", archive: "vits-piper-es_ES-davefx-medium", languages: ["es"], sizeMb: 64, streaming: true, license: "CC0", description: "Castilian Spanish voice, medium quality" }),
    spec({ name: "vits-piper-es_ES-carlfm-x_low", kind: "tts", family: "vits", archive: "vits-piper-es_ES-carlfm-x_low", languages: ["es"], sizeMb: 25, streaming: true, license: "Public domain", description: "Small Castilian Spanish voice, lowest quality, quickest" }),
];

export const DEFAULT_STT_MODEL = "whisper-base";
export const DEFAULT_TTS_MODEL = "kokoro-int8-multi-lang-v1_0";

const KOKORO_V1_NAMES = "af_alloy,af_aoede,af_bella,af_heart,af_jessica,af_kore,af_nicole,af_nova,af_river,af_sarah,af_sky,am_adam,am_echo,am_eric,am_fenrir,am_liam,am_michael,am_onyx,am_puck,am_santa,bf_alice,bf_emma,bf_isabella,bf_lily,bm_daniel,bm_fable,bm_george,bm_lewis,ef_dora,em_alex,ff_siwis,hf_alpha,hf_beta,hm_omega,hm_psi,if_sara,im_nicola,jf_alpha,jf_gongitsune,jf_nezumi,jf_tebukuro,jm_kumo,pf_dora,pm_alex,pm_santa,zf_xiaobei,zf_xiaoni,zf_xiaoxiao,zf_xiaoyi,zm_yunjian,zm_yunxi,zm_yunxia,zm_yunyang,em_santa".split(",");

const KOKORO_PREFIX_LANGUAGE: Record<string, string> = { a: "en", b: "en", e: "es", f: "fr", h: "hi", i: "it", j: "ja", p: "pt", z: "zh" };

export const KOKORO_ESPEAK_LANG: Record<string, string> = { en: "en-us", es: "es", fr: "fr-fr", hi: "hi", it: "it", ja: "ja", pt: "pt-br", zh: "zh" };

export const KOKORO_V1_VOICES: CatalogVoice[] = KOKORO_V1_NAMES.map((id, sid) => ({ id, sid, language: KOKORO_PREFIX_LANGUAGE[id[0]] ?? ANY_LANGUAGE }));

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function findModel(name: string): ModelSpec | undefined {
    return MODEL_CATALOG.find(m => m.name === name || m.archive === name);
}

export function voiceModelsRoot(env: NodeJS.ProcessEnv = process.env): string {
    return env.VOICE_MODEL_DIR?.trim() || join(dataDir(env), "voice", "models");
}

export function modelDir(kind: ModelKind, setting: string, env: NodeJS.ProcessEnv = process.env): string {
    const value = setting.trim();
    if (isAbsolute(value)) return value;
    const known = findModel(value);
    const folder = known && known.kind === kind ? known.archive : value;
    if (!SAFE_NAME.test(folder)) throw new Error(`"${setting}" is not a valid model name`);
    return join(voiceModelsRoot(env), kind, folder);
}

export function languageFromModelName(name: string): string | undefined {
    const m = name.match(/(?:^|[-_])([a-z]{2})_[A-Z]{2}(?:[-_]|$)/);
    return m ? m[1] : undefined;
}

export function modelLanguages(kind: ModelKind, dirName: string): string[] {
    const known = MODEL_CATALOG.find(m => m.kind === kind && (m.archive === dirName || m.name === dirName));
    if (known) return known.languages;
    const guessed = languageFromModelName(dirName);
    return guessed ? [guessed] : [ANY_LANGUAGE];
}

export function modelSpecForDir(kind: ModelKind, dirName: string): ModelSpec | undefined {
    return MODEL_CATALOG.find(m => m.kind === kind && (m.archive === dirName || m.name === dirName));
}

export function installedModelDirs(kind: ModelKind, env: NodeJS.ProcessEnv = process.env): string[] {
    const root = join(voiceModelsRoot(env), kind);
    if (!existsSync(root)) return [];
    try {
        return readdirSync(root)
            .filter(name => SAFE_NAME.test(name) && statSync(join(root, name)).isDirectory())
            .map(name => join(root, name))
            .sort();
    } catch {
        return [];
    }
}

export function languageMatches(modelLanguages: string[], language: string): boolean {
    return modelLanguages.includes(ANY_LANGUAGE) || modelLanguages.includes(language);
}
