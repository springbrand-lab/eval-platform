import { parseArgs } from "./args.js";
import { CliError, createClient } from "./client.js";
import { commandHelp, findCommand, runCommand, usage } from "./commands.js";

export { COMMANDS } from "./commands.js";
export { CliError, createClient } from "./client.js";

export type Io = {
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdin: () => Promise<string>;
  fetch?: typeof fetch;
};

/** Runs one CLI invocation and returns its exit code. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const args = parseArgs(argv);
  const found = findCommand(args.positionals);
  if (!found || (args.flags.has("help") && !found)) {
    (found || args.flags.has("help") || !args.positionals.length ? io.stdout : io.stderr)(`${usage()}\n`);
    return found || args.flags.has("help") || !args.positionals.length ? 0 : 1;
  }
  if (args.flags.has("help")) {
    io.stdout(`${commandHelp(found.command)}\n`);
    return 0;
  }
  try {
    const origin = flagOr(args.flags.get("origin"), io.env.EVAL_API_ORIGIN);
    const token = flagOr(args.flags.get("token"), io.env.EVAL_ACCESS_TOKEN);
    if (!origin) throw new CliError("USAGE", "Set EVAL_API_ORIGIN (or --origin) to the Eval API address");
    if (!token) throw new CliError("USAGE", "Set EVAL_ACCESS_TOKEN (or --token) to your IAM access token");
    const client = createClient({ origin, token, ...(io.fetch ? { fetch: io.fetch } : {}) });
    const result = await runCommand(client, found.command, found.rest, args, io.stdin);
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr(`${error.code}: ${error.message}\n`);
      return 1;
    }
    io.stderr(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function flagOr(flag: string | true | undefined, fallback: string | undefined): string | undefined {
  return typeof flag === "string" ? flag : fallback;
}
