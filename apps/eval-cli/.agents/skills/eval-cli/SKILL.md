---
name: eval-cli
description: Use the `eval-cli` command to work with SpringBrand Eval on the user's behalf - find agents, datasets, projects and output schemas; upload prompt files, materials, sessions, skills and references; create agents, output schemas and projects; preview, submit and stop runs; read run status, metrics, single cases, usage, results and trajectories. Use when the user asks about evaluations, eval runs, scores, test cases or Eval projects.
---

# eval-cli

`eval-cli` lists the commands. `eval-cli <command> --help` gives a command's flags, and `eval-cli tools <operation>` gives the full JSON input schema. Read those instead of guessing fields.

Output is JSON on stdout. On failure, stderr has `CODE: message` and the exit code is 1. The sandbox already has `EVAL_API_ORIGIN` and `EVAL_ACCESS_TOKEN` (a token for the person asking), so never pass `--token`.

## Answering

- Speak in the user's terms. Never put command names, flags, keys or JSON field names in the reply.
- Report only what the output says. A preview's counts are what the next run would do, not past results.
- Never paste raw trajectories, prompts or result files into chat. Summarise them, or send the file if the user asks for it.

## Permissions

Eval checks the person's IAM permissions on every call. There is no separate approval step.

- `AUTH_FORBIDDEN` means the person (or you, acting for them) lacks the action named in the message. Tell them which permission is missing and that an administrator grants it in IAM. Never retry, and never look for another way to get it done.
- Reads and previews need `eval:app:use`.
- Writes need one of the following:
  - `eval:data:write`: data
  - `eval:agent:write`: skills, references, schemas and agents
  - `eval:project:create`: creating a project
  - `eval:run:submit`: submitting or stopping a run
- Only write when the user clearly asked for that specific change. Say what you are about to create or run, with names and counts, before running a write. The user does not need to confirm again.

## Writes and retries

- Every write takes `--key`. Make one key per intended write, for example `eval-<what>-<short random>`, and keep it.
- If a write fails with a network error or `OPERATION_OUTCOME_UNKNOWN`, do not make a new key. Check first:
  - `eval-cli data status <key>` for data, skill, reference and schema writes.
  - `eval-cli op status --json '{"kind":"run"|"project","request":{…the original input…}}'` for runs and projects.
- Retry only with the same key. A retry with the same key never runs the write twice.
- `*_CONFLICT` means the state changed. Read it again before doing anything else.

## Files

- A file the user sent in Feishu: save it to the sandbox with `read_feishu_attachment` first, then upload it from there.
- `eval-cli data upload <file> --kind prompt|material|session|skill|reference` prints an `uploadRef`. An upload is staging only: it is not saved until the write that uses it completes.
- Skill and reference uploads have one-step commands: `agent-resources upload-skill` and `agent-resources upload-reference`.
- `run trajectory --out <file>` keeps the file only when it is complete and its hash matches. On `DOWNLOAD_INVALID`, try once more, then tell the user it could not be downloaded completely.

## Typical flow

1. Look up what exists: `eval-cli options agents|datasets|projects|output_schemas|credits`. For an existing project, check `options project_detail --project <id>` before you answer.
2. New test cases:
   - Upload the prompt file (`--kind prompt`), and save each material or session with `data save`.
   - Run `data prepare` with the case-by-case mapping.
   - Follow it with `data status <key>` until the status is `completed`.
3. `project create` creates the project and already starts its first run. Never submit another run for that first round.
4. Re-run an existing project:
   - `run preview --project <id> --operation <execution|evaluation|pipeline> --selector '{"all":true}'`.
   - Then `run submit` with the preview's `operation`, `selector`, `targets` and `expectedPlanDigests` unchanged (`execution`, plus `evaluation` when the preview has one).
5. Progress and results:
   - `run show <runId>` for status. Report progress and do not wait inside this turn.
   - `run metrics` for scores. Start with `--scope project`, then go down to dataset, sample or sampling.
   - `run case` for a single case.
   - `run usage` for models, actions and tool calls.
   - `run result` for an evaluation's output.
6. Telling the person when a run finishes: right after submitting (or creating the project), create a schedule with `save_schedule`.
   - Give it the id `eval-run-<runId>` and `everyMinutes: 15`.
   - Its instruction says: "Run `eval-cli run show <runId>`. If the run has finished (succeeded, failed or cancelled), tell <person> the outcome and the main metrics from `eval-cli run metrics --project <projectId> --run <runId> --scope project`, then delete the schedule `eval-run-<runId>`. If it is still running, do nothing."
