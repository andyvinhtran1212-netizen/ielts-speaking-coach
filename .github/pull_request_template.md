## Change metadata

Change class: <!-- hotfix | small | content | feature | high-risk -->
Spec: <!-- N/A or an existing ID such as FEAT-0001 -->

For `feature` and `high-risk`, link a spec that was already approved on the
base branch before implementation began, then list the implemented requirement
IDs. Production promotion PRs from `staging` (or a pinned `release/<sha>` cut) to
`main` are exempt from repeating feature metadata.

For incremental work on requirements approved at different times, use structured
coverage evidence and map each requirement to its owned commit/path units:
`kind=test; ref=path/to/test; implementation=<commit>:path/to/code,<commit>:path/to/test`.
Use a unique 7–40 character commit SHA. Every non-`specs/` path changed by every
topic commit must appear in at least one covered requirement's `implementation`
map.

## Constitution amendment

<!-- Required only when specs/_meta/constitution.md changes. State why the
obligation change is major/minor/patch; otherwise leave this section empty. -->

Amendment class: <!-- major | minor | patch -->

## Problem

<!-- What is wrong or missing? Required for hotfix/small/content. -->

## Expected behavior

<!-- What observable behavior should replace it? Required for hotfix/small/content. -->

## Scope

<!-- Name affected flows/files and explicit non-goals. Required for hotfix/small/content. -->

## Release target

- [ ] Normal feature/fix/content PR: base branch is `staging`.
- [ ] Production promotion PR: head is `staging` (or a pinned cut `release/<sha>` of an earlier staging tip), base is `main`, and the exact staging SHA has passed Staging E2E.

## Verification

<!-- Add concrete test/query/manual evidence below. Required for hotfix/small/content. -->

- [ ] Tests for the changed layers are green.
- [ ] Every applicable `FR-NNN` has automated or recorded manual evidence.
- [ ] User-visible behavior was checked on the Vercel Preview or stable staging URL.
- [ ] Database changes, if any, were applied and verified on staging before production.
- [ ] Inline review comments are resolved.

## Tests

- [ ] New or changed tests assert behaviour, not source text (AGENTS.md › Testing / verification expectations › New tests).

## Risk and rollback

Describe the affected flows, persisted data, migration ordering and rollback path.

## Requirement coverage

List `FR-NNN -> test/query/manual evidence`, or explain why this change uses
`Spec: N/A`.
