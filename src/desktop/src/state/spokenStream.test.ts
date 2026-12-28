import { describe, expect, it } from "vitest";
import { speakableEnd } from "./spokenStream";

describe("speakableEnd", () => {
  it("waits for a finished sentence", () => {
    expect(speakableEnd("Still going", false, false)).toBe(0);
    expect(speakableEnd("Done. Still", false, false)).toBe("Done.".length);
    expect(speakableEnd("One. Two. Three", false, false)).toBe("One. Two.".length);
  });

  it("takes everything when the segment is closed", () => {
    expect(speakableEnd("No punctuation here", false, true)).toBe(19);
  });

  it("starts early on the first phrase", () => {
    const text = "Good evening, sir, I have checked your calendar, and then";
    expect(speakableEnd(text, true, false)).toBe(
      "Good evening, sir, I have checked your calendar,".length,
    );
  });

  it("ignores decimals and does not split inside a link or code fence", () => {
    expect(speakableEnd("It costs 3.5 euros", false, false)).toBe(0);
    expect(speakableEnd("See [the docs](https://a.test/x. more", false, false)).toBe(4);
    expect(speakableEnd("Ok. ```ls. ", false, false)).toBe(4);
  });
});
