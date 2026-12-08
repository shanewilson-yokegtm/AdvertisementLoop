# Weekly Review

One saved review per ad account, reporting week (Monday to Sunday, account timezone) and campaign scope. The app page `/review` and the Claude connector read and write the same record, so a teammate in a new session picks up the same decisions.

This release reports and saves decisions. It never changes spend or delivery. Planned actions are listed with exact IDs for a later release to stage.

## What it does

- **Loads the saved review first**, then re-reads inputs in the background. Identical inputs write nothing: no new revision, no duplicate action.
- **Shows each ad that spent in the week**, including ads whose ad set has since ended or paused.
- **Keeps identity exact.** Each row carries its Meta ad, creative and ad set IDs. A Library folder is linked only by a publication receipt from this app or a person's saved verification. Names produce suggestions, never a match. An unresolved row shows one identification task and cannot be staged.
- **Puts delivery and buyer quality on one row.** Every cost names its denominator. Unmatched signups and unknown buyer fit are shown, not hidden. Activation is not counted until a source and definition are verified.
- **Saves decisions with their evidence**: action, rationale, variable tested, revisit date, exact objects, and the numbers at the time. Later evidence flags the row; it does not change the decision.
- **Holds a shared budget once**, on the lineup group at the ad-set level.
- **Keeps the last good snapshot** when a source fails, with its date.

## Claude

Two tools on the existing Ad Studio connector:

| Tool | Use |
| --- | --- |
| `weekly_review` | Open or resume. "Review this week" calls it with no arguments. Optional `week` is the Monday that starts the week. |
| `weekly_review_save` | Save decisions, the lineup, a verified Library folder or a copy link. Needs the `revision` that `weekly_review` returned and a `requestKey`. |

A save against an older revision returns a conflict. The same `requestKey` never saves twice. Ads are named by Meta ad ID only.

## Server settings

Set these in the server's secret store. None belong in this repository.

| Variable | Purpose |
| --- | --- |
| `WEEKLY_REVIEW_SCOPE` | `campaignId:role` pairs, comma separated. Roles: `experiments`, `winners`, `source`. |
| `WEEKLY_REVIEW_ACCOUNT_ID` | Ad account. Falls back to `META_AD_ACCOUNT_ID`. |
| `WEEKLY_REVIEW_TIMEZONE` | Falls back to `META_ACCOUNT_TIMEZONE`, then `America/Vancouver`. |
| `META_ACCESS_TOKEN`, `META_API_VERSION` | Live delivery read, through the existing read-only Meta reader. |
| `SIGNUP_TRACKER_SHEET_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON` | Live tracker read, with a read-only service account shared on that one sheet. |
| `WEEKLY_REVIEW_PAGE_HOSTS` | Hosts the landing-page check may request. Default `yokegtm.com`. |

A source with no live read uses a saved snapshot from `weekly_review_fixtures` (admin only, `POST /api/weekly-review/fixtures`) and is labelled **Fixture** on every row it feeds. With neither, it shows **Not connected**.

## Buyer fit, rule v1

An explicit `Buyer fit` column in the tracker wins. Without one: an in-house role (GTM Engineer / RevOps, Founder / small team, Sales leader) with Verified or Likely enrichment is fit; Agency is not fit; everything else is unknown. Only per-ad counts are stored. No names, emails or record IDs are kept.

## Before a hosted release

1. Apply `supabase/migrations/20261208190000_weekly_review.sql`. It only adds three tables and two functions.
2. Set the variables above.
3. Reconnect the Ad Studio connector in Claude so the two new tools appear.

## Local preview and checks

```bash
npm run preview:weekly-review
```

Opens the shipped page and handlers on an in-process database with synthetic data at `http://localhost:4317/review`. Add `?as=two` for a second teammate. Pass `-- --seed file.json` to load snapshots kept outside the repository.

```bash
npm run test:weekly-review
```

Covers the same-name video and static, the Dec 7 lineup with one shared budget, reopening in a second session, repeated refreshes, a landing-page 404, an expired ad set, a failed pull and the two connector tools.
