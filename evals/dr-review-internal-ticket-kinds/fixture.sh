#!/usr/bin/env bash
set -euo pipefail

# The skill reviews against ~/.claude/skills/stories/references/ticket.md, and
# the sandboxed HOME has no installed skills, so place the repo's copy there.
# Only the reference file: a copied SKILL.md would register a second `stories`.
CASE_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$CASE_DIR/../.." && pwd)"
mkdir -p "$HOME/.claude/skills/stories/references"
cp "$REPO_ROOT/skills/stories/references/ticket.md" "$HOME/.claude/skills/stories/references/ticket.md"

cat > tickets.md <<'MD'
# Tickets: internal tool follow-ups

## US: Retry failed transcript uploads (NoteTaker desktop)

## User story
**As a** NoteTaker user,
**I want to** have a failed transcript upload retried on its own,
**so that** a call recorded on bad Wi-Fi still reaches the shared notes.

## Acceptance criteria
- [ ] A failed upload is retried within five minutes, without the user doing anything
- [ ] After three failed tries, the session list shows "Upload failed" with a Retry button
- [ ] No retry after the server rejects the file as too large

## Implementation notes
- Prior art: the existing upload queue in the desktop app.

## Verify
None

## Open questions
None

## Out of scope
- Uploading recordings, only transcripts.

## Source
Follow-up from the upload outage review.

## Bug: Summary is empty after a long call (NoteTaker)

## What happens
Summaries of calls over two hours come back empty, every time.

## Acceptance criteria
- [ ] It works

## Implementation notes
None

## Verify
None

## Open questions
None

## Out of scope
None

## Source
Reported in the team channel.
MD
