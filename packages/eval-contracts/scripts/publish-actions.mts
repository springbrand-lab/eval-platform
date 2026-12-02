// 把 src/actions.ts 整份发布成 saas-iam 里本应用的功能点（从 saas-hr 的 packages/contracts/scripts/publish-actions.mts 复制）。
// 发布就是替换：清单里没有的功能点，IAM 会连同授权一起删掉；改名等于删旧加新。
// push 到 main 时由 .github/workflows/iam-actions.yml 自动运行；手动运行（在仓库根目录）：
//   pnpm iam:actions            预览
//   pnpm iam:actions --write    发布
// 需要 IAM_CLIENT_ID / IAM_CLIENT_SECRET（环境变量或 apps/eval-web/.dev.vars），IAM_ORIGIN 默认生产。
import { existsSync, readFileSync } from "node:fs";
import { iamActions } from "../src/actions.ts";

const envFile = new URL("../../../apps/eval-web/.dev.vars", import.meta.url);
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && process.env[match[1]!] === undefined) process.env[match[1]!] = match[2]!.trim();
  }
}
const origin = (process.env.IAM_ORIGIN || "https://iam.cuecue.cc").replace(/\/+$/, "");
const { IAM_CLIENT_ID: clientId, IAM_CLIENT_SECRET: clientSecret } = process.env;
if (!clientId || !clientSecret) throw new Error("需要 IAM_CLIENT_ID 和 IAM_CLIENT_SECRET（IAM 后台 应用 → 本应用）");

console.log(`IAM ${origin}：${iamActions.length} 个功能点`);
for (const entry of iamActions) console.log(`  ${entry.action}  ${entry.module} › ${entry.page} › ${entry.name}`);
if (!process.argv.includes("--write")) {
  console.log("预览完成，加 --write 写入。");
  process.exit(0);
}
const response = await fetch(`${origin}/api/v1/app/actions`, {
  method: "PUT",
  headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`, "Content-Type": "application/json" },
  body: JSON.stringify({ actions: iamActions }),
});
const body = await response.json().catch(() => null) as { success?: boolean; msg?: unknown[]; errMsg?: string } | null;
if (!response.ok || !body?.success) throw new Error(`写入失败：${body?.errMsg || response.status}`);
console.log(`已写入 ${body.msg?.length ?? 0} 个功能点。`);
