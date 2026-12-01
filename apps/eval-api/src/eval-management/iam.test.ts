import { describe, expect, it, vi } from "vitest";
import type { AccessTokenClaims } from "@springbrand/auth/verify";
import { createManagementIam, EvalActions, IamUnavailableError, type ManagementIam } from "./iam.js";
import { MANAGEMENT_TOKEN, setupManagement } from "./test-fixture.js";

const PERSON = "person-1";
const AGENT = "agent-1";

function fakeIam(actions: string[], options: { active?: boolean; unavailable?: boolean } = {}) {
  const permissions = vi.fn(async (_token: string, _identity: { principalId: string; agentPrincipalId: string | null }) => {
    if (options.unavailable) throw new IamUnavailableError("down");
    return { active: options.active ?? true, actions: new Set(actions) };
  });
  const iam: ManagementIam = {
    identify: async (token) => token === "person-token" ? { principalId: PERSON, agentPrincipalId: null }
      : token === "obo-token" ? { principalId: PERSON, agentPrincipalId: AGENT } : null,
    permissions,
  };
  return { iam, permissions };
}

const listOptions = { category: "projects" };
const submit = { operationKey: "submit-key-0001", projectId: "project-1", operation: "execution",
  targets: { projectSampleIds: ["sample-1"], samplingIds: [] }, expectedPlanDigests: { execution: "a".repeat(64) } };

async function toolText(response: Response) {
  const body = await response.json() as { result: { isError?: boolean; content: [{ text: string }] } };
  return { isError: body.result.isError ?? false, text: body.result.content[0].text };
}

describe("management API with personal IAM tokens", () => {
  it("lets a person with eval:app:use read, and refuses a write they are not granted", async () => {
    const { iam, permissions } = fakeIam([EvalActions.use]);
    const app = setupManagement(true, undefined, iam);
    const read = await toolText(await app.rpc({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "list_options", arguments: listOptions } }, "person-token"));
    expect(read.isError).toBe(false);
    expect(permissions).toHaveBeenCalledWith("person-token", { principalId: PERSON, agentPrincipalId: null });

    const write = await toolText(await app.rpc({ jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "submit_run", arguments: submit } }, "person-token"));
    expect(write).toEqual({ isError: true, text: expect.stringContaining(`AUTH_FORBIDDEN: This needs the IAM action ${EvalActions.runSubmit}`) });
    expect(app.services.admission.submit).not.toHaveBeenCalled();
  });

  it("runs a write when the action is granted (or `*`), with no confirmation step", async () => {
    for (const actions of [[EvalActions.use, EvalActions.runSubmit], ["*"]]) {
      const app = setupManagement(true, undefined, fakeIam(actions).iam);
      const result = await toolText(await app.rpc({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "stop_run", arguments: { projectId: "project-1", runId: "run-1", operationKey: "stop-key-00001" } } }, "person-token"));
      expect(result.text).not.toContain("AUTH_FORBIDDEN");
    }
  });

  it("asks IAM with the Agent's on-behalf token, so it gets what the Agent and the person both hold", async () => {
    const { iam, permissions } = fakeIam([EvalActions.use]);
    const app = setupManagement(true, undefined, iam);
    expect((await app.rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "obo-token")).status).toBe(200);
    expect(permissions).toHaveBeenCalledWith("obo-token", { principalId: PERSON, agentPrincipalId: AGENT });
  });

  it("rejects unknown tokens, people without eval:app:use, inactive people, and fails closed when IAM is down", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const cases: Array<[ManagementIam, string, number]> = [
      [fakeIam([EvalActions.use]).iam, "someone-else", 401],
      [fakeIam([]).iam, "person-token", 403],
      [fakeIam([EvalActions.use], { active: false }).iam, "person-token", 403],
      [fakeIam([EvalActions.use], { unavailable: true }).iam, "person-token", 503],
      [{ ...fakeIam([EvalActions.use]).iam, identify: async () => { throw new IamUnavailableError("keys"); } }, "person-token", 503],
    ];
    for (const [iam, token, status] of cases) {
      const app = setupManagement(true, undefined, iam);
      expect((await app.rpc(ping, token)).status).toBe(status);
      expect(app.ownerServices).not.toHaveBeenCalled();
    }
  });

  it("still accepts the shared secret during the switch, and IAM tokens fail without IAM configured", async () => {
    const app = setupManagement();
    expect((await app.rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, MANAGEMENT_TOKEN)).status).toBe(200);
    expect((await app.rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "person-token")).status).toBe(401);
  });
});

