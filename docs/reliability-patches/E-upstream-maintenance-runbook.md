# E. Upstream maintenance runbook

Goal: keep receiving official Rowboat updates while carrying only the
corrections that are still needed. Never deploy upstream main because it moved;
never overwrite `deployment/stable`.

## Branch model
| Branch | Content |
|---|---|
| `main` | fast-forward mirror of `rowboatlabs/rowboat` main; no custom commits |
| `fix/email-mirror`, `fix/outlook-delta`, `fix/ai-retry` | one independent correction each, all based on the same recorded upstream SHA |
| `deployment/stable` | the three fixes cherry-picked in that order + integration commits; the previous release candidate (2026-12-09) |
| `integration/rc-<yyyymmdd>-<sha8>` | **the way a candidate is built since 2026-12-10**: a NEW branch from one pinned upstream commit, the corrections replayed from their published branches, never an extension of an earlier candidate |
| `release/<yyyymmdd>-<sha12>` tags | immutable references to reviewed candidates |

## Routine
```sh
git fetch upstream && git fetch origin
git log --oneline <current-base>..upstream/main          # what changed
git diff --name-only <current-base> upstream/main        # overlap with the paths the corrections change (K §1 lists them)
git diff --stat <current-base> upstream/main -- \
  apps/x/packages/core/src/knowledge apps/x/packages/core/src/models apps/x/packages/core/src/runtime \
  apps/harbor/packages/protocol apps/harbor/packages/server/src/migrations.ts '*package.json' '*pnpm-lock.yaml'
# 1. pin the base: one exact upstream commit, recorded by its full SHA, frozen for the release
UP=$(git rev-parse upstream/main)
# 2. a NEW independent branch and worktree from that commit (never edit deployment/stable or an earlier candidate)
git worktree add -b integration/rc-<yyyymmdd>-<sha8> ../rowboat-wt/rc $UP && cd ../rowboat-wt/rc
# 3. replay every correction from its published branch, in dependency order, keeping provenance (-x)
git cherry-pick -x <each commit of fix/email-mirror, fix/outlook-delta, fix/ai-retry, fix/outlook-attachment-metadata>
```
Skip a published-then-reverted pair (it is net zero) and any correction that upstream now covers
(see [G](G-patch-retirement.md) and the test below). **Do not extend the replay from a candidate**: the
2026-12-10 candidate replayed 15 commits onto a clean upstream commit and every one applied without a
conflict, which is also the cheapest proof that nothing overlapped.

4. **Completeness check** (nothing from a hardening round may be dropped): for every path the corrections
   change, compare the file with the accepted lineage (`git rev-parse <ref>:<path>` equal); the only
   differences may be test-only integration fixtures, and those are then carried from the lineage.
5. Carry the integration test fixtures, the ops tooling and the documents as **separate commits**.
6. Validate in containers, network off: `ops/rowboat-fix/release-gate.sh <repo> <commit> <base> <tree-name>` (it exports the
   commit and tests the export, so run `setup-tree.sh` for the same lockfiles first; build, test, typecheck, lint, image build,
   image identity, smoke: **fail-closed**, C; the defaults build the generic production-compatible recipe on a digest-pinned
   base image, and a deployment's own recipe and smoke script plug in through `GATE_BUILD`, `GATE_SMOKE` and `GATE_IMAGE_TAG`), the
   scenarios (process kill, rollback matrix, every existing suite against an unmodified upstream control), the Harbor
   compatibility tools (K §5) against a Harbor built from the source commit the deployment runs, and the upgrade/rollback
   smoke over one volume. After any change to the gate scripts run `test-release-gate.sh` and `test-release-gate-mutants.sh`.
7. Only on the owner's instruction: mirror `main` (`git push origin upstream/main:refs/heads/main`,
   fast-forward only; stop and investigate if it refuses).

If a correction needs conflict resolution, redo it **on its own `fix/*` branch** (new commit, never a
force-push), then re-cherry-pick. If a published branch would need rewriting, publish `fix/<name>-v2`
or a new candidate instead of force-pushing.

## Is it superseded upstream?
A correction is superseded only when its **tests pass against upstream code
without the patch**. Procedure: on a clean upstream checkout, copy the
correction's test files in (not its production files) and run them. If they
pass, upstream fixed it — retire the patch. If they fail, upstream's change is
partial or different; keep the patch. Do not judge by commit titles.

## Rehearsal performed (2026-12-09)
Upstream main had moved from the base `23968a38` to `2828c931`. In an isolated
worktree each fix cherry-picked cleanly **alone**, all three cleanly in order
together with the integration commit, and `email-mirror` + `ai-retry` cleanly
without `outlook-delta`. Test results for the rehearsal candidate are in
[D](D-test-and-verification-report.md).

## Integration performed (2026-12-10)
Upstream `main` moved to `893c923b` (75 commits since the previous base `85940ad8`, none touching a file a
correction changes). The candidate `integration/rc-20261210-893c923b` was built as above; every
correction applied without a conflict and the completeness check found 31 of 36 paths byte-identical to the
accepted lineage (the other five are test-only fixtures). What changed in databases, dependencies and
formats upstream, and whether the new core can read the Harbor a deployment runs, is in
[K](K-upstream-synchronization-and-harbor-upgrade.md) §4-5; the results are in
[D](D-test-and-verification-report.md).
