import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captionsDownloadUrl, captionsListUrl, countCues, downloadCaptions, parseCaptionTracks } from "../src/captions/download.js";

const fakeAuth = { getAccessToken: async () => "tok_test" };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("captions download", () => {
  it("builds list and download URLs", () => {
    assert.match(captionsListUrl("abc123"), /\/captions\?part=snippet&videoId=abc123$/);
    assert.match(captionsDownloadUrl("trk/1", "sbv"), /\/captions\/trk%2F1\?tfmt=sbv$/);
  });

  it("keeps only the printable fields of each track", () => {
    const tracks = parseCaptionTracks({
      items: [{ id: "t1", snippet: { language: "fi", trackKind: "standard", status: "serving", isDraft: false, lastUpdated: "2026-12-23T19:00:00Z", name: "", secret: "x" } }],
    });
    assert.deepEqual(tracks, [
      { id: "t1", language: "fi", trackKind: "standard", status: "serving", isDraft: false, lastUpdated: "2026-12-23T19:00:00Z", name: "" },
    ]);
    assert.deepEqual(parseCaptionTracks({}), []);
  });

  it("counts SBV cues", () => {
    const sbv = "0:00:01.000,0:00:03.500\nHello\n\n0:00:04.000,0:00:06.000\nWorld\n";
    assert.equal(countCues(sbv), 2);
  });

  it("downloads the listed track to a 600-mode file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitube-cap-"));
    const out = path.join(dir, "cap.sbv");
    const seen: string[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      seen.push(String(url));
      assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer tok_test");
      if (String(url).includes("/captions?")) return jsonResponse({ items: [{ id: "t1", snippet: { language: "fi" } }] });
      return new Response("0:00:01.000,0:00:02.000\nTest\n", { status: 200 });
    };
    const result = await downloadCaptions({ videoId: "v1", auth: fakeAuth, outFile: out, fetchFn });
    assert.equal(result.downloaded.length, 1);
    assert.equal(result.downloaded[0]!.cues, 1);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    assert.equal(seen.length, 2);
  });

  it("reports an HTTP error without the response body", async () => {
    const fetchFn: typeof fetch = async (url) => {
      if (String(url).includes("/captions?")) return jsonResponse({ items: [{ id: "t1", snippet: {} }] });
      return jsonResponse({ error: { errors: [{ reason: "insufficientPermissions" }] } }, 403);
    };
    await assert.rejects(
      () => downloadCaptions({ videoId: "v1", auth: fakeAuth, outFile: "/nonexistent/x.sbv", fetchFn }),
      (err: Error) => /HTTP 403 \(insufficientPermissions\)/.test(err.message)
    );
  });
});
