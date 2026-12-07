# Future work: YouTube Studio automation script

Status: possible future work, not planned for implementation.

## Why
The YouTube Data API cannot add alternate audio tracks (dub or descriptive audio) to a video. `videos.update` only sets `snippet.defaultAudioLanguage`, and no `videos` method uploads audio. Those tracks can only be added in YouTube Studio on desktop (Languages > video > language > Dub or Descriptive audio > Add). See https://support.google.com/youtube/answer/13338784?hl=en.

## Idea
A browser automation script (for example Playwright, as in the unofficial https://github.com/cryptotech407/ytmla) that drives the Studio Languages flow for a given video, language and audio file. pitube would call it after the audio file is produced.

## Open questions
- Terms of service and fragility: the flow is UI-only and may break when Studio changes.
- Login: needs a persistent Studio session on the operator PC, kept out of the repo.
- Feature access: the page says multi-language audio is limited to accounts with Advanced features.
- Descriptive audio: confirm in Studio that the option exists for the channel before building for it.

## Not decided
No code, no credentials, no deployment. Revisit when the audio-description plan is accepted.
