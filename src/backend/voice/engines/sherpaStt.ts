import { existsSync, readdirSync } from "fs";
import { basename, join } from "path";
import type { SttEngine, SttOpenOptions, SttStream, EngineStatus } from "../types";
import { EngineUnavailableError } from "../types";
import { modelDir, modelLanguages } from "../models";
import { loadSherpa, SHERPA_MISSING_REASON } from "../sherpaRuntime";
import { pcm16ToFloat32, tidyTranscript } from "../audioUtil";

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

function pick(dir: string, prefix: string, prefer: RegExp): string | null {
    let names: string[];
    try {
        names = readdirSync(dir).filter(n => n.startsWith(prefix) && n.endsWith(".onnx"));
    } catch {
        return null;
    }
    const preferred = names.filter(n => prefer.test(n));
    const chosen = (preferred.length ? preferred : names).sort()[0];
    return chosen ? join(dir, chosen) : null;
}

export function findTransducerFiles(dir: string): TransducerFiles | null {
    const encoder = pick(dir, "encoder", /int8/);
    const decoder = pick(dir, "decoder", /^(?!.*int8)/);
    const joiner = pick(dir, "joiner", /int8/);
    const tokens = join(dir, "tokens.txt");
    if (!encoder || !decoder || !joiner || !existsSync(tokens)) return null;
    return { encoder, decoder, joiner, tokens };
}

const TAIL_SECONDS = 0.4;

export class SherpaStt implements SttEngine {
    readonly id = "sherpa";
    readonly label = "sherpa-onnx (local)";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly encodings = ["pcm_s16le" as const];
    private recognizers = new Map<string, any>();

    constructor(private readonly config: SherpaSttConfig) {}

    private dir(): string {
        return modelDir("stt", this.config.model, this.config.env);
    }

    get languages(): string[] {
        try {
            return modelLanguages("stt", basename(this.dir()));
        } catch {
            return ["*"];
        }
    }

    async status(): Promise<EngineStatus> {
        if (!loadSherpa()) return { available: false, reason: SHERPA_MISSING_REASON };
        let dir: string;
        try {
            dir = this.dir();
        } catch (err: any) {
            return { available: false, reason: err.message };
        }
        if (!existsSync(dir)) return { available: false, reason: `Model ${this.config.model} is not installed. Run: jarvis voice models download ${this.config.model}` };
        if (!findTransducerFiles(dir)) return { available: false, reason: `${dir} does not look like a streaming transducer model (encoder, decoder, joiner and tokens.txt expected).` };
        return { available: true, reason: `model ${basename(dir)} ready` };
    }

    private recognizer(): any {
        const sherpa = loadSherpa();
        if (!sherpa) throw new EngineUnavailableError(SHERPA_MISSING_REASON);
        const dir = this.dir();
        const cached = this.recognizers.get(dir);
        if (cached) return cached;
        const files = existsSync(dir) ? findTransducerFiles(dir) : null;
        if (!files) throw new EngineUnavailableError(`Model ${this.config.model} is not installed or has an unsupported layout. Run: jarvis voice models download ${this.config.model}`);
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
        this.recognizers.set(dir, recognizer);
        return recognizer;
    }

    open(options: SttOpenOptions): SttStream {
        const recognizer = this.recognizer();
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
