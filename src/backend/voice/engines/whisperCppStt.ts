import type { SttEngine, SttOpenOptions, SttStream, EngineStatus, FetchFn } from "../types";
import { buildWav, probeHttp, resamplePcm16, tidyTranscript, trimUrl } from "../audioUtil";
import { BufferedSttStream } from "./bufferedStream";

export interface WhisperCppConfig {
    baseUrl: string;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
}

const WHISPER_RATE = 16000;

export class WhisperCppStt implements SttEngine {
    readonly id = "whispercpp";
    readonly label = "whisper.cpp server";
    readonly kind = "local" as const;
    readonly streaming = false;
    readonly languages = ["*"];
    readonly encodings = ["pcm_s16le" as const];
    private readonly fetchImpl: FetchFn;

    constructor(private readonly config: WhisperCppConfig) {
        this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init));
    }

    async status(): Promise<EngineStatus> {
        const base = trimUrl(this.config.baseUrl);
        if (!base) return { available: false, reason: "Set STT_WHISPERCPP_URL to the address of your whisper.cpp server (for example http://127.0.0.1:8080)." };
        const problem = await probeHttp(this.fetchImpl, base);
        return problem ? { available: false, reason: problem } : { available: true, reason: `whisper.cpp server answering at ${base}` };
    }

    open(options: SttOpenOptions): SttStream {
        return new BufferedSttStream(async (pcm) => {
            const wav = buildWav(resamplePcm16(pcm, options.sampleRate, WHISPER_RATE), WHISPER_RATE);
            const form = new FormData();
            form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
            form.append("temperature", "0.0");
            form.append("temperature_inc", "0.2");
            form.append("response_format", "json");
            if (options.language) form.append("language", options.language);
            const res = await this.fetchImpl(`${trimUrl(this.config.baseUrl)}/inference`, {
                method: "POST",
                body: form,
                signal: AbortSignal.any([options.signal, AbortSignal.timeout(this.config.timeoutMs ?? 60000)]),
            });
            if (!res.ok) throw new Error(`whisper.cpp answered ${res.status}`);
            const json = await res.json() as { text?: string; error?: string };
            if (json.error) throw new Error(`whisper.cpp: ${json.error}`);
            return tidyTranscript(json.text ?? "");
        });
    }
}
