# C. Containerized development and test runbook

Everything authoritative ran in disposable Docker containers built from
`ops/rowboat-fix/`. No production data, credentials, volumes or Docker socket
are involved. Resources created are labelled `rowboatfix=1` and project-named
(`rowboatfix_*`); only those are ever removed.

## Prerequisites
Docker (tested 29.x), ~20 GB disk, ≥8 GB RAM. Do not use a production
checkout: work in a separate clone or `git worktree`.

## Toolchain image (no source, no credentials)
```sh
docker build -f ops/rowboat-fix/Dockerfile.dev -t rowboatfix-dev:node22 ops/rowboat-fix
docker volume create --label rowboatfix=1 rowboatfix_work
```
Node 22 / pnpm 10.20.0 (CI uses 22 and pnpm 10) on Debian trixie. Trixie is
required for git ≥ 2.42: one upstream test uses `git worktree add --orphan`.

## How a tree is tested
The host worktree is bind-mounted **read-only** at `/src`, rsynced into the
volume (`node_modules`/`dist` preserved), and commands run in a throwaway
container capped at 8 CPUs / 12 GB.
```sh
cd ops/rowboat-fix
./setup-tree.sh <name> <worktree>          # network ON: pnpm installs (harbor first, then x)
./full-gate.sh  <name> <worktree> [log]    # network OFF: builds, vitest, typecheck, lint
./run-tests.sh  <name> <worktree> <vitest args>   # focused run, network OFF
```
`gate-steps.sh` is the gate: `npm run shared`, `spaces-client`, `core`, then
`vitest run --maxWorkers=6`, `typecheck:core`, `lint`. **Keep `--maxWorkers`
below the container CPU quota**: vitest otherwise spawns one worker per visible
core and several upstream tests (5 s timeouts) fail under CPU throttling. For the
same reason run no other container while a gate runs.

**The gate is fail-closed (2026-12-10).** Until then a failing step was printed but
never returned, so the script (and a wrapper that reported the status of its final
`grep`) exited 0 whatever failed: a failing typecheck produced a "successful" gate.
`gate-lib.sh`'s `gate_step` now records each step's exit status and `gate_finish`
decides; `full-gate.sh` exits 0 only if the container exited 0, the log carries the
gate's own PASS line (it repeats a nonce the wrapper chose, which no step can know)
and no step reported a failure. Steps that cannot run count as failures. Read the
`### … => exit N` lines for what failed; the verdict is the exit status and the last
line, `RELEASE GATE: PASS` or `FAIL`. Other lists run the same way:
`GATE_STEPS_FILE=scenarios/scenario-i.sh ./full-gate.sh <name> <worktree>`.

`release-gate.sh <repo> <commit> <base> <tree-name>` is the overall gate: it **exports the commit
itself** (`git archive`, the bytes `build-rc.sh` builds), tests that export (a worktree's modified,
untracked, ignored or flagged files cannot influence it; the installed dependencies are the one thing
it does not carry, and come from the tree name's volume: run `setup-tree.sh` for the same lockfiles),
builds the image, requires the image's revision label to equal the commit, and smoke-tests it: one
verdict. `test-release-gate.sh` holds the negative controls (a failing build, test, lint, typecheck or
smoke step, a killed or missing step, a dead container, forged output, the export, the image identity);
`test-release-gate-mutants.sh` breaks the scripts in 43 ways and requires a control to fail for each.
Run both after any change to these scripts.

## Release-candidate image
```sh
ops/rowboat-fix/build-rc.sh <repo> <commit> <upstream-base-sha>   # git archive of that commit only
ops/rowboat-fix/rc-smoke.sh --health image rowboat-headless-fix:<sha12>   # lifecycle check
```
`build-rc.sh` refuses to overwrite an existing tag and never touches running
containers. `rc-smoke.sh` runs the image with `--network none`, no published
ports, a disposable volume and synthetic data, and removes only what it made.

Production-compatible variant (Debian 12, `/app`, 10001:10001; see
[F](F-deployment-and-rollback-runbook.md) §0 for what it is and is not):
```sh
BASE_IMAGE=node:22-bookworm-slim TAG_SUFFIX=-bookworm \
  DOCKERFILE_REL=ops/rowboat-fix/Dockerfile.headless-bookworm \
  ops/rowboat-fix/build-rc.sh <repo> <commit> <upstream-base-sha>   # platform linux/amd64, base pinned to its digest
ops/rowboat-fix/rc-smoke.sh --health image rowboat-headless-fix:<sha12>-bookworm
```
The reference images define their own `HEALTHCHECK` and `ROWBOAT_SERVER_PORT`, so
they are checked with `--health image`. An image built from a deployment's own
Dockerfile may define neither (the production one does not: its Compose service
owns the health check and the server uses its default port); the default,
`--health compose`, applies the Compose profile and verifies the running
container's effective check, and `--port N` names the port that must answer
([F](F-deployment-and-rollback-runbook.md) §4).
`rc-smoke.sh` runs under 2 CPUs, 3 GiB, `--cap-drop ALL`, `no-new-privileges`,
telemetry off, with the home volume at `/home/rowboat`, and asserts the image
and the running container match that profile (the older Trixie image declares a
`VOLUME` at `.rowboat` that would nest under the `/home/rowboat` mount, so
`rc-smoke.sh` targets the Bookworm image). It is offline: it proves nothing
about live provider, ACP, Harbor or mailbox connectivity. The base image is
pinned to its resolved digest (printed by `build-rc.sh`, recorded in the image
label `io.rowboat-fix.base-image`) and the platform is asserted after the build.

## Mock providers
No live service is contacted. Tests fake Microsoft Graph with a scripted
router (`graphFetch` is spied), the model runtime (`runWhenPossible`) and the
classifier; time uses `vi.useFakeTimers({ toFake: ['Date'] })` so hour-long
cooldowns run instantly. Process restarts are real in `scenarios/scenario-c.*`
(SIGKILL of the built `dist/`), and simulated by `vi.resetModules()` elsewhere.

## Baseline vs corrected comparisons
`scenarios/metrics/*.test.ts` import no new module; copy them into
`apps/x/packages/core/src/knowledge/` of the base tree and of the candidate,
run, and compare the printed `METRIC {...}` lines. Remove them afterwards.

## Cleanup (project-scoped only)
```sh
docker ps -aq --filter label=rowboatfix=1 | xargs -r docker rm -f
docker volume ls -q --filter label=rowboatfix=1 | xargs -r docker volume rm
```
Never run `docker system|volume|container|image prune`.

## Harness tests
`ops/rowboat-fix/test-smoke-harness.sh` tests the smoke harness's own assumptions
(health check in the image or in Compose, optional `ROWBOAT_SERVER_PORT`, `docker
exec` stdin, build identity) with two small stub images and the wrong
configurations as negative controls. It runs on the host, because it needs Docker;
its containers use `--network none` and carry the label `rowboatfix=1`. Set
`RC_IMAGE=<image with python3>` to include the python3 heredoc case.

