import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { modelCandidates, type ModelRoles } from "../agent/Subagent/modelResolution";
import type { ResolvedAgent } from "../agent/Subagent/agentSchema";

const known = new Set(["claude-cli/sonnet", "claude-cli/haiku"]);

function roles(): ModelRoles {
    return {
        getActive: () => "claude-cli/haiku",
        getDeep: () => "claude-cli/sonnet",
        getSubagent: () => "claude-cli/sonnet",
        resolveAlias: (name) => name,
        validate: (input) => known.has(input) ? { id: input } : { error: `unknown provider "${input.split("/")[0]}"` },
    };
}

const agent = (extra: Partial<ResolvedAgent>): ResolvedAgent => ({
    id: "developer", name: "Developer", description: "d", canSpawn: false, source: "bundled", ...extra,
});

test("a preset without a model inherits the subagent role", () => {
    assert.deepEqual(modelCandidates(agent({}), roles()), ["claude-cli/sonnet"]);
});

test("a preset model the providers cannot resolve falls back to the subagent role", () => {
    assert.deepEqual(modelCandidates(agent({ model: "moonshotai/kimi-k3" }), roles()), ["claude-cli/sonnet"]);
});

test("a configured preset model is kept and an unresolvable fallback is dropped", () => {
    assert.deepEqual(modelCandidates(agent({ model: "claude-cli/haiku", fallbackModel: "nvidia/x" }), roles()), ["claude-cli/haiku"]);
    assert.deepEqual(modelCandidates(agent({ model: "claude-cli/haiku", fallbackModel: "claude-cli/sonnet" }), roles()), ["claude-cli/haiku", "claude-cli/sonnet"]);
});

test("an unresolvable model falls back to the agent's role when one is set", () => {
    assert.deepEqual(modelCandidates(agent({ model: "moonshotai/kimi-k3", role: "fast" }), roles()), ["claude-cli/haiku"]);
});
