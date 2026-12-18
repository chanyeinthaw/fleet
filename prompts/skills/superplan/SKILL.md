---
name: superplan
description: Use when the user asks for a plan, design, or approach before implementing a feature or change, asks how you would build something, or asks to revise a plan you wrote.
metadata:
  harness: [pi, codex, claude, devin]
---

# superplan

Start with `# <plan title>`, then a `TLDR;` block. The TLDR lets the user check scope without reading the plan to the end:

- 1–3 bullets on what changes and where.
- A `Beyond the request:` bullet listing every feature, behavior, or refactor the user did not explicitly ask for, each one cut-able. Write `Beyond the request: none` when there is nothing. This bullet is required.
- A bullet for any decision waiting on the user.

```markdown
# Server-side plan search

TLDR;
- Replace client-side filtering with FTS5 search over plan titles and bodies.
- Touches `src/plans/repo.ts`, `PlanList`, and one new migration.
- Beyond the request: highlighted match snippets in results (`SearchSnippet`).
- Needs a decision: rank by relevance or by last updated.
```

Every item under `Beyond the request` must appear in the plan's sections as well, so the user can cut it by name.

Rules:

- After the TLDR, pick the sections that apply from the table below. Use one `##` heading per section, named as in the table. Never write "N/A" or an empty section.
- Order sections however makes this change easiest to follow. When no order stands out, use the table's order: coarse to fine, with decisions first.
- Start every diagram section with one line that says what to notice in its block: what changes and why. The block carries the detail, so don't restate it. Add no other prose.
- Use real file paths, symbol names, and props from the repository. Never use placeholders like `foo` or `Component`.
- Keep only the files, calls, props, and states needed to make the change clear.
- A diff shows change against a shape the reader needs to see. Keep unchanged context lines (prefixed with a space) around every change, so the reader sees where the change sits: the parent call, the owning component, the enclosing type.
- When most of a block is new, show the whole target shape as a plain code block (`ts`, `tsx`, `sql`) instead of a wall of `+` lines.
- Use Mermaid only when the interaction is too complex for an indented tree: several actors, async hops, or a state machine.

## Sections

| Section | Include when | Block |
|---|---|---|
| Decisions needed | a fork needs the user's input | numbered list |
| File tree diff | the change touches more than one file | `diff` tree |
| Contract diff | an exported signature, API route, or schema changes | `diff` |
| ERD diff | the database changes | `mermaid` erDiagram |
| Call stack diff | the runtime path changes | `diff` tree |
| Behavior diff | the logic is not obvious | `diff` pseudocode |
| Component tree diff | the UI changes | `diff` JSX tree |
| Dependency edges | imports between modules or packages change | `diff` |
| Out of scope / Verification | scope needs fencing or the check is not obvious | list |

## Templates

### Decisions needed

The 1–3 forks, one line each: the question, the options, and your recommendation with the reason.

```markdown
## Decisions needed

1. **Ranking.** `bm25()` relevance, or `updatedAt` order with filtering only? Recommend `bm25()`: titles alone already sort by recency.
2. **History.** Index every revision, or only the latest body? Recommend latest only: revisions are read through `?since=`.
```

### File tree diff

A `diff` block drawn as a tree with `├──` / `└──` / `│` guides. Keep it shallow: show only changed paths, the folders that hold them, and the unchanged siblings needed to see where each change sits.

The first column is the diff marker: `+` for added paths, `-` for deleted paths, and a space for everything else. After the path, put aligned columns for the status letter (`A` added, `M` modified, `D` deleted), the estimated `+N −M` line counts, and what the path owns, after ` # `. Show a rename as a deleted line followed by an added line marked `(renamed from <old>)`. Mark a new folder with `+` on the folder line and on every line under it.

````markdown
## File tree diff

Search moves to the server: one new module, the client filter goes away, and `fetcher.ts` becomes `http.ts`.

```diff
  src/
  ├── plans/
  │   ├── repo.ts                M  +31 −4   # searchPlans() over plans_fts
+ │   └── search.ts              A  +40      # FTS query escaping
  ├── components/
  │   ├── PlanList.tsx           M  +18 −9   # query input, renders results
+ │   ├── SearchSnippet.tsx      A  +22      # highlighted excerpt
- │   └── PlanFilter.ts          D  −14      # replaced by server search
  └── lib/
-     ├── fetcher.ts             D  −9
+     └── http.ts                A  +12      (renamed from fetcher.ts)
```
````

