---
name: weekly-brief
description: Write the Monday weekly review brief for the Yoke V3 Meta campaigns -- two paragraphs of analysis and explained proposals saved to the shared review in Ad Studio -- then tell the owner it is ready. Use for the Monday scheduled run, or when someone asks to write, redo or resume this week's brief.
metadata:
  version: "0.1.0"
---

# Weekly brief

The person reads this on Monday morning and decides in about 15 minutes. Write for that: the answer first, numbers in every sentence that matters, nothing they need to scroll for.

## 1. Open the review

Call the Yoke Ad Studio tool `weekly_review` with no week (last completed Monday to Sunday). It re-reads Meta, the signup tracker, the Library and the landing pages, and returns one packet with `revision`, `sources`, `totals`, every candidate with exact IDs, `previousWeek`, and `brief` if one exists.

- A source with status `failed` or `not_connected`, or mode `fixture`, is named in the first paragraph with how old it is. Never present a snapshot as live.
- If `brief.proposals` has anything `locked`, the week is already decided: do not rewrite it. Report that and stop.
- If the tool is missing, say so in the message to the owner (step 4) and include a short text summary from whatever read-only data you can reach. Say plainly that nothing was saved.

## 2. Decide what to propose

Buyer quality is **who gets through to the platform**. That data is not reported yet, so you do not know which signups are buyers. Do not label a signup or an ad fit, not fit or likely buyer, and do not infer quality from self-reported role, title or enrichment. Those are recorded facts, not a verdict.

Until platform data is reported, decide on what is measured: cost per signup (spend / tracker signups) and cost per formfill (spend / Meta formfills). Say plainly in the analysis that these are lead-cost numbers and that buyer quality is pending. Activation is never counted.

Then propose the fewest actions that change the outcome:

| Kind | Use when | Live |
|---|---|---|
| `activate_ad` | A paused ad in a live ad set should get spend | Yes |
| `pause_ad` | A delivering ad is spending on people who are not buyers | Yes |
| `set_adset_budget` | The shared ad-set budget should change | Yes |
| `check_in` | The data is not in yet: name the date and the rule | No |
| `no_change` | Something is working; say what to compare and when | No |
| `creative` | A winner needs a variant or an angle is exhausted | No |
| `campaign` | New approved ads should go into a campaign, delivery off | No |

Rules:
- Exact Meta IDs only, from the packet. A Winners copy has its own ad ID; target the copy that actually runs, not the source ad.
- Never propose turning on an ad whose ad set has ended. It is refused, and it would not deliver.
- Ads whose ad sets ended and need nothing are not proposals. Mention them in one clause.
- Every proposal says **why** (with the numbers), **what it should do** (the expected effect, and that shared budgets mean no extra spend when true), and **how we'll know** (a date and a threshold). Give `checkOn` whenever there is a date: it becomes a check-in work order.
- Three to five proposals is normal. A week with nothing to change gets one `no_change` that says what to watch.

## 3. Save the brief

Call `weekly_review_brief` with the packet's `revision`, a new `requestKey` (reuse it if the response is lost), `analysis` as two paragraphs, and the proposals.

- Paragraph 1: what happened -- spend, signups, cost per signup, and the one comparison that matters most. Note that buyer quality is pending.
- Paragraph 2: what you propose and why, in the same order as the cards.
- Write `--`, never an em dash. Plain words, no hype.

A `conflict` means the review changed: open it again and redo step 3. A `422` names the bad ID or missing explanation: fix it, do not drop the proposal silently.

## 4. Tell the owner

Send one Slack DM to the review owner (the scheduled task names them): under 60 words, the headline number, how many proposals, how many are live changes, and the review link from the packet's `appUrl`. Do not post in a channel. Do not approve, lock or authorize anything.
