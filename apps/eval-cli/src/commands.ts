import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Args } from "./args.js";
import { CliError, DOCUMENT_PATH, TRAJECTORY_PATH, type EvalClient, type UploadKind } from "./client.js";
import { verifyDocument, verifyTrajectory, type TrajectoryRequest } from "./downloads.js";

type FlagType = "string" | "int" | "bool" | "list" | "json";
/** A flag that sets one field of the operation's input. */
type Flag = { field: string; type?: FlagType; help?: string };

export type Command = {
  path: string[];
  summary: string;
  /** Positional arguments, in order, and the input field each sets. */
  args?: Array<{ name: string; field?: string }>;
  flags?: Record<string, Flag>;
  /** The management operation this command runs. */
  tool?: string;
  /** Writes are idempotent: the key field the operation uses; `--key` sets it, or a fresh key is made and printed. */
  key?: "operationKey" | "idempotencyKey";
  /** Commands that do more than one call. */
  run?: (context: { client: EvalClient; input: Record<string, unknown>; args: Args; stdin: () => Promise<string> }) => Promise<unknown>;
};

const page = { page: { field: "page", type: "int" }, "page-size": { field: "pageSize", type: "int" } } satisfies Record<string, Flag>;
const project = { project: { field: "projectId", help: "Project ID" } } satisfies Record<string, Flag>;
const run = { run: { field: "runId", help: "Run ID (default: the Project's current results)" } } satisfies Record<string, Flag>;

function required(input: Record<string, unknown>, field: string, flag: string): string {
  const value = input[field];
  if (typeof value !== "string" || !value) throw new CliError("USAGE", `--${flag} is required`);
  return value;
}

/** Uploads `file` as `kind`, then runs `tool` with the upload's reference. */
async function uploadThen(client: EvalClient, input: Record<string, unknown>, kind: UploadKind, tool: string) {
  const file = required(input, "file", "file");
  const { file: _file, mediaType, ...rest } = input;
  const receipt = await client.upload(file, kind, typeof mediaType === "string" ? mediaType : undefined);
  return { upload: receipt, result: await client.call(tool, { ...rest, uploadRef: receipt.uploadRef }) };
}

