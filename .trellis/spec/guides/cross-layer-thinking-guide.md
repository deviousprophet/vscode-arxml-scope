# Cross-Layer Thinking Guide

> **Purpose**: Think through data flow across layers before implementing.

---

## The Problem

**Most bugs happen at layer boundaries**, not within layers.

Common cross-layer bugs:

- API returns format A, frontend expects format B
- Database stores X, service transforms to Y, but loses data
- Multiple layers implement the same logic differently

---

## Before Implementing Cross-Layer Features

### Step 1: Map the Data Flow

Draw out how data moves:

```
Source → Transform → Store → Retrieve → Transform → Display
```

For each arrow, ask:

- What format is the data in?
- What could go wrong?
- Who is responsible for validation?

### Step 2: Identify Boundaries

| Boundary              | Common Issues                     |
| --------------------- | --------------------------------- |
| API ↔ Service         | Type mismatches, missing fields   |
| Service ↔ Database    | Format conversions, null handling |
| Backend ↔ Frontend    | Serialization, date formats       |
| Component ↔ Component | Props shape changes               |

### Step 3: Define Contracts

For each boundary:

- What is the exact input format?
- What is the exact output format?
- What errors can occur?

---

## Common Cross-Layer Mistakes

### Mistake 1: Implicit Format Assumptions

**Bad**: Assuming date format without checking

**Good**: Explicit format conversion at boundaries

### Mistake 2: Scattered Validation

**Bad**: Validating the same thing in multiple layers

**Good**: Validate once at the entry point

### Mistake 3: Leaky Abstractions

**Bad**: Component knows about database schema

**Good**: Each layer only knows its neighbors

### Mistake 4: Every Consumer Parses The Same Payload

**Bad**: A command reads JSONL events and casts fields inline:

```typescript
const thread = (ev as { thread?: string }).thread;
const labels = (ev as { labels?: string[] }).labels;
```

This looks local, but it means every consumer owns a private version of the
event contract. The next field change will update one command and miss another.

**Good**: Decode once at the event boundary, then export typed projections:

```typescript
if (!isThreadEvent(ev)) return false;
return ev.thread === filter.thread;
```

**Rule**: For append-only logs, JSON streams, RPC payloads, or config files,
create one owner for:

- event / payload type definitions
- type guards and normalization from `unknown`
- metadata projections used by UI commands
- reducers that replay state from the source of truth

Rendering code may format fields, but it must not redefine the payload contract.

---

## Checklist for Cross-Layer Features

Before implementation:

- [ ] Mapped the complete data flow
- [ ] Identified all layer boundaries
- [ ] Defined format at each boundary
- [ ] Decided where validation happens

After implementation:

- [ ] Tested with edge cases (null, empty, invalid)
- [ ] Verified error handling at each boundary
- [ ] Checked data survives round-trip
- [ ] Checked that consumers import shared decoders / projections instead of
      casting payload fields locally
- [ ] Checked that derived state points back to the source event identifier
      (`seq`, `id`, `version`) instead of inventing a second cursor

---

## Runtime-Parsed Workflow Docs

`.trellis/workflow.md` is both human documentation and runtime input. It is parsed by:

- `.opencode/plugins/inject-workflow-state.js` for `[workflow-state:STATUS]` blocks
- `.trellis/scripts/common/workflow_phase.py` for `## Phase Index` and `#### X.Y` step sections
- `.trellis/scripts/get_context.py --mode phase --step X.Y` and `task.py` guidance messages

### Checklist: After Modifying `.trellis/workflow.md`

- [ ] `[workflow-state:STATUS]` tags are balanced and every required step still has an enforcement line in its phase block
- [ ] `python ./.trellis/scripts/get_context.py --mode phase` returns the Phase Index
- [ ] `python ./.trellis/scripts/get_context.py --mode phase --step <X.Y>` returns the edited step
- [ ] OpenCode plugin parsing (`TAG_RE`) still matches any changed tag blocks
- [ ] Platform-specific markers (`[Claude Code, ...]`, `[codex-inline, ...]`, etc.) remain balanced when present

---

## Task Artifact and Hook Contract

Task artifacts are another cross-layer boundary: `prd.md` / `design.md` / `implement.md` are read by
Phase 1 planning, injected into sub-agents, and checked before completion; `task.json.status` flips the
per-turn workflow-state breadcrumb. A change to artifact structure or status names can silently
break both prompt injection and review gates.

### Checklist: After Changing Task Artifacts or Lifecycle Semantics

- [ ] `.trellis/templates/` files match what scripts and skills expect (e.g., `prd-template.md` placeholders)
- [ ] `task.py create` still seeds `prd.md`, and `task.py validate` accepts curated manifests
- [ ] `[workflow-state:*]` blocks mention every required step for that status
- [ ] Skills, agents, and commands that reference artifact names were updated together
- [ ] Smoke-test the affected task lifecycle commands end-to-end and delete any temporary task directory

---

## External Contract Parsing

When reading external metadata or network responses, consume a complete payload or use a streaming
parser — never parse a fixed-size prefix as full JSON. When reconstructing a composite identifier,
verify all fields are present in the correct position.

**Real-world example**: A metadata reader consumed only the first 4 KB of a package response and
parsed it as complete JSON; the payload exceeded 4 KB, so parsing failed silently. Fix: read the full
response and add a regression test with a large metadata tail.

---

## When to Create Flow Documentation

Create detailed flow docs when:

- Feature spans 3+ layers
- Multiple teams are involved
- Data format is complex
- Feature has caused bugs before

---

## Event Log / Projection Boundary

Append-only logs are cross-layer contracts. A single event travels through:

```
CLI input → event writer → events.jsonl → reader → filter → reducer → display
```

### Checklist: After Adding A New Event Kind Or Field

- [ ] Add the event kind to the central event taxonomy
- [ ] Add a typed event variant or type guard at the event layer
- [ ] Add normalization helpers for array/object fields that come from
      user input or JSON
- [ ] Keep `seq` / `id` assignment in the event writer only
- [ ] Make filters and reducers consume the typed event guard, not local casts
- [ ] Make display code consume reducer output or typed events, not raw JSON
- [ ] Add at least one regression that proves history replay and live filtering
      use the same filter model

**Real-world example**: Thread channels added `kind: "thread"`, `description`,
`context`, labels, and `lastSeq`. The first implementation replayed thread
state correctly, but several commands still re-parsed event payload fields with
local casts. The fix was to make the core event layer own `ThreadChannelEvent`
and `isThreadEvent`, make `reduceChannelMetadata` the only channel metadata
projection, and make `reduceThreads` the only thread replay reducer.
