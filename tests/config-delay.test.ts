import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

test("caption delay defaults to 0 when PITUBE_DELAY_MS is unset", () => {
  assert.equal(loadConfig({}).youtubeDelayMs, 0);
});

test("caption delay follows PITUBE_DELAY_MS when set", () => {
  assert.equal(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_DELAY_MS: "1500" }).youtubeDelayMs, 1500);
});

test("an invalid caption delay falls back to 0", () => {
  assert.equal(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_DELAY_MS: "-5" }).youtubeDelayMs, 0);
});