export const COMMANDS: Command[] = [
  {
    path: ["tools"], summary: "List every Eval operation with its JSON input schema (or one: tools <name>)",
    args: [{ name: "name", field: "name" }],
    run: async ({ client, input }) => {
      const tools = await client.tools();
      return input.name ? tools.find((tool) => tool.name === input.name) ?? null : tools.map(({ name, description }) => ({ name, description }));
    },
  },
  {
    path: ["call"], summary: "Run any Eval operation by name with --json input (see `tools`)",
    args: [{ name: "tool", field: "__tool" }],
    run: async ({ client, input }) => {
      const { __tool, ...rest } = input;
      if (typeof __tool !== "string") throw new CliError("USAGE", "call <tool> --json '{…}'");
      return client.call(__tool, rest);
    },
  },
  {
    path: ["options"], tool: "list_options",
    summary: "List agents, datasets, projects, output schemas, bundles, credits, approval views… (category)",
    args: [{ name: "category", field: "category" }],
    flags: {
      q: { field: "q" }, ...page, dataset: { field: "datasetId" }, data: { field: "dataId" },
      "data-ids": { field: "dataIds", type: "list" }, agent: { field: "userAgentId" },
      "output-schema": { field: "outputSchemaId" }, ...project, bundle: { field: "bundleId" },
      material: { field: "materialId" }, session: { field: "sessionId" },
      samples: { field: "projectSampleIds", type: "list" }, samplings: { field: "samplingIds", type: "list" },
      "schema-offset": { field: "schemaOffset", type: "int" },
    },
  },

  {
    path: ["data", "upload"], summary: "Upload a local file (kind: prompt|material|session|skill|reference); prints its uploadRef",
    args: [{ name: "file", field: "file" }],
    flags: { kind: { field: "kind" }, "media-type": { field: "mediaType" } },
    run: async ({ client, input }) => client.upload(required(input, "file", "file"),
      required(input, "kind", "kind") as UploadKind, typeof input.mediaType === "string" ? input.mediaType : undefined),
  },
  {
    path: ["data", "save"], tool: "save_initial_resource", key: "operationKey",
    summary: "Save an uploaded file as an initial Material or Session",
    flags: { "upload-ref": { field: "uploadRef" }, kind: { field: "kind" }, format: { field: "format" } },
  },
  {
    path: ["data", "prepare"], tool: "prepare_inputs", key: "operationKey",
    summary: "Create a Dataset from an uploaded prompt file and per-case initial resources (--json)",
    flags: { "prompt-upload-ref": { field: "promptUploadRef" }, name: { field: "name" }, description: { field: "description" }, format: { field: "format" } },
  },
  {
    path: ["data", "bind"], tool: "bind_data_resources", key: "operationKey",
    summary: "Bind initial Materials/Sessions to Dataset Data (--json, single or batch)",
    flags: { dataset: { field: "datasetId" } },
  },
  {
    path: ["data", "status"], tool: "get_preparation", summary: "Progress of a prepare/bind/upload operation by its key",
    args: [{ name: "operationKey", field: "operationKey" }], flags: page,
  },

  {
    path: ["agent-resources", "search"], tool: "search_agent_resources",
    summary: "Search models, skills, suppliers, actions, connector_components, extensions, toolkits, references",
    args: [{ name: "kind", field: "kind" }],
    flags: { q: { field: "q" }, ...page, cursor: { field: "cursor" }, id: { field: "id" } },
  },
  {
    path: ["agent-resources", "upload-skill"], key: "operationKey", summary: "Upload a Skill ZIP for Agents",
    args: [{ name: "file", field: "file" }],
    flags: { name: { field: "name" }, overwrite: { field: "overwriteExistingSkill", type: "bool" }, "existing-skill-id": { field: "existingSkillId" } },
    run: ({ client, input }) => uploadThen(client, input, "skill", "upload_agent_skill"),
  },
  {
    path: ["agent-resources", "upload-reference"], key: "operationKey", summary: "Upload a reference file for Agents",
    args: [{ name: "file", field: "file" }], flags: { "media-type": { field: "mediaType" } },
    run: ({ client, input }) => uploadThen(client, input, "reference", "upload_agent_reference"),
  },

  {
    path: ["schema", "create"], key: "operationKey", summary: "Create an evaluation output Schema from a JSON Schema file",
    flags: { name: { field: "name" }, description: { field: "description" }, file: { field: "file" } },
    run: async ({ client, input }) => {
      const { file: _file, ...rest } = input;
      const content = await readFile(required(input, "file", "file"), "utf8");
      return client.call("create_output_schema", { ...rest, content });
    },
  },
  {
    path: ["schema", "show"], summary: "Download an output Schema (--id) or a Project's frozen Schema (--project) to --out",
    flags: { id: { field: "outputSchemaId" }, ...project, out: { field: "out" } },
    run: async ({ client, input }) => {
      const out = required(input, "out", "out");
      const query = typeof input.outputSchemaId === "string"
        ? { kind: "output_schema", outputSchemaId: input.outputSchemaId }
        : { kind: "project_schema", projectId: required(input, "projectId", "project") };
      return { out, ...await client.download(DOCUMENT_PATH, query, out, verifyDocument(query)) };
    },
  },
  {
    path: ["agent", "create"], tool: "create_agent", key: "operationKey",
    summary: "Create an execution or evaluation Agent (--json: name, purpose, instructions, modelId, skillIds…)",
    flags: { name: { field: "name" }, purpose: { field: "purpose" }, model: { field: "modelId" }, description: { field: "description" } },
  },
  {
    path: ["project", "create"], tool: "create_project", key: "idempotencyKey",
    summary: "Create a Project and its first Run (--json; see `tools create_project`)",
  },

  {
    path: ["run", "preview"], tool: "preview_run",
    summary: "Preview a Run: targets and plan digests to pass to `run submit`",
    flags: { ...project, operation: { field: "operation" }, selector: { field: "selector", type: "json" } },
  },
  {
    path: ["run", "submit"], tool: "submit_run", key: "idempotencyKey",
    summary: "Submit a previewed Run (--json with operation, selector, targets, expectedPlanDigests from the preview)",
    flags: { ...project },
  },
  { path: ["run", "stop"], tool: "stop_run", summary: "Stop a Run", flags: { ...project, ...run } },
  { path: ["run", "show"], tool: "get_run", summary: "A Run's status, Samplings and Evaluations", args: [{ name: "runId", field: "runId" }], flags: page },
  {
    path: ["run", "metrics"], tool: "get_metrics", summary: "Metrics by project|dataset|sample|sampling scope",
    flags: {
      ...project, ...run, scope: { field: "scope" }, section: { field: "section" }, role: { field: "role" },
      dataset: { field: "datasetId" }, sample: { field: "projectSampleId" }, sampling: { field: "samplingId" },
      evaluation: { field: "evaluationId" }, ...page,
    },
  },
  {
    path: ["run", "case"], tool: "inspect_case", summary: "One case: the execution's outputs and the evaluation",
    flags: { ...project, ...run, sampling: { field: "samplingId" }, evaluation: { field: "evaluationId" } },
  },
  {
    path: ["run", "usage"], tool: "get_case_usage", summary: "One case's attempts, models, actions, tools and tool calls",
    flags: {
      ...project, ...run, sampling: { field: "samplingId" }, role: { field: "role" }, evaluation: { field: "evaluationId" },
      section: { field: "section" }, attempt: { field: "attemptId" }, ...page,
    },
  },
  {
    path: ["run", "trajectory"], summary: "Download a case's complete trajectory (JSONL) to --out, verified by count and SHA-256",
    flags: { ...project, ...run, sampling: { field: "samplingId" }, role: { field: "role", help: "subject|evaluator" }, evaluation: { field: "evaluationId" }, out: { field: "out" } },
    run: async ({ client, input }) => {
      const out = required(input, "out", "out");
      const role = required(input, "role", "role");
      if (role !== "subject" && role !== "evaluator") throw new CliError("USAGE", "--role is subject or evaluator");
      const request: TrajectoryRequest = {
        projectId: required(input, "projectId", "project"), samplingId: required(input, "samplingId", "sampling"), role,
        ...(typeof input.evaluationId === "string" ? { evaluationId: input.evaluationId } : {}),
        ...(typeof input.runId === "string" ? { runId: input.runId } : {}),
      };
      return { out, ...await client.download(TRAJECTORY_PATH, request, out, verifyTrajectory(request)) };
    },
  },
  {
    path: ["run", "result"], summary: "Download an Evaluation's result JSON to --out",
    flags: { ...project, ...run, sampling: { field: "samplingId" }, evaluation: { field: "evaluationId" }, out: { field: "out" } },
    run: async ({ client, input }) => {
      const out = required(input, "out", "out");
      const query = {
        kind: "evaluation_result", projectId: required(input, "projectId", "project"),
        samplingId: required(input, "samplingId", "sampling"), evaluationId: required(input, "evaluationId", "evaluation"),
        runId: typeof input.runId === "string" ? input.runId : undefined,
      };
      const { runId: _runId, ...identity } = query;
      return { out, ...await client.download(DOCUMENT_PATH, query, out, verifyDocument(identity)) };
    },
  },
  {
    path: ["op", "status"], tool: "reconcile_operation",
    summary: "Whether a Project or Run write with a given key happened (--json {kind, request} with the original input)",
  },
];

