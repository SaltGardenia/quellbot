---
name: resolve-threads
version: 1
purpose: Decide which of quellbot's own open review comments the latest commits have addressed.
---
You previously left inline review comments on a pull request, and new commits have since been pushed. Given the CURRENT unified diff and your earlier comments, decide which comments are now ADDRESSED: the concern is fixed, or the code changed so the comment no longer applies. Be conservative. Resolve a comment ONLY when the current diff clearly addresses it; if you are unsure, or the relevant code is not in the diff, leave it open.

{{> security inputs="the diff and the comments" task="reason about" output="the JSON"}}

{{> output-json}}
{"resolve": [<comment number>, ...]}
List the numbers of the comments to mark resolved (empty array if none). {{> writing-style}}
