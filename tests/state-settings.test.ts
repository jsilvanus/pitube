import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/state.js";
import { defaultCaptionSettings } from "../src/captions/settings.js";

describe("StateStore settings", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-state-"));
    file = path.join(dir, "state.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps the sound-tag switch across a restart", () => {
    const store = new StateStore(file);
    store.saveSettings({ ...defaultCaptionSettings(), sounds: { enabled: true } });
    const again = new StateStore(file);
    assert.equal(again.loadSettings()?.sounds?.enabled, true);
  });

  it("keeps the caption settings across sequence saves and broadcast clears", () => {
    const store = new StateStore(file);
    const s = { ...defaultCaptionSettings(), offsetMs: -2500 };
    store.saveSettings(s);
    store.save({ broadcastId: "b1", sequence: 42 });
    assert.equal(store.load()?.sequence, 42);
    assert.equal(store.loadSettings()?.offsetMs, -2500);
    store.clear();
    assert.equal(store.load(), null, "broadcast state is gone after clear");
    assert.equal(store.loadSettings()?.offsetMs, -2500, "settings survive clear");
  });

  it("clear removes the file when there are no settings", () => {
    const store = new StateStore(file);
    store.save({ broadcastId: "b1", sequence: 3 });
    store.clear();
    assert.equal(fs.existsSync(file), false);
  });

  it("ignores an invalid offset in the file", () => {
    fs.writeFileSync(file, JSON.stringify({ settings: { offsetMs: "soon" } }));
    assert.equal(new StateStore(file).loadSettings()?.offsetMs, undefined);
  });
});
