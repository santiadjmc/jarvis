export const REPLY_MARKER = "[[AWAIT_REPLY]]";

export class ReplyMarkerFilter {
    private pending = "";
    private seen = false;

    get expectsReply(): boolean {
        return this.seen;
    }

    push(chunk: string): string {
        let text = this.pending + chunk;
        this.pending = "";
        let out = "";
        for (;;) {
            const at = text.indexOf(REPLY_MARKER);
            if (at < 0) break;
            this.seen = true;
            out += text.slice(0, at);
            text = text.slice(at + REPLY_MARKER.length);
        }
        const keep = partialSuffix(text);
        this.pending = text.slice(text.length - keep);
        return out + text.slice(0, text.length - keep);
    }

    flush(): string {
        const rest = this.pending;
        this.pending = "";
        return rest;
    }
}

function partialSuffix(text: string): number {
    const max = Math.min(text.length, REPLY_MARKER.length - 1);
    for (let n = max; n > 0; n--) {
        if (REPLY_MARKER.startsWith(text.slice(text.length - n))) return n;
    }
    return 0;
}

export function stripReplyMarker(text: string): { text: string; expectsReply: boolean } {
    const filter = new ReplyMarkerFilter();
    const body = filter.push(text) + filter.flush();
    return { text: body.replace(/[ \t]+$/u, ""), expectsReply: filter.expectsReply };
}
