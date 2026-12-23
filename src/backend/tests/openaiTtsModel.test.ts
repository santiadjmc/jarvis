import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import { OpenAiCompatibleTts, OPENAI_SPEECH_SHUTDOWN_DATE } from "../voice/engines/openaiCompatibleTts";
import { VoiceRegistry } from "../voice/registry";
import { ENV_SPECS } from "../../cli/envCatalog";

const okFetch = async () => new Response("{}", { status: 200 });

test("the registry no longer defaults the OpenAI speech model to tts-1", async () => {
    const registry = new VoiceRegistry({ TTS_ENABLED: "1", TTS_ENGINE: "openai", TTS_OPENAI_BASE_URL: "https://api.openai.com/v1", TTS_OPENAI_API_KEY: "sk-test" } as NodeJS.ProcessEnv);
    const openai = registry.listTts().find(e => e.id === "openai")!;
    const status = await openai.status();
    assert.equal(status.available, false);
    assert.match(status.reason, /TTS_OPENAI_MODEL/);
    assert.match(status.reason, /2027-01-06/);
    assert.equal(status.warning, status.reason);
});

test("a configured model is sent as given and a hosted retiring model warns before the shutdown date", async () => {
    mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 23) });
    try {
        const hosted = new OpenAiCompatibleTts({ baseUrl: "https://api.openai.com/v1", apiKey: "sk", model: "tts-1", voice: "alloy" });
        const status = await hosted.status();
        assert.equal(status.available, true);
        assert.match(status.warning ?? "", /shuts tts-1 down on 2027-01-06/);
        const current = await new OpenAiCompatibleTts({ baseUrl: "https://api.openai.com/v1", apiKey: "sk", model: "some-future-model", voice: "alloy" }).status();
        assert.equal(current.available, true);
        assert.equal(current.warning, undefined);
    } finally {
        mock.timers.reset();
    }
});

test("after the shutdown date a hosted retiring model makes the engine unavailable", async () => {
    mock.timers.enable({ apis: ["Date"], now: OPENAI_SPEECH_SHUTDOWN_DATE + 1000 });
    try {
        for (const model of ["tts-1", "tts-1-hd", "gpt-4o-mini-tts"]) {
            const status = await new OpenAiCompatibleTts({ baseUrl: "https://api.openai.com/v1", apiKey: "sk", model, voice: "alloy" }).status();
            assert.equal(status.available, false, model);
            assert.match(status.reason, /shut .* down on 2027-01-06/);
        }
    } finally {
        mock.timers.reset();
    }
});

test("self-hosted speech servers may keep serving a model called tts-1 without a warning", async () => {
    const local = new OpenAiCompatibleTts({ baseUrl: "http://127.0.0.1:8880/v1", model: "tts-1", voice: "af_heart", fetchImpl: okFetch });
    const status = await local.status();
    assert.equal(status.available, true);
    assert.equal(status.warning, undefined);
});

test("the env catalog and .env.example carry no tts-1 default", () => {
    const spec = ENV_SPECS.find(e => e.key === "TTS_OPENAI_MODEL")!;
    assert.equal(spec.default, undefined);
    const example = readFileSync(join(__dirname, "..", "..", "..", ".env.example"), "utf8");
    assert.match(example, /^TTS_OPENAI_MODEL=$/m);
    assert.doesNotMatch(example, /TTS_OPENAI_MODEL=tts-1/);
});
