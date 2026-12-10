# Triage labels

An open issue carries exactly one state label. Change it by removing the old label in the same edit that adds the new one. State labels describe open issues: when an issue closes, for any reason, [a workflow](../tooling.md#closed-issue-labels) removes them all except `wontfix`, so close an issue without editing its labels. Reopening restores none, so whoever reopens an issue gives it a state label. Labels are repository settings that a template does not copy, so a new repository creates them once with the commands in [tooling](../tooling.md#create-the-labels).

## State labels

| Role | Label in this tracker | Meaning |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | A maintainer needs to evaluate this issue |
| `needs-info` | `needs-info` | Waiting on the reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified, with acceptance criteria an agent can work from |
| `ready-for-human` | `ready-for-human` | Requires human implementation or judgment |
| `awaiting-qualification` | `awaiting-qualification` | Delivered; open only for the checks its Current acceptance lists |
| `wontfix` | `wontfix` | Will not be actioned |

The roles `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix` match the public `mattpocock/skills` pack, so its skills work unchanged. If a project renames a label, change the second column and the matching command in [tooling](../tooling.md#create-the-labels).

A new issue starts at `needs-triage`. One the person asked for starts at `ready-for-agent`, because their request is its triage; a follow-up you file for later still starts at `needs-triage`. Until the labels exist, file requested work without a state label. Triage moves it to `needs-info`, `ready-for-agent`, `ready-for-human`, or `wontfix`; `needs-info` returns to `needs-triage` when the reporter answers. When a PR that completes an issue's implementation merges with a Qualification section, [a workflow](../tooling.md#qualification-workflow) moves the issue to `awaiting-qualification`; [qualification](../qualification.md) gives its Current acceptance format.

## Category labels

Category labels describe the kind of work and sit alongside the state label.

| Label | Meaning |
| --- | --- |
| `bug` | Something isn't working; the body carries one `Introduced by:` line |
| `flaky` | A test that fails and then passes on the same code |
| `prototype` | Has design questions to settle with a prototype, as the whole work or as a first step before delivery |

A delivery issue can carry `prototype` and settle its questions before building, or a separate `prototype` issue can block it. The Wayfinder skill's `wayfinder:prototype` marks only a child of a Wayfinder map; `prototype` marks any other issue.
