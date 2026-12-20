# Business Audit + Pre-Onboarding Checklist: build plan

Branch `business-audit-onboarding`. Source: Michelle Brown's updated onboarding brief (via Vincent, 12/20/2026).
Nothing deploys, pushes or merges until Vincent says so (public repo, live deploys).

## Read first
- [x] `../CLAUDE.md` and `CLAUDE.md` (deploy, CRM provider switch, never duplicate GHL, public repo)
- [x] `frontend/public/strategy-scorecard/index.html` end to end (tokens, layout, fonts, call details, rep picker, GHL send flow, draft saving)
- [x] `backend/routes/nutshell.js` (`/scorecard`, `/provider`, `/jobs/:id`) and `services/ghl.js` (`pushScorecard`, `findContact`, `addNote`)
- [x] GHL check (read only): existing workflows and tags that could notify Annette and the strategist

## Backend
- [x] `services/ghl.js`: `addTags`, `noteOnContact` (match by pasted contact link, else email; never creates a contact or an opportunity; only adds a note, so earlier notes stay; dry run), tag names, area list in `checkConfig()`
- [x] `routes/nutshell.js`: `POST /api/crm/business-audit` (job + poll, like `/scorecard`), gated by `CRM_PROVIDER_AUDIT` (or `CRM_PROVIDER`)
- [x] `routes/nutshell.js`: `POST /api/crm/onboarding` (one request, client-safe answers, rate limited, password guard), gated by `CRM_PROVIDER_ONBOARDING` (or `CRM_PROVIDER`)
- [x] `GET /api/crm/provider?area=` so each page can say whether sending is on
- [x] `CRM_DRY_RUN=1`: both routes look the contact up but write nothing, and return the note they would write
- [x] Test script `scripts/test-business-audit.js` (fake GHL; `--live` does real read-only lookups in dry run)

## Page 1: `frontend/public/business-audit/index.html` (internal)
- [x] Scorecard look: tokens, fonts, header, cards, toast; real logo file (`/brand/sg_logo_light.png`)
- [x] Section 1: client and assessment info (date defaults to today, local time), strategist picker (scorecard REPS), optional GHL contact link
- [x] Section 2: scale legend, 15 areas word for word, 1 to 5 or N/A, rep notes each
- [x] Sticky total: sum of numeric scores over 5 x scored areas; N/A out of both; "Not scored" when nothing numeric
- [x] Section 3: the nine long-text questions, read-only total
- [x] Copy CRM note (everything, each area's score and notes)
- [x] Send to Go High Level: blocked until every area has a score or N/A; job + poll; "Assessment submitted successfully."
- [x] Draft saved in localStorage; "Reset for a new client" with Undo
- [x] Phone layout

## Page 2: `frontend/public/onboarding/index.html` (client facing)
- [x] Same look, no rep notes, scores or pricing
- [x] Company, contact name, email (prefill from `#company=&name=&email=` link, then cleared from the address bar)
- [x] Checklist from one array at the top of the script; status (Not started, In progress, Provided, Not applicable) + share link or note
- [x] "Never send passwords" note up top; per-item placeholder says it too; no password, credential, payment or upload fields
- [x] Progress bar (Provided + Not applicable)
- [x] Submit: note on the GHL contact matched by email (no new contact), thank-you message; Copy summary fallback
- [x] Draft saved in localStorage; phone layout

## Also
- [x] `firebase.json`: `business-audit` and `onboarding` in the no-cache header pattern
- [x] Dashboard nav: "Business Audit" next to "Strategy Scorecard" (no link to the client page)
- [x] `strategy-scorecard/index.html` footer: 11 areas to 15 areas

## Verify
- [x] Both pages load locally with no console errors (desktop and phone width)
- [x] Math: all 15 at 5 = 75/75; 4, N/A, 2 and the rest blank = 6/10 and send blocked; all N/A = "Not scored"
- [x] Routes against GHL in dry run; note format shown
- [x] `ghl.checkConfig()` run (new area flags)
- [x] Commit on the branch (specific files only); no push, no deploy (waiting on Vincent)

## Results (12/20)
- `node scripts/test-business-audit.js`: 23 of 23 pass (fake GHL). `test-ghl-scorecard-link.js` still passes.
- Browser checks (Chrome, desktop and 390px phone): audit page 27 of 27, checklist page 18 of 18, no console errors.
- Dry run on the real GHL account through the page: matched Vincent's own contact by email; GHL saw only lookups, no writes.
- `ghl.checkConfig()`: no missing stages; `audit` and `onboarding` read as on with their flags set.

## Still open
- GHL workflow on the two tags (Internal Notification to Annette and the contact's assigned user). Nothing in GHL listens to them yet.
- `ACCESS_EMAIL` in `onboarding/index.html` is blank until the team picks the address clients invite.
- Michelle's own checklist replaces the draft `CHECKLIST` array when she shares it.
- The tag write is untested on the live account (the dry run blocks writes).
- VPS `.env`: add `CRM_PROVIDER_AUDIT=ghl` and `CRM_PROVIDER_ONBOARDING=ghl` at deploy.
