import type { EchoAnnouncer } from "./echo";
import type { RungHandler } from "./escalation";
import type { AlertRouter } from "./router";
import type { TelephonyProvider } from "./telephony";

export interface RungDeps {
    router: AlertRouter;
    echo: EchoAnnouncer;
    telephony?: TelephonyProvider;
}

export function buildRungs(deps: RungDeps): RungHandler[] {
    const { router, echo, telephony } = deps;
    return [
        {
            id: "telegram",
            available: () => router.channelReady("telegram"),
            async send(alert) {
                return (await router.deliverChannel("telegram", alert)) ? { result: "sent" } : { result: "failed", error: "telegram send failed" };
            },
        },
        {
            id: "echo",
            available: () => echo.configured(),
            async send(alert) {
                const r = await echo.announce(alert);
                return r.ok ? { result: "sent" } : { result: "failed", error: r.error };
            },
        },
        {
            id: "sms",
            available: () => telephony !== undefined,
            async send(alert) {
                const r = await telephony!.sendSms(alert);
                return r.ok ? { result: "sent" } : { result: "failed", error: r.error };
            },
        },
        {
            id: "call",
            available: () => telephony !== undefined,
            async send(alert) {
                const r = await telephony!.placeCall(alert);
                return r.ok ? { result: "sent" } : { result: "failed", error: r.error };
            },
        },
    ];
}
