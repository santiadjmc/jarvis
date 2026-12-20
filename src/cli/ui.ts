import type * as ClackModule from "@clack/prompts";

/** Thrown when the user cancels a prompt (Ctrl+C / Esc). */
export class CancelError extends Error {
    constructor() { super("Cancelled"); this.name = "CancelError"; }
}

export interface Choice<T extends string> { value: T; label: string; hint?: string }

/**
 * Prompt surface the commands depend on. The real implementation wraps @clack/prompts;
 * tests inject a scripted one, so interactive flows are testable without a TTY.
 */
export interface Prompter {
    intro(title: string): void;
    outro(message: string): void;
    note(message: string, title?: string): void;
    info(message: string): void;
    warn(message: string): void;
    success(message: string): void;
    text(opts: { message: string; initial?: string; placeholder?: string; validate?: (v: string) => string | undefined }): Promise<string>;
    password(opts: { message: string; validate?: (v: string) => string | undefined }): Promise<string>;
    confirm(opts: { message: string; initial?: boolean }): Promise<boolean>;
    select<T extends string>(opts: { message: string; options: Choice<T>[]; initial?: T }): Promise<T>;
    multiselect<T extends string>(opts: { message: string; options: Choice<T>[]; initial?: T[]; required?: boolean }): Promise<T[]>;
    spinner<R>(message: string, work: () => Promise<R>): Promise<R>;
}

export async function createClackPrompter(): Promise<Prompter> {
    const clack: typeof ClackModule = await import("@clack/prompts");
    const unwrap = (v: unknown): any => {
        if (clack.isCancel(v)) throw new CancelError();
        return v;
    };
    return {
        intro: t => clack.intro(t),
        outro: m => clack.outro(m),
        note: (m, t) => clack.note(m, t),
        info: m => clack.log.info(m),
        warn: m => clack.log.warn(m),
        success: m => clack.log.success(m),
        text: async o => unwrap(await clack.text({ message: o.message, initialValue: o.initial, placeholder: o.placeholder, validate: o.validate ? v => o.validate!(v ?? "") : undefined })),
        password: async o => unwrap(await clack.password({ message: o.message, mask: "•", validate: o.validate ? v => o.validate!(v ?? "") : undefined })),
        confirm: async o => unwrap(await clack.confirm({ message: o.message, initialValue: o.initial })),
        select: async o => unwrap(await clack.select<string>({ message: o.message, options: o.options as any, initialValue: o.initial })) as any,
        multiselect: async o => unwrap(await clack.multiselect<string>({ message: o.message, options: o.options as any, initialValues: o.initial, required: o.required })) as any,
        spinner: async (message, work) => {
            const s = clack.spinner();
            s.start(message);
            try { const r = await work(); s.stop(message); return r; } catch (err) { s.stop(`${message} (failed)`); throw err; }
        },
    };
}

export type ScriptedAnswer = string | boolean | string[];

/** Test double: answers prompts from a queue, in order; throws when the script runs out. */
export function createScriptedPrompter(answers: ScriptedAnswer[], log: string[] = []): Prompter & { log: string[]; remaining(): number } {
    const next = (kind: string, message: string): ScriptedAnswer => {
        if (!answers.length) throw new Error(`Scripted prompter ran out of answers at ${kind}: ${message}`);
        log.push(`${kind}: ${message}`);
        return answers.shift()!;
    };
    const validated = (kind: string, o: { message: string; validate?: (v: string) => string | undefined }) => {
        const a = String(next(kind, o.message));
        const err = o.validate?.(a);
        if (err) throw new Error(`Scripted answer for "${o.message}" rejected: ${err}`);
        return a;
    };
    return {
        log,
        remaining: () => answers.length,
        intro: () => {}, outro: () => {}, note: () => {}, info: () => {}, warn: () => {}, success: () => {},
        text: async o => { const a = next("text", o.message); const v = a === "" && o.initial !== undefined ? o.initial : String(a); const e = o.validate?.(v); if (e) throw new Error(`Scripted answer for "${o.message}" rejected: ${e}`); return v; },
        password: async o => validated("password", o),
        confirm: async o => Boolean(next("confirm", o.message)),
        select: async o => String(next("select", o.message)) as any,
        multiselect: async o => next("multiselect", o.message) as any,
        spinner: async (_m, work) => work(),
    };
}
