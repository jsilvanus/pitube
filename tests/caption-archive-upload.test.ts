import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { CaptionArchive } from "../src/captions/archive.js";
import { CaptionArchiveUploader } from "../src/captions/archive-upload.js";

describe("caption archive S3 copy through pistorage", () => {
  it("PUTs changed files with the API key, skips unchanged ones, and retries after a failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-up-"));
    const archive = new CaptionArchive({ dir });
    archive.startSession({ broadcastId: "b1", videoStartMs: 0, videoStartSource: "go-live" });
    archive.record({
      kind: "speech", sound: false, text: "Hei", ytSeq: 1, bodyTimestamp: "x", body: "x\nHei\n",
      stampMs: 1000, offsetMs: 0, delayMs: 0, ok: true, statusCode: 200, postSentAt: null, postAnsweredAt: null,
    });
    await archive.flush();

    const got: Array<{ path: string; auth: string | undefined; type: string | undefined; body: string }> = [];
    let failNext = true;
    const server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        if (failNext) {
          failNext = false;
          res.writeHead(503).end();
          return;
        }
        if (req.method !== "PUT") {
          res.writeHead(404).end(); // HEAD: pistorage does not have the file yet
          return;
        }
        got.push({ path: req.url!, auth: req.headers.authorization, type: req.headers["content-type"] as string, body: data });
        res.writeHead(201).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const errors: string[] = [];
    const up = new CaptionArchiveUploader({ archive, baseUrl, apiKey: "secret-key", intervalMs: 60_000, onError: (m) => errors.push(m) });

    try {
      assert.equal(await up.tick(), 1, "first pass: one file gets 503 from pistorage, the other is sent");
      assert.equal(errors.length, 1);
      assert.equal(await up.tick(), 1, "retry sends the file that failed");
      assert.equal(await up.tick(), 0, "unchanged files are not sent again");
      assert.equal(got.length, 2);
      assert.ok(got.every((g) => g.auth === "Bearer secret-key"));
      const jsonl = got.find((g) => g.path.endsWith(".jsonl"))!;
      assert.match(jsonl.path, /^\/api\/v1\/objects\/pitube\/captions\/.+\.jsonl$/);
      assert.equal(jsonl.type, "application/x-ndjson; charset=utf-8");
      assert.match(jsonl.body, /"text":"Hei"/);
      assert.ok(got.some((g) => g.path.endsWith(".vtt") && g.type === "text/vtt; charset=utf-8"));

      archive.record({
        kind: "sound", sound: true, tag: "urut", text: "[Urut]", ytSeq: 2, bodyTimestamp: "y", body: "y\n[Urut]\n",
        stampMs: 2000, offsetMs: 0, delayMs: 0, ok: true, statusCode: 200, postSentAt: null, postAnsweredAt: null,
      });
      await archive.flush();
      assert.equal(await up.tick(), 2, "changed files are sent again");
      assert.match(got.at(-2)!.body + got.at(-1)!.body, /\[Urut\]/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("does nothing when pistorage is unreachable, without throwing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-up-"));
    const archive = new CaptionArchive({ dir });
    archive.startSession({ broadcastId: null, videoStartMs: 0, videoStartSource: "go-live" });
    await archive.flush();
    const errors: string[] = [];
    const up = new CaptionArchiveUploader({
      archive, baseUrl: "http://127.0.0.1:9", apiKey: "k", intervalMs: 60_000, onError: (m) => errors.push(m),
    });
    assert.equal(await up.tick(), 0);
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0]!, /\bk\b/);
  });
});
