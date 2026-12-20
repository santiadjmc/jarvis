import { existsSync, readdirSync } from "fs";
import { basename, join } from "path";
import type { SttEngine, SttModelInfo, SttOpenOptions, SttStream, EngineStatus } from "../types";
import { EngineUnavailableError } from "../types";
import { ANY_LANGUAGE, DEFAULT_STT_MODEL, installedModelDirs, languageMatches, modelDir, modelLanguages, modelSpecForDir, type ModelFamily } from "../models";
import { loadSherpa, SHERPA_MISSING_REASON } from "../sherpaRuntime";
import { pcm16ToFloat32, tidyTranscript } from "../audioUtil";
import { normalizeLanguage } from "../language";
import { EnergyVad } from "./energyVad";

export interface SherpaSttConfig {
    model: string;
    env?: NodeJS.ProcessEnv;
    threads?: number;
}

interface TransducerFiles {
    encoder: string;
    decoder: string;
    joiner: string;
    tokens: string;
}

interface WhisperFiles {
    encoder: string;
    decoder: string;
    tokens: string;
}

function names(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch {
        return [];
    }
}

function choose(dir: string, test: (name: string) => boolean, prefer: RegExp): string | null {
    const all = names(dir).filter(test);
    const preferred = all.filter(n => prefer.test(n));
    const chosen = (preferred.length ? preferred : all).sort()[0];
    return chosen ? join(dir, chosen) : null;
}

export function findTransducerFiles(dir: string): TransducerFiles | null {
    const encoder = choose(dir, n => n.startsWith("encoder") && n.endsWith(".onnx"), /int8/);
    const decoder = choose(dir, n => n.startsWith("decoder") && n.endsWith(".onnx"), /^(?!.*int8)/);
    const joiner = choose(dir, n => n.startsWith("joiner") && n.endsWith(".onnx"), /int8/);
    const tokens = join(dir, "tokens.txt");
    if (!encoder || !decoder || !joiner || !existsSync(tokens)) return null;
    return { encoder, decoder, joiner, tokens };
}

export function findWhisperFiles(dir: string): WhisperFiles | null {
    const encoder = choose(dir, n => /encoder.*\.onnx$/.test(n), /int8/);
    const decoder = choose(dir, n => /decoder.*\.onnx$/.test(n), /int8/);
    const tokens = choose(dir, n => n.endsWith("tokens.txt"), /./);
    if (!encoder || !decoder || !tokens) return null;
    return { encoder, decoder, tokens };
}

export function detectSttFamily(dir: string): ModelFamily | null {
    if (!existsSync(dir)) return null;
    if (findTransducerFiles(dir)) return "transducer";
    if (findWhisperFiles(dir)) return "whisper";
    return null;
}

interface Installed {
    dir: string;
    name: string;
    family: ModelFamily;
    languages: string[];
}

const TAIL_SECONDS = 0.4;
const MIN_SEGMENT_SECONDS = 0.3;

export class SherpaStt implements SttEngine {
    readonly id = "sherpa";
    readonly label = "sherpa-onnx (local)";
    readonly kind = "local" as const;
    readonly encodings = ["pcm_s16le" as const];
    private recognizers = new Map<string, any>();

    constructor(private readonly config: SherpaSttConfig) {}

    private defaultDir(): string | null {
        try {
            return modelDir("stt", this.config.model || DEFAULT_STT_MODEL, this.config.env);
        } catch {
            return null;
        }
    }

    installed(): Installed[] {
        const dirs = new Set<string>(installedModelDirs("stt", this.config.env));
        const fallback = this.defaultDir();
        if (fallback) dirs.add(fallback);
        const out: Installed[] = [];
        for (const dir of dirs) {
            const family = detectSttFamily(dir);
            if (!family) continue;
            const name = basename(dir);
            const spec = modelSpecForDir("stt", name);
            out.push({ dir, name: spec?.name ?? name, family, languages: modelLanguages("stt", name) });
        }
        return out;
    }