describe("createManagementIam", () => {
  const claims = (value: Record<string, unknown>) => value as AccessTokenClaims;
  const base = { iat: 0, exp: 0, iss: "https://iam.test", uid: "u", av: 1 };
  const setup = (verified: AccessTokenClaims | Error, answer: (token: string) => Response = () =>
    Response.json({ success: true, msg: { applications: { eval: [EvalActions.use, EvalActions.runSubmit] } } })) => {
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://iam.test/api/v1/admin/me/permissions?applications=eval");
      return answer(new Headers(init?.headers).get("authorization")!.slice(7));
    });
    let time = 0;
    const iam = createManagementIam({
      origin: "https://iam.test", tenantId: "tenant-1",
      fetch: fetch as unknown as typeof globalThis.fetch, now: () => time, cacheMs: 1000,
      verifier: { verify: async () => { if (verified instanceof Error) throw verified; return verified; } },
    });
    return { iam, fetch, advance: (ms: number) => { time += ms; } };
  };
  const person = { principalId: "p", agentPrincipalId: null };

  it("maps a person token, an obo Agent token and a plain Agent token to who is acting", async () => {
    expect(await setup(claims({ ...base, typ: "human", sub: "p", tid: "tenant-1", acc: "a", sid: "s" })).iam.identify("t"))
      .toEqual({ principalId: "p", agentPrincipalId: null });
    expect(await setup(claims({ ...base, typ: "agent", sub: "a", tid: "tenant-1", own: null, cid: "c", obo: "p" })).iam.identify("t"))
      .toEqual({ principalId: "p", agentPrincipalId: "a" });
    expect(await setup(claims({ ...base, typ: "agent", sub: "a", tid: "tenant-1", own: null, cid: "c" })).iam.identify("t"))
      .toEqual({ principalId: "a", agentPrincipalId: null });
  });

  it("rejects another organization's token, account tokens and invalid tokens", async () => {
    expect(await setup(claims({ ...base, typ: "human", sub: "p", tid: "other", acc: "a", sid: "s" })).iam.identify("t")).toBeNull();
    expect(await setup(claims({ typ: "account", sub: "a", sid: "s", iat: 0, exp: 0, iss: "x" })).iam.identify("t")).toBeNull();
    const jose = (code: string) => Object.assign(new Error(code), { code });
    for (const code of ["ERR_JWS_INVALID", "ERR_JWT_EXPIRED", "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JWKS_NO_MATCHING_KEY"]) {
      expect(await setup(jose(code)).iam.identify("t")).toBeNull();
    }
  });

  it("reports IAM as unavailable, not the token as invalid, when IAM's keys cannot be read", async () => {
    for (const error of [Object.assign(new Error("timeout"), { code: "ERR_JWKS_TIMEOUT" }), new TypeError("fetch failed")]) {
      await expect(setup(error).iam.identify("t")).rejects.toBeInstanceOf(IamUnavailableError);
    }
  });

  it("asks IAM with the caller's own token, and caches the answer per caller briefly", async () => {
    const { iam, fetch, advance } = setup(new Error("unused"));
    expect(await iam.permissions("tok-1", person)).toEqual({ active: true, actions: new Set([EvalActions.use, EvalActions.runSubmit]) });
    await iam.permissions("tok-2", person);
    expect(fetch).toHaveBeenCalledTimes(1);
    await iam.permissions("tok-3", { principalId: "p", agentPrincipalId: "a" });
    expect(fetch).toHaveBeenCalledTimes(2);
    advance(1001);
    await iam.permissions("tok-1", person);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("treats a refused token as inactive and an outage as unavailable", async () => {
    for (const status of [401, 403]) {
      expect((await setup(new Error("unused"), () => new Response(null, { status })).iam.permissions("t", person)).active).toBe(false);
    }
    await expect(setup(new Error("unused"), () => new Response(null, { status: 502 })).iam.permissions("t", person))
      .rejects.toBeInstanceOf(IamUnavailableError);
    await expect(setup(new Error("unused"), () => { throw new TypeError("fetch failed"); }).iam.permissions("t", person))
      .rejects.toBeInstanceOf(IamUnavailableError);
    // Eval missing from the answer (not installed or disabled): active, but no actions.
    expect((await setup(new Error("unused"), () => Response.json({ success: true, msg: { applications: {} } })).iam.permissions("t", person)).actions.size).toBe(0);
  });
});
