export class AsyncQueue<T> implements AsyncIterable<T> {
    private items: T[] = [];
    private waiter: (() => void) | null = null;
    private done = false;
    private failure: Error | null = null;

    push(item: T): void {
        if (this.done) return;
        this.items.push(item);
        this.wake();
    }

    close(): void {
        this.done = true;
        this.wake();
    }

    fail(error: Error): void {
        this.failure = error;
        this.done = true;
        this.wake();
    }

    private wake(): void {
        const w = this.waiter;
        this.waiter = null;
        w?.();
    }

    async *[Symbol.asyncIterator](): AsyncIterator<T> {
        while (true) {
            if (this.items.length) {
                yield this.items.shift()!;
                continue;
            }
            if (this.failure) throw this.failure;
            if (this.done) return;
            await new Promise<void>((resolve) => { this.waiter = resolve; });
        }
    }
}
