import { createHash } from "crypto";
import { mkdir, readFile, writeFile } from "fs/promises";
import { join } from "path";
import Log from "../Log";
import { dataDir } from "../config/jarvisConfig";
import { buildWav, readSampleRate, stripWavHeader, wavDurationMs } from "./audioUtil";
import voiceRegistry from "./registry";
import { detectLanguage, pickVoice } from "./language";
import type { TtsEngine } from "./types";

export interface SynthesizedAudio {
    audio: Buffer;
    format: "wav";
    sampleRate: number;
    durationMs: number;
}

const RENDER_TIMEOUT_MS = 60000;
const MAX_TEXT_CHARS = 1500;
const MAX_CHUNK_CHARS = 500;

export function extractSpeakableSentences(buffer: string): { complete: string; remainder: string } {
    const matches = [...buffer.matchAll(/[.!?](?:\s+|$)|\n+/g)];
    if (matches.length === 0) return { complete: "", remainder: buffer };
    const last = matches[matches.length - 1];
    const cutoff = last.index! + last[0].length;
    return { complete: buffer.slice(0, cutoff), remainder: buffer.slice(cutoff) };
}

class TtsService {
    private cacheDir = join(dataDir(), "tts");

    async init(): Promise<void> {
        await voiceRegistry.init();
        if (!this.enabled) {
            Log.info("TTS disabled", { enabled: this.enabled });
            return;
        }
        if (!this.ready) {
            const engine = voiceRegistry.listTts().find(e => e.id === (process.env.TTS_ENGINE || "auto").toLowerCase());
            const status = engine ? await voiceRegistry.statusOf("tts", engine) : null;
            Log.warn("TTS disabled: the configured engine is not usable", { engine: engine?.id ?? process.env.TTS_ENGINE, reason: status?.reason ?? "unknown engine" });
        }
    }

    get enabled(): boolean {
        return ["1", "true", "yes"].includes((process.env.TTS_ENABLED || "0").toLowerCase());
    }

    get ready(): boolean {
        return this.enabled && voiceRegistry.ttsReady();
    }

    private fingerprint(engineId: string): string {
        const env = process.env;
        return [engineId, env.TTS_VOICE, env.TTS_MODEL_DIR, env.TTS_SHERPA_MODEL, env.TTS_SHERPA_SPEAKER, env.TTS_OPENAI_MODEL, env.TTS_OPENAI_VOICE, env.TTS_ELEVENLABS_VOICE_ID, env.TTS_ELEVENLABS_MODEL, env.TTS_SPEED || "1.0"].join(":");
    }

    private cacheFile(engineId: string, text: string, voice?: string): string {
        return join(this.cacheDir, `${sha256(`${this.fingerprint(engineId)}:${voice ?? ""}::${text}`)}.wav`);
    }

    private async voiceFor(engine: TtsEngine, language: string | undefined): Promise<string | undefined> {
        if (!language) return undefined;
        return pickVoice(await engine.voices().catch(() => []), language);
    }

    private async renderChunk(engine: TtsEngine, text: string, voice: string | undefined, language: string | undefined): Promise<{ pcm: Buffer; sampleRate: number }> {
        const stream = await engine.synthesize({ text, voice, language, format: "pcm_s16le", signal: AbortSignal.timeout(RENDER_TIMEOUT_MS) });
        const parts: Buffer[] = [];
        for await (const chunk of stream.chunks) parts.push(Buffer.from(chunk));
        return { pcm: Buffer.concat(parts), sampleRate: stream.sampleRate };
    }

    async synthesize(text: string, { cache = true, language: forced, fallbackLanguage }: { cache?: boolean; language?: string; fallbackLanguage?: string } = {}): Promise<SynthesizedAudio | null> {
        const engine = this.ready ? voiceRegistry.getTtsEngine() : null;
        if (!engine) return null;
        const cleaned = cleanForSpeech(text);
        if (!cleaned) return null;
        const language = forced ?? detectLanguage(cleaned) ?? fallbackLanguage;
        const voice = await this.voiceFor(engine, language);

        if (cache) {
            try {
                const audio = await readFile(this.cacheFile(engine.id, cleaned, voice));
                return { audio, format: "wav", sampleRate: readSampleRate(audio), durationMs: wavDurationMs(audio) };
            } catch {}
        }

        const pcmParts: Buffer[] = [];
        let sampleRate = 22050;
        for (const chunk of splitChunks(cleaned)) {
            const chunkLanguage = forced ?? detectLanguage(chunk) ?? language;
            const chunkVoice = await this.voiceFor(engine, chunkLanguage);
            const file = this.cacheFile(engine.id, chunk, chunkVoice);
            let pcm: Buffer | null = null;
            if (cache) {
                try {
                    const cached = await readFile(file);
                    sampleRate = readSampleRate(cached);
                    pcm = stripWavHeader(cached);
                } catch {}
            }
            if (!pcm) {
                const rendered = await this.renderChunk(engine, chunk, chunkVoice, chunkLanguage);
                pcm = rendered.pcm;
                sampleRate = rendered.sampleRate;
                if (cache) await this.writeCache(file, buildWav(pcm, sampleRate));
            }
            pcmParts.push(pcm);
        }

        const audio = buildWav(Buffer.concat(pcmParts), sampleRate);
        if (cache) await this.writeCache(this.cacheFile(engine.id, cleaned, voice), audio);
        return { audio, format: "wav", sampleRate, durationMs: wavDurationMs(audio) };
    }

    private async writeCache(file: string, audio: Buffer): Promise<void> {
        try {
            await mkdir(this.cacheDir, { recursive: true });
            await writeFile(file, audio);
        } catch (err: any) {
            Log.warn("TTS cache write failed", { file, error: err.message });
        }
    }
}

export function cleanForSpeech(text: string, maxChars: number = MAX_TEXT_CHARS): string {
    return text
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/[#*_>~|`]/g, " ")
        .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxChars);
}

export function splitChunks(text: string): string[] {
    const sentences = text.match(/[^.!?。！？]+[.!?。！？]+|[^.!?。！？]+$/g) || [];
    const chunks: string[] = [];
    let current = "";
    for (const sentence of sentences) {
        const s = sentence.trim();
        if (!s) continue;
        if ((current + " " + s).length > MAX_CHUNK_CHARS && current) {
            chunks.push(current.trim());
            current = "";
        }
        if (s.length > MAX_CHUNK_CHARS) {
            if (current) {
                chunks.push(current.trim());
                current = "";
            }
            let rest = s;
            while (rest.length > MAX_CHUNK_CHARS) {
                const cut = rest.slice(0, MAX_CHUNK_CHARS);
                chunks.push(cut.trim());
                rest = rest.slice(MAX_CHUNK_CHARS);
            }
            current = rest;
        } else {
            current = current ? `${current} ${s}` : s;
        }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
}

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

const ttsService = new TtsService();
export default ttsService;