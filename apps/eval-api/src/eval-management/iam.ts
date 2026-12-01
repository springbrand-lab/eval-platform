import { createTokenVerifier, type TokenVerifier } from "@springbrand/auth/verify";
import type { managementSchemas } from "./schemas.js";

/**
 * A person (or an Agent acting for one) calls the management API with their own IAM access token
 * instead of the shared Moss secret. Eval knows who is calling and asks IAM, with that same token,
 * what they may do: there is no separate confirmation step, a granted action is enough.
 *
 * Records are still written as the fixed Eval SP service account; the caller is recorded as the actor.
 */

/** The IAM application key of Eval; its permission catalog holds the actions below. */
export const EVAL_APPLICATION = "eval";
export const EvalActions = {
  /** Read anything, preview a Run, stage an upload. Also required for every other action. */
  use: "eval:app:use",
  /** Save initial resources, prepare inputs, bind data resources. */
  dataWrite: "eval:data:write",
  /** Upload Agent Skills and references, create output Schemas and Agents. */
  agentWrite: "eval:agent:write",
  /** Create a Project (and its first Run). */
  projectCreate: "eval:project:create",
  /** Submit or stop a Run. */
  runSubmit: "eval:run:submit",
} as const;
export type EvalAction = (typeof EvalActions)[keyof typeof EvalActions];

/** The action each management tool needs. A tool missing here cannot be called with an IAM token. */
export const TOOL_ACTIONS: Record<keyof typeof managementSchemas, EvalAction> = {
  list_options: EvalActions.use,
  get_preparation: EvalActions.use,
  search_agent_resources: EvalActions.use,
  preview_run: EvalActions.use,
  reconcile_operation: EvalActions.use,
  get_run: EvalActions.use,
  get_metrics: EvalActions.use,
  inspect_case: EvalActions.use,
  get_case_usage: EvalActions.use,
  save_initial_resource: EvalActions.dataWrite,
  prepare_inputs: EvalActions.dataWrite,
  bind_data_resources: EvalActions.dataWrite,
  upload_agent_skill: EvalActions.agentWrite,
  upload_agent_reference: EvalActions.agentWrite,
  create_output_schema: EvalActions.agentWrite,
  create_agent: EvalActions.agentWrite,
  create_project: EvalActions.projectCreate,
  submit_run: EvalActions.runSubmit,
  stop_run: EvalActions.runSubmit,
};

/** Who is calling the management API. The shared secret is the old trusted Moss caller and may do everything. */
export type ManagementCaller =
  | { kind: "service" }
  | { kind: "person"; principalId: string; agentPrincipalId: string | null; actions: ReadonlySet<string> };

export function callerMay(caller: ManagementCaller, action: EvalAction): boolean {
  // `*` grants the whole Eval catalog.
  return caller.kind === "service" || caller.actions.has(action) || caller.actions.has("*");
}

/** Who an IAM token names: a person, or an Agent acting for one (`obo`), or an Agent itself. */
export type IamIdentity = { principalId: string; agentPrincipalId: string | null };

export type ManagementIam = {
  /** The token's identity, or null when it is invalid, expired, or from another organization; throws IamUnavailableError when IAM's keys cannot be read. */
  identify(token: string): Promise<IamIdentity | null>;
  /**
   * The caller's Eval actions, asked of IAM with the caller's own token (an Agent acting for a person
   * gets only what both hold). `active` is false when IAM refuses the token: the person or Agent is
   * gone or suspended, or an Agent acts for nobody.
   */
  permissions(token: string, identity: IamIdentity): Promise<{ active: boolean; actions: ReadonlySet<string> }>;
};

/** jose's codes for a token that is malformed, expired, wrongly signed or for a key IAM does not have. */
const INVALID_TOKEN_CODES = new Set([
  "ERR_JWS_INVALID", "ERR_JWT_INVALID", "ERR_JWT_EXPIRED", "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JWKS_NO_MATCHING_KEY", "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JOSE_ALG_NOT_ALLOWED", "ERR_JOSE_NOT_SUPPORTED",
]);

/** Thrown when IAM cannot answer; the caller gets a 503, never a silent allow. */
export class IamUnavailableError extends Error {}

/**
 * Verifies tokens locally against IAM's JWKS and asks IAM for the caller's Eval actions with the caller's
 * own token (`GET /api/v1/admin/me/permissions?applications=eval`), so Eval needs no IAM credential of its
 * own. Answers are cached per caller for `cacheMs`, so a grant or suspension takes effect within that window.
 */
export function createManagementIam(options: {
  origin: string;
  /** The IAM organization Eval serves; tokens from any other organization are rejected. */
  tenantId: string;
  cacheMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  /** Tests replace token verification. */
  verifier?: Pick<TokenVerifier, "verify">;
}): ManagementIam {
  const verifier = options.verifier ?? createTokenVerifier({ issuer: options.origin });
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 30_000;
  const cache = new Map<string, { value: { active: boolean; actions: ReadonlySet<string> }; expires: number }>();
  const path = `/api/v1/admin/me/permissions?applications=${EVAL_APPLICATION}`;

  return {
    async identify(token) {
      let claims;
      try {
        claims = await verifier.verify(token);
      } catch (error) {
        // A bad token is the caller's problem (401); failing to fetch IAM's keys is IAM's (503).
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === "string" && INVALID_TOKEN_CODES.has(code)) return null;
        throw new IamUnavailableError("Could not verify the token against IAM's keys", { cause: error });
      }
      if (claims.typ === "account" || claims.tid !== options.tenantId) return null;
      if (claims.typ === "agent") {
        return claims.obo
          ? { principalId: claims.obo, agentPrincipalId: claims.sub }
          : { principalId: claims.sub, agentPrincipalId: null };
      }
      return { principalId: claims.sub, agentPrincipalId: null };
    },
    async permissions(token, identity) {
      const key = `${identity.principalId}\u0000${identity.agentPrincipalId ?? ""}`;
      const hit = cache.get(key);
      if (hit && hit.expires > now()) return hit.value;
      let response: Response;
      try {
        response = await fetcher(`${options.origin}${path}`, {
          method: "GET", redirect: "manual", headers: { Authorization: `Bearer ${token}` },
        });
      } catch (cause) {
        throw new IamUnavailableError("IAM is unreachable", { cause });
      }
      // IAM refusing the token (suspended, removed, an Agent acting for nobody) is a refusal, not an outage.
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        return { active: false, actions: new Set<string>() };
      }
      const json = await response.json().catch(() => null) as { success?: boolean; msg?: { applications?: Record<string, unknown> } } | null;
      if (!response.ok || !json?.success) throw new IamUnavailableError(`IAM permissions → ${response.status}`);
      const listed = json.msg?.applications?.[EVAL_APPLICATION];
      const value = { active: true, actions: new Set(Array.isArray(listed) ? listed.filter((item): item is string => typeof item === "string") : []) };
      cache.set(key, { value, expires: now() + cacheMs });
      return value;
    },
  };
}
