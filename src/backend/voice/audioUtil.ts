export function pcmDurationMs(byteLength: number, sampleRate: number): number {
    if (sampleRate <= 0) return 0;
    return Math.round((byteLength / 2 / sampleRate) * 1000);
}

export function buildWav(pcm: Uint8Array, sampleRate: number): Buffer {
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]);
}

export function findWavDataOffset(buf: Buffer): number {
    if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF") return -1;
    let offset = 12;
    while (offset + 8 <= buf.length) {
        const id = buf.toString("ascii", offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        if (id === "data") return offset + 8;
        offset += 8 + size + (size % 2);
    }
    return -1;
}

export function stripWavHeader(buf: Buffer): Buffer {
    const offset = findWavDataOffset(buf);
    return offset >= 0 ? buf.subarray(offset) : buf;
}

export function readSampleRate(buf: Buffer): number {
    if (buf.length < 28 || buf.toString("ascii", 0, 4) !== "RIFF") return 22050;
    return buf.readUInt32LE(24) || 22050;
}

export function wavDurationMs(buf: Buffer): number {
    if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") return 0;
    const byteRate = buf.readUInt32LE(28);
    if (!byteRate) return 0;
    const dataOffset = findWavDataOffset(buf);
    const dataLen = dataOffset >= 0 ? buf.length - dataOffset : Math.max(0, buf.length - 44);
    return Math.round((dataLen / byteRate) * 1000);
}

export function resamplePcm16(pcm: Buffer, from: number, to: number): Buffer {
    if (from === to || pcm.length < 4) return pcm;
    const samples = Math.floor(pcm.length / 2);
    const outLength = Math.max(1, Math.round((samples * to) / from));
    const out = Buffer.alloc(outLength * 2);
    const ratio = from / to;
    for (let i = 0; i < outLength; i++) {
        const pos = i * ratio;
        const i0 = Math.min(samples - 1, Math.floor(pos));
        const i1 = Math.min(samples - 1, i0 + 1);
        const frac = pos - i0;
        const a = pcm.readInt16LE(i0 * 2);
        const b = pcm.readInt16LE(i1 * 2);
        out.writeInt16LE(Math.round(a + (b - a) * frac), i * 2);
    }
    return out;
}

export function pcm16ToFloat32(pcm: Uint8Array): Float32Array {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength - (pcm.byteLength % 2));
    const out = new Float32Array(view.byteLength / 2);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
}

export function float32ToPcm16(samples: Float32Array): Buffer {
    const out = Buffer.alloc(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        out.writeInt16LE(Math.round(s < 0 ? s * 32768 : s * 32767), i * 2);
    }
    return out;
}

export function isLocalHost(url: string): boolean {
    let host: string;
    try {
        host = new URL(url).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    if (host === "localhost" || host === "::1" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    if (!host.includes(".") && !host.includes(":")) return true;
    const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
    if (m) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
    }
    return host.startsWith("fc") || host.startsWith("fd");
}

export function trimUrl(url: string): string {
    return url.trim().replace(/\/+$/, "");
}

export function tidyTranscript(text: string): string {
    const t = text.trim().replace(/\s+/g, " ");
    if (t && t === t.toUpperCase() && t !== t.toLowerCase()) return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
    return t;
}

export async function probeHttp(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>, url: string, headers: Record<string, string> = {}, timeoutMs = 2000): Promise<string | null> {
    try {
        const res = await fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs) });
        await res.body?.cancel().catch(() => undefined);
        return null;
    } catch (err: any) {
        return err?.name === "TimeoutError" ? `no answer from ${url} within ${timeoutMs} ms` : `cannot reach ${url}: ${err?.cause?.code ?? err?.message ?? "network error"}`;
    }
}
