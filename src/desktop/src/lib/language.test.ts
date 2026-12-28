import { describe, expect, it } from "vitest";
import { detectLanguage, resolveLanguage, scoreLanguage, toLanguage } from "./language";

describe("typed language detection", () => {
  it("recognises English sentences", () => {
    expect(detectLanguage("What time is it?")).toBe("en");
    expect(detectLanguage("Turn off the lights in the living room.")).toBe("en");
    expect(detectLanguage("Remind me to call my mother at six")).toBe("en");
    expect(detectLanguage("yes")).toBe("en");
  });

  it("recognises Spanish sentences", () => {
    expect(detectLanguage("¿Qué hora es?")).toBe("es");
    expect(detectLanguage("Apaga las luces de la sala.")).toBe("es");
    expect(detectLanguage("Hola Jarvis, ¿cómo estás hoy?")).toBe("es");
    expect(detectLanguage("Recuérdame llamar a mi madre a las seis")).toBe("es");
    expect(detectLanguage("sí")).toBe("es");
    expect(detectLanguage("mañana")).toBe("es");
  });

  it("stays unsure about short or shared words", () => {
    expect(detectLanguage("ok")).toBeNull();
    expect(detectLanguage("Jarvis")).toBeNull();
    expect(detectLanguage("no")).toBeNull();
    expect(detectLanguage("")).toBeNull();
    expect(detectLanguage("12345 !!!")).toBeNull();
    expect(detectLanguage("https://example.com/a")).toBeNull();
  });

  it("lets the stronger side win in mixed sentences", () => {
    expect(detectLanguage("Abre el calendario y muestra my meetings de hoy")).toBe("es");
    expect(detectLanguage("Please open the file called informe final")).toBe("en");
  });

  it("keeps the previous language when the text is ambiguous", () => {
    expect(resolveLanguage("ok", "es")).toBe("es");
    expect(resolveLanguage("ok", "en")).toBe("en");
    expect(resolveLanguage("ok")).toBe("en");
    expect(resolveLanguage("What time is it?", "es")).toBe("en");
    expect(resolveLanguage("¿Qué hora es?", "en")).toBe("es");
  });

  it("scores each language independently", () => {
    expect(scoreLanguage("the time is now", "en")).toBeGreaterThan(
      scoreLanguage("the time is now", "es"),
    );
    expect(scoreLanguage("¿qué hora es?", "es")).toBeGreaterThan(
      scoreLanguage("¿qué hora es?", "en"),
    );
  });

  it("accepts only English and Spanish codes", () => {
    expect(toLanguage("es-MX")).toBe("es");
    expect(toLanguage("EN_us")).toBe("en");
    expect(toLanguage("fr")).toBeNull();
    expect(toLanguage(null)).toBeNull();
    expect(toLanguage("")).toBeNull();
  });
});
