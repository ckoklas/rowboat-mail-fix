# E. Upstream maintenance runbook

Goal: keep receiving official Rowboat updates while carrying only the
corrections that are still needed. Never deploy upstream main because it moved;
never overwrite `deployment/stable`.

## Branch model
| Branch | Content |
|---|---|
| `main` | fast-forward mirror of `rowboatlabs/rowboat` main; no custom commits |
| `fix/email-mirror`, `fix/outlook-delta`, `fix/ai-retry` | one independent correction each, all based on the same recorded upstream SHA |
| `deployment/stable` | the three fixes cherry-picked in that order + integration commits; a release *candidate* |
| `release/<yyyymmdd>-<sha12>` tags | immutable references to reviewed candidates |

## Routine
```sh
git fetch upstream && git fetch origin
git log --oneline <current-base>..upstream/main          # what changed
git diff --stat <current-base> upstream/main -- \
  apps/x/packages/core/src/knowledge/{sync_outlook.ts,sync_gmail.ts,build_graph.ts,classify_thread.ts,graph_state.ts} \
  apps/x/packages/core/src/knowledge/email \
  apps/x/packages/core/src/models/{structured.ts,codex.ts}
# 1. mirror main, fast-forward only (stop and investigate if it refuses)
git push origin upstream/main:refs/heads/main
# 2. candidate in an isolated worktree — never edit deployment/stable in place
git worktree add ../rowboat-candidate upstream/main
cd ../rowboat-candidate
git checkout -b candidate/<yyyymmdd>
for b in email-mirror outlook-delta ai-retry; do git cherry-pick -x $(git rev-parse origin/fix/$b); done
git cherry-pick -x <integration fixture commit(s)>
```
Skip any correction that upstream now covers (see [G](G-patch-retirement.md))
and drop integration commits that only reconcile skipped corrections.

Then rerun the whole gate and scenarios (C), build a new commit-tagged image,
smoke it, and keep the previous verified candidate and image for rollback. If a
correction needs conflict resolution, redo it **on its own `fix/*` branch** (new
commit, never a force-push), then re-cherry-pick.

If a published branch would need rewriting, publish `fix/<name>-v2` /
`candidate/<date>` instead of force-pushing.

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
