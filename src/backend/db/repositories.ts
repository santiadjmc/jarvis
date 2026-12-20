import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./connection";
import { ConversationRepository } from "./conversationRepository";
import { MemoryRepository } from "./memoryRepository";
import { CalendarRepository, KvRepository, ProactiveMessageRepository, SubagentRunRepository, TaskRepository } from "./simpleRepositories";

export interface Repositories {
    db: DatabaseSync;
    memories: MemoryRepository;
    conversations: ConversationRepository;
    tasks: TaskRepository;
    proactive: ProactiveMessageRepository;
    calendar: CalendarRepository;
    subagentRuns: SubagentRunRepository;
    kv: KvRepository;
}

export function createRepositories(db: DatabaseSync): Repositories {
    return {
        db,
        memories: new MemoryRepository(db),
        conversations: new ConversationRepository(db),
        tasks: new TaskRepository(db),
        proactive: new ProactiveMessageRepository(db),
        calendar: new CalendarRepository(db),
        subagentRuns: new SubagentRunRepository(db),
        kv: new KvRepository(db),
    };
}

let cache: { db: DatabaseSync; repos: Repositories } | null = null;

/** Repositories bound to the process-wide database (rebuilt if the database handle changes). */
export function repos(): Repositories {
    const db = getDb();
    if (!cache || cache.db !== db) cache = { db, repos: createRepositories(db) };
    return cache.repos;
}
