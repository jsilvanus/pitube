import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { broadcastLanguageFromEnv, isLanguageTag, DEFAULT_BROADCAST_LANGUAGE } from "../src/youtube/language.js";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/server.js";

describe("broadcast language", () => {
  it("accepts BCP-47 style tags and rejects others", () => {
    for (const ok of ["fi", "sv", "en", "fi-FI", "sv-FI", "en-GB"]) assert.ok(isLanguageTag(ok), ok);
    for (const bad of ["", "f", "finnish!", "fi fi", "../fi", "a".repeat(40), undefined, 3]) assert.ok(!isLanguageTag(bad), String(bad));
  });

  it("defaults to Finnish, disables on an empty value and falls back on an invalid one", () => {
    assert.equal(broadcastLanguageFromEnv(undefined), DEFAULT_BROADCAST_LANGUAGE);
    assert.equal(DEFAULT_BROADCAST_LANGUAGE, "fi");
    assert.equal(broadcastLanguageFromEnv(""), null);
    assert.equal(broadcastLanguageFromEnv("  "), null);
    assert.equal(broadcastLanguageFromEnv(" sv "), "sv");
    assert.equal(broadcastLanguageFromEnv("not a tag"), "fi");
  });

  it("loadConfig reads PITUBE_BROADCAST_LANGUAGE", () => {
    assert.equal(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "" }).broadcastLanguage, "fi");
    assert.equal(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "", PITUBE_BROADCAST_LANGUAGE: "sv" }).broadcastLanguage, "sv");
    assert.equal(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "", PITUBE_BROADCAST_LANGUAGE: "" }).broadcastLanguage, null);
  });

  it("POST /broadcasts/language validates the tag before touching YouTube", async () => {
    const app = buildApp(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "" }));
    const bad = await app.server.inject({ method: "POST", url: "/api/v1/broadcasts/language", payload: { language: "fi fi" } });
    assert.equal(bad.statusCode, 400);
    const badAudio = await app.server.inject({
      method: "POST",
      url: "/api/v1/broadcasts/language",
      payload: { language: "fi", audioLanguage: "x" },
    });
    assert.equal(badAudio.statusCode, 400);
    const noClient = await app.server.inject({ method: "POST", url: "/api/v1/broadcasts/language", payload: { language: "fi" } });
    assert.equal(noClient.statusCode, 400);
    assert.match(JSON.parse(noClient.payload).error, /not configured|No broadcast/);
  });

  it("POST /broadcasts/create rejects an invalid language", async () => {
    const app = buildApp(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "" }));
    const res = await app.server.inject({
      method: "POST",
      url: "/api/v1/broadcasts/create",
      payload: { title: "Messu", language: "???" },
    });
    assert.equal(res.statusCode, 400);
  });
});