    choose(language: string | undefined, models: Installed[] = this.installed()): Installed | null {
        if (models.length === 0) return null;
        const preferred = this.defaultDir();
        const byDefault = models.find(m => m.dir === preferred) ?? null;
        if (!language) return byDefault ?? models.find(m => m.languages.includes(ANY_LANGUAGE)) ?? models[0];
        const capable = models.filter(m => languageMatches(m.languages, language));
        if (capable.length === 0) return null;
        if (byDefault && capable.includes(byDefault)) return byDefault;
        const specific = capable.find(m => !m.languages.includes(ANY_LANGUAGE) && m.family === "transducer");
        return specific ?? capable.find(m => m.languages.includes(ANY_LANGUAGE)) ?? capable[0];
    }

    get streaming(): boolean {
        return this.choose(undefined)?.family === "transducer";
    }

    get languages(): string[] {
        const all = new Set<string>();
        for (const m of this.installed()) for (const l of m.languages) all.add(l);
        return all.size ? [...all].sort() : [ANY_LANGUAGE];
    }

    async models(): Promise<SttModelInfo[]> {
        const models = this.installed();
        const chosen = this.choose(undefined, models);
        return models.map(m => ({ id: m.name, languages: m.languages, streaming: m.family === "transducer", partials: m.family === "transducer", default: m === chosen }));
    }

    async status(): Promise<EngineStatus> {
        if (!loadSherpa()) return { available: false, reason: SHERPA_MISSING_REASON };
        const models = this.installed();
        if (models.length === 0) {
            return { available: false, reason: `No speech model is installed. Run: jarvis voice models download ${this.config.model || DEFAULT_STT_MODEL}` };
        }
        const summary = models.map(m => `${m.name} (${m.languages.includes(ANY_LANGUAGE) ? "multilingual" : m.languages.join("/")}, ${m.family === "transducer" ? "streaming" : "final only"})`).join(", ");
        return { available: true, reason: `models ready: ${summary}` };
    }

    private streamingRecognizer(dir: string): any {
        const key = `online:${dir}`;
        const cached = this.recognizers.get(key);
        if (cached) return cached;
        const sherpa = loadSherpa();
        if (!sherpa) throw new EngineUnavailableError(SHERPA_MISSING_REASON);
        const files = findTransducerFiles(dir);
        if (!files) throw new EngineUnavailableError(`${dir} is not a streaming transducer model.`);
        const recognizer = new sherpa.OnlineRecognizer({
            featConfig: { sampleRate: 16000, featureDim: 80 },
            modelConfig: {
                transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
                tokens: files.tokens,
                numThreads: this.config.threads ?? 2,
                provider: "cpu",
                debug: 0,
            },
            decodingMethod: "greedy_search",
            maxActivePaths: 4,
            enableEndpoint: 1,
            rule1MinTrailingSilence: 2.4,
            rule2MinTrailingSilence: 1.2,
            rule3MinUtteranceLength: 20,
        });
        this.recognizers.set(key, recognizer);
        return recognizer;
    }

    private offlineRecognizer(dir: string, language: string): any {
        const key = `whisper:${dir}:${language}`;
        const cached = this.recognizers.get(key);
        if (cached) return cached;
        const sherpa = loadSherpa() as any;
        if (!sherpa) throw new EngineUnavailableError(SHERPA_MISSING_REASON);
        const files = findWhisperFiles(dir);
        if (!files) throw new EngineUnavailableError(`${dir} is not a Whisper model.`);
        if (this.recognizers.size >= 3) this.recognizers.clear();
        const recognizer = new sherpa.OfflineRecognizer({
            featConfig: { sampleRate: 16000, featureDim: 80 },
            modelConfig: {
                whisper: { encoder: files.encoder, decoder: files.decoder, language, task: "transcribe", tailPaddings: -1 },
                tokens: files.tokens,
                numThreads: this.config.threads ?? 2,
                provider: "cpu",
                debug: 0,
            },
        });
        this.recognizers.set(key, recognizer);
        return recognizer;
    }

