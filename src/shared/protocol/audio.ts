export const AUDIO_FRAME_VERSION = 1;
export const AUDIO_ID_BYTES = 16;
export const AUDIO_SEQ_BYTES = 4;
export const AUDIO_HEADER_BYTES = 1 + AUDIO_ID_BYTES + AUDIO_SEQ_BYTES;
export const AUDIO_MAX_SEQ = 0xffffffff;

export interface AudioFrameInput {
    requestId: string;
    seq: number;
    payload: Uint8Array;
}

export interface AudioFrame extends AudioFrameInput {
    version: number;
}

export type AudioFrameDecoding = { ok: true; frame: AudioFrame } | { ok: false; error: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = "0123456789abcdef";

export function isAudioRequestId(value: unknown): value is string {
    return typeof value === "string" && UUID_PATTERN.test(value);
}

export function uuidToBytes(uuid: string): Uint8Array {
    if (!isAudioRequestId(uuid)) throw new Error("requestId must be a UUID");
    const hex = uuid.replace(/-/g, "");
    const out = new Uint8Array(AUDIO_ID_BYTES);
    for (let i = 0; i < AUDIO_ID_BYTES; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

export function bytesToUuid(bytes: Uint8Array): string {
    if (bytes.length !== AUDIO_ID_BYTES) throw new Error(`a raw UUID is ${AUDIO_ID_BYTES} bytes`);
    let hex = "";
    for (let i = 0; i < AUDIO_ID_BYTES; i++) hex += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeAudioFrame(input: AudioFrameInput): Uint8Array {
    if (!Number.isInteger(input.seq) || input.seq < 0 || input.seq > AUDIO_MAX_SEQ) {
        throw new Error(`seq must be an integer between 0 and ${AUDIO_MAX_SEQ}`);
    }
    const out = new Uint8Array(AUDIO_HEADER_BYTES + input.payload.length);
    out[0] = AUDIO_FRAME_VERSION;
    out.set(uuidToBytes(input.requestId), 1);
    new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(1 + AUDIO_ID_BYTES, input.seq, false);
    out.set(input.payload, AUDIO_HEADER_BYTES);
    return out;
}

export function decodeAudioFrame(data: Uint8Array): AudioFrameDecoding {
    if (data.length < AUDIO_HEADER_BYTES) {
        return { ok: false, error: `audio frame is ${data.length} bytes, shorter than the ${AUDIO_HEADER_BYTES}-byte header` };
    }
    if (data[0] !== AUDIO_FRAME_VERSION) {
        return { ok: false, error: `unsupported audio frame version ${data[0]}` };
    }
    const requestId = bytesToUuid(data.subarray(1, 1 + AUDIO_ID_BYTES));
    const seq = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1 + AUDIO_ID_BYTES, false);
    return { ok: true, frame: { version: data[0], requestId, seq, payload: data.subarray(AUDIO_HEADER_BYTES) } };
}

export function peekAudioRequestId(data: Uint8Array): string | undefined {
    if (data.length < 1 + AUDIO_ID_BYTES) return undefined;
    return bytesToUuid(data.subarray(1, 1 + AUDIO_ID_BYTES));
}
