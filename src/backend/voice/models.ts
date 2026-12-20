import { isAbsolute, join } from "path";
import { dataDir } from "../config/jarvisConfig";

export type ModelKind = "stt" | "tts";

export interface ModelSpec {
    name: string;
    kind: ModelKind;
    archive: string;
    url: string;
    languages: string[];
    sizeMb: number;
    description: string;
}

const ASR_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
const TTS_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models";

function spec(kind: ModelKind, name: string, archive: string, languages: string[], sizeMb: number, description: string): ModelSpec {
    return { name, kind, archive, url: `${kind === "stt" ? ASR_BASE : TTS_BASE}/${archive}.tar.bz2`, languages, sizeMb, description };
}

export const MODEL_CATALOG: ModelSpec[] = [
    spec("stt", "streaming-zipformer-en-20m", "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17", ["en"], 128, "Small English streaming recognizer with partial results (recommended)"),
    spec("stt", "streaming-zipformer-small-bilingual-zh-en", "sherpa-onnx-streaming-zipformer-small-bilingual-zh-en-2023-02-16", ["zh", "en"], 458, "Streaming Chinese and English recognizer"),
    spec("tts", "vits-piper-en_US-amy-low", "vits-piper-en_US-amy-low", ["en"], 67, "Small English voice, fast on a CPU (recommended)"),
    spec("tts", "vits-piper-en_US-ryan-medium", "vits-piper-en_US-ryan-medium", ["en"], 67, "English male voice"),
    spec("tts", "kokoro-en-v0_19", "kokoro-en-v0_19", ["en"], 320, "Kokoro English, 11 voices, higher quality"),
];

export const DEFAULT_STT_MODEL = "streaming-zipformer-en-20m";
export const DEFAULT_TTS_MODEL = "vits-piper-en_US-amy-low";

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

export function modelLanguages(kind: ModelKind, dirName: string): string[] {
    const known = MODEL_CATALOG.find(m => m.kind === kind && (m.archive === dirName || m.name === dirName));
    return known ? known.languages : ["*"];
}
