#!/usr/bin/env node
/**
 * Caption timing report: joins the timing records of pivoice, pigateway and pitube into one row per caption.
 *
 *   PIVOICE_URL=... PIGATEWAY_URL=... PITUBE_URL=... node scripts/caption-timing-report.mjs [--since <epoch ms>] [--limit <n>] [--json]
 *
 * Optional per app: <APP>_TOKEN (bearer), e.g. PIGATEWAY_TOKEN. Nothing is hard-coded; no secrets are printed.
 * Join key: auditorSeq (the auditor's sequence), checked against textHash where both sides have it.
 * VAD column: the latest pivoice vad_open.startMs at or before the utterance's startedAt + 1 s, shown as
 * "ms before startedAt" (positive = the voice-activity open came earlier than the utterance start).
 * Times: epoch ms from the records; "post-start" = postSentAt - startedAt, in seconds.
 * sent-to-auditor: pivoice's send time, carried on the transcript (pitube caption_post.sentToAuditorMs).
 * auditor-queue / auditor-transcribe: the auditor's own durations (its clock; never mixed with the Pi's).
 * yt-margin: estimated seconds of the broadcast delay left when YouTube accepted the text (negative = late).
 */

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const since = Number(flag("--since", "0"));
const limit = Number(flag("--limit", "1000"));
const asJson = argv.includes("--json");

const sources = [
  { app: "pivoice", url: process.env.PIVOICE_URL, token: process.env.PIVOICE_TOKEN },
  { app: "pigateway", url: process.env.PIGATEWAY_URL, token: process.env.PIGATEWAY_TOKEN },
  { app: "pitube", url: process.env.PITUBE_URL, token: process.env.PITUBE_TOKEN },
];

async function fetchRecords(source) {
  if (!source.url) return { app: source.app, records: [], error: "URL not set" };
  const headers = source.token ? { Authorization: `Bearer ${source.token}` } : {};
  try {
    const res = await fetch(`${source.url.replace(/\/$/, "")}/api/v1/logging/timing?since=${since}&limit=${limit}`, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { app: source.app, records: [], error: `HTTP ${res.status}` };
    const body = await res.json();
    return { app: source.app, records: body.records ?? [] };
  } catch (err) {
    return { app: source.app, records: [], error: err instanceof Error ? err.message : String(err) };
  }
}

const results = await Promise.all(sources.map(fetchRecords));
for (const r of results) if (r.error) console.error(`${r.app}: ${r.error}`);
const by = Object.fromEntries(results.map((r) => [r.app, r.records]));

const pivoiceVad = (by.pivoice ?? []).filter((r) => r.stage === "vad_open").sort((a, b) => a.startMs - b.startMs);
const pivoiceAuditor = new Map((by.pivoice ?? []).filter((r) => r.stage === "auditor_event").map((r) => [r.sequence, r]));
const gateway = new Map((by.pigateway ?? []).filter((r) => r.stage === "transcript_in" && r.accepted !== false).map((r) => [r.auditorSeq, r]));
const pitubeIn = new Map((by.pitube ?? []).filter((r) => r.stage === "caption_in").map((r) => [r.auditorSeq, r]));
const posts = (by.pitube ?? []).filter((r) => r.stage === "caption_post" && (r.kind ?? "speech") === "speech").sort((a, b) => a.postSentAt - b.postSentAt);

function vadBefore(startedAt) {
  let found = null;
  for (const v of pivoiceVad) if (v.startMs <= startedAt + 1000) found = v;
  return found;
}

const rows = posts.map((post) => {
  const seq = post.auditorSeq ?? null;
  const gw = gateway.get(seq) ?? null;
  const pv = pivoiceAuditor.get(seq) ?? null;
  const pin = pitubeIn.get(seq) ?? null;
  const startedAt = post.startedAt ?? gw?.startedAt ?? null;
  const vad = startedAt === null ? null : vadBefore(startedAt);
  const hashOk = gw && gw.textHash && post.textHash ? gw.textHash === post.textHash : null;
  return {
    auditorSeq: seq,
    vadMsBeforeStart: vad && startedAt !== null ? startedAt - vad.startMs : null,
    wallStart: pv?.wallStart ?? gw?.wallStart ?? null,
    startedAt,
    gatewayReceivedAt: gw?.receivedAt ?? null,
    pituberReceivedAt: pin?.receivedAt ?? null,
    bodyTimestamp: post.bodyTimestamp ?? null,
    postSentAt: post.postSentAt ?? null,
    postMinusStartS: startedAt !== null && post.postSentAt ? Number(((post.postSentAt - startedAt) / 1000).toFixed(2)) : null,
    // Sent to the auditor: pivoice's send time travels with the transcript (post.sentToAuditorMs); the
    // pivoice timing log is only a fallback for captions made before that.
    sentToAuditorAt: post.sentToAuditorMs ?? pv?.sentToAuditorAt ?? null,
    auditorQueueMs: post.auditorTiming?.queueMs ?? null,
    auditorTranscribeMs: post.auditorTiming?.transcribeMs ?? null,
    youtubeMarginS: post.timing?.youtubeMarginMs == null ? null : Number((post.timing.youtubeMarginMs / 1000).toFixed(2)),
    status: post.status ?? null,
    ok: post.ok ?? null,
    textHashMatch: hashOk,
  };
});

if (asJson) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  const header = ["auditorSeq", "vad-before-wallStart(ms)", "wallStart", "startedAt", "sent-to-auditor", "auditor-queue(ms)", "auditor-transcribe(ms)", "gateway-rx", "pitube-rx", "bodyTimestamp", "postSentAt", "post-start(s)", "yt-margin(s)", "status", "hash"];
  const cell = (v) => (v === null || v === undefined ? "-" : String(v));
  const table = rows.map((r) => [r.auditorSeq, r.vadMsBeforeStart, r.wallStart, r.startedAt, r.sentToAuditorAt, r.auditorQueueMs, r.auditorTranscribeMs, r.gatewayReceivedAt, r.pituberReceivedAt, r.bodyTimestamp, r.postSentAt, r.postMinusStartS, r.youtubeMarginS, r.status, r.textHashMatch === null ? "-" : r.textHashMatch ? "ok" : "MISMATCH"].map(cell));
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((row) => row[i].length)));
  const line = (cols) => cols.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(header));
  for (const row of table) console.log(line(row));
  console.log(`\n${rows.length} caption(s)`);
}
