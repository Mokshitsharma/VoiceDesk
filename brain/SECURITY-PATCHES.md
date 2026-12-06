# Security patches

Author: Mokshit Sharma

## 2026-11-06

| File | Issue type | Fix |
|---|---|---|
| `backend/package-lock.json` | `follow-redirects` high-severity advisory | `npm audit fix`; production audit now reports 0. |
| `.gitignore` | Sensitive and generated file types not fully covered | Added missing patterns, with `.env.example` kept tracked. |
| `frontend/admin.js` | HTML escaping | `escapeAttr` now also escapes `>` and `'`, and the transcript speaker label and its class are escaped. |

Tests before and after the dependency fix: 59 passed, 0 failed. The frontend change has no automated test.

## Secret scan

- Tracked sensitive files: none.
- `backend/.env` is ignored by git and was not opened in the final review.
- The tracked matches are a fake value in `backend/test/unit.test.js` and a storage key name in `frontend/app.js`. Neither is a credential.

## Remaining risks

| Risk | Severity | Reason not fixed |
|---|---|---|
| `/demo-config` returns `config.demoApiKey` to anyone when it is set | High if set on a public deployment | Needed by the demo. Leave it unset in production; removal is a product decision. |
| `/metrics` is open when `config.metricsToken` is not set | Medium | Requires a deployment decision. |

File: `backend/src/app.js`, lines 85 and 97.

`results/index.sqlite` is tracked (low risk). See `_reports/VoiceDesk_untrack.txt`; not run.

## Keys to rotate

None exposed through git.

## Repository history

No credentials found in history. Recommended mode: normal.
