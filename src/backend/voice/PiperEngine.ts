import { spawn } from "child_process";
import { accessSync } from "fs";
import { readFile, unlink } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import { dataDir } from "../config/jarvisConfig";
import { readSampleRate, wavDurationMs } from "./audioUtil";

export interface SynthesizedAudio {
    audio: Buffer;
    format: "wav";
    sampleRate: number;
    durationMs: number;
}

function defaultPiperBinary(): string {
    const candidates = [
        process.env.TTS_PIPER_BIN,
        join(homedir(), ".local", "share", "piper-venv", "bin", "piper"),
        "/usr/local/bin/piper",
        "/usr/bin/piper",
    ].filter((p): p is string => !!p);
    for (const candidate of candidates) {
        try {
            accessSync(candidate);
            return candidate;
        } catch {}
    }
    return "piper";
}

export function piperModelDir(): string {
    return process.env.TTS_MODEL_DIR || join(dataDir(), "piper");
}

function resolveModelPath(): string {
    const voice = process.env.TTS_VOICE || "en_US-ryan-high";
    if (voice.includes("/") || voice.endsWith(".onnx")) return voice;
    return join(piperModelDir(), `${voice}.onnx`);
}

export class PiperEngine {
    readonly binary: string;
    readonly modelPath: string;
    private readonly lengthScale: number;

    constructor() {
        this.binary = defaultPiperBinary();
        this.modelPath = resolveModelPath();
        this.lengthScale = parseFloat(process.env.TTS_SPEED || "1.0");
    }

    isUsable(): boolean {
        try {
            accessSync(this.modelPath);
            accessSync(`${this.modelPath}.json`);
            return true;
        } catch {
            return false;
        }
    }

    checkBinary(): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            const child = spawn(this.binary, ["--help"]);
            child.on("error", () => resolve(false));
            child.on("close", (code) => resolve(code === 0));
        });
    }

    synthesize(text: string, modelPath: string = this.modelPath): Promise<SynthesizedAudio> {
        const outPath = join(process.env.TMPDIR || "/tmp", `jarvis_tts_${randomUUID()}.wav`);
        const args = ["-m", modelPath, "-f", outPath];
        if (this.lengthScale !== 1.0) args.push("--length-scale", String(this.lengthScale));

        return new Promise<SynthesizedAudio>((resolve, reject) => {
            const child = spawn(this.binary, args);
            let stderr = "";
            let settled = false;
            const fail = (err: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                unlink(outPath).catch(() => {});
                reject(err);
            };
            // A hung piper would otherwise block this request's speech queue forever.
            const timer = setTimeout(() => {
                child.kill("SIGKILL");
                fail(new Error(`piper timed out after ${PIPER_TIMEOUT_MS}ms`));
            }, PIPER_TIMEOUT_MS);
            child.stderr.on("data", (d: Buffer) => {
                stderr += d.toString();
            });
            child.on("error", fail);
            // EPIPE when piper exits early (e.g. bad model) must not become an uncaught exception.
            child.stdin.on("error", fail);
            child.on("close", async (code) => {
                if (settled) return;
                if (code !== 0) {
                    fail(new Error(`piper exited with code ${code}: ${stderr.slice(0, 300)}`));
                    return;
                }
                try {
                    const audio = await readFile(outPath);
                    await unlink(outPath).catch(() => {});
                    settled = true;
                    clearTimeout(timer);
                    resolve({ audio, format: "wav", sampleRate: readSampleRate(audio), durationMs: wavDurationMs(audio) });
                } catch (err: any) {
                    fail(err);
                }
            });
            child.stdin.end(text);
        });
    }
}

const PIPER_TIMEOUT_MS = 30000;
