# Acceptance Checklist: {{TITLE}}

Use before starting implementation (plan gate) and before completing the task (finish gate).

## Requirements quality

- [ ] Requirements state observable behavior, not internal implementation steps
- [ ] Every requirement is testable or has an explicit verification method
- [ ] Constraints and out-of-scope items are explicit
- [ ] Blocking open questions are resolved and recorded

## Artifact alignment

- [ ] `design.md` covers every behavior change in `prd.md` (complex tasks)
- [ ] `implement.md` orders the work and lists validation/review gates (complex tasks)
- [ ] Context manifests list only spec/research files, not code files

## Acceptance verification

- [ ] Each acceptance criterion is checked against concrete evidence (test, command output, or observed behavior)
- [ ] Relevant repository gates from `AGENTS.md` and `.trellis/spec/` ran, or the skip reason is stated
- [ ] No unverified claim is marked complete
- [ ] Gaps or follow-ups are listed explicitly

## Spec synchronization

- [ ] Durable conventions learned during the task are written to `.trellis/spec/` or explicitly deemed unnecessary
- [ ] Changed specs match the current code and each link resolves
