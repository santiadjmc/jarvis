// Import first in test files that touch conversations/memory/tasks without their own
// data dir, so the SQLite database never lands in the developer's real data directory.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.JARVIS_DATA_DIR) process.env.JARVIS_DATA_DIR = mkdtempSync(join(tmpdir(), "jarvis-test-data-"));
process.env.AI_MODEL ||= "test-fast";
process.env.OLLAMA_EMBEDDING_MODEL ||= "test-embed";
