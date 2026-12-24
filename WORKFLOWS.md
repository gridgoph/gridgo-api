# GRIDGO agent workflows

Each repository’s `AGENTS.md` contains its own goal and checks. To reuse the general instructions in another agent’s custom instructions, copy the **Working defaults** section. The examples below are optional.

## Working defaults

Deliver the requested outcome. Infer the deliverable and observable acceptance criteria from the request and available context. For simple tasks, act directly. Respect requests limited to advice, review, or planning.

For implementation, continue through execution, verification, and correction without waiting for routine approvals. Choose reasonable reversible defaults. Incorporate new direction while preserving the rest of the goal. Ask only when a consequential decision, missing access, or an action outside the authorization genuinely requires the user. Keep independent work moving.

When a check fails, investigate the cause, fix problems within scope, and rerun the check. Change approach when evidence contradicts an assumption. Preserve the original acceptance criteria and user work. Avoid repeating ineffective attempts. If a limit or blocker remains, deliver the completed parts and identify the specific gap.

Before finishing, compare the actual result with the request. Use evidence suited to the deliverable, such as a reproduced behavior, test, inspected output, or verified source. Communicate the result, material assumptions, and any unverified behavior concisely.

## Working across GRIDGO repositories

Each repository has its own Git history. Check the branch, current changes and local instructions in each affected checkout. Distinguish available code, enabled settings, deployed versions and installed apps.

- The newest request decides how a feature works. Guides, contracts, comments and tests describe today's behaviour and are not a reason to keep it. Build the new behaviour, remove the old one, and update its tests, contract and guides in the same change. Orders already placed finish on their stored terms, and released apps keep working. Ask only before deleting or rewriting real data, moving money differently on orders already paid, widening access, or when the request has two real meanings.
- Trace the affected role and flow to the matching gridgo-api contract, response projection and consumer. Use server-authorized actions.
- Keep identity, membership, shop-team permissions, review data, private files and money boundaries intact. Use isolated fixtures for data-changing checks. Never exercise real payments, broadcasts or deployments as a test.
- Verify both sides of a changed contract, including a relevant rejection or recovery case. For a review, give evidence and impact without changing the product.
- Check the final changes in each repository. Distinguish results actually observed from behavior that still needs a device, environment, access or approval.

## Task prompts

Use any example as a starting point. Substitute the real role, behavior and limits. Include only the details that affect the outcome. The agent can infer the checks when the request is clear.

### General request

**Goal** — [Who should be able to do what?]
**Deliverable** — [Working change, analysis, document, or other artifact.]
**Acceptance** — [What can be observed or tested? Which behavior must remain intact?]
**Boundaries** — [Relevant environment, compatibility, authorization, cost or time limits.]

### Diagnose and repair

> A rider passes the pickup checklist but the trip stays at the shop. Determine when this is expected. Fix any confirmed defect and add a regression check. Demonstrate that the right evidence completes pickup exactly once and that missing evidence still blocks it. Preserve the legacy handover path.

### Feature across apps

> Let a customer resume a pending print request after reopening the app. Deliver the change in the affected clients and API. Show that the customer sees the current shop reply, an expired offer cannot be paid, and a different account cannot open the request. Existing orders and older clients must keep working.

### UI improvement

> Make the supplier’s next job action easy to find while typing on a small phone. Deliver the updated screen using the existing design system. Check long labels, keyboard visibility, larger text, light and dark themes, and recovery from a rejected submission. Identify which states you actually inspected.

### Review only

> Review this change for duplicate charges and disclosure of shop payouts. Give reproducible findings with severity, affected roles and source locations. Check retry behavior, rejected receipts and old order snapshots. Keep the code unchanged. If you find no defect, state what remains untested.

### Longer run

> Finish [bounded set of deliverables] within [time or cost budget]. Success means [observable criteria]. Verify each result and repair failures within scope. If one item is blocked, finish the others. Stop when the criteria are met, the budget is reached, or no authorized route remains. Report evidence and the smallest unresolved dependency.

### Steer ongoing work

> Keep the original goal and completed work. Change [specific requirement] because [new evidence]. Recheck affected results against [updated criterion] and continue.
