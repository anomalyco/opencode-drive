---
"opencode-drive": minor
---

Bundle video in replay archives and add 100ms polling video recording for `gui()` hosts.

- `--export replay` now implies video for every `tui()` and `gui()` host: finished MP4s are bundled into the `.replay.zip` under `videos/<hostId>.mp4` (STORED), listed in an optional `videos` array, and each video-backed observation carries `videoAtMs` (refreshed on `settled()`) instead of redundant `shots/*.png`.
- `replay-v1` stays backwards-compatible: `videos`, `Video`, `Observation.videoAtMs`, and `ReplayArchive.readVideo` are additive and `screenshot` remains optional.
- `--export replay` alone removes the temporary MP4/timeline after bundling and prints only `replay: <path>`; `--export video` records `tui()` and `gui()` hosts and prints `recording: <path>` per host.
- `gui()` starts a non-overlapping 100ms `ui.captureImage()` polling fiber, deduplicates consecutive identical PNGs while preserving exact timestamps, and encodes H.264 `yuv420p` MP4 via ffmpeg's concat demuxer with `-g 15` and `+faststart`; TUI exports also use half-second keyframes.
