import { MODEL_CATALOG, findModel, modelDir } from "../../backend/voice/models";
import { downloadModel, isInstalled } from "../../backend/voice/modelDownload";
import { VoiceRegistry } from "../../backend/voice/registry";
import { emit, type Ctx } from "../context";
import { UsageError } from "../args";
import { bytes, table } from "../format";
import { sub } from "../common";

export async function voiceCommand(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? "status";
    if (cmd === "status") return status(ctx);
    if (cmd === "models") return models(ctx);
    throw new UsageError(`unknown voice command "${cmd}". Use: status, models list, models download <name>`);
}

async function status(ctx: Ctx): Promise<number> {
    const registry = new VoiceRegistry(ctx.env);
    const caps = await registry.capabilities({ stt: true, tts: true });
    emit(ctx, caps, () => {
        const rows = (label: string, section: { engines: Array<{ id: string; kind: string; streaming: boolean; available: boolean; reason: string }> } | undefined) => (section?.engines ?? []).map(e => [label, e.id, e.kind, e.streaming ? "yes" : "no", e.available ? "ready" : "unavailable", e.reason]);
        const header = `Speech-to-text: ${caps.stt?.enabled ? "on" : "off"} (default: ${caps.stt?.default ?? "none"})   Text-to-speech: ${caps.tts?.enabled ? "on" : "off"} (default: ${caps.tts?.default ?? "none"})`;
        return [header, "", table(["TYPE", "ENGINE", "KIND", "STREAMING", "STATE", "DETAIL"], [...rows("stt", caps.stt), ...rows("tts", caps.tts)])].join("\n");
    });
    return 0;
}

async function models(ctx: Ctx): Promise<number> {
    const action = ctx.args.positionals[2] ?? "list";
    if (action === "list") {
        const rows = await Promise.all(MODEL_CATALOG.map(async m => ({
            name: m.name, kind: m.kind, languages: m.languages, sizeMb: m.sizeMb, streaming: m.streaming, license: m.license, recommended: m.recommended, installed: await isInstalled(m, ctx.env), description: m.description,
        })));
        emit(ctx, { models: rows }, () => table(
            ["NAME", "TYPE", "LANGUAGES", "SIZE", "STREAMING", "LICENSE", "INSTALLED", "DESCRIPTION"],
            rows.map(r => [r.recommended ? `${r.name} *` : r.name, r.kind, r.languages.includes("*") ? "multilingual" : r.languages.join(","), `${r.sizeMb} MB`, r.streaming ? "yes" : "no", r.license, r.installed ? "yes" : "no", r.description]),
        ) + "\n\n* recommended");
        return 0;
    }
    if (action === "download") {
        const name = ctx.args.positionals[3];
        if (!name) throw new UsageError(`usage: jarvis voice models download <name>   (names: ${MODEL_CATALOG.map(m => m.name).join(", ")})`);
        const spec = findModel(name);
        if (!spec) throw new UsageError(`unknown model "${name}". Available: ${MODEL_CATALOG.map(m => m.name).join(", ")}`);
        let lastPercent = -1;
        const result = await downloadModel(spec, {
            env: ctx.env,
            onProgress: ctx.json ? undefined : (received, total) => {
                const percent = total ? Math.floor((received / total) * 100) : -1;
                if (percent !== lastPercent && (percent % 10 === 0 || percent === -1)) {
                    lastPercent = percent;
                    ctx.stderr(`  ${bytes(received)}${total ? ` of ${bytes(total)}` : ""}\n`);
                }
            },
        });
        const setting = spec.kind === "stt" ? "STT_SHERPA_MODEL" : "TTS_SHERPA_MODEL";
        const enable = spec.kind === "stt" ? "STT_ENABLED=true and STT_ENGINE=sherpa" : "TTS_ENABLED=true and TTS_ENGINE=sherpa";
        emit(ctx, { name: spec.name, path: result.path, alreadyInstalled: result.alreadyInstalled }, () =>
            `${result.alreadyInstalled ? "Already installed" : "Installed"}: ${modelDir(spec.kind, spec.name, ctx.env)}\nTo use it: jarvis config set ${setting} ${spec.name}, then set ${enable}.`);
        return 0;
    }
    throw new UsageError(`unknown models command "${action}". Use: list, download <name>`);
}
