import { existsSync, readdirSync } from "fs";
import { basename, join } from "path";
import type { EngineStatus, SynthesisRequest, SynthesisStream, TtsEngine, TtsVoice } from "../types";
import { EngineUnavailableError } from "../types";
import { modelDir, modelLanguages, voiceModelsRoot } from "../models";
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

function firstFile(dir: string, test: (name: string) => boolean): string | null {
    try {
        const name = readdirSync(dir).filter(test).sort()[0];
        return name ? join(dir, name) : null;
    } catch {
        return null;
    }
}

export function buildTtsModelConfig(dir: string): Record<string, unknown> | null {
    const tokens = join(dir, "tokens.txt");
    if (!existsSync(tokens)) return null;
    const dataDir = join(dir, "espeak-ng-data");
    const base = { tokens, ...(existsSync(dataDir) ? { dataDir } : {}) };
    const voices = join(dir, "voices.bin");
    if (existsSync(voices)) {
        const model = firstFile(dir, n => n.endsWith(".onnx"));
        return model ? { kokoro: { model, voices, ...base } } : null;
    }
    const model = firstFile(dir, n => n.endsWith(".onnx"));
    return model ? { vits: { model, ...base } } : null;
}

export class SherpaTts implements TtsEngine {
    readonly id = "sherpa";
    readonly label = "sherpa-onnx (local)";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly formats = ["pcm_s16le" as const];
    private loaded = new Map<string, any>();

    constructor(private readonly config: SherpaTtsConfig) {}

    private resolveDir(voice?: string): string {
        return modelDir("tts", voice || this.config.model, this.config.env);
    }

    get languages(): string[] {
        try {
            return modelLanguages("tts", basename(this.resolveDir()));
        } catch {
            return ["*"];
        }
    }

    async status(): Promise<EngineStatus> {
        if (!loadSherpa()) return { available: false, reason: SHERPA_MISSING_REASON };
        let dir: string;
        try {
            dir = this.resolveDir();
        } catch (err: any) {
            return { available: false, reason: err.message };
        }
        if (!existsSync(dir)) return { available: false, reason: `Model ${this.config.model} is not installed. Run: jarvis voice models download ${this.config.model}` };
        if (!buildTtsModelConfig(dir)) return { available: false, reason: `${dir} does not contain a supported VITS or Kokoro model.` };
        return { available: true, reason: `voice ${basename(dir)} ready` };
    }

    async voices(): Promise<TtsVoice[]> {
        const root = join(voiceModelsRoot(this.config.env), "tts");
        let names: string[] = [];
        try {
            names = readdirSync(root).filter(n => buildTtsModelConfig(join(root, n)) !== null);
        } catch {
            names = [];
        }
        return names.sort().map(n => ({ id: n, name: n, language: modelLanguages("tts", n)[0] }));
    }

    private engineFor(dir: string): any {
        const sherpa = loadSherpa();
        if (!sherpa) throw new EngineUnavailableError(SHERPA_MISSING_REASON);
        const cached = this.loaded.get(dir);
        if (cached) return cached;
        const model = existsSync(dir) ? buildTtsModelConfig(dir) : null;
        if (!model) throw new EngineUnavailableError(`Model ${basename(dir)} is not installed or unsupported. Run: jarvis voice models download ${this.config.model}`);
        if (this.loaded.size >= 2) this.loaded.clear();
        const tts = new sherpa.OfflineTts({
            model: { ...model, numThreads: this.config.threads ?? 2, debug: false, provider: "cpu" },
            maxNumSentences: 1,
        });
        this.loaded.set(dir, tts);
        return tts;
    }

    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        let dir: string;
        if (request.voice) {
            const known = await this.voices();
            if (!known.some(v => v.id === request.voice)) throw new Error(`unknown voice "${request.voice}"`);
            dir = this.resolveDir(request.voice);
        } else {
            dir = this.resolveDir();
        }
        const tts = this.engineFor(dir);
        const queue = new AsyncQueue<Uint8Array>();
        let streamed = false;
        const job = {
            text: request.text,
            sid: this.config.speaker ?? 0,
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
        return { format: "pcm_s16le", sampleRate: Number(tts.sampleRate) || 22050, voice: basename(dir), chunks: queue };
    }
}
