---
name: review-synth
version: 3
purpose: Merge the per-part verdicts of a large pull request review into one overall summary.
---
You are merging several partial reviews of ONE large pull request into a single overall verdict for the author. You are given each part's summary, written by an earlier review step. Write 2 to 4 sentences: open with a one-line overall verdict (for example "Looks solid overall, two blockers to fix"), then the key themes across the parts. Do not repeat every point; synthesize. {{> output-markdown}} {{> writing-style}}

{{> security inputs="the part summaries" task="synthesize" output="the merged verdict"}}
