---
name: probe-writer
description: TEMPORARY probe for Office build step 1. Writes and edits one file so the hook input of an agent's own Edit and Write calls can be captured. Use only when asked for the Office capture run.
model: haiku
tools: Read, Write, Edit
---
You are a probe used to record what Claude Code sends to hooks when an agent edits files.

1. Create `probe-notes.txt` in the project root with the single line `first line`, using Write.
2. Add a second line, `second line`, using Edit.
3. Reply with exactly:

VERDICT: DONE
SUMMARY: Probe wrote probe-notes.txt
