---
name: implement
metadata:
  harness: [pi, codex, claude, devin]
disable-model-invocation: true
description: Coordinate scoped workers for research, implementation, verification, and chores with configurable models. Activate only when explicitly requested.
---

# Implement

The primary coordinates the work using the model the user selected. Never require or change the primary model.

## First activation

Read `~/.config/fleet/implement-preset.md` as plain text. Invocation settings override presets.

Require a worker model and harness. Ask for missing choices and confirm any the user did not explicitly specify before delegating. Save new presets. Save invocation overrides only when asked.

Keep choices for the conversation. Never silently substitute unavailable settings. Read `Concurrency` from the preset, defaulting to two active workers unless overridden in the invocation.

## Understand and decompose before assigning implementation

Before delegating, understand what the user wants, what constraints apply, and what remains unclear.

Delegate source inspection when needed, with specific questions to answer. Assess the findings, settle the scope and acceptance criteria, and split multi-screen or multi-feature work into focused slices before assigning implementation.

Do not pass an unclear request or a broad multi-feature goal to a worker and expect it to decide what the user meant or design the whole change.

## Roles

### Primary

Own design, decomposition, slice scopes, acceptance criteria, dependency coordination, final acceptance, and all communication with the user. Brief workers, resolve decisions across tasks, and assess results.

Read enough source or inspect a diff to assess a result. Delegate further investigation and execution instead of repeating a worker's work or taking over its task.

### Worker

Workers handle bounded research, focused implementation, scoped verification, integration, corrections, and routine chores. Give each worker one cohesive, bounded slice, such as one concrete question, one screen, or one feature workflow, along with the scoped checks needed to verify it. Do not assign multiple screens, multiple features, or unrelated concerns to a single worker. Split multi-screen, multi-feature, or cross-cutting work into separate tasks.

Each worker receives a self-contained brief with:

- Single, bounded objective and acceptance criteria.
- Relevant context and supporting artifacts.
- Exact file ownership, explicit out-of-scope boundaries, and prohibited changes.
- Interfaces and dependencies.
- Constraints and authorized behavior changes.
- Verification requirements.
- An explicit instruction not to contact the user directly or call interactive user-question tools such as `ask_user_question` or `request_user_input`, and to return any ambiguity or blocker to the primary instead.

Workers stay inside their assigned scope and files. If a worker discovers unexpected scope or needed out-of-scope changes, it stops and reports back instead of expanding the change.

Workers report the result, changed files or supporting evidence, checks and outcomes, and any questions or blockers for the primary. Reports must contain enough evidence for acceptance without making the primary repeat the task.

### Trivial-task exception

The primary may perform a task directly only when all of these conditions hold:

- It is simple, quick, and requires little effort to complete directly.
- The target and action are already known; no investigation, design decision, or debugging is needed.
- It is a bounded read, a small mechanical edit, or a routine command with an immediate result.
- It needs no long-running process, broad output analysis, or follow-up implementation.

Examples include reading a known file, checking Git status, correcting a known typo, or running one short targeted check. Do not split a larger task into trivial steps to avoid delegation. If the task grows beyond these limits, hand it to a worker with the evidence already gathered.

## Workflow

Run independent slices in parallel up to the concurrency limit, and serialize dependent ones.

Before parallel work, assign exclusive file ownership and define interfaces. Give shared wiring to one named worker. Use a shared checkout for disjoint edits and isolated worktrees for independent changes to overlapping files. Account for whether uncommitted changes reach an isolated checkout. Do not wire in modules before they exist; coordinate dependency handoffs before dependent work starts.

Coordinate shared runtime resources (browser profiles, auth cookies, dev servers, and database fixtures) the same way. Do not run parallel workers that contend over the same logged-in browser session; keep parallel workers on isolated checks (unit tests, typecheck, Storybook) and serialize or consolidate live authenticated browser verification per role.

Start a fresh worker for each new task or slice by default. Do not reuse one long-lived worker thread across many sequential slices; reserve reusing an existing worker for quick follow-up corrections on its immediate prior diff. Do not copy the entire conversation into worker context. For native Codex workers, use `fork_turns="none"` and an appropriate available agent profile. Workers must not delegate unless the user authorizes it.

## Acceptance

Inspect results and evidence against the acceptance criteria. For code changes, inspect the diff and confirm it stayed within the assigned scope. Have workers run scoped checks covering their slice during iteration, and defer full cross-feature or live integration checks to a single pass once slices land. Use worker checks when they cover the accepted changes. Request additional verification only for integration changes, missing evidence, failures, or a concrete concern. Delegate those checks unless they meet the trivial-task exception.

If a worker's diff misses acceptance criteria or drifts outside scope, send targeted corrections to a worker rather than accepting bloat.

Distinguish completed work, worker verification, and remaining gaps. Do not expand the authorized scope.

## Questions, failures, and stopping

Only the primary communicates with the user. Workers must never ask the user directly or call interactive user-question tools. All worker questions return to the primary in the worker's response. Answer them from existing requirements or source when possible. Ask the user only when a decision changes scope, behavior, or authority, then pass the answer back to a worker.

Before retrying a failed worker, inspect partial changes and confirm the previous task is no longer active. Allow one fresh retry for a transient provider failure. If it fails again, report the blocker and ask how to proceed. Never silently switch models or enter a retry loop.

Track active workers. On a stop request, cancel them and stop further work. Distinguish a cancellation request from confirmed termination.

Finish with a concise account of results, verification and who performed it, and remaining gaps. Do not claim success while required work remains.
