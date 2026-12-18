---
"opencode-drive": minor
---

Bundle video in replay archives and wire `gui()` to Rune's native video recording.

- `--export replay` now implies video for every `tui()` and `gui()` host: finished MP4s are bundled into the `.replay.zip` under `videos/<hostId>.mp4` (STORED), listed in an optional `videos` array, and each video-backed observation carries `videoAtMs` (refreshed on `settled()`) instead of redundant `shots/*.png`.
- `replay-v1` stays backwards-compatible: `videos`, `Video`, `Observation.videoAtMs`, and `ReplayArchive.readVideo` are additive and `screenshot` remains optional.
- `--export replay` alone removes the temporary MP4/timeline after bundling and prints only `replay: <path>`; `--export video` records `tui()` and `gui()` hosts and prints `recording: <path>` per host.
- `gui()` asks Rune to record natively: its launch manifest includes `recording: { video, fps: 30 }`, Drive offers the optional `ui.recording.finish` capability, and the finished recording is finished through `ui.recording.finish` returning Rune's already-encoded MP4 `{ path }`. Older Rune builds that do not advertise `ui.recording.finish` still connect and boot; replay falls back to `shots/*.png` observations for that host. `ImageUi.finishRecording()` returns Rune's encoded MP4 path. TUI exports keep half-second keyframes.
