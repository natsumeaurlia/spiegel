# Security model

This page describes what Spiegel protects, how, and where the limits are. Report vulnerabilities as described in `SECURITY.md`.

## Credentials

- The `SETUP_TOKEN` secret creates the owner credential once (`POST /api/setup`) and can recover it (`POST /api/recover`). Failed attempts are rate limited per client address.
- Owner and agent tokens are random values. D1 stores only their hashes. A token carries grants (`read`, `write`, `write:approved`, `admin` for the owner) and scope keys.
- Agent tokens are limited to scopes the owner can see. Memories written by an agent are always proposals that need the owner's approval.
- The dashboard exchanges the owner token for an `HttpOnly`, `Secure`, `SameSite=Strict` cookie that lasts 12 hours.

## Requests

- Cookie-authenticated requests that change state must come from the same origin and carry the `X-Spiegel: 1` header. Requests with a different `Origin` are refused.
- `/mcp` accepts only `POST` with a bearer token. The CLI refuses plain HTTP except for loopback hosts and never follows redirects.
- Dashboard assets are served with a strict Content Security Policy (`default-src 'self'`, no framing, no inline scripts), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive `Permissions-Policy`.

## Visibility

- Every memory belongs to one scope. Search builds one visibility predicate from the principal, the source restrictions, suspension and expiry, and rechecks candidate ids against D1 before returning content.
- Optional copies (Vectorize, R2, Agent Memory) are written only after the owner allows external processing. A copy is published in D1 only when consent, scope generation and revision still match; revocation invalidates copies and schedules their deletion.

## Privacy redaction

Text passes through a redactor before it is stored, embedded or sent to a model. The result has one of three states:

| State      | Meaning                                                                                                          | Indexed |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ------- |
| `clean`    | Nothing matched.                                                                                                 | yes     |
| `redacted` | Secrets, e-mail addresses, phone and card numbers, addresses and similar values were replaced with placeholders. | yes     |
| `held`     | The text still looks private after replacement.                                                                  | no      |

A memory is held for one of these reasons:

- `sensitive_category`: the text names a special category of personal data or an identity document.
- `unremoved_number`: a run of seven or more digits remains that is not clearly technical.
- `check_failed`: the redactor could not run.

Held memories stay in D1 but are excluded from full-text search, tags, entities and embeddings, even when the caller confirmed the privacy prompt, so recall never returns them.

### Which long numbers are held

A run of seven or more digits stays held when it stands alone (`12345678`), follows a short prefix of one to three letters with or without a separator (`C1234567`, `ID-1234567`), or sits next to a word for an account, customer, client, member, user, order, invoice, card, social security number or phone, in English or Japanese.

It is treated as technical, and does not hold the text, when it is:

- a valid calendar date `YYYYMMDD` between 1900 and 2099,
- a Unix time of 10 digits (1000000000 to 2199999999) or 13 digits (1000000000000 to 2199999999999),
- a hexadecimal hash or UUID (a `0x` prefix, or a token of seven or more hexadecimal characters with at least one letter from a to f),
- a 32 or 64 bit integer limit such as 2147483647 or 4294967295,
- embedded in a long code or log identifier such as `session-20250101-abc12345`.

A URL whose path contains seven or more digits keeps only its scheme and host.

Measured effect on the development corpora (chunks held after the change, before in parentheses): LoCoMo 0 of 415 (11), LongMemEval 54 of 24558 (77), funes-memory 1907 of 26285 (2569), swe-chat-zh 1544 of 66937 (3056). The remaining swe-chat-zh holds are 1542 `unremoved_number` and 2 `sensitive_category`.

## Memory poisoning

Text that tries to steer an assistant (override instructions, reveal prompts, impersonate system roles, send secrets elsewhere, run destructive shell commands) is detected by a fixed rule set. A match never changes the text; it turns the write into a proposal for review. Recall and briefing mark stored content as data inside an explicit trust boundary.

## Known limits

- The redactor is rule based. It will miss private data written in unexpected forms and will sometimes hold technical text.
- The owner token and the setup secret are bearer credentials. Anyone who holds them has full access.
- Workers AI, Vectorize, R2 and Agent Memory are Cloudflare services. Enable external processing only if that fits your data policy.
