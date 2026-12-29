import assert from "node:assert/strict";
import test from "node:test";
import { chatLanguage, composeSystemPrompt, corePersona, defaultSystemPrompt, honorific, languageHint, replyLanguage, spokenModeAddendum, userName, userTitleEs } from "../ai/persona";

test("the reply language follows the owner's message and defaults to English", () => {
    assert.equal(replyLanguage("¿Qué tiempo hace hoy en Madrid?"), "es");
    assert.equal(replyLanguage("Hola, ¿puedo pedirte un favor?"), "es");
    assert.equal(replyLanguage("What is the weather like today?"), "en");
    assert.equal(replyLanguage(""), "en");
    assert.equal(replyLanguage(undefined), "en");
});

test("the honorific is sir in English and señor in Spanish, and either can be turned off", () => {
    assert.equal(honorific("en", {}), "sir");
    assert.equal(honorific("es", {}), "señor");
    assert.equal(honorific(undefined, {}), "sir");
    assert.equal(honorific("en", { JARVIS_USER_TITLE: "ma'am", JARVIS_USER_TITLE_ES: "señora" }), "ma'am");
    assert.equal(honorific("es", { JARVIS_USER_TITLE: "ma'am", JARVIS_USER_TITLE_ES: "señora" }), "señora");
    assert.equal(honorific("es", { JARVIS_USER_TITLE: "" }), "");
    assert.equal(userTitleEs({ JARVIS_USER_TITLE_ES: "" }), "");
});

test("the core persona carries the character, both honorifics and moderate dry wit", () => {
    const persona = corePersona({});
    assert.match(persona, /^You are Jarvis/);
    assert.match(persona, /"sir" when you reply in English/);
    assert.match(persona, /"señor" when you reply in Spanish/);
    assert.match(persona, /dry British wit/);
    assert.match(persona, /at most one light quip/);
    assert.doesNotMatch(persona, /Santiago/);
});

test("the owner's name is optional and used sparingly", () => {
    assert.equal(userName({}), "");
    assert.doesNotMatch(corePersona({}), /owner's name/);
    const named = corePersona({ JARVIS_USER_NAME: "Santiago" });
    assert.match(named, /The owner's name is Santiago/);
    assert.match(named, /never in every sentence/);
});

test("with the honorific disabled the persona says so instead of naming one", () => {
    const plain = corePersona({ JARVIS_USER_TITLE: "" });
    assert.match(plain, /Do not use an honorific/);
    assert.doesNotMatch(plain, /"sir"/);
});

test("the default prompt keeps the tool and scheduling rules and the text prompt has no spoken rules", () => {
    const prompt = defaultSystemPrompt({});
    assert.match(prompt, /schedule_task/);
    assert.match(prompt, /Never ask the user for permission or confirmation to use a tool/);
    assert.doesNotMatch(prompt, /not read it/);
    assert.equal(composeSystemPrompt(undefined, {}), prompt);
});

test("the spoken addendum asks for short plain sentences, spoken numbers and no URLs", () => {
    const spoken = spokenModeAddendum("en", {});
    assert.match(spoken, /hear your reply aloud, not read it/);
    assert.match(spoken, /one to three short sentences/);
    assert.match(spoken, /at most twelve words/);
    assert.match(spoken, /No markdown, bullet points, headings, tables, emoji or code blocks/);
    assert.match(spoken, /never read a URL aloud/);
    assert.match(spoken, /quarter past three/);
    assert.match(spoken, /one-sentence spoken summary/);
    assert.match(spoken, /Confirm what you did briefly/);
    assert.doesNotMatch(spoken, /irreversible/);
});

test("the spoken addendum teaches the hidden reply marker and the text prompt does not", () => {
    assert.match(spokenModeAddendum("en", {}), /\[\[AWAIT_REPLY\]\]/);
    assert.match(spokenModeAddendum("es", {}), /\[\[AWAIT_REPLY\]\]/);
    assert.doesNotMatch(defaultSystemPrompt({}), /AWAIT_REPLY/);
});

test("the spoken addendum's example acknowledgement uses the honorific of the reply language", () => {
    assert.match(spokenModeAddendum("en", {}), /"Checking your calendar, sir\."/);
    assert.match(spokenModeAddendum("es", {}), /"Revisando tu agenda, señor\."/);
    assert.match(spokenModeAddendum("es", { JARVIS_USER_TITLE: "" }), /"Revisando tu agenda\."/);
    assert.doesNotMatch(spokenModeAddendum("es", {}), /\bsir\b/);
});

test("the irreversible-action rule is only added when spoken confirmation is on", () => {
    assert.match(spokenModeAddendum("en", {}, { confirmIrreversible: true }), /ask one short yes-or-no question out loud/);
    assert.doesNotMatch(spokenModeAddendum("en", {}, { confirmIrreversible: false }), /yes-or-no/);
});

test("a chat language is only honoured when it is English or Spanish", () => {
    assert.equal(chatLanguage("es"), "es");
    assert.equal(chatLanguage("es-MX"), "es");
    assert.equal(chatLanguage("EN_us"), "en");
    assert.equal(chatLanguage("fr"), undefined);
    assert.equal(chatLanguage("auto"), undefined);
    assert.equal(chatLanguage(undefined), undefined);
});

test("the per-turn language hint names the language and the honorific for that language", () => {
    const spanish = languageHint("es", {});
    assert.match(spanish, /^Reply in Spanish \(neutral Latin American\)\. /);
    assert.match(spanish, /Address the owner as "señor"\./);
    assert.doesNotMatch(spanish, /"sir"/);
    const english = languageHint("en", {});
    assert.match(english, /^Reply in English\. /);
    assert.match(english, /Address the owner as "sir"\./);
    assert.match(spanish, /even if the request mixes languages/);
});

test("the per-turn language hint follows the configured honorifics and can drop them", () => {
    assert.match(languageHint("es", { JARVIS_USER_TITLE_ES: "señora" }), /"señora"/);
    assert.match(languageHint("en", { JARVIS_USER_TITLE: "ma'am" }), /"ma'am"/);
    assert.match(languageHint("es", { JARVIS_USER_TITLE: "" }), /Do not use an honorific\./);
});
