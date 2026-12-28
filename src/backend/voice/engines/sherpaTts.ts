import { existsSync, readdirSync } from "fs";
import { basename, join } from "path";
import type { EngineStatus, SynthesisRequest, SynthesisStream, TtsEngine, TtsVoice } from "../types";
import { EngineUnavailableError } from "../types";
import { ANY_LANGUAGE, DEFAULT_TTS_MODEL, KOKORO_ESPEAK_LANG, KOKORO_V1_VOICES, installedModelDirs, modelDir, modelLanguages, modelSpecForDir, type CatalogVoice, type ModelFamily } from "../models";
import { loadSherpa, SHERPA_MISSING_REASON } from "../sherpaRuntime";
import { float32ToPcm16 } from "../audioUtil";
import { AsyncQueue } from "./asyncQueue";

export interface SherpaTtsConfig {
    model: string;
    speaker?: number;
    speed?: number;
    env?: NodeJS.ProcessEnv;
    threads?: number;
}

export const PREFERRED_FIRST = ["bm_george", "em_alex", "ff_siwis", "im_nicola", "pm_alex"];

function firstFile(dir: string, test: (name: string) => boolean): string | null {
    try {
        const name = readdirSync(dir).filter(test).sort()[0];
        return name ? join(dir, name) : null;
    } catch {
        return null;
    }
}

export function detectTtsFamily(dir: string): ModelFamily | null {
    if (!existsSync(join(dir, "tokens.txt"))) return null;
    if (!firstFile(dir, n => n.endsWith(".onnx"))) return null;
    return existsSync(join(dir, "voices.bin")) ? "kokoro" : "vits";
}

export function buildTtsModelConfig(dir: string, lang?: string): Record<string, unknown> | null {
    const family = detectTtsFamily(dir);
    if (!family) return null;
    const model = firstFile(dir, n => n.endsWith(".onnx"))!;
    const tokens = join(dir, "tokens.txt");
    const dataDir = join(dir, "espeak-ng-data");
    const base = { model, tokens, ...(existsSync(dataDir) ? { dataDir } : {}) };
    if (family === "vits") return { vits: base };
    const british = lang === "en-gb-x-rp";
    const english = lang === undefined || lang.startsWith("en");
    const lexicons = english ? readdirSync(dir).filter(n => /^lexicon-.*\.txt$/.test(n) && n !== (british ? "lexicon-us-en.txt" : "lexicon-gb-en.txt")).sort().map(n => join(dir, n)) : [];
    return { kokoro: { ...base, voices: join(dir, "voices.bin"), ...(lexicons.length ? { lexicon: lexicons.join(",") } : {}), ...(lang ? { lang } : {}) } };
}

function orderedKokoroVoices(): CatalogVoice[] {
    const first = KOKORO_V1_VOICES.filter(v => PREFERRED_FIRST.includes(v.id)).sort((a, b) => PREFERRED_FIRST.indexOf(a.id) - PREFERRED_FIRST.indexOf(b.id));
    return [...first, ...KOKORO_V1_VOICES.filter(v => !PREFERRED_FIRST.includes(v.id))];
}

interface VoiceEntry extends TtsVoice {
    dir: string;
    sid?: number;
    lang?: string;
}

export class SherpaTts implements TtsEngine {
    readonly id = "sherpa";
    readonly label = "sherpa-onnx (local)";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly formats = ["pcm_s16le" as const];
    private loaded = new Map<string, any>();

    constructor(private readonly config: SherpaTtsConfig) {}

    private defaultDir(): string | null {
        try {
            return modelDir("tts", this.config.model || DEFAULT_TTS_MODEL, this.config.env);
        } catch {
            return null;
        }
    }

    private installedDirs(): string[] {
        const dirs = new Set(installedModelDirs("tts", this.config.env));
        const fallback = this.defaultDir();
        if (fallback) dirs.add(fallback);
        return [...dirs].filter(d => detectTtsFamily(d) !== null);
    }

    get languages(): string[] {
        const all = new Set<string>();
        for (const dir of this.installedDirs()) for (const l of modelLanguages("tts", basename(dir))) all.add(l);
        return all.size ? [...all].sort() : [ANY_LANGUAGE];
    }

