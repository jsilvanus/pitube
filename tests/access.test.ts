import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { decide, levelFromAuthorization, readAccessKeys, readEnforceMode, ROUTE_LEVELS, routeLevel, LEVELS } from "../src/access.js";

const KEYS = {
  PITUBE_KEY_VIEW: "key-view",
  PITUBE_KEY_CONTENT_CREATION: "key-content",
  PITUBE_KEY_OPERATE: "key-operate",
  PITUBE_KEY_SETUP: "key-setup",
  PITUBE_KEY_ADMIN: "key-admin",
};

function appFor(mode: string | undefined, extra: Record<string, string> = {}) {
  const env: Record<string, string> = {
    PITUBE_PORT: "3198",
    PITUBE_STATE_FILE: "",
    YOUTUBE_STREAM_KEY: "test-key-123",
    ...extra,
    ...KEYS,
  };
  if (mode !== undefined) env.PITUBE_ACCESS_ENFORCE = mode;
  return buildApp(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", ...env }));
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe("access levels", () => {
  it("reads the enforce flag, defaulting to off", () => {
    assert.equal(readEnforceMode({}), "off");
    assert.equal(readEnforceMode({ PITUBE_ACCESS_ENFORCE: "LOG" }), "log");
    assert.equal(readEnforceMode({ PITUBE_ACCESS_ENFORCE: "on" }), "on");
    assert.equal(readEnforceMode({ PITUBE_ACCESS_ENFORCE: "maybe" }), "off");
  });

  it("reads one key per level and maps a token to its level", () => {
    const keys = readAccessKeys(KEYS);
    assert.deepEqual(keys.map((k) => k.level).sort(), [...LEVELS].sort());
    assert.equal(levelFromAuthorization("Bearer key-operate", keys), "operate");
    assert.equal(levelFromAuthorization("Bearer wrong", keys), undefined);
    assert.equal(levelFromAuthorization(undefined, keys), undefined);
  });

  it("classes: unlisted GET is view, unlisted non-GET is admin, declared routes keep their level", () => {
    assert.equal(routeLevel("GET", "/api/v1/unknown"), "view");
    assert.equal(routeLevel("DELETE", "/api/v1/unknown"), "admin");
    assert.equal(routeLevel("POST", "/api/v1/broadcasts/start"), "operate");
    for (const [key, level] of Object.entries(ROUTE_LEVELS)) {
      assert.ok((LEVELS as readonly string[]).includes(level), key);
    }
  });

  it("a higher token passes lower routes; a lower token is refused with 403", () => {
    const keys = readAccessKeys(KEYS);
    assert.equal(decide("POST", "/api/v1/broadcasts/start", "Bearer key-admin", keys).allowed, true);
    assert.equal(decide("POST", "/api/v1/broadcasts/start", "Bearer key-view", keys).status, 403);
    assert.equal(decide("POST", "/api/v1/broadcasts/start", undefined, keys).status, 401);
  });

  it("off: requests are served as before, with no token", async () => {
    const app = appFor(undefined);
    const res = await app.server.inject({ method: "POST", url: "/api/v1/mode", payload: { mode: "auto" } });
    assert.notEqual(res.statusCode, 401);
    assert.notEqual(res.statusCode, 403);
    await app.server.close();
  });

  it("log: a request that would be refused is still served", async () => {
    const app = appFor("log");
    const res = await app.server.inject({ method: "POST", url: "/api/v1/mode", payload: { mode: "auto" } });
    assert.notEqual(res.statusCode, 401);
    assert.notEqual(res.statusCode, 403);
    await app.server.close();
  });

  it("on: no token gets 401, too-low token gets 403, matching token is served", async () => {
    const app = appFor("on");
    const noToken = await app.server.inject({ method: "POST", url: "/api/v1/mode", payload: { mode: "auto" } });
    assert.equal(noToken.statusCode, 401);
    const low = await app.server.inject({ method: "POST", url: "/api/v1/mode", headers: bearer("key-view"), payload: { mode: "auto" } });
    assert.equal(low.statusCode, 403);
    const ok = await app.server.inject({ method: "POST", url: "/api/v1/mode", headers: bearer("key-operate"), payload: { mode: "auto" } });
    assert.notEqual(ok.statusCode, 401);
    assert.notEqual(ok.statusCode, 403);
    await app.server.close();
  });

  it("on: view reads need a token; health and the OAuth callback stay open", async () => {
    const app = appFor("on");
    assert.equal((await app.server.inject({ method: "GET", url: "/api/v1/status" })).statusCode, 401);
    assert.equal((await app.server.inject({ method: "GET", url: "/api/v1/status", headers: bearer("key-view") })).statusCode, 200);
    assert.equal((await app.server.inject({ method: "GET", url: "/health" })).statusCode, 200);
    const cb = await app.server.inject({ method: "GET", url: "/oauth/callback" });
    assert.notEqual(cb.statusCode, 401);
    assert.notEqual(cb.statusCode, 403);
    await app.server.close();
  });

  it("on: the legacy PITUBE_API_KEY no longer grants writes", async () => {
    const app = appFor("on", { PITUBE_API_KEY: "legacy-key" });
    const res = await app.server.inject({ method: "POST", url: "/api/v1/mode", headers: bearer("legacy-key"), payload: { mode: "auto" } });
    assert.equal(res.statusCode, 401);
    await app.server.close();
  });

  it("off with the legacy key: writes still need that key, as before", async () => {
    const app = appFor(undefined, { PITUBE_API_KEY: "legacy-key" });
    const res = await app.server.inject({ method: "POST", url: "/api/v1/mode", payload: { mode: "auto" } });
    assert.equal(res.statusCode, 401);
    await app.server.close();
  });
});
