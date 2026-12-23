import { spawn } from "node:child_process";

export const STT_SAMPLE_RATE = 16000;
const FFMPEG_TIMEOUT_MS = 60_000;

export type FfmpegRunner = (args: string[], input: Buffer) => Promise<Buffer>;

export const runFfmpeg: FfmpegRunner = (args, input) =>
    new Promise<Buffer>((resolve, reject) => {
        const child = spawn(process.env.FFMPEG_PATH?.trim() || "ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("ffmpeg timed out"));
        }, FFMPEG_TIMEOUT_MS);
        child.stdout.on("data", chunk => out.push(chunk));
        child.stderr.on("data", chunk => err.push(chunk));
        child.stdin.on("error", () => {});
        child.on("error", error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", code => {
            clearTimeout(timer);
            if (code === 0) resolve(Buffer.concat(out));
            else reject(new Error(`ffmpeg exited with ${code}: ${Buffer.concat(err).toString("utf8").slice(-300)}`));
        });
        child.stdin.end(input);
    });

export async function toPcm16k(audio: Buffer, run: FfmpegRunner = runFfmpeg): Promise<Buffer> {
    return run(["-v", "error", "-i", "pipe:0", "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", String(STT_SAMPLE_RATE), "pipe:1"], audio);
}

export async function wavToOggOpus(wav: Buffer, run: FfmpegRunner = runFfmpeg): Promise<Buffer> {
    return run(["-v", "error", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "32k", "-ac", "1", "-f", "ogg", "pipe:1"], wav);
}

export function splitForTelegram(text: string, limit = 4000): string[] {
    const trimmed = text.trim();
    if (trimmed === "") return [];
    const parts: string[] = [];
    let rest = trimmed;
    while (rest.length > limit) {
        let cut = rest.lastIndexOf("\n\n", limit);
        if (cut < limit / 2) cut = rest.lastIndexOf("\n", limit);
        if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
        if (cut < limit / 2) cut = limit;
        parts.push(rest.slice(0, cut).trimEnd());
        rest = rest.slice(cut).trimStart();
    }
    if (rest) parts.push(rest);
    return parts;
}
