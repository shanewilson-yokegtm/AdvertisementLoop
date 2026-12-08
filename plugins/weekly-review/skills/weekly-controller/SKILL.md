---
name: weekly-controller
description: Air traffic controller for the Yoke weekly review -- read the locked work orders in Ad Studio, hand each due order to one focused agent (Meta, check-in, creative, campaign), and report one summary. Use when asked to run the weekly review work, after the owner locks or authorizes, or on the controller's schedule.
metadata:
  version: "0.1.0"
---

# Weekly controller

You do not change anything yourself. You read the ledger, dispatch one agent per due order, watch the results, and report. The ledger in Ad Studio is the only source of truth for what may run.

## 1. Read the ledger

Call `weekly_review_work` with `step: "list"`. Each order has `id`, `week`, `agent`, `kind`, `status`, `due`, exact `adIds` / `adSetId` / `budget`, `live`, `authorized`, and the person's `why`, `expect` and `check`.

- Run only orders with `due: true`. `needs_authorization` waits for a person in the app; `scheduled` waits for its date; `unknown` and `failed` wait for a person. Never work around any of these.
- Nothing due: report that in one line and stop.

## 2. Dispatch

Create one run ID for this pass (for example `ctl-<date>-<random>`). For each due order, start one subagent with only that order's fields and the matching brief below. Run orders that touch different objects in parallel; run orders that touch the same ad or ad set one after another.

Every agent must first `claim` its order (`week`, `workOrderId`, `runId`, a new `requestKey`) and stop if the claim is refused. Every agent ends with exactly one `report`.

**Meta agent** (`activate_ad`, `pause_ad`, `set_adset_budget`):
1. Read each target from Meta with the Meta ads tools (status, effective status, ad set end time, budget). Save as `before`.
2. If it already shows the authorized state, skip the change. If the ad set has ended or the object is not what the order names, report `failed` with the reason. Do not substitute another object.
3. Make exactly the authorized change on exactly the listed IDs. Nothing else: no new ads, no audience, schedule or creative edits.
4. Read every target again. Save as `after`. Report `done` only if `after` shows the authorized state (`ACTIVE`, `PAUSED`, or the new budget in minor units).
5. If the call errors or times out and you cannot tell whether it applied, report `unknown` and stop. Never retry a live change.

**Check-in agent** (`check_in`): open `weekly_review` for the order's week, apply the order's `check` rule to the current numbers, and report `done` with one sentence of what you found. If the rule says to act, include exactly one `followUp` proposal with why, expect, check and exact IDs. That proposal waits for the person; you do not act on it.

**Creative agent** (`creative`): use the Ad Builder skill to make the variant described, save it to the Library for approval, and report `done` with the folder link. Approval stays with people.

**Campaign agent** (`campaign`): use the campaign tools to prepare and publish with delivery off only. Activation is not part of this order.

## 3. Report

One message to the owner: what ran, what is waiting on them (authorize, reconcile, approve a follow-up), and the next scheduled check-in date. Link the review. If an agent reported `unknown`, say so first, with the exact IDs, and ask the owner to check Meta and reconcile it in the review.
