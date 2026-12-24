import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";

describe("logging and caption settings routes", () => {
  const app = () => buildApp(loadConfig({ PITUBE_CAPTION_ARCHIVE: "0", PITUBE_STATE_FILE: "" }));

  it("timing log is off by default and can be switched on and off", async () => {
    const a = app();
    const state = await a.server.inject({ method: "GET", url: "/api/v1/logging" });
    assert.equal(state.json().timing, false);
    const on = await a.server.inject({ method: "PUT", url: "/api/v1/logging", payload: { timing: true, ttlMinutes: 30 } });
    assert.equal(on.statusCode, 200);
    assert.equal(on.json().timing, true);
    assert.ok(on.json().until);
    const off = await a.server.inject({ method: "PUT", url: "/api/v1/logging", payload: { timing: false } });
    assert.equal(off.json().timing, false);
  });

  it("rejects a bad ttl and a bad body", async () => {
    const a = app();
    assert.equal((await a.server.inject({ method: "PUT", url: "/api/v1/logging", payload: { timing: true, ttlMinutes: 0 } })).statusCode, 400);
    assert.equal((await a.server.inject({ method: "PUT", url: "/api/v1/logging", payload: { timing: true, ttlMinutes: 1441 } })).statusCode, 400);
    assert.equal((await a.server.inject({ method: "PUT", url: "/api/v1/logging", payload: { timing: "yes" } })).statusCode, 400);
  });

  it("returns records with since and limit validation", async () => {
    const a = app();
    await a.server.inject({ method: "PUT", url: "/api/v1/logging", payload: { timing: true } });
    a.timing.record("caption_in", { auditorSeq: 3 });
    const got = await a.server.inject({ method: "GET", url: "/api/v1/logging/timing?limit=5" });
    assert.equal(got.json().records[0].stage, "caption_in");
    assert.equal((await a.server.inject({ method: "GET", url: "/api/v1/logging/timing?limit=0" })).statusCode, 400);
    assert.equal((await a.server.inject({ method: "GET", url: "/api/v1/logging/timing?since=-1" })).statusCode, 400);
  });

  it("offset: default 0, set and read back, range checked", async () => {
    const a = app();
    assert.equal((await a.server.inject({ method: "GET", url: "/api/v1/captions/offset" })).json().offsetMs, 0);
    const put = await a.server.inject({ method: "PUT", url: "/api/v1/captions/offset", payload: { offsetMs: -2500 } });
    assert.equal(put.json().offsetMs, -2500);
    assert.equal((await a.server.inject({ method: "GET", url: "/api/v1/captions/offset" })).json().offsetMs, -2500);
    assert.equal((await a.server.inject({ method: "PUT", url: "/api/v1/captions/offset", payload: { offsetMs: 60001 } })).statusCode, 400);
    assert.equal((await a.server.inject({ method: "PUT", url: "/api/v1/captions/offset", payload: { offsetMs: "x" } })).statusCode, 400);
    const status = await a.server.inject({ method: "GET", url: "/api/v1/status" });
    assert.equal(status.json().captions.offsetMs, -2500);
  });

  it("music caption: on by default, updates validated", async () => {
    const a = app();
    assert.equal((await a.server.inject({ method: "GET", url: "/api/v1/captions/music" })).json().enabled, true);
    const put = await a.server.inject({ method: "PUT", url: "/api/v1/captions/music", payload: { enabled: true, repeatSeconds: 30 } });
    assert.equal(put.json().enabled, true);
    assert.equal(put.json().repeatSeconds, 30);
    assert.equal((await a.server.inject({ method: "PUT", url: "/api/v1/captions/music", payload: { repeatSeconds: 5 } })).statusCode, 400);
  });
});
