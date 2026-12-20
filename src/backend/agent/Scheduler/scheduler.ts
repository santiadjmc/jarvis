import Log from "../../Log";
import type { ScheduledTask } from "./taskStore";

export interface SchedulerDeps {
    listDue(now: number): ScheduledTask[];
    run(task: ScheduledTask): Promise<unknown>;
    now?: () => number;
    concurrency?: () => number;
}

export class ProactiveScheduler {
    private inFlight = new Set<string>();
    private timer: NodeJS.Timeout | null = null;

    constructor(private deps: SchedulerDeps) {}

    running(): string[] {
        return Array.from(this.inFlight);
    }

    async tick(): Promise<void> {
        const limit = this.deps.concurrency?.() ?? 2;
        const slots = limit - this.inFlight.size;
        if (slots <= 0) return;
        let due: ScheduledTask[];
        try {
            due = this.deps.listDue((this.deps.now ?? Date.now)());
        } catch (err: any) {
            Log.error("Proactive scheduler could not list due tasks", err);
            return;
        }
        const batch = due.filter(t => !this.inFlight.has(t.id)).slice(0, slots);
        await Promise.all(batch.map(t => this.runOne(t)));
    }

    private async runOne(task: ScheduledTask): Promise<void> {
        this.inFlight.add(task.id);
        try {
            Log.info("Running proactive task", { taskId: task.id, attempt: task.attempts + 1 });
            await this.deps.run(task);
        } catch (err: any) {
            Log.error("Proactive task run threw", err);
        } finally {
            this.inFlight.delete(task.id);
        }
    }

    start(intervalMs: number): void {
        if (this.timer) return;
        this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }
}
