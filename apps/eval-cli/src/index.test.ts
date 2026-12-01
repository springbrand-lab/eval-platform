import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "./index.js";

const ORIGIN = "https://eval.test";
const TOKEN = "iam-token";

type Handler = (request: Request) => Promise<Response> | Response;

function setup(handler: Handler) {
  const requests: Request[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    return handler(request);
  }) as typeof globalThis.fetch;
  const run = (argv: string[], env: Record<string, string | undefined> = { EVAL_API_ORIGIN: ORIGIN, EVAL_ACCESS_TOKEN: TOKEN }) =>
    main(argv, { env, fetch, stdout: (text) => out.push(text), stderr: (text) => err.push(text), stdin: async () => "{}" });
  return { run, requests, out, err, json: () => JSON.parse(out.join("")) as unknown };
}

/** A management MCP answering every tools/call with `answer(name, args)`. */
function mcp(answer: (name: string, args: Record<string, unknown>) => { text: string; isError?: boolean }): Handler {
  return async (request) => {
    const body = await request.json() as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
    const result = answer(body.params.name, body.params.arguments);
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: result.text }], ...(result.isError ? { isError: true } : {}) } });
  };
}

const rpcBody = async (request: Request) => await request.json() as { method: string; params: { name: string; arguments: Record<string, unknown> } };

