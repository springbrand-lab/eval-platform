import { createHash } from "node:crypto";
import { CliError, type LineSink } from "./client.js";

export type TrajectoryRequest = {
  projectId: string; samplingId: string; role: "subject" | "evaluator"; evaluationId?: string; runId?: string;
};

const invalid = (message: string) => new CliError("DOWNLOAD_INVALID", message);

/**
 * A trajectory is complete Pi JSONL records followed by one manifest line that counts them and hashes
 * every byte before it. EOF or HTTP 200 alone never proves completeness; the file is kept only when the
 * manifest matches the request, the count and the hash. The manifest line itself is not written.
 */
export function verifyTrajectory(request: TrajectoryRequest) {
  return async (lines: LineSink): Promise<Record<string, unknown>> => {
    const hash = createHash("sha256");
    let previous: { line: Uint8Array; write(): Promise<void> } | null = null;
    let records = 0;
    let bytes = 0;
    for await (const current of lines) {
      if (previous) {
        hash.update(previous.line);
        bytes += previous.line.length;
        records++;
        await previous.write();
      }
      previous = current;
    }
    if (!previous) throw invalid("The trajectory is empty: no manifest");
    let manifest: Record<string, unknown>;
    try { manifest = JSON.parse(Buffer.from(previous.line).toString("utf8")) as Record<string, unknown>; }
    catch { throw invalid("The trajectory's last line is not its manifest"); }
    const runScope = request.runId === undefined ? "project_current" : "exact_run";
    if (manifest.type !== "manifest" || manifest.complete !== true
      || manifest.projectId !== request.projectId || manifest.samplingId !== request.samplingId
      || manifest.role !== request.role || manifest.evaluationId !== request.evaluationId
      || manifest.runId !== request.runId || manifest.runScope !== runScope) {
      throw invalid("The trajectory's manifest does not match the request");
    }
    if (manifest.recordCount !== records) throw invalid(`Expected ${String(manifest.recordCount)} records, received ${records}`);
    const sha256 = hash.digest("hex");
    if (manifest.recordsSha256 !== sha256) throw invalid("The trajectory's SHA-256 does not match its manifest");
    return { status: "complete", records, bytes, sha256, chatId: manifest.chatId, throughSeq: manifest.throughSeq };
  };
}

/**
 * A document (output Schema, a Project's frozen Schema, an Evaluation result) arrives as ordered base64
 * chunks and a final manifest. The file is the reassembled JSON, kept only when the manifest arrives with
 * the expected identity and its size and SHA-256 match the chunks.
 */
export function verifyDocument(expected: Record<string, string | undefined>) {
  return async (lines: LineSink): Promise<Record<string, unknown>> => {
    let offset = 0;
    let manifest: Record<string, unknown> | null = null;
    const chunks: Buffer[] = [];
    for await (const { line } of lines) {
      if (manifest) throw invalid("The document has data after its manifest");
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(Buffer.from(line).toString("utf8")) as Record<string, unknown>; }
      catch { throw invalid("The document has a malformed line"); }
      if (frame.type === "chunk") {
        if (frame.offset !== offset || typeof frame.base64 !== "string") throw invalid("The document's chunks are out of order");
        const bytes = Buffer.from(frame.base64, "base64");
        chunks.push(bytes);
        offset += bytes.length;
      } else if (frame.type === "manifest") {
        manifest = frame;
      } else {
        throw invalid("The document has an unknown line");
      }
    }
    if (!manifest || manifest.displayComplete !== true) throw invalid("The document ended without its manifest");
    for (const [key, value] of Object.entries(expected)) {
      if (value !== undefined && manifest[key] !== value) throw invalid(`The document's ${key} does not match the request`);
    }
    // `display` is the SHA-256 and size of the displayed JSON; null means it is withheld and no bytes were sent.
    const content = Buffer.concat(chunks);
    const display = manifest.display as { totalBytes?: unknown; sha256?: unknown } | null | undefined;
    if (display === null) {
      if (content.length) throw invalid("The document sent bytes for a withheld display");
    } else if (!display || display.totalBytes !== content.length
      || display.sha256 !== createHash("sha256").update(content).digest("hex")) {
      throw invalid("The document's size or SHA-256 does not match its manifest");
    }
    return { manifest, content };
  };
}
