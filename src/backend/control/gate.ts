import type { AutonomyLevel } from "../agent/autonomy";
import type { ToolSpec } from "../tools/types";
import { findCovering, isKilled, type ControlSession } from "./sessions";
import { riskOf, riskRank, type RiskTier } from "./risk";

export interface GateInput {
    spec: Pick<ToolSpec, "name" | "capability" | "requiresApproval" | "alwaysAsk" | "risk">;
    params: Record<string, unknown>;
    deviceId: string | undefined;
    autonomy: AutonomyLevel;
    tainted: boolean;
}

export type GateDecision =
    | { allow: false; error: string; risk: RiskTier; sessionId?: undefined }
    | { allow: true; needsApproval: boolean; risk: RiskTier; sessionId?: string; reason: string };

export function evaluateDeviceCall(input: GateInput): GateDecision {
    const risk = riskOf(input.spec, input.params);
    if (input.deviceId && isKilled(input.deviceId)) {
        return { allow: false, risk, error: "Device control is switched off for this device. The owner has to switch it back on first." };
    }
    const session: ControlSession | undefined = input.deviceId ? findCovering(input.deviceId, input.spec.capability, risk) : undefined;
    const rank = riskRank(risk);
    const baseline = input.autonomy === "ask" ? (input.spec.requiresApproval ?? true) : false;
    let needsApproval = baseline;
    let reason = "default";
    if (rank === 0 && input.spec.name.startsWith("pc_")) needsApproval = false;
    if (session && rank >= 1 && rank <= 2) {
        needsApproval = false;
        reason = "control_session";
    }
    if (input.tainted && rank >= 2) {
        if (rank === 3 || !session) {
            needsApproval = true;
            reason = "untrusted_context";
        }
    }
    return { allow: true, needsApproval, risk, sessionId: session?.id, reason };
}
