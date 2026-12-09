# ops/rowboat-fix — containerized validation for the reliability patches

Generic, portable tooling (no credentials, no production data). See
`docs/reliability-patches/C-containerized-test-runbook.md` for how to use it.

| File | Purpose |
|---|---|
| `Dockerfile.dev` | toolchain image (Node 22, pnpm 10.20, git ≥ 2.42); no source |
| `run.sh`, `setup-tree.sh`, `run-tests.sh`, `full-gate.sh`, `gate-steps.sh` | run a worktree's install / focused tests / full gate in a throwaway container |
| `ab-flake.sh` | alternate full-suite runs on two trees to compare intermittent failures |
| `Dockerfile.headless`, `build-rc.sh`, `rc-smoke.sh` | upstream-equivalent headless image from `git archive` of one commit, and its lifecycle check (**not** any deployment's own recipe) |
| `scenarios/scenario-c.*` | real process-kill restart of the built core during delta initialization |
| `scenarios/scenario-i.sh` | every existing suite in both workspaces |
| `scenarios/rollback_consume.test.ts` | run on the UNMODIFIED base against state written by the candidate |
| `scenarios/metrics/` | identical harness for base-vs-candidate invocation counts |

Run the scripts from this directory. Never run global `docker * prune`.
