# TrustedTokens catalog sync

`.github/workflows/sync-trustedtokens.yml` runs daily and on `workflow_dispatch`. It:

1. Re-syncs the fork's `dev` with `anomalyco/models.dev` (`git rebase upstream/dev`).
2. Builds the `trustedtokens` branch from **upstream** `dev`.
3. Runs `sync.ts` against `https://api.trustedtokens.eu/v1/models`.
4. Runs `bun validate`.
5. Pushes `trustedtokens` and creates or updates the upstream pull request.

The PR branch is based on upstream `dev`, so the automation files never appear in the
upstream pull request. When the catalog has no drift the workflow closes the open PR
and deletes the `trustedtokens` branch.

## Secrets

| Secret | Purpose |
| --- | --- |
| `TRUSTEDTOKENS_API_KEY` | Bearer key for `https://api.trustedtokens.eu/v1/models`. The key's visibility defines the catalog: a narrower key makes hidden models look removed (the sync aborts if that would delete more than a third of the catalog). |
| `TRUSTEDTOKENS_PR_TOKEN` | Technical user's GitHub token, used only by the `publish` job to create/update/close the PR in `anomalyco/models.dev`. |

`TRUSTEDTOKENS_PR_TOKEN` needs access to this fork (to delete the automation branch
when there is no drift) and to `anomalyco/models.dev` (pull requests: write). A classic
token with `repo` scope works; a fine-grained token needs `Contents: read/write` on
`TNG/trustedtokens-in-models.dev` and `Pull requests: read/write` on
`anomalyco/models.dev`.

## Local use

```bash
bun install
TRUSTEDTOKENS_API_KEY=... bun .github/trustedtokens/sync.ts --dry-run
TRUSTEDTOKENS_API_KEY=... bun .github/trustedtokens/sync.ts --report /tmp/report.md
bun validate
```

Options:

- `--root DIR` — catalog checkout to edit (default: current directory).
- `--dry-run` — report changes without writing.
- `--report FILE` — write the markdown report used as the PR body.

## What it writes

- New model files are v2 TOMLs generated from the catalog API. A `base_model` is
  resolved from `models/`; models without a matching lab file are written as
  standalone entries and called out in the PR body.
- The catalog slug drops the host's grouping prefixes (`tng/`, `tng-internal/`,
  `tng-embedding/`, `tng-decision/`). `tngtech/` is a lab name and is kept.
- Prices are omitted: the host publishes EUR per 1M tokens, while catalog cost
  tables are USD.
- Existing files keep their hand-written header comments. Only served context and
  missing API facts are refreshed; hand-probed reasoning controls are left alone.
- Models missing from `/v1/models` are deleted, guarded against truncated responses.
