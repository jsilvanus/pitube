import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { LiveCaptionSender } from "../src/captions/sender.js";

describe("caption POST body timestamp", () => {
  let server: http.Server;
  let base = "";
  const bodies: string[] = [];

  before(async () => {
    server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        bodies.push(data);
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/closedcaption`;
  });

  after(() => new Promise<void>((r) => server.close(() => r())));

  it("sends exactly the timestamp the sender reports (UTC, no Z) on the first body line", async () => {
    const sender = new LiveCaptionSender({ streamKey: "test-key-1234", baseUrl: base });
    sender.start();
    const ms = Date.UTC(2026, 10, 29, 9, 58, 13, 456);
    assert.equal(await sender.send("Herra olkoon teidän kanssanne", ms), true);
    const expected = "2026-11-29T09:58:13.456";
    assert.equal(sender.lastSend?.bodyTimestamp, expected);
    const body = bodies.at(-1)!;
    assert.equal(body.split("\n")[0], expected, "first body line is the logged timestamp");
    assert.equal(body.split("\n").slice(1).join("\n").replace(/\n$/, ""), "Herra olkoon teidän kanssanne");
    assert.equal(sender.lastSend?.statusCode, 200);
    sender.stop();
  });

  it("records the postSentAt/postAnsweredAt window and the sequence used", async () => {
    const sender = new LiveCaptionSender({ streamKey: "test-key-1234", baseUrl: base, sequence: 9 });
    sender.start();
    await sender.send("toinen", Date.UTC(2026, 0, 1));
    const d = sender.lastSend!;
    assert.equal(d.ytSeq, 9);
    assert.ok(d.postAnsweredAt >= d.postSentAt);
    assert.equal(d.ok, true);
    sender.stop();
  });
});
