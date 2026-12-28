import type { EchoAnnouncer } from "./echo";
import type { RungHandler } from "./escalation";
import type { FcmSender } from "./fcm";
import type { AlertRouter } from "./router";
import type { AwarenessStore } from "./store";
import type { TelephonyProvider } from "./telephony";

export interface RungDeps {
    store: AwarenessStore;
    router: AlertRouter;
    fcm: FcmSender;
    echo: EchoAnnouncer;
    telephony?: TelephonyProvider;
}

export function buildRungs(deps: RungDeps): RungHandler[] {
    const { store, router, fcm, echo, telephony } = deps;
    return [
        {
            id: "fcm",
            available: () => fcm.configured() && store.listPushTokens().length > 0,
            async send(alert) {
                const tokens = store.listPushTokens();
                const outcomes = await Promise.all(tokens.map(async t => {
                    const r = await fcm.send(alert, t.token);
                    if (r.result === "invalid_token") store.deletePushToken(t.token);
                    return r;
                }));
                const sent = outcomes.filter(o => o.result === "sent").length;
                if (sent > 0) return { result: "sent" };
                return { result: "failed", error: outcomes.map(o => o.error).filter(Boolean).join(", ") || "no token accepted" };
            },
        },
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
