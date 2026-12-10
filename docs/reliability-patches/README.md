# Reliability patches for a self-hosted Rowboat

Three narrowly scoped, independently retireable corrections to upstream
Rowboat (Apache-2.0), kept as separate branches and combined on
`deployment/stable` for owner review. Nothing here authorizes a deployment.

| Doc | Contents |
|---|---|
| [A](A-root-cause-and-upstream-assessment.md) | confirmed defects, suspected causes, upstream status |
| [B](B-correction-inventory.md) | each correction: files, lines, state, risks |
| [C](C-containerized-test-runbook.md) | reproducible Docker environment |
| [D](D-test-and-verification-report.md) | commands, results, measurements, limitations |
| [E](E-upstream-maintenance-runbook.md) | receiving upstream updates; rehearsal |
| [F](F-deployment-and-rollback-runbook.md) | owner-authorized deployment plan and rollback |
| [G](G-patch-retirement.md) | when and how to drop each patch |
| [H](H-controlled-live-diagnostics.md) | prepared (not run) live diagnostics: Graph response, Codex schema |
| [I](I-background-ai-coverage.md) | which background AI services honor the cooldown |
| [J](J-outlook-init-scalability.md) | Outlook initialization at 150k and 1M messages |
| [K](K-upstream-synchronization-and-harbor-upgrade.md) | the frozen upstream base, what upstream added, overlap review, the Harbor upgrade |
| [L](L-production-log-and-version-reference.md) | what the production logs and `/health` show that is expected, and which build is running |

Branches: `main` (mirror of upstream), `fix/email-mirror`, `fix/outlook-delta`,
`fix/ai-retry`, `deployment/stable`. Tooling: `ops/rowboat-fix/`.
