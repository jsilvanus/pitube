import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { CaptionArchive } from "../src/captions/archive.js";
import { CaptionArchiveUploader, captionCopyOff } from "../src/captions/archive-upload.js";

/** Fake pistorage: objects by key (size only), answers HEAD and PUT, can be told to fail. */
function fakePistorage() {
  const objects = new Map<string, number>();
  const calls: string[] = [];
  let failWith: number | null = null;
  const server = http.createServer((req, res) => {
    const key = decodeURI((req.url ?? "").replace(/^\/api\/v1\/objects\//, ""));
    calls.push(`${req.method} ${key}`);
    if (req.headers.authorization !== "Bearer secret-key") {
      res.writeHead(401).end();
      req.resume();
      return;
    }
    if (failWith !== null) {
      req.resume();
      req.on("end", () => res.writeHead(failWith!).end());
      return;
    }
    if (req.method === "HEAD") {
      const size = objects.get(key);
      if (size === undefined) res.writeHead(404).end();
      else res.writeHead(200, { "content-length": String(size) }).end();
      return;
    }
    let bytes = 0;
    req.on("data", (c: Buffer) => (bytes += c.length));
    req.on("end", () => {
      objects.set(key, bytes);
      res.writeHead(201).end("{}");
    });
  });
  return {
    server,
    objects,
    calls,
    failWith: (code: number | null) => (failWith = code),
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
}

function folderWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-catchup-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

describe("caption archive copy catches up on the whole folder", () => {
  it("copies files from earlier runs at the first pass, and only what differs later", async () => {
    const fake = fakePistorage();
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", () => r()));
    try {
      const dir = folderWith({
        "2026-12-24T13-00-00-000Z_old.jsonl": '{"type":"session"}\n',
        "2026-12-24T13-00-00-000Z_old.vtt": "WEBVTT\n",
      });
      const archive = new CaptionArchive({ dir }); // no session in this process
      const up = new CaptionArchiveUploader({ archive, baseUrl: fake.url(), apiKey: "secret-key", intervalMs: 60_000 });

      assert.equal(await up.tick(), 2, "both files of the earlier run are copied");
      assert.equal(fake.objects.get("pitube/captions/2026-12-24T13-00-00-000Z_old.jsonl"), 19, "pistorage holds the same size");
      // second pass: pistorage knows both sizes, nothing is sent
      assert.equal(await up.tick(), 0);
      assert.equal(up.status().state, "on");
      assert.equal(up.status().copiedFiles, 2);
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  });

  it("a file pistorage holds with another size is copied again; a file it lacks is copied", async () => {
    const fake = fakePistorage();
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", () => r()));
    try {
      const dir = folderWith({ "a.vtt": "WEBVTT\n", "b.vtt": "WEBVTT\nlonger\n" });
      fake.objects.set("pitube/captions/a.vtt", 3); // stale copy, different size
      const up = new CaptionArchiveUploader({
        archive: new CaptionArchive({ dir }), baseUrl: fake.url(), apiKey: "secret-key", intervalMs: 60_000,
      });
      assert.equal(await up.tick(), 2);
      assert.equal(fake.objects.get("pitube/captions/a.vtt"), "WEBVTT\n".length);
      assert.equal(fake.objects.get("pitube/captions/b.vtt"), "WEBVTT\nlonger\n".length);
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  });

  it("the live file is sent again after it grows, without a HEAD check", async () => {
    const fake = fakePistorage();
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", () => r()));
    try {
      const dir = folderWith({ "live.jsonl": "one\n" });
      const up = new CaptionArchiveUploader({
        archive: new CaptionArchive({ dir }), baseUrl: fake.url(), apiKey: "secret-key", intervalMs: 60_000,
      });
      assert.equal(await up.tick(), 1);
      fs.appendFileSync(path.join(dir, "live.jsonl"), "two\n");
      const before = fake.calls.length;
      assert.equal(await up.tick(), 1);
      assert.deepEqual(fake.calls.slice(before), ["PUT pitube/captions/live.jsonl"]);
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  });

  it("failing copies show in the status and report once; recovery clears it", async () => {
    const fake = fakePistorage();
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", () => r()));
    try {
      const dir = folderWith({ "x.vtt": "WEBVTT\n" });
      const messages: string[] = [];
      const up = new CaptionArchiveUploader({
        archive: new CaptionArchive({ dir }), baseUrl: fake.url(), apiKey: "secret-key", intervalMs: 60_000,
        onError: (m) => messages.push(m),
      });
      fake.failWith(503);
      assert.equal(await up.tick(), 0);
      assert.equal(await up.tick(), 0);
      assert.equal(up.status().state, "failing");
      assert.match(up.status().lastError ?? "", /HTTP 503/);
      assert.equal(messages.length, 1, "reported once, not on every pass");
      assert.doesNotMatch(JSON.stringify(up.status()), /secret-key/);

      fake.failWith(null);
      assert.equal(await up.tick(), 1);
      assert.equal(up.status().state, "on");
      assert.equal(up.status().lastError, null);
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
    }
  });

  it("an archive folder that does not exist yet is not an error", async () => {
    const up = new CaptionArchiveUploader({
      archive: new CaptionArchive({ dir: path.join(os.tmpdir(), "pitube-missing-" + Date.now()) }),
      baseUrl: "http://127.0.0.1:9", apiKey: "secret-key", intervalMs: 60_000,
    });
    assert.equal(await up.tick(), 0);
    assert.equal(up.status().state, "on");
  });

  it("when the copy is off, the status says why and names the setting, not a secret", () => {
    const off = captionCopyOff("S3 copy is OFF: PITUBE_PISTORAGE_API_KEY is missing");
    assert.equal(off.state, "off");
    assert.match(off.reason ?? "", /PITUBE_PISTORAGE_API_KEY is missing/);
  });
});
