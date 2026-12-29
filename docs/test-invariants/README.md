# Test invariant entries, one file per item

`docs/adr/ADR-005-test-retirement.md` asks for a record whenever a source-reading
test is replaced or retired. New records go here, one file per item, so two
branches never edit the same file. Records written before 2026-12-29 stay in
[`TEST_INVARIANT_LEDGER.md`](../TEST_INVARIANT_LEDGER.md).

## Add a record

Create `docs/test-invariants/<item>.md`, named after the item number or the spec
(`1310.md`, `legacyjs-0075-w5.md`). When one item has several PRs, add a suffix
(`1310-pr2.md`) instead of editing the file of the other PR.

```markdown
# <what changed> (D-<n>, item <n>)

| Retired source check | Replacement |
|---|---|
| `<test file>`: what its assertion read | `<test file>`: what the new test runs and checks |
```

## A branch that already added lines to the old ledger

It can merge as it is; the pre-push hook accepts both places. If it conflicts
in the old ledger, move its lines here instead of resolving the conflict by hand.
Run this from the repository root, commit, then merge staging:

```bash
item=1310   # the item number of the branch
ledger=docs/TEST_INVARIANT_LEDGER.md
git fetch origin staging
base=$(git merge-base origin/staging HEAD)
git diff --numstat "$base" HEAD -- "$ledger"   # the second number must be 0
git diff -U0 "$base" HEAD -- "$ledger" | sed -n '/^@@/,$p' | sed -n 's/^+//p' > "docs/test-invariants/$item.md"
git checkout origin/staging -- "$ledger"
git add "$ledger" "docs/test-invariants/$item.md"
```

Then read the new file. Rows added inside an existing table need the heading and
the two table header lines, `##` becomes `#`, and entries that staging already
has are dropped. A branch stacked on another branch also picks up the entries of
that branch; keep only those of its own item. When the second number is not 0,
the branch changed old rows, so resolve that part by hand.
