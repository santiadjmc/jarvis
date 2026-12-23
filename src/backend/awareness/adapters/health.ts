export interface HealthCursor {
    state: "unknown" | "up" | "down";
    fails: number;
    oks: number;
    seq: number;
    downSince: number | null;
}

export type Transition = "down" | "recovered" | null;

export function freshHealth(): HealthCursor {
    return { state: "unknown", fails: 0, oks: 0, seq: 0, downSince: null };
}

export function stepHealth(previous: HealthCursor | null | undefined, ok: boolean, opts: { strikes: number; recoverStrikes: number }, now: number): { cursor: HealthCursor; transition: Transition } {
    const c: HealthCursor = { ...freshHealth(), ...(previous ?? {}) };
    if (ok) {
        c.fails = 0;
        c.oks += 1;
        if (c.state === "down" && c.oks >= opts.recoverStrikes) {
            c.state = "up";
            c.seq += 1;
            return { cursor: c, transition: "recovered" };
        }
        if (c.state === "unknown") c.state = "up";
        return { cursor: c, transition: null };
    }
    c.oks = 0;
    c.fails += 1;
    if (c.state !== "down" && c.fails >= opts.strikes) {
        c.state = "down";
        c.seq += 1;
        c.downSince = now;
        return { cursor: c, transition: "down" };
    }
    return { cursor: c, transition: null };
}
