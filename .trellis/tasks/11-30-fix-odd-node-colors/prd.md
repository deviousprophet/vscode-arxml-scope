# Fix definition-less container colors

## Goal

Containers without a usable definition ref must read as container nodes in the ECUC editor and diff,
not as string values.

## Problem

`containerRow` derives the visible label from the definition ref's last segment. When the ref is
missing or empty, the label is empty and the row shows only its quoted short name. The shared lexer
classifies every leading quoted token as `string`, so those nodes render in the value color while
every other container label renders as `type`.

Repro: `H:\workspace\sample\arxml\all-cases.arxml`, module `OddMod`:

- `"EmptyDefinitionRef"` — container with an empty `DEFINITION-REF`
- `"NoDefinitionRef" {}` — container with no `DEFINITION-REF`

Both render orange (string); normal container labels render teal (type).

## Requirements

- A synthetic line whose first non-space token is a quoted short name colors that token as `type`.
- Existing shapes keep their tokens: `Name = "value"` stays label + operator + string; `module`
  lines stay keyword + label + string; a quoted value after `=` stays string.
- No text, quoting, editing, or layout change.

## Acceptance

- `src/test/webview/semanticTokens.test.ts` covers both odd-node shapes and keeps the existing
  module, label, and value cases green.
- `npm run check-types`, `npm run lint`, `npm test` pass.
- On `all-cases.arxml`, both odd containers read in the container label color.
