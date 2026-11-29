import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CaptionSettingsHolder, defaultCaptionSettings, validateMusicPatch, validateOffsetMs } from "../src/captions/settings.js";

describe("caption settings", () => {
  it("validates the offset range and integers", () => {
    assert.equal(validateOffsetMs(-2500).ok, true);
    assert.equal(validateOffsetMs(60000).ok, true);
    assert.equal(validateOffsetMs(-60000).ok, true);
    assert.equal(validateOffsetMs(60001).ok, false);
    assert.equal(validateOffsetMs(-60001).ok, false);
    assert.equal(validateOffsetMs(1.5).ok, false);
    assert.equal(validateOffsetMs("100").ok, false);
  });

  it("defaults: offset 0, music off with the standard text", () => {
    const d = defaultCaptionSettings();
    assert.equal(d.offsetMs, 0);
    assert.deepEqual(d.music, { enabled: false, text: "[Musiikkia]", minSeconds: 5, repeatSeconds: 0 });
  });

  it("validates music patches and keeps the untouched fields", () => {
    const cur = defaultCaptionSettings().music;
    const ok = validateMusicPatch({ enabled: true, text: "  [Musiikkia] ", minSeconds: 3, repeatSeconds: 30 }, cur);
    assert.ok(ok.ok);
    assert.deepEqual(ok.value, { enabled: true, text: "[Musiikkia]", minSeconds: 3, repeatSeconds: 30 });
    assert.equal(validateMusicPatch({ text: "" }, cur).ok, false);
    assert.equal(validateMusicPatch({ text: "x".repeat(41) }, cur).ok, false);
    assert.equal(validateMusicPatch({ minSeconds: 0 }, cur).ok, false);
    assert.equal(validateMusicPatch({ minSeconds: 61 }, cur).ok, false);
    assert.equal(validateMusicPatch({ repeatSeconds: 10 }, cur).ok, false);
    assert.equal(validateMusicPatch({ repeatSeconds: 301 }, cur).ok, false);
    assert.equal(validateMusicPatch({ repeatSeconds: 0 }, cur).ok, true);
    assert.equal(validateMusicPatch({ enabled: "yes" }, cur).ok, false);
  });

  it("holder hands every change to persist and returns copies", () => {
    const saved: unknown[] = [];
    const h = new CaptionSettingsHolder(defaultCaptionSettings(), (s) => saved.push(s));
    h.setOffset(-1200);
    h.setMusic({ ...h.get().music, enabled: true });
    assert.equal(saved.length, 2);
    const copy = h.get();
    copy.music.enabled = false;
    assert.equal(h.get().music.enabled, true, "get() returns a copy");
    assert.equal(h.get().offsetMs, -1200);
  });
});
