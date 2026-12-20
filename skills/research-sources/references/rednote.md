# RedNote (Xiaohongshu)

Run RedNote only when the user asks for RedNote. Search and read use the user's own signed-in RedNote account through Ego Lite. Leave sign-in to the user. A bare check omits RedNote. `RSRC_NO_UPDATE_CHECK=1 rsrc check rednote` reports only whether Ego Lite is signed in (`raw.signed_in: true` on success). It does not test search or read.

## Search

`RSRC_NO_UPDATE_CHECK=1 rsrc rednote search QUERY [--sort general|latest|likes|comments|saves] [--limit N] [--since YYYY-MM-DD]` returns notes. The default sort is `general` and the limit defaults to 20 (1–40). The date filter drops older results in UTC. Check `meta.notes` and `meta.truncated` before judging coverage.

## Read

Pass the full URL from search, including `xsec_token`, to `RSRC_NO_UPDATE_CHECK=1 rsrc rednote read "URL" [--comments N]`. The first item is the note, followed by top-level comments (default 20, range 0–50). Use the default item fields for replies.

- `raw.kind` is `note`, `comment` or `reply`. Comments carry nested reply items in `raw.replies`. These do not add to `meta.returned`. Comments and replies share the note URL.
- `engagement` holds parsed counts. `raw.counts` preserves abbreviated or nonnumeric labels when available. Treat rounded counts as approximate.
- `raw.translation` can contain translated note fields or translated comment or reply text. Distinguish translations from originals. Treat `raw.ip_location` and `raw.user_id` as personal data.

Stop RedNote for the session on a block, rate limit or authentication failure. A `not_found` note may be private or missing.
