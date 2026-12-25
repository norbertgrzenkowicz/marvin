# Voice latency

Measure from the end of recorded input to the start of decoded Jacek playback. Also measure speech generation on distinct texts: replaying a cached clip would not show what a new reply costs. Use the same local commands, model and voice before and after.

Keep the original voice and Large V3. Start recognition after 200 ms of quiet in a live call but retain the 600 ms end-of-phrase rule. Discard a provisional result if the user continues. Never start a job or display speculative text. Keep dictation and browser recognition independent.

Reuse IVONA's offline server through an optional local streaming adapter. Keep one serial worker per app. A cold start or speed change may take longer. Keep the existing executable for custom installations, long messages, busy workers and failures. Bound data and process lifetimes. Avoid retaining text or audio between turns. Keep proprietary files outside the repository.

Use the existing provider and submission path. Changing model quality or skipping tool verification could lower latency but would change answers. Report measured local turn times separately from variable model and tool time.