    open(options: SttOpenOptions): SttStream {
        const language = normalizeLanguage(options.language);
        const model = this.choose(language);
        if (!model) {
            if (!loadSherpa()) throw new EngineUnavailableError(SHERPA_MISSING_REASON);
            const wanted = language ? ` for language "${language}"` : "";
            throw new EngineUnavailableError(`No installed speech model handles this request${wanted}. Run: jarvis voice models download ${language ? "whisper-base" : this.config.model || DEFAULT_STT_MODEL}`);
        }
        return model.family === "whisper" ? this.openOffline(model, language, options) : this.openStreaming(model, options);
    }

    private openOffline(model: Installed, language: string | undefined, options: SttOpenOptions): SttStream {
        const recognizer = this.offlineRecognizer(model.dir, language ?? "");
        const vad = new EnergyVad(options.sampleRate);
        const texts: string[] = [];
        let tail: Promise<void> = Promise.resolve();
        let carry = Buffer.alloc(0);
        let failed: Error | null = null;
        let aborted = false;

        const sink = (samples: Float32Array) => {
            if (samples.length < options.sampleRate * MIN_SEGMENT_SECONDS) return;
            tail = tail.then(async () => {
                if (aborted || failed) return;
                const stream = recognizer.createStream();
                stream.acceptWaveform({ sampleRate: options.sampleRate, samples });
                await recognizer.decodeAsync(stream);
                const text = String(recognizer.getResult(stream)?.text ?? "").trim();
                if (text) texts.push(text);
            }).catch((err: unknown) => {
                failed = err instanceof Error ? err : new Error(String(err));
                options.onError(failed);
            });
        };

        return {
            push: (chunk) => {
                if (aborted || failed) return;
                const merged = carry.length ? Buffer.concat([carry, chunk]) : Buffer.from(chunk);
                const usable = merged.length - (merged.length % 2);
                carry = merged.subarray(usable);
                if (usable > 0) vad.accept(pcm16ToFloat32(merged.subarray(0, usable)), sink);
            },
            finish: async () => {
                if (aborted) return "";
                vad.flush(sink);
                await tail;
                if (failed) throw failed;
                return tidyTranscript(texts.join(" "));
            },
            abort: () => { aborted = true; },
        };
    }

    private openStreaming(model: Installed, options: SttOpenOptions): SttStream {
        const recognizer = this.streamingRecognizer(model.dir);
        const stream = recognizer.createStream();
        const segments: string[] = [];
        let current = "";
        let lastPartial = "";
        let carry = Buffer.alloc(0);
        let aborted = false;

        const joined = () => [...segments, current].filter(Boolean).join(" ").trim();
        const decode = () => {
            while (recognizer.isReady(stream)) recognizer.decode(stream);
            const text = String(recognizer.getResult(stream)?.text ?? "").trim();
            if (recognizer.isEndpoint(stream)) {
                if (text) segments.push(text);
                current = "";
                recognizer.reset(stream);
            } else {
                current = text;
            }
            const partial = tidyTranscript(joined());
            if (partial && partial !== lastPartial) {
                lastPartial = partial;
                options.onPartial(partial);
            }
        };

        return {
            push: (chunk) => {
                if (aborted) return;
                try {
                    const merged = carry.length ? Buffer.concat([carry, chunk]) : Buffer.from(chunk);
                    const usable = merged.length - (merged.length % 2);
                    carry = merged.subarray(usable);
                    if (usable === 0) return;
                    stream.acceptWaveform({ sampleRate: options.sampleRate, samples: pcm16ToFloat32(merged.subarray(0, usable)) });
                    decode();
                } catch (err: any) {
                    aborted = true;
                    options.onError(err instanceof Error ? err : new Error(String(err)));
                }
            },
            finish: async () => {
                if (aborted) return "";
                const tail = new Float32Array(Math.round(options.sampleRate * TAIL_SECONDS));
                stream.acceptWaveform({ sampleRate: options.sampleRate, samples: tail });
                if (typeof stream.inputFinished === "function") stream.inputFinished();
                decode();
                aborted = true;
                return tidyTranscript(joined());
            },
            abort: () => { aborted = true; },
        };
    }
}