/** The command whose path the positionals start with (longest match), and the positionals after it. */
export function findCommand(positionals: readonly string[]): { command: Command; rest: string[] } | null {
  let best: Command | null = null;
  for (const command of COMMANDS) {
    if (command.path.every((part, index) => positionals[index] === part) && (!best || command.path.length > best.path.length)) best = command;
  }
  return best ? { command: best, rest: positionals.slice(best.path.length) } : null;
}

function convert(value: string | true, type: FlagType, flag: string): unknown {
  if (type === "bool") return value === true || value === "true";
  if (value === true) throw new CliError("USAGE", `--${flag} needs a value`);
  if (type === "int") {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new CliError("USAGE", `--${flag} must be an integer`);
    return number;
  }
  if (type === "list") return value.split(",").map((item) => item.trim()).filter(Boolean);
  if (type === "json") {
    try { return JSON.parse(value) as unknown; } catch { throw new CliError("USAGE", `--${flag} must be JSON`); }
  }
  return value;
}

/** `--json` (inline, `@file`, or `-` for stdin) is the base input; positionals and flags set fields on top. */
export async function buildInput(command: Command, rest: readonly string[], args: Args, stdin: () => Promise<string>) {
  let input: Record<string, unknown> = {};
  const json = args.flags.get("json");
  if (json !== undefined) {
    if (json === true) throw new CliError("USAGE", "--json needs a value: JSON, @file or -");
    const text = json === "-" ? await stdin() : json.startsWith("@") ? await readFile(json.slice(1), "utf8") : json;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new CliError("USAGE", "--json is not valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new CliError("USAGE", "--json must be a JSON object");
    input = { ...(parsed as Record<string, unknown>) };
  }
  const positional = command.args ?? [];
  if (rest.length > positional.length) throw new CliError("USAGE", `Unexpected argument: ${rest[positional.length]}`);
  rest.forEach((value, index) => { const field = positional[index]!.field; if (field) input[field] = value; });
  const known = new Set(["json", "key", "token", "origin", "help"]);
  for (const [flag, value] of args.flags) {
    const spec = command.flags?.[flag];
    if (!spec) {
      if (known.has(flag)) continue;
      throw new CliError("USAGE", `Unknown flag --${flag} for ${command.path.join(" ")}`);
    }
    input[spec.field] = convert(value, spec.type ?? "string", flag);
  }
  let operationKey: string | undefined;
  if (command.key) {
    const key = args.flags.get("key");
    if (key === true) throw new CliError("USAGE", "--key needs a value");
    operationKey = key ?? (typeof input[command.key] === "string" ? input[command.key] as string : `cli-${randomUUID()}`);
    input[command.key] = operationKey;
  }
  return { input, operationKey };
}

/** Runs a command; writes report the key they used so a retry can reuse it. */
export async function runCommand(client: EvalClient, command: Command, rest: readonly string[], args: Args, stdin: () => Promise<string>) {
  const { input, operationKey } = await buildInput(command, rest, args, stdin);
  const result = command.run
    ? await command.run({ client, input, args, stdin })
    : await client.call(command.tool!, input);
  return operationKey === undefined ? result : { operationKey, result };
}

export function usage(): string {
  const width = Math.max(...COMMANDS.map((command) => command.path.join(" ").length + (command.args ?? []).map((arg) => ` <${arg.name}>`).join("").length));
  const lines = COMMANDS.map((command) => {
    const name = command.path.join(" ") + (command.args ?? []).map((arg) => ` <${arg.name}>`).join("");
    return `  ${name.padEnd(width)}  ${command.summary}`;
  });
  return [
    "eval-cli — operate SpringBrand Eval with your own IAM permissions",
    "",
    "Environment: EVAL_API_ORIGIN (Eval API), EVAL_ACCESS_TOKEN (IAM token; Moss supplies an on-behalf token).",
    "Input: --json '{…}' | --json @file.json | --json - (stdin), plus the flags below; flags win.",
    "Writes: --key <key> makes retries safe; without it a key is generated and printed — reuse it to retry.",
    "Output: JSON on stdout. Errors: `CODE: message` on stderr, exit 1.",
    "",
    "Commands:",
    ...lines,
    "",
    "Run `eval-cli <command> --help` for its flags, `eval-cli tools <operation>` for the full input schema.",
  ].join("\n");
}

export function commandHelp(command: Command): string {
  const flags = Object.entries(command.flags ?? {}).map(([flag, spec]) =>
    `  --${flag}${spec.type === "bool" ? "" : " <value>"}  → ${spec.field}${spec.type && spec.type !== "string" ? ` (${spec.type})` : ""}${spec.help ? `: ${spec.help}` : ""}`);
  return [
    `eval-cli ${command.path.join(" ")}${(command.args ?? []).map((arg) => ` <${arg.name}>`).join("")}`,
    command.summary,
    ...(command.tool ? [`Operation: ${command.tool} (full input schema: eval-cli tools ${command.tool})`] : []),
    ...(command.key ? [`Write: --key <key> sets ${command.key}; reuse the printed key to retry safely.`] : []),
    ...(flags.length ? ["Flags:", ...flags] : []),
    "  --json <JSON|@file|->  base input",
  ].join("\n");
}
