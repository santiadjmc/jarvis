export interface EnergyVadOptions {
    frameMs?: number;
    minSpeechMs?: number;
    endSilenceMs?: number;
    preRollMs?: number;
    maxSegmentMs?: number;
    minThreshold?: number;
    noiseMultiplier?: number;
}

export type SegmentSink = (samples: Float32Array) => void;

export class EnergyVad {
    private readonly frameSize: number;
    private readonly minSpeechFrames: number;
    private readonly endSilenceFrames: number;
    private readonly preRollFrames: number;
    private readonly maxFrames: number;
    private readonly minThreshold: number;
    private readonly noiseMultiplier: number;
    private carry = new Float32Array(0);
    private noiseFloor = 0.004;
    private preRoll: Float32Array[] = [];
    private segment: Float32Array[] = [];
    private speechFrames = 0;
    private silentFrames = 0;
    private speaking = false;

    constructor(sampleRate: number, options: EnergyVadOptions = {}) {
        const frameMs = options.frameMs ?? 20;
        this.frameSize = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
        this.minSpeechFrames = Math.max(1, Math.round((options.minSpeechMs ?? 250) / frameMs));
        this.endSilenceFrames = Math.max(1, Math.round((options.endSilenceMs ?? 700) / frameMs));
        this.preRollFrames = Math.max(0, Math.round((options.preRollMs ?? 200) / frameMs));
        this.maxFrames = Math.max(1, Math.round((options.maxSegmentMs ?? 25000) / frameMs));
        this.minThreshold = options.minThreshold ?? 0.012;
        this.noiseMultiplier = options.noiseMultiplier ?? 3;
    }

    accept(samples: Float32Array, sink: SegmentSink): void {
        let data = samples;
        if (this.carry.length) {
            data = new Float32Array(this.carry.length + samples.length);
            data.set(this.carry, 0);
            data.set(samples, this.carry.length);
        }
        let offset = 0;
        while (offset + this.frameSize <= data.length) {
            this.frame(data.subarray(offset, offset + this.frameSize), sink);
            offset += this.frameSize;
        }
        this.carry = data.slice(offset);
    }

    flush(sink: SegmentSink): void {
        if (this.speaking && this.speechFrames >= this.minSpeechFrames) this.emit(sink);
        this.reset();
    }

    private frame(frame: Float32Array, sink: SegmentSink): void {
        let sum = 0;
        for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
        const rms = Math.sqrt(sum / frame.length);
        const threshold = Math.max(this.minThreshold, this.noiseFloor * this.noiseMultiplier);
        const voiced = rms > threshold;
        const copy = frame.slice();

        if (!this.speaking) {
            if (!voiced) {
                this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05;
                this.preRoll.push(copy);
                if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
                return;
            }
            this.speaking = true;
            this.segment = [...this.preRoll, copy];
            this.preRoll = [];
            this.speechFrames = 1;
            this.silentFrames = 0;
            return;
        }

        this.segment.push(copy);
        if (voiced) {
            this.speechFrames++;
            this.silentFrames = 0;
        } else {
            this.silentFrames++;
        }
        if (this.silentFrames >= this.endSilenceFrames || this.segment.length >= this.maxFrames) {
            if (this.speechFrames >= this.minSpeechFrames) this.emit(sink);
            this.reset();
        }
    }

    private emit(sink: SegmentSink): void {
        const trailing = Math.max(0, this.silentFrames - Math.ceil(this.endSilenceFrames / 2));
        const frames = trailing > 0 ? this.segment.slice(0, this.segment.length - trailing) : this.segment;
        const out = new Float32Array(frames.length * this.frameSize);
        frames.forEach((f, i) => out.set(f, i * this.frameSize));
        sink(out);
    }

    private reset(): void {
        this.segment = [];
        this.preRoll = [];
        this.speaking = false;
        this.speechFrames = 0;
        this.silentFrames = 0;
    }
}
