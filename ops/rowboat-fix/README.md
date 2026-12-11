# ops/rowboat-fix — containerized validation for the reliability patches

Generic, portable tooling (no credentials, no production data). See
`docs/reliability-patches/C-containerized-test-runbook.md` for how to use it.

| File | Purpose |
|---|---|
| `Dockerfile.dev` | toolchain image (Node 22, pnpm 10.20, git ≥ 2.42); no source |
| `run.sh`, `setup-tree.sh`, `run-tests.sh` | run a worktree's install / focused tests in a throwaway container |
| `full-gate.sh`, `gate-steps.sh`, `gate-lib.sh` | the build/test/typecheck/lint gate in a throwaway container. **Fail-closed** (2026-12-10): exits 0 only if every step exited 0 and the gate printed its own PASS line; `gate-lib.sh` is the step runner |
| `release-gate.sh` | the overall release gate: **exports the commit itself** (`git archive`, the bytes the image is built from) and tests that export, so no worktree state can influence it; then runs that gate, the candidate image build, a check that the image carries the commit, and the smoke lifecycle; exits 0 only if all pass |
| `test-release-gate.sh`, `test-release-gate-mutants.sh` | negative controls for the scripts above (docker-free, seconds): 101 controls, and a mutation runner that first requires them to pass and then breaks the scripts in 43 specific ways in scratch copies, requiring a control to FAIL for each (needs python3) |
| `ab-flake.sh` | alternate full-suite runs on two trees to compare intermittent failures |
| `Dockerfile.headless`, `Dockerfile.headless-bookworm`, `build-rc.sh`, `rc-smoke.sh` | headless images from `git archive` of one commit (generic Trixie; production-compatible Debian 12, reconstructed from stated parameters), and their lifecycle check under a hardened runtime profile (`--health compose` = a deployment whose Compose service owns the health check, `--health image` = an image with its own) (**not** any deployment's own recipe) |
| `smoke-lib.sh`, `test-smoke-harness.sh` | the health-check / port / `docker exec` helpers `rc-smoke.sh` uses, and their regression tests (two stub images, wrong configurations as negative controls) |
| `upgrade-rollback-smoke.sh` | the upgrade and the rollback over ONE persistent volume with real images: the old release, then the candidate on its volume, then the old release again; key, configuration and mirrors byte-identical, notes readable, clean stops; includes a control that a one-byte change is detected |
| `check-docker-exec-stdin.sh` | flags a `docker exec` that reads stdin (heredoc, `<`, pipe, `python3 -`) without `-i` |
| `verify-deployed-revision.sh` | read-only: compares a container's image revision label with an expected commit (`/health`'s `serverVersion` is not the build) |
| `scenarios/scenario-c.*` | real process-kill restart of the built core during delta initialization |
| `scenarios/scenario-i.sh` | every existing suite in both workspaces (run it through the wrapper: `GATE_STEPS_FILE=scenarios/scenario-i.sh ./full-gate.sh …`) |
| `scenarios/rollback_consume.test.ts` | run on the UNMODIFIED base against state written by the candidate |
| `scenarios/harbor-compat.sh`, `scenarios/harbor-compat-probe.mjs` | can THIS tree's core read an older Harbor? Starts Harbors built from other trees (dev mode, in memory, offline), walks every seedable GET route of the new protocol and validates each answer with the new contract schemas, as `SpacesClient` does; classifies each route same / absent / BREAKING |
| `scenarios/protocol-contract-diff.mjs`, `scenarios/contract-diff-lib.mjs` | the same question read statically for EVERY route (any method) and the live event frames: old versus new protocol schemas, classified by direction; what a JSON Schema cannot say (refinements, transforms, checks in code) is not detected, and the tool says so |
| `test-harbor-compat.sh`, `scenarios/test-contract-diff.mjs`, `test-contract-diff-mutants.sh` | docker-free controls for the probe's classifier (18) and for the contract comparison (30 hand-written fixtures: blind spots, both directions), and a runner that breaks the comparison in 13 ways and requires a fixture to fail for each |
| `scenarios/metrics/` | identical harness for base-vs-candidate invocation counts |

Run the scripts from this directory. Never run global `docker * prune`.
