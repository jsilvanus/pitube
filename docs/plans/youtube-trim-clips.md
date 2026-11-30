# Plan: trimming and clipping finished broadcasts from pitube

Status: planning only, no code. **Decision (Juha, 2026-11-30): chapters generated from pirundown (option A) plus our own recording, cut and uploaded as a new video (option C). Option B (Studio trim) stays a manual fallback.** Written 2026-11-30. Companion to the "all stream settings and editing existing broadcasts" work (separate PR).

## Question

Can pitube, through an official API, (a) trim a finished live-broadcast video on YouTube, or (b) create clips from it?

## Answer in one line

No. Neither is possible through the YouTube Data API v3 or any other official API we found. Trimming exists only in YouTube Studio (manual). Everything programmatic means producing a new video ourselves.

## What is confirmed (read in Google's official docs on 2026-11-30)

- **No edit, trim, clip or Shorts-creation resource in the Data API v3.** The resource list (https://developers.google.com/youtube/v3/docs) has Activities, Captions, ChannelBanners, ChannelSections, Channels, CommentThreads, Comments, Members, PlaylistItems, Playlists, Search, Subscriptions, Thumbnails, Videos, Watermarks and a few i18n/category lists. `videos` methods: insert, list, delete, update, rate, getRating, reportAbuse. `videos.update` changes metadata only (title, description, tags, category, status, and so on), not footage.
- **Revision history** (https://developers.google.com/youtube/v3/revision_history): the 2026 entries, read verbatim, mention nothing about clips or trimming. Entries between about 2020 and 2014 were only summarised by the reading tool, so "never existed" for those years is inferred, not confirmed.
- **Studio can trim** (https://support.google.com/youtube/answer/9057455): Studio > Content > Editor > Trim & cut, and "New Cut" to remove a middle section. Confirmed there: the video's URL, view count and comments stay the same, and "you don't have to re-upload". Limits stated: videos shorter than six hours; for unedited videos above 100,000 views saving may be blocked (not for Partner Program channels). Not stated on that page: whether the video ID is guaranteed unchanged, and anything specific to ex-live videos.
- **No API download of video bytes.** The `videos` resource has no download method. `captions.download` only returns caption tracks.
- **Policy blocks "download from YouTube, cut, re-upload"** (https://developers.google.com/youtube/terms/developer-policies, III.E.1.a): API clients must not "download, import, backup, cache, or store copies of YouTube audiovisual content without YouTube's prior written approval". III.I.4 also forbids modifying content made available through the API. A pitube that pulled the VOD back from YouTube would be an API client doing exactly that, so treat it as not allowed.

## What is not confirmed

- **YouTube Clips feature** (the viewer-made 5-60 s clips): the help page URL we tried returned 404, so its rules (length, availability on live VODs, any API) are unverified. We found no API for it anywhere in the Data API docs, so assume none. Re-check by hand before relying on this.
- **Studio download of your own video** (a manual route): its help page was not read.
- **Other Google APIs** (YouTube Content ID, Reporting, Analytics, YouTube Partner APIs): none are known to edit footage; not checked one by one.
- **Unverified-project private lock.** An earlier note of ours said projects that had not passed the API audit were locked to private uploads. The Nov 2, 2026 revision entry, as read, says uploads from unverified projects are "no longer restricted to private viewing mode" (reverses the July 2020 policy). Worth one real test; the audit still matters for quota extension.

## Quota facts (https://developers.google.com/youtube/v3/determine_quota_cost)

Default 10,000 units per day for ordinary endpoints; `videos.insert` and `search.list` now have their own buckets (default 100 calls per day each, since June 2026); resets at midnight Pacific.

| Call | Cost |
| :--- | :--- |
| videos.insert | 1 call from its own bucket (about 100 units under the old scale) |
| videos.update | 50 |
| videos.delete | 50 |
| videos.list | 1 |
| captions.insert | 400 |
| thumbnails.set | 50 |
| playlistItems.insert | 50 |
| liveBroadcasts.update | 1 |

## Options

### A. Chapters and key moments through the description (recommended first step)

Do what the API does allow: write timestamps (`0:00 Intro`, `12:30 Sermon`, at least three, first at `0:00`, each at least 10 s) into the video description with `videos.update`, so YouTube shows chapters. Cost: 50 units per update plus a `videos.list` (1) to read the current snippet first, because `videos.update` overwrites omitted fields in the part it writes. No footage changes, no policy issue.

Sketch for pitube:
- `POST /api/v1/videos/:id/chapters` with `[{ at: seconds, title }]`; formats the block, merges it into the existing description between marker lines so manual text is kept.
- Source of timestamps: pitube already knows when the broadcast went live (`startedAt`), so a marker list (section starts recorded during the service, e.g. from picontrol or the rundown) can be converted to offsets from the stream start. Caveat: video time starts at the stream start, not at go-live, and the 30 s delay is already absorbed in video time; verify the offset on a throwaway broadcast.
- Also lets us add a "Saarna alkaa" deep link (`?t=`) in the description.

### B. Trim in Studio, assisted by pitube (recommended for the cut itself)

Because the API cannot cut, make the manual step quick: pitube prepares the cut list (start and end of the part to keep), shows the Studio link for the video (`https://studio.youtube.com/video/<id>/editor`) and the exact timestamps to type. The URL stays the same, so existing links, chapters and playlist entries remain valid. Limit: Studio only, not automatable, and subject to the six-hour and 100k-view rules above.

### C. Cut from our own recording and upload a new video (only route that is fully automatic)

Not from YouTube's copy (policy, see above), but from a recording we hold ourselves:
1. Record the program feed locally during the service (currently parked in our memory as "stream recording parked"; MediaMTX or ffmpeg from the program feed on the Pi or the media server).
2. Cut with ffmpeg (stream copy at keyframes, or re-encode for exact cuts). saarnavideo already does exactly this (composition, captions, resumable upload) and has a tested YouTube publish path (saarnavideo #85).
3. Upload as a new video with `videos.insert` (cheap in the new quota scheme), then `thumbnails.set` (50), `playlistItems.insert` (50), optionally `captions.insert` (400, but the live captions are already on the original).

Caveats: it creates a **new video ID and URL**, so views, comments and the live chat stay on the original. If the original is meant to disappear, `videos.delete` (50) or set it private with `videos.update` (50). A second copy of a service on the channel can confuse viewers, so an unlisted or scheduled replacement is the safer default. Recommended home: saarnavideo (already has the render and publish pipeline), with pitube only exposing "broadcast id, title, privacy, thumbnail" to it. Do not build ffmpeg into pitube.

### D. Clips (short excerpts for sharing)

No API. Alternatives that are possible: (1) timestamped deep links `https://youtu.be/<id>?t=<seconds>` in the description or in a Sissi/Facebook post, generated by pitube; (2) option C with a short cut, uploaded as a normal video or a Short (`thumbnails.set` now supports Shorts after processing, per the Nov 2026 revision entry). Viewer-made YouTube Clips stay a manual feature.

## Proposed PR 2 scope (when Juha approves)

1. `videos.get`/`videos.update` wrapper for description-only changes that preserves all other fields (read-modify-write). This may already be covered by the PR 1 work on editing existing things; reuse it.
2. Chapters endpoint and CLI command (`pitube chapters set <videoId> --file chapters.txt`), validation of YouTube's chapter rules, marker merge in the description, OpenAPI entry.
3. Deep-link helper (`/api/v1/videos/:id/link?t=`).
4. Docs: how to do the Studio trim (option B) and the saarnavideo hand-off (option C).
5. Tests with a fake YouTube client; one real check on an unlisted throwaway video with Juha present.

Out of scope: downloading from YouTube, any ffmpeg work in pitube, anything pretending to be a clips API.

## Open questions for Juha

- Is a new video (option C) acceptable, or must the original URL stay? That decides between B and C.
- Should the service recording (parked) be un-parked? Option C depends on it.
- Where do section timestamps come from: the rundown (pirundown), picontrol button presses, or typed by hand?

## Decision (2026-11-30)

- **Chapters:** pirundown is the source of section timestamps (answers the third open question). pitube converts rundown section starts to offsets from the stream start and writes them into the description (option A).
- **Cutting:** we record the service ourselves, cut it, and upload the result as a new video (option C). A new URL is accepted. This un-parks stream recording, which becomes a prerequisite; the cut and upload live in saarnavideo, pitube only supplies broadcast id, title, privacy and thumbnail.
- **Next steps (not started):** (1) pitube chapters endpoint and CLI, fed by pirundown; (2) stream recording on the Pi or media server; (3) saarnavideo hand-off for cut and upload. Each is its own PR after Juha says go.
