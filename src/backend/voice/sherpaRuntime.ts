export interface SherpaModule {
    OnlineRecognizer: new (config: unknown) => any;
    OfflineTts: new (config: unknown) => any;
}

export const SHERPA_MISSING_REASON = "sherpa-onnx-node is not installed (it is an optional dependency; run npm install without --omit=optional).";

type Loader = () => SherpaModule | null;

let cached: SherpaModule | null = null;

const defaultLoader: Loader = () => {
    try {
        return require("sherpa-onnx-node") as SherpaModule;
    } catch {
        return null;
    }
};

let loader: Loader = defaultLoader;

export function loadSherpa(): SherpaModule | null {
    if (cached) return cached;
    cached = loader();
    return cached;
}

export function setSherpaLoader(next: Loader | null): void {
    loader = next ?? defaultLoader;
    cached = null;
}
