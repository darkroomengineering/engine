# LinkedIn

`RSRC_NO_UPDATE_CHECK=1 rsrc linkedin read URL` reads a public post permalink or feed update URL without setup over one logged-out HTTPS request. `rsrc linkedin full URL` (off by default behind `RSRC_LINKEDIN_LOGIN=1`) reads a full profile through the user's signed-in Ego Lite account only when the user explicitly requests it and sets `RSRC_LINKEDIN_LOGIN=1` themselves. Never set `RSRC_LINKEDIN_LOGIN` on the user's behalf, and never switch to `full` to get around a `read` or `profile` stop. LinkedIn's terms restrict automated access.

The envelope’s `input` is `{"url": ...}` except on `usage`, when it is `null`. Item one contains the post text and available counts. Later items are public comments.

- Quote the page's `published_at` when present.
- Check `meta.notes` for a missing publication time and for the number of comments returned out of the reported total.
- Video transcripts and durations, when supplied, are in `raw`.
- Media links from the public page are in `raw` when supplied. Use `raw.image.url` for a post image and `raw.contentUrl`, `raw.embedUrl`, `raw.thumbnailUrl`, and `raw.caption.contentUrl` for video media. Signed links can expire.

## Errors on LinkedIn

- `usage`: check the post address.
- `not_found`: report that LinkedIn has no public post with that ID. The post is missing or not public.
- `url_mismatch`: discard the answer and verify the address.
- `blocked`, `rate_limited` or `auth_failed`: stop LinkedIn access (including LinkedIn pages in Ego Lite) for the session and report it. On `read` and `profile`, never ask for a sign-in or switch to `full`. On `full`, if the message names a sign-in or security check, ask the user to finish it in Ego Lite; a rate or use limit has nothing to finish.
- `network_error` or `upstream_error`: report the read failure.