    private entries(): VoiceEntry[] {
        const preferred = this.defaultDir();
        const dirs = this.installedDirs().sort((a, b) => Number(b === preferred) - Number(a === preferred));
        const out: VoiceEntry[] = [];
        for (const dir of dirs) {
            const name = basename(dir);
            const spec = modelSpecForDir("tts", name);
            const family = detectTtsFamily(dir);
            if (family === "kokoro" && (spec?.name ?? name).includes("multi-lang")) {
                for (const v of orderedKokoroVoices()) {
                    out.push({ id: `${name}:${v.id}`, name: `${v.id} (${name})`, language: v.language, dir, sid: v.sid, lang: v.id.startsWith("b") ? "en-gb-x-rp" : KOKORO_ESPEAK_LANG[v.language] });
                }
            } else {
                out.push({ id: name, name, language: modelLanguages("tts", name)[0] === ANY_LANGUAGE ? undefined : modelLanguages("tts", name)[0], dir });
            }
        }
        return out;
    }

    async status(): Promise<EngineStatus> {
        if (!loadSherpa()) return { available: false, reason: SHERPA_MISSING_REASON };
        const dirs = this.installedDirs();
        if (dirs.length === 0) {
            return { available: false, reason: `No voice model is installed. Run: jarvis voice models download ${this.config.model || DEFAULT_TTS_MODEL}` };
        }
        return { available: true, reason: `voices ready: ${dirs.map(d => basename(d)).join(", ")}` };
    }

    async voices(): Promise<TtsVoice[]> {
        return this.entries().map(({ id, name, language }) => ({ id, name, ...(language ? { language } : {}) }));
    }

    private engineFor(dir: string, lang?: string): any {
        const sherpa = loadSherpa();
        if (!sherpa) throw new EngineUnavailableError(SHERPA_MISSING_REASON);
        const key = `${dir}|${lang ?? ""}`;
        const cached = this.loaded.get(key);
        if (cached) return cached;
        const model = buildTtsModelConfig(dir, lang);
        if (!model) throw new EngineUnavailableError(`Model ${basename(dir)} is not installed or unsupported. Run: jarvis voice models download ${this.config.model || DEFAULT_TTS_MODEL}`);
        if (this.loaded.size >= 2) this.loaded.delete(this.loaded.keys().next().value as string);
        const tts = new sherpa.OfflineTts({
            model: { ...model, numThreads: this.config.threads ?? 2, debug: false, provider: "cpu" },
            maxNumSentences: 1,
        });
        this.loaded.set(key, tts);
        return tts;
    }

    private resolve(voice: string | undefined): { dir: string; sid: number; lang?: string; id: string } {
        const entries = this.entries();
        if (entries.length === 0) throw new EngineUnavailableError(`No voice model is installed. Run: jarvis voice models download ${this.config.model || DEFAULT_TTS_MODEL}`);
        if (voice) {
            const hit = entries.find(e => e.id === voice);
            if (hit) return { dir: hit.dir, sid: hit.sid ?? this.config.speaker ?? 0, lang: hit.lang, id: hit.id };
            const dirHit = entries.find(e => e.dir && basename(e.dir) === voice);
            if (!dirHit) throw new Error(`unknown voice "${voice}"`);
            return { dir: dirHit.dir, sid: this.config.speaker ?? 0, id: voice };
        }
        const first = entries[0];
        const kokoro = first.sid !== undefined;
        return { dir: first.dir, sid: kokoro ? this.config.speaker ?? first.sid ?? 0 : this.config.speaker ?? 0, lang: first.lang, id: first.id };
    }

    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        const target = this.resolve(request.voice);
        const tts = this.engineFor(target.dir, target.lang);
        const queue = new AsyncQueue<Uint8Array>();
        let streamed = false;
        const job = {
            text: request.text,
            sid: target.sid,
            speed: this.config.speed ?? 1,
            onProgress: (info: { samples: Float32Array }) => {
                if (request.signal.aborted) return 0;
                streamed = true;
                queue.push(float32ToPcm16(info.samples));
                return 1;
            },
        };
        const run = typeof tts.generateAsync === "function"
            ? tts.generateAsync(job)
            : Promise.resolve().then(() => tts.generate(job));
        run.then((audio: { samples?: Float32Array }) => {
            if (!streamed && audio?.samples && !request.signal.aborted) queue.push(float32ToPcm16(audio.samples));
            queue.close();
        }, (err: Error) => queue.fail(err instanceof Error ? err : new Error(String(err))));
        return { format: "pcm_s16le", sampleRate: Number(tts.sampleRate) || 22050, voice: target.id, chunks: queue };
    }
}
