# @springbrand/eval-cli

`eval-cli` operates SpringBrand Eval from a terminal or an Agent's sandbox, with the caller's own IAM
permissions. It replaces Moss's built-in `eval_*` tools: Moss runs it in its sandbox with an on-behalf
IAM token, so Eval knows who is acting and checks their IAM actions itself.

```bash
export EVAL_API_ORIGIN=https://…            # the Eval API
export EVAL_ACCESS_TOKEN=…                  # an IAM access token (Moss sets an on-behalf token)
eval-cli                                    # every command
eval-cli run submit --help                  # one command's flags
eval-cli tools submit_run                   # the operation's full JSON input schema
```

## Rules

- **Permissions are IAM's.** `eval:app:use` reads anything and previews; writes need `eval:data:write`,
  `eval:agent:write`, `eval:project:create` or `eval:run:submit`. A missing action fails with
  `AUTH_FORBIDDEN`; there is no separate confirmation step. An Agent acting for a person may do only what
  both may do.
- **Writes are idempotent.** Each write takes `--key`; without it the CLI makes one and prints it as
  `operationKey`. Retry with the same key — never a new one — and Eval runs the write once.
  `eval-cli data status <key>` and `eval-cli op status` tell whether an interrupted write happened.
- **Preview, then submit.** `run preview` returns the targets and plan digests; pass them unchanged
  to `run submit` (`targets`, `expectedPlanDigests`).
- **Files are verified.** Uploads send size and SHA-256 and check Eval's receipt. `run trajectory` keeps
  the file only when the terminal manifest matches the request, the record count and the SHA-256; a
  failed download leaves no file.
- Output is JSON on stdout; errors are `CODE: message` on stderr with exit code 1.

## Input

Complex inputs (Projects, Agents, Runs) are JSON: `--json '{…}'`, `--json @file.json` or `--json -`
(stdin). Positionals and flags set fields on top of it. `eval-cli call <operation> --json …` runs any
operation directly.

## Skill

`.agents/skills/eval-cli/SKILL.md` teaches an Agent the rules (permissions, keys and retries, files, the usual
flow). It ships in the package and is uploaded to IAM's platform Skill library on release:
`myco plugin-skills set eval-cli --file .agents/skills/eval-cli`. The `eval` Plugin lists it.

## Release

`pnpm --filter @springbrand/eval-cli build` bundles `dist/eval-cli.js`. Publish to public npm
(`npm publish` in `apps/eval-cli`) with a patch version bump. Install with `npm i -g @springbrand/eval-cli`.
