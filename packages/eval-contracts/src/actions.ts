/**
 * Eval's action catalog in saas-iam (application key `eval`), shared by the API (management tool checks)
 * and the web Worker (sign-in). The IAM console grants these to roles and people. Pushing to main publishes
 * the whole list (`.github/workflows/iam-actions.yml`); an action removed here is deleted in IAM with its grants.
 *
 * `action` is `module:resource:operation`; `module` › `page` › `name` only label it in the console.
 * This file has no imports so CI can publish it without installing the workspace.
 */
export const EVAL_APPLICATION = "eval";

export const iamActions = [
  /** Read anything, preview a Run, stage an upload. Also required for every other action and to sign in. */
  { action: "eval:app:use", resourceType: "eval_app", module: "Eval", page: "Eval 评测", name: "使用", sortOrder: 0 },
  /** Save initial resources, prepare inputs, bind data resources. */
  { action: "eval:data:write", resourceType: "eval_app", module: "Eval", page: "Eval 评测", name: "写数据", sortOrder: 1 },
  /** Upload Agent Skills and references, create output Schemas and Agents. */
  { action: "eval:agent:write", resourceType: "eval_app", module: "Eval", page: "Eval 评测", name: "管理 Agent", sortOrder: 2 },
  /** Create a Project (and its first Run). */
  { action: "eval:project:create", resourceType: "eval_app", module: "Eval", page: "Eval 评测", name: "建项目", sortOrder: 3 },
  /** Submit or stop a Run. */
  { action: "eval:run:submit", resourceType: "eval_app", module: "Eval", page: "Eval 评测", name: "提交 Run", sortOrder: 4 },
] as const;

export type EvalAction = (typeof iamActions)[number]["action"];

export const EvalActions = {
  use: iamActions[0].action,
  dataWrite: iamActions[1].action,
  agentWrite: iamActions[2].action,
  projectCreate: iamActions[3].action,
  runSubmit: iamActions[4].action,
} as const satisfies Record<string, EvalAction>;
