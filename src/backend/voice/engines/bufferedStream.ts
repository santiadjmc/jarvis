import type { SttStream } from "../types";

export class BufferedSttStream implements SttStream {
    private chunks: Buffer[] = [];
    private aborted = false;

    constructor(private readonly transcribe: (audio: Buffer) => Promise<string>) {}

    push(chunk: Uint8Array): void {
        if (!this.aborted) this.chunks.push(Buffer.from(chunk));
    }

    async finish(): Promise<string> {
        if (this.aborted) return "";
        const audio = Buffer.concat(this.chunks);
        this.chunks = [];
        if (audio.length === 0) return "";
        return this.transcribe(audio);
    }

    abort(): void {
        this.aborted = true;
        this.chunks = [];
    }
}