### Contract diff

Signatures at module boundaries: exported functions, types, API routes, schemas. Start each block with a comment naming the file. Keep the unchanged fields and parameters around each change.

````markdown
## Contract diff

`listPlans` takes an optional query, and each result gains a match snippet.

```diff
 // src/plans/repo.ts
-export const listPlans = (): Promise<PlanSummary[]>
+export const listPlans = (query?: string): Promise<PlanSummary[]>

 export type PlanSummary = {
   id: string;
   slug: string;
   title: string;
+  snippet: string | null; // null when query is empty
 };
```
````

When a module is new, show its whole public shape instead:

````markdown
```ts
// src/plans/search.ts
export const escapeFts = (query: string): string
export const searchPlans = (db: Db, query: string): Promise<PlanSummary[]>
```
````

### ERD diff

A Mermaid `erDiagram` showing the new or changed tables, plus the existing tables they relate to. Follow it with one line about the migration and any backfill.

````markdown
## ERD diff

A new FTS5 table mirrors plan titles and bodies, keyed by `plans.rowid`.

```mermaid
erDiagram
  plans ||--|| plans_fts : "rowid"
  plans {
    text id PK
    text title
    text body
  }
  plans_fts {
    text title "new, FTS5"
    text body "new, FTS5"
  }
```
````

### Call stack diff

The runtime call tree from the entry point down, drawn with `├──` / `└──` guides inside a `diff` block, outermost call at the top. Put each frame's `file:line` (or file) in an aligned column on the right. Keep the shared frames above and below the change as context, so the reader sees where the paths split. Mark failures with `✗` and server or async hops with a trailing `# note`.

````markdown
## Call stack diff

Search moves from client-side filtering to a debounced server call; unbalanced quotes fail inside `searchPlans`.

```diff
  PlanList onChange               src/components/PlanList.tsx:42
- └── filterPlans                 src/plans/filter.ts:8
+ └── searchActor.send            src/machines/search.ts:31
+     └── getPlanList             src/server/fns.ts:24     # server fn, debounced 200ms
+         └── listPlans           src/plans/repo.ts:88
+             └── searchPlans     src/plans/search.ts:12
+                 └── ✗ FtsSyntaxError on unbalanced quotes
```
````

For several actors or async hops, use a Mermaid `sequenceDiagram` instead.

### Behavior diff

Before/after pseudocode as a `diff`, shaped as `on(event)` with the conditions spelled out.

````markdown
## Behavior diff

Short queries skip the server, and a new query cancels the one in flight.

```diff
 on(query change)
-  filter loaded plans by title or project
+  if query is shorter than 2 characters
+    show all plans, newest first
+    return
+  cancel the pending request
+  fetch matches ranked by relevance
   render results
```
````

### Component tree diff

A JSX tree as a `diff`. Put the file path after each component that changes, list the hooks that own state on their own lines, and keep the parent and sibling components as context.

````markdown
## Component tree diff

`PlanList` hands its query state to a search machine and renders a snippet per result.

```diff
 <AppShell> (src/components/AppShell.tsx)
   <PlanList> (src/components/PlanList.tsx)
-    useState(query)
+    useActor(searchMachine)           # owns query, debounce, request
     <input type="search" />
     <PlanLink>
+      <SearchSnippet /> (src/components/SearchSnippet.tsx)
   <main>
```
````

### Dependency edges

Only new or removed import edges, as a `diff` of `from → to` lines.

````markdown
## Dependency edges

The list now depends on the search machine instead of the local filter.

```diff
+ src/components/PlanList.tsx → src/machines/search.ts
+ src/plans/repo.ts → drizzle-orm (sql`` for MATCH)
- src/components/PlanList.tsx → src/plans/filter.ts
```
````

### Out of scope / Verification

One line each. Verification lists existing tests and runtime checks, not new test files.

```markdown
## Out of scope / Verification

- Out of scope: bulk import, undo.
- Verification: run the repo's existing typecheck and tests; start the dev server and exercise the changed flow once.
```

### Other fences

Use language fences (`ts`, `tsx`, `sql`, `sh`, `json`, …) for the full target shape of new code.