describe("eval-cli", () => {
  it("requires the Eval address and an IAM token", async () => {
    const app = setup(() => new Response(null, { status: 500 }));
    expect(await app.run(["options", "projects"], {})).toBe(1);
    expect(app.err.join("")).toContain("EVAL_API_ORIGIN");
    expect(app.requests).toHaveLength(0);
  });

  it("runs an operation with the caller's token and prints its JSON", async () => {
    const app = setup(mcp(() => ({ text: JSON.stringify({ items: [{ projectId: "p1" }] }) })));
    expect(await app.run(["options", "projects", "--q", "demo", "--page-size", "5"])).toBe(0);
    const request = app.requests[0]!;
    expect(request.url).toBe(`${ORIGIN}/mcp/eval-management`);
    expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect((await rpcBody(request)).params).toEqual({ name: "list_options", arguments: { category: "projects", q: "demo", pageSize: 5 } });
    expect(app.json()).toEqual({ items: [{ projectId: "p1" }] });
  });

  it("gives every write a key, prints it, and reuses --key so a retry runs once", async () => {
    const app = setup(mcp((_name, args) => ({ text: JSON.stringify({ runId: "r2", key: args.idempotencyKey }) })));
    const submit = ["run", "submit", "--project", "p1", "--json", JSON.stringify({ operation: "execution", selector: { all: true } })];
    expect(await app.run(submit)).toBe(0);
    const generated = (app.json() as { operationKey: string }).operationKey;
    expect(generated).toMatch(/^cli-/u);
    expect((await rpcBody(app.requests[0]!)).params.arguments).toMatchObject({ projectId: "p1", operation: "execution", idempotencyKey: generated });

    app.out.length = 0;
    expect(await app.run([...submit, "--key", "retry-1"])).toBe(0);
    expect(app.json()).toEqual({ operationKey: "retry-1", result: { runId: "r2", key: "retry-1" } });
  });

  it("reports Eval's refusal code and exits 1", async () => {
    const app = setup(mcp(() => ({ isError: true, text: "AUTH_FORBIDDEN: This needs the IAM action eval:run:submit in Eval." })));
    expect(await app.run(["run", "stop", "--project", "p1", "--run", "r1"])).toBe(1);
    expect(app.err.join("")).toBe("AUTH_FORBIDDEN: This needs the IAM action eval:run:submit in Eval.\n");
  });

  it("explains HTTP refusals and rejects unknown flags without calling Eval", async () => {
    const forbidden = setup(() => new Response(null, { status: 403 }));
    expect(await forbidden.run(["run", "show", "r1"])).toBe(1);
    expect(forbidden.err.join("")).toContain("eval:app:use");

    const app = setup(() => new Response(null, { status: 500 }));
    expect(await app.run(["run", "show", "r1", "--bogus", "x"])).toBe(1);
    expect(app.err.join("")).toContain("Unknown flag --bogus");
    expect(app.requests).toHaveLength(0);
  });

  it("uploads a file with its size and SHA-256, then runs the operation with the upload's reference", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-cli-"));
    const file = join(dir, "skill.zip");
    const bytes = Buffer.from("PK zip bytes");
    await writeFile(file, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const app = setup(async (request) => {
      if (request.url.endsWith("/uploads")) {
        expect(Buffer.from(await request.arrayBuffer())).toEqual(bytes);
        return Response.json({ uploadRef: "up-1", byteSize: bytes.length, sha256, expiresAt: "2026-12-03T00:00:00Z" }, { status: 201 });
      }
      return mcp((name, args) => ({ text: JSON.stringify({ name, args }) }))(request);
    });
    expect(await app.run(["agent-resources", "upload-skill", file, "--name", "my-skill", "--key", "k1"])).toBe(0);
    const upload = app.requests[0]!;
    expect(Object.fromEntries(["x-upload-kind", "x-upload-name", "x-upload-media-type", "x-upload-size", "x-upload-sha256"]
      .map((header) => [header, upload.headers.get(header)]))).toEqual({
      "x-upload-kind": "skill", "x-upload-name": "skill.zip", "x-upload-media-type": "application/zip",
      "x-upload-size": String(bytes.length), "x-upload-sha256": sha256,
    });
    expect(app.json()).toMatchObject({ operationKey: "k1", result: { result: {
      name: "upload_agent_skill", args: { name: "my-skill", uploadRef: "up-1", operationKey: "k1" } } } });
  });

  it("refuses an upload Eval stored with different bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eval-cli-"));
    const file = join(dir, "a.md");
    await writeFile(file, "hello");
    const app = setup(() => Response.json({ uploadRef: "up-1", byteSize: 5, sha256: "0".repeat(64), expiresAt: "x" }, { status: 201 }));
    expect(await app.run(["data", "upload", file, "--kind", "material"])).toBe(1);
    expect(app.err.join("")).toContain("UPLOAD_MISMATCH");
  });

  describe("trajectory download", () => {
    const records = ['{"seq":1}\n', '{"seq":2,"text":"中文"}\n'];
    const manifest = (overrides: Record<string, unknown> = {}) => `${JSON.stringify({
      type: "manifest", format: "sp-pi-trajectory/v1", projectId: "p1", samplingId: "s1", runScope: "project_current",
      role: "subject", chatId: "c1", throughSeq: 2, recordCount: 2,
      recordsSha256: createHash("sha256").update(records.join("")).digest("hex"), complete: true, ...overrides,
    })}\n`;
    const serve = (body: string) => setup((request) => {
      expect(new URL(request.url).searchParams.get("role")).toBe("subject");
      // Split mid-line and mid-character to exercise framing.
      const bytes = Buffer.from(body);
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
        controller.close();
      } }), { headers: { "Content-Type": "application/x-ndjson" } });
    });
    const argv = (out: string) => ["run", "trajectory", "--project", "p1", "--sampling", "s1", "--role", "subject", "--out", out];

    it("keeps the records (without the manifest) only when count and hash match", async () => {
      const dir = await mkdtemp(join(tmpdir(), "eval-cli-"));
      const out = join(dir, "t.jsonl");
      const app = serve(records.join("") + manifest());
      expect(await app.run(argv(out))).toBe(0);
      expect(await readFile(out, "utf8")).toBe(records.join(""));
      expect(app.json()).toMatchObject({ out, status: "complete", records: 2 });
    });

    it.each([
      ["a wrong hash", records.join("") + manifest({ recordsSha256: "0".repeat(64) })],
      ["a wrong count", records.join("") + manifest({ recordCount: 3 })],
      ["another case's manifest", records.join("") + manifest({ samplingId: "s2" })],
      ["no manifest", records.join("")],
      ["a truncated line", records.join("") + manifest().slice(0, 20)],
    ])("leaves no file for %s", async (_label, body) => {
      const dir = await mkdtemp(join(tmpdir(), "eval-cli-"));
      const app = serve(body);
      expect(await app.run(argv(join(dir, "t.jsonl")))).toBe(1);
      expect(app.err.join("")).toMatch(/^DOWNLOAD_(INVALID|INCOMPLETE)/u);
      expect(await readdir(dir)).toEqual([]);
    });
  });

  describe("document download", () => {
    const content = Buffer.from('{"type":"object"}');
    const display = { totalBytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
    const serve = (manifest: Record<string, unknown>) => setup(() => new Response([
      JSON.stringify({ type: "chunk", offset: 0, base64: content.subarray(0, 5).toString("base64") }),
      JSON.stringify({ type: "chunk", offset: 5, base64: content.subarray(5).toString("base64") }),
      JSON.stringify({ type: "manifest", format: "eval-management-json/v1", kind: "output_schema", outputSchemaId: "o1",
        display, sourceRedacted: false, withheld: false, displayComplete: true, ...manifest }),
    ].join("\n") + "\n"));

    it("reassembles the chunks when size and SHA-256 match the manifest", async () => {
      const dir = await mkdtemp(join(tmpdir(), "eval-cli-"));
      const out = join(dir, "schema.json");
      const app = serve({});
      expect(await app.run(["schema", "show", "--id", "o1", "--out", out])).toBe(0);
      expect(await readFile(out, "utf8")).toBe('{"type":"object"}');
    });

    it.each([
      ["a wrong SHA-256", { display: { ...display, sha256: "0".repeat(64) } }],
      ["a wrong size", { display: { ...display, totalBytes: 3 } }],
      ["bytes for a withheld display", { display: null }],
      ["no display", { display: undefined }],
      ["another Schema", { outputSchemaId: "o2" }],
    ])("leaves no file for %s", async (_label, manifest) => {
      const dir = await mkdtemp(join(tmpdir(), "eval-cli-"));
      const app = serve(manifest);
      expect(await app.run(["schema", "show", "--id", "o1", "--out", join(dir, "s.json")])).toBe(1);
      expect(app.err.join("")).toMatch(/^DOWNLOAD_INVALID/u);
      expect(await readdir(dir)).toEqual([]);
    });
  });

  it("prints usage and per-command help", async () => {
    const app = setup(() => new Response(null, { status: 500 }));
    expect(await app.run([])).toBe(0);
    expect(app.out.join("")).toContain("run trajectory");
    app.out.length = 0;
    expect(await app.run(["run", "submit", "--help"])).toBe(0);
    expect(app.out.join("")).toContain("--key <key> sets idempotencyKey");
  });
});
