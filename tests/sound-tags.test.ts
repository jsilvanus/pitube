import { test } from "node:test";
import assert from "node:assert/strict";
import { SoundTagCaptioner } from "../src/captions/sound-tags.ts";
import { defaultCaptionSettings, validateSoundTagPatch } from "../src/captions/settings.ts";

test("sound tags are off by default", () => {
  assert.equal(defaultCaptionSettings().sounds.enabled, false);
});

test("validates the enabled flag", () => {
  assert.deepEqual(validateSoundTagPatch({ enabled: true }, { enabled: false }), { ok: true, value: { enabled: true } });
  assert.equal(validateSoundTagPatch({ enabled: "yes" as unknown as boolean }, { enabled: false }).ok, false);
});

test("captions only the start of an enabled sound tag, with its label", () => {
  const sent: Array<{ text: string; stamp: number }> = [];
  let enabled = false;
  const captioner = new SoundTagCaptioner({
    settings: () => ({ enabled }),
    stampFor: (at) => at + 1000,
    now: () => Date.parse("2026-12-06T12:00:02.000Z"),
    send: async (text, stamp) => {
      sent.push({ text, stamp });
      return true;
    },
  });
  const start = { event: "start" as const, tag: "Kellot", label: "[Kellot]", at: "2026-12-06T12:00:00.000Z" };
  captioner.onEvent(start);
  assert.equal(sent.length, 0, "disabled: nothing sent");

  enabled = true;
  captioner.onEvent({ ...start, event: "end" });
  assert.equal(sent.length, 0, "end events are not captioned");
  captioner.onEvent(start);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, "[Kellot]");
  assert.equal(sent[0].stamp, Date.parse(start.at) + 1000);
});
