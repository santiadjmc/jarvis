import type { Language } from "./settings";
import type { FactValue, NewEvent } from "./types";

const CONTROL = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

export function clean(text: unknown, max = 200): string {
    const raw = typeof text === "string" ? text : text === undefined || text === null ? "" : String(text);
    const flat = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…` : flat;
}

export function senderName(from: string): string {
    const raw = clean(from, 200);
    const named = /^"?([^"<]+?)"?\s*<[^>]+>$/.exec(raw);
    if (named && named[1].trim()) return named[1].trim();
    const addr = /<([^>]+)>/.exec(raw)?.[1] ?? raw;
    return addr.split("@")[0] || addr;
}

export function senderAddress(from: string): string {
    const raw = clean(from, 254);
    return (/<([^>]+)>/.exec(raw)?.[1] ?? raw).trim().toLowerCase();
}

export interface RenderContext {
    language: Language;
    honorific: string;
    watcherName: string;
    speakContent: boolean;
}

export interface Rendered {
    title: string;
    body: string;
    spoken: string | null;
}

function cap(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function num(facts: Record<string, FactValue>, key: string): number {
    const v = facts[key];
    return typeof v === "number" ? v : Number(v) || 0;
}

function str(facts: Record<string, FactValue>, key: string, max = 120): string {
    return clean(facts[key], max);
}

export function duration(ms: number, language: Language): string {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    if (minutes < 60) return language === "es" ? `${minutes} ${minutes === 1 ? "minuto" : "minutos"}` : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return language === "es" ? `${hours} ${hours === 1 ? "hora" : "horas"}` : `${hours} ${hours === 1 ? "hour" : "hours"}`;
    const days = Math.round(hours / 24);
    return language === "es" ? `${days} días` : `${days} days`;
}

function clock(ms: number, language: Language): string {
    return new Date(ms).toLocaleTimeString(language === "es" ? "es-ES" : "en-GB", { hour: "2-digit", minute: "2-digit" });
}

const METRIC_LABEL: Record<Language, Record<string, string>> = {
    en: { disk: "disk", memory: "memory", load: "CPU load" },
    es: { disk: "el disco", memory: "la memoria", load: "la carga de CPU" },
};

export function render(event: Pick<NewEvent, "kind" | "facts" | "subject">, ctx: RenderContext): Rendered {
    const es = ctx.language === "es";
    const h = cap(ctx.honorific);
    const f = event.facts;
    const name = clean(f.name ?? ctx.watcherName, 80) || ctx.watcherName;
    switch (event.kind) {
        case "service.down": {
            const where = f.port ? (es ? ` en el puerto ${num(f, "port")}` : ` on port ${num(f, "port")}`) : "";
            const since = f.downForMs ? duration(num(f, "downForMs"), ctx.language) : null;
            return es
                ? {
                    title: `${name} no responde`,
                    body: `${name} no ha respondido ${num(f, "failures")} comprobaciones seguidas${f.detail ? ` (${str(f, "detail", 100)})` : ""}.`,
                    spoken: `${h}, ${name} ha dejado de responder${where}.${since ? ` Lleva caído ${since}.` : ""}`,
                }
                : {
                    title: `${name} is down`,
                    body: `${name} failed ${num(f, "failures")} checks in a row${f.detail ? ` (${str(f, "detail", 100)})` : ""}.`,
                    spoken: `${h}, ${name} has stopped responding${where}.${since ? ` It has been down for ${since}.` : ""}`,
                };
        }
        case "service.recovered": {
            const down = f.downForMs ? duration(num(f, "downForMs"), ctx.language) : null;
            return es
                ? { title: `${name} ha vuelto`, body: down ? `Estuvo caído ${down}.` : "Responde de nuevo.", spoken: `${h}, ${name} vuelve a responder.${down ? ` Estuvo caído ${down}.` : ""}` }
                : { title: `${name} is back`, body: down ? `It was down for ${down}.` : "It is responding again.", spoken: `${h}, ${name} is back online.${down ? ` It was down for ${down}.` : ""}` };
        }
        case "metric.high":
        case "metric.critical": {
            const metric = str(f, "metric", 20);
            const label = METRIC_LABEL[ctx.language][metric] ?? metric;
            const pct = Math.round(num(f, "percent"));
            const where = metric === "disk" && f.path ? ` (${str(f, "path", 80)})` : "";
            const free = f.freeGb !== undefined ? (es ? ` Quedan ${num(f, "freeGb")} GB libres.` : ` ${num(f, "freeGb")} GB free.`) : "";
            return es
                ? { title: `${cap(label)}${where} al ${pct} %`, body: `${cap(label)}${where} está al ${pct} %.${free}`, spoken: `${h}, ${label} está al ${pct} por ciento.${free}` }
                : { title: `${cap(label)}${where} at ${pct}%`, body: `${cap(label)}${where} is at ${pct}%.${free}`, spoken: `${h}, ${label} is at ${pct} percent.${free}` };
        }
        case "metric.recovered": {
            const metric = str(f, "metric", 20);
            const label = METRIC_LABEL[ctx.language][metric] ?? metric;
            const pct = Math.round(num(f, "percent"));
            return es
                ? { title: `${cap(label)} normal`, body: `${cap(label)} ha bajado al ${pct} %.`, spoken: `${h}, ${label} ha vuelto a la normalidad.` }
                : { title: `${cap(label)} back to normal`, body: `${cap(label)} dropped to ${pct}%.`, spoken: `${h}, ${label} is back to normal.` };
        }
        case "email.received": {
            const sender = str(f, "senderName", 60) || str(f, "from", 60);
            const subject = str(f, "subject", 120);
            return es
                ? {
                    title: `Correo de ${sender}`,
                    body: subject ? `${sender}: ${subject}` : sender,
                    spoken: ctx.speakContent && subject ? `${h}, correo nuevo de ${sender}: ${subject}.` : `${h}, tiene un correo nuevo de ${sender}.`,
                }
                : {
                    title: `Email from ${sender}`,
                    body: subject ? `${sender}: ${subject}` : sender,
                    spoken: ctx.speakContent && subject ? `${h}, new email from ${sender}: ${subject}.` : `${h}, you have a new email from ${sender}.`,
                };
        }
        case "email.burst": {
            const n = num(f, "count");
            return es
                ? { title: `${n} correos nuevos`, body: `Han llegado ${n} correos que coinciden con este aviso.`, spoken: `${h}, han llegado ${n} correos nuevos.` }
                : { title: `${n} new emails`, body: `${n} emails matching this watcher arrived.`, spoken: `${h}, ${n} new emails have arrived.` };
        }
        case "calendar.leave_now": {
            const title = str(f, "title", 100);
            const at = clock(num(f, "startsAt"), ctx.language);
            const mins = Math.max(0, Math.round(num(f, "minutesUntil")));
            const named = ctx.speakContent && title;
            return es
                ? {
                    title: `Salga ya${title ? `: ${title}` : ""}`,
                    body: `${title || "Su próximo evento"} empieza a las ${at} (en ${mins} min).`,
                    spoken: named ? `${h}, debería salir ya para llegar a ${title}, a las ${at}.` : `${h}, debería salir ya para su cita de las ${at}.`,
                }
                : {
                    title: `Leave now${title ? `: ${title}` : ""}`,
                    body: `${title || "Your next event"} starts at ${at} (in ${mins} min).`,
                    spoken: named ? `${h}, you should leave now to make ${title} at ${at}.` : `${h}, you should leave now to make your ${at} appointment.`,
                };
        }
        case "ci.failed": {
            const repo = str(f, "repo", 80);
            const branch = str(f, "branch", 60);
            const flow = str(f, "workflow", 60);
            return es
                ? {
                    title: `CI fallido en ${repo}`,
                    body: `${flow || "Un flujo"} falló${branch ? ` en la rama ${branch}` : ""}.`,
                    spoken: `${h}, la compilación ha fallado en ${repo}${branch ? `, rama ${branch}` : ""}.`,
                }
                : {
                    title: `CI failed on ${repo}`,
                    body: `${flow || "A workflow"} failed${branch ? ` on ${branch}` : ""}.`,
                    spoken: `${h}, the build has failed on ${repo}${branch ? `, branch ${branch}` : ""}.`,
                };
        }
        case "ci.recovered": {
            const repo = str(f, "repo", 80);
            return es
                ? { title: `CI en verde en ${repo}`, body: "El último flujo ha pasado.", spoken: `${h}, la compilación de ${repo} vuelve a pasar.` }
                : { title: `CI passing on ${repo}`, body: "The latest workflow passed.", spoken: `${h}, the build on ${repo} is passing again.` };
        }
        case "watcher.broken": {
            const detail = str(f, "detail", 160);
            return es
                ? { title: `El aviso «${name}» falla`, body: detail || "No he podido comprobarlo varias veces seguidas.", spoken: null }
                : { title: `Watcher "${name}" is failing`, body: detail || "The last several checks could not run.", spoken: null };
        }
        case "watcher.working": {
            return es
                ? { title: `El aviso «${name}» funciona de nuevo`, body: "Las comprobaciones vuelven a ejecutarse.", spoken: null }
                : { title: `Watcher "${name}" works again`, body: "Checks are running again.", spoken: null };
        }
        default: {
            const subject = clean(event.subject, 160);
            return { title: subject || name, body: subject || name, spoken: null };
        }
    }
}
