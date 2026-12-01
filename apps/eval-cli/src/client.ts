import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { basename } from "node:path";
import { Readable } from "node:stream";

/** Paths of the Eval API's management surface (the same one the old Moss tools used). */
export const MCP_PATH = "/mcp/eval-management";
export const UPLOAD_PATH = `${MCP_PATH}/uploads`;
export const TRAJECTORY_PATH = `${MCP_PATH}/trajectories`;
export const DOCUMENT_PATH = `${MCP_PATH}/documents`;

/** A refusal or failure the user can act on; the CLI prints `code: message` and exits 1. */
export class CliError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type UploadKind = "prompt" | "material" | "session" | "skill" | "reference";
export type UploadReceipt = { uploadRef: string; byteSize: number; sha256: string; expiresAt: string };

const MEDIA_TYPES: Record<string, string> = {
  zip: "application/zip", json: "application/json", jsonl: "application/x-ndjson", ndjson: "application/x-ndjson",
  md: "text/markdown", txt: "text/plain", csv: "text/csv", pdf: "application/pdf", html: "text/html",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function mediaTypeOf(file: string): string {
  const extension = file.toLowerCase().split(".").pop() ?? "";
  return MEDIA_TYPES[extension] ?? "application/octet-stream";
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Talks to the Eval API with the caller's own IAM token (`EVAL_ACCESS_TOKEN`). Eval checks the
 * caller's IAM actions on every call; the CLI holds no other credential.
 */
export function createClient(options: { origin: string; token: string; fetch?: typeof fetch }) {
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const origin = options.origin.replace(/\/+$/u, "");
  const auth = { Authorization: `Bearer ${options.token}` };
  let rpcId = 0;

  async function send(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetcher(`${origin}${path}`, { ...init, redirect: "manual" });
    } catch (cause) {
      throw new CliError("EVAL_UNREACHABLE", `Could not reach Eval at ${origin}: ${String(cause)}`);
    }
    if (response.status === 401) throw new CliError("AUTH_UNAUTHENTICATED", "Eval did not accept the token. Check EVAL_ACCESS_TOKEN.");
    if (response.status === 403) throw new CliError("AUTH_FORBIDDEN", "You (or the Agent acting for you) lack eval:app:use in IAM.");
    if (response.status === 503) throw new CliError("IAM_UNAVAILABLE", "Eval could not check permissions with IAM. Try again shortly.");
    if (response.status === 404 && path.startsWith(MCP_PATH)) {
      throw new CliError("EVAL_MANAGEMENT_DISABLED", "This Eval deployment does not enable the management API.");
    }
    return response;
  }

  async function failure(response: Response, what: string): Promise<never> {
    const text = await response.text().catch(() => "");
    let code = `HTTP_${response.status}`;
    let message = text.slice(0, 500);
    try {
      const body = JSON.parse(text) as { code?: unknown; errMsg?: unknown; message?: unknown; error?: unknown };
      if (typeof body.code === "string") code = body.code;
      if (typeof body.errMsg === "string") message = body.errMsg;
      else if (typeof body.message === "string") message = body.message;
      else if (typeof body.error === "string") message = body.error;
    } catch { /* not JSON */ }
    throw new CliError(code, `${what} failed: ${message || response.statusText}`);
  }

  async function rpc(method: string, params: unknown): Promise<unknown> {
    const response = await send(MCP_PATH, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    });
    if (!response.ok) await failure(response, method);
    const body = await response.json() as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new CliError("RPC_ERROR", body.error.message ?? "Eval returned an RPC error");
    return body.result;
  }

  return {
    /** Runs one management operation; a tool failure becomes a CliError with Eval's public code. */
    async call(tool: string, args: Record<string, unknown>): Promise<unknown> {
      const result = await rpc("tools/call", { name: tool, arguments: args }) as {
        isError?: boolean; content?: Array<{ type: string; text?: string }>;
      };
      const text = result.content?.find((part) => part.type === "text")?.text ?? "";
      if (result.isError) {
        const colon = text.indexOf(":");
        throw colon > 0 ? new CliError(text.slice(0, colon), text.slice(colon + 1).trim()) : new CliError("EVAL_ERROR", text);
      }
      try { return JSON.parse(text) as unknown; } catch { return text; }
    },

    /** Every operation with its input schema, as Eval advertises it. */
    async tools(): Promise<Array<{ name: string; description: string; inputSchema: unknown }>> {
      const result = await rpc("tools/list", {}) as { tools: Array<{ name: string; description: string; inputSchema: unknown }> };
      return result.tools;
    },

    /**
     * Uploads a local file with its size and SHA-256; Eval verifies both. The upload ID is chosen
     * here, so an interrupted transfer is recovered by reading its receipt instead of uploading twice.
     */
    async upload(file: string, kind: UploadKind, mediaType = mediaTypeOf(file)): Promise<UploadReceipt> {
      const { size } = await stat(file);
      const sha256 = await sha256File(file);
      const uploadId = randomUUID();
      const metadata = { kind, name: basename(file), mediaType, byteSize: size, sha256 };
      let response: Response;
      try {
        response = await send(UPLOAD_PATH, {
          method: "POST",
          headers: {
            ...auth, "Content-Type": "application/octet-stream", "Content-Length": String(size),
            "X-Upload-Id": uploadId, "X-Upload-Kind": kind, "X-Upload-Name": encodeURIComponent(metadata.name),
            "X-Upload-Media-Type": mediaType, "X-Upload-Size": String(size), "X-Upload-Sha256": sha256,
          },
          body: Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>,
          duplex: "half",
        } as RequestInit);
      } catch (error) {
        if (!(error instanceof CliError) || error.code !== "EVAL_UNREACHABLE") throw error;
        const recovered = await send(`${UPLOAD_PATH}/${uploadId}`, { method: "GET", headers: auth }).catch(() => null);
        if (!recovered?.ok) throw error;
        response = recovered;
      }
      if (!response.ok) await failure(response, "upload");
      const receipt = await response.json() as UploadReceipt;
      if (receipt.byteSize !== size || receipt.sha256 !== sha256) {
        throw new CliError("UPLOAD_MISMATCH", "Eval stored different bytes than were sent");
      }
      return { uploadRef: receipt.uploadRef, byteSize: receipt.byteSize, sha256: receipt.sha256, expiresAt: receipt.expiresAt };
    },

    /** Streams a JSONL download to `out` (via a temporary file); `verify` sees every line and must accept the last. */
    async download(path: string, query: Record<string, string | undefined>, out: string,
      verify: (lines: LineSink) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
      const url = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) url.set(key, value);
      const response = await send(`${path}?${url}`, { method: "GET", headers: { ...auth, Accept: "application/x-ndjson" } });
      if (!response.ok || !response.body) await failure(response, "download");
      const temporary = `${out}.partial-${randomUUID().slice(0, 8)}`;
      const handle = await open(temporary, "w");
      try {
        const sink = lineSink(response.body!, handle);
        // A verifier that reassembles the file (documents) returns its bytes as `content` instead of writing lines.
        const { content, ...summary } = await verify(sink);
        if (content instanceof Uint8Array) await handle.write(content);
        await handle.close();
        await rename(temporary, out);
        return summary;
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(temporary, { force: true });
        throw error;
      }
    },
  };
}

export type EvalClient = ReturnType<typeof createClient>;

/** Reads a newline-framed stream line by line, writing each raw line (with its newline) through `write`. */
export type LineSink = AsyncIterable<{ line: Uint8Array; write(): Promise<void> }>;

function lineSink(body: ReadableStream<Uint8Array>, handle: Awaited<ReturnType<typeof open>>): LineSink {
  return {
    async *[Symbol.asyncIterator]() {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          if (end < 0) {
            pending.push(chunk.subarray(start));
            pendingBytes += chunk.length - start;
            break;
          }
          pending.push(chunk.subarray(start, end + 1));
          pendingBytes += end + 1 - start;
          const line = Buffer.concat(pending, pendingBytes);
          pending = [];
          pendingBytes = 0;
          yield { line, write: async () => { await handle.write(line); } };
          start = end + 1;
        }
      }
      if (pendingBytes) throw new CliError("DOWNLOAD_INCOMPLETE", "The download ended in the middle of a line");
    },
  };
}
