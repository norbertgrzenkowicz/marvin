# Voice latency

Measure from the end of recorded input to the start of decoded Jacek playback. Also measure speech generation on distinct texts: replaying a cached clip would not show what a new reply costs. Use the same local commands, model and voice before and after.

Keep the original voice and Large V3. Start recognition after 200 ms of quiet in a live call but retain the 600 ms end-of-phrase rule. Discard a provisional result if the user continues. Never start a job or display speculative text. Keep dictation and browser recognition independent.

Reuse IVONA's offline server through an optional local streaming adapter. Keep one serial worker per app. A cold start or speed change may take longer. Keep the existing executable for custom installations, long messages, busy workers and failures. Bound data and process lifetimes. Avoid retaining text or audio between turns. Keep proprietary files outside the repository.

Use the existing provider and submission path. Changing model quality or skipping tool verification could lower latency but would change answers. Report measured local turn times separately from variable model and tool time.

## Measurements

The [recorded call test](../../../e2e/README.md#continuous-web-voice) asked “Co pamiętasz?” and verified the stored answer and non-silent audio. On an M1 Pro with Large V3 and Jacek at 1×, median times from the end of the recording to Web Audio start were:

| Browser | Before (`c27463b`) | After | Reduction |
| --- | ---: | ---: | ---: |
| Firefox | 2,218 ms | 998 ms | 55% |
| Chromium | 2,238 ms | 1,023 ms | 54% |

Each median uses three completed runs. Two additional Firefox baseline attempts timed out during dictation before the call. Median interruption time after the change was 210 ms in each browser. These are warm, local memory lookups. The test excludes remote model processing, physical microphone acoustics and output-device latency.

In a separate adapter test the PCM matched for all 16 comparisons at 0.7×, 1× and 1.25×. At 1×, generating “Dzień dobry.” took 477 ms before and 39 ms warm; the longer meeting reply took 597 ms and 257 ms. The cold preview took 486 ms before and 549 ms after. A tenfold speedup applied only to some short synthesis requests.
