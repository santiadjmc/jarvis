import assert from "node:assert/strict";
import test from "node:test";
import { TelegramApi, TelegramApiError } from "../telegram/api";
import { splitForTelegram, toPcm16k, wavToOggOpus } from "../telegram/audio";

interface Call {
    url: string;
    init?: RequestInit;
}

function mockFetch(replies: Array<(call: Call) => Response>) {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
        const call = { url, init };
        calls.push(call);
        const next = replies.shift();
        if (!next) throw new Error("unexpected request");
        return next(call);
    };
    return { calls, fetchImpl };
}

const ok = (result: unknown) => () => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

test("requests go to the bot endpoint as JSON", async () => {
    const { calls, fetchImpl } = mockFetch([ok({ message_id: 9, chat: { id: 1, type: "private" } })]);
    const api = new TelegramApi("12:tok", fetchImpl, "https://tg.test");
    const sent = await api.sendMessage("5", "hi", { inline_keyboard: [[{ text: "Go", callback_data: "x" }]] });
    assert.equal(sent.message_id, 9);
    assert.equal(calls[0].url, "https://tg.test/bot12:tok/sendMessage");
    assert.deepEqual(JSON.parse(String(calls[0].init!.body)), {
        chat_id: "5",
        text: "hi",
        reply_markup: { inline_keyboard: [[{ text: "Go", callback_data: "x" }]] },
    });
});

test("long polling asks only for messages and callbacks", async () => {
    const { calls, fetchImpl } = mockFetch([ok([{ update_id: 3 }])]);
    const api = new TelegramApi("t", fetchImpl, "https://tg.test");
    const updates = await api.getUpdates(3, 30);
    assert.equal(updates[0].update_id, 3);
    assert.deepEqual(JSON.parse(String(calls[0].init!.body)), { offset: 3, timeout: 30, allowed_updates: ["message", "callback_query"] });
});

test("API errors carry the code and retry hint", async () => {
    const { fetchImpl } = mockFetch([() => new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } }), { status: 429 })]);
    const api = new TelegramApi("t", fetchImpl, "https://tg.test");
    await assert.rejects(api.sendMessage("1", "x"), (err: unknown) => err instanceof TelegramApiError && err.code === 429 && err.retryAfter === 7 && /Too Many/.test(err.message));
});

test("an unreadable response becomes an error", async () => {
    const { fetchImpl } = mockFetch([() => new Response("<html>", { status: 502 })]);
    const api = new TelegramApi("t", fetchImpl, "https://tg.test");
    await assert.rejects(api.getMe(), /unreadable/);
});

test("files are resolved through getFile and downloaded", async () => {
    const { calls, fetchImpl } = mockFetch([ok({ file_path: "voice/file_1.oga" }), () => new Response(Buffer.from("audio-bytes"), { status: 200 })]);
    const api = new TelegramApi("12:tok", fetchImpl, "https://tg.test");
    const data = await api.downloadFile("abc");
    assert.equal(data.toString(), "audio-bytes");
    assert.equal(calls[1].url, "https://tg.test/file/bot12:tok/voice/file_1.oga");
});

test("voice notes are uploaded as multipart", async () => {
    const { calls, fetchImpl } = mockFetch([ok(true)]);
    const api = new TelegramApi("t", fetchImpl, "https://tg.test");
    await api.sendVoice("5", Buffer.from("ogg"));
    const body = calls[0].init!.body as FormData;
    assert.ok(body instanceof FormData);
    assert.equal(body.get("chat_id"), "5");
    assert.ok(body.get("voice") instanceof Blob);
});

test("ffmpeg conversions use the right arguments", async () => {
    const seen: string[][] = [];
    const run = async (args: string[]) => {
        seen.push(args);
        return Buffer.from("out");
    };
    assert.equal((await toPcm16k(Buffer.from("in"), run)).toString(), "out");
    await wavToOggOpus(Buffer.from("in"), run);
    assert.ok(seen[0].includes("s16le") && seen[0].includes("16000"));
    assert.ok(seen[1].includes("libopus") && seen[1].includes("ogg"));
});

test("messages are split on paragraph, line or word boundaries", () => {
    assert.deepEqual(splitForTelegram("   "), []);
    assert.deepEqual(splitForTelegram("short"), ["short"]);
    const parts = splitForTelegram(`${"a ".repeat(30)}\n\n${"b ".repeat(30)}`, 80);
    assert.equal(parts.length, 2);
    assert.ok(parts[0].startsWith("a") && parts[1].startsWith("b"));
    const hard = splitForTelegram("x".repeat(250), 100);
    assert.deepEqual(hard.map(p => p.length), [100, 100, 50]);
});
