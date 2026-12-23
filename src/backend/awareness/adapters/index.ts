import type { PollResult, WatcherKind, WatcherRow } from "../types";
import type { AdapterDeps } from "./deps";
import { pollCalendar } from "./calendar";
import { pollGithub } from "./github";
import { pollGmail } from "./gmail";
import { pollMetric } from "./metric";
import { pollHttp, pollPing, pollPort, pollSelf } from "./network";

export type Adapter = (watcher: WatcherRow, deps: AdapterDeps) => Promise<PollResult>;

export const ADAPTERS: Record<WatcherKind, Adapter> = {
    http: pollHttp,
    port: pollPort,
    ping: pollPing,
    self: pollSelf,
    metric: pollMetric,
    gmail: pollGmail,
    calendar: pollCalendar,
    github: pollGithub,
};

export { defaultDeps, type AdapterDeps } from "./deps";
