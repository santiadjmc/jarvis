import assert from "node:assert/strict";
import test from "node:test";
import { REPLY_MARKER, ReplyMarkerFilter, stripReplyMarker } from "../voice/replyMarker";

function run(chunks: string[]): { text: string; expectsReply: boolean } {
    const filter = new ReplyMarkerFilter();
    let text = "";
    for (const chunk of chunks) text += filter.push(chunk);
    text += filter.flush();
    return { text, expectsReply: filter.expectsReply };
}

test("a marker at the end is removed and sets the flag", () => {
    assert.deepEqual(run([`Which one? ${REPLY_MARKER}`]), { text: "Which one? ", expectsReply: true });
});

test("a marker split across any chunk boundary never leaks", () => {
    const full = `¿Cuál prefieres? ${REPLY_MARKER}`;
    for (let cut = 1; cut < full.length; cut++) {
        const out = run([full.slice(0, cut), full.slice(cut)]);
        assert.equal(out.text, "¿Cuál prefieres? ");
        assert.equal(out.expectsReply, true);
    }
    const chars = run([...full]);
    assert.equal(chars.text, "¿Cuál prefieres? ");
    assert.equal(chars.expectsReply, true);
});

test("text without the marker passes through untouched with the flag off", () => {
    assert.deepEqual(run(["It is ", "noon. ", "[[ not it ]]"]), { text: "It is noon. [[ not it ]]", expectsReply: false });
});

test("a held back partial marker is released when the reply ends", () => {
    assert.deepEqual(run(["Done [[AWAIT"]), { text: "Done [[AWAIT", expectsReply: false });
});

test("stripReplyMarker cleans a finished text", () => {
    assert.deepEqual(stripReplyMarker(`Shall I? ${REPLY_MARKER}`), { text: "Shall I?", expectsReply: true });
    assert.deepEqual(stripReplyMarker("Done."), { text: "Done.", expectsReply: false });
});
