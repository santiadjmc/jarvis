import { existsSync, readdirSync } from "fs";
import { basename, join } from "path";
import type { EngineStatus, SynthesisRequest, SynthesisStream, TtsEngine, TtsVoice } from "../types";
import { PiperEngine, piperModelDir } from "../PiperEngine";
import { stripWavHeader } from "../audioUtil";

function languageOf(voice: string): string | undefined {
    const m = voice.match(/^([a-z]{2})[_-]/i);
    return m ? m[1].toLowerCase() : undefined;
}

export class PiperTts implements TtsEngine {
    readonly id = "piper";
    readonly label = "Piper (local)";
    readonly kind = "local" as const;
    readonly streaming = false;
    readonly formats = ["pcm_s16le" as const];
    private readonly piper: PiperEngine;

    constructor(piper: PiperEngine = new PiperEngine()) {
        this.piper = piper;
    }

    get languages(): string[] {
        const lang = languageOf(basename(this.piper.modelPath, ".onnx"));
        return lang ? [lang] : ["*"];
    }

    async status(): Promise<EngineStatus> {
        if (!(await this.piper.checkBinary())) {
            return { available: false, reason: `piper binary not found or not executable (${this.piper.binary}). Install Piper or set TTS_PIPER_BIN.` };
        }
        if (!this.piper.isUsable()) {
            return { available: false, reason: `voice model not found at ${this.piper.modelPath} (both <voice>.onnx and <voice>.onnx.json are needed).` };
        }
        return { available: true, reason: `voice ${basename(this.piper.modelPath, ".onnx")} ready` };
    }

    async voices(): Promise<TtsVoice[]> {
        const dir = piperModelDir();
        let names: string[] = [];
        try {
            names = readdirSync(dir).filter(n => n.endsWith(".onnx") && existsSync(join(dir, `${n}.json`)));
        } catch {
            names = [];
        }
        const current = basename(this.piper.modelPath, ".onnx");
        return names.sort().map(n => {
            const id = n.slice(0, -5);
            return { id, name: id, language: languageOf(id) };
        }).sort((a, b) => Number(b.id === current) - Number(a.id === current));
    }

    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        let modelPath = this.piper.modelPath;
        let voice = basename(modelPath, ".onnx");
        if (request.voice && request.voice !== voice) {
            const known = await this.voices();
            if (!known.some(v => v.id === request.voice)) throw new Error(`unknown voice "${request.voice}"`);
            voice = request.voice;
            modelPath = join(piperModelDir(), `${voice}.onnx`);
        }
        const synth = await this.piper.synthesize(request.text, modelPath);
        const pcm = stripWavHeader(synth.audio);
        return {
            format: "pcm_s16le",
            sampleRate: synth.sampleRate,
            voice,
            chunks: (async function* () { yield pcm; })(),
        };
    }
}
