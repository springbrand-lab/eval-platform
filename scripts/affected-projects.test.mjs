import assert from "node:assert/strict";
import test from "node:test";
import { affectedProjects } from "./affected-projects.mjs";

test("keeps an app-local change isolated", () => {
  assert.deepEqual(affectedProjects(["apps/eval-web/src/index.ts"]), {
    api: false,
    cli: false,
    web: true,
    packages: false,
    any: true,
  });
});

test("includes workspace dependents", () => {
  // eval-cli is a standalone client of the Eval API and depends on no workspace package.
  assert.deepEqual(affectedProjects(["packages/eval-contracts/src/model.ts"]), {
    api: true,
    cli: false,
    web: true,
    packages: true,
    any: true,
  });
});

test("runs everything for shared root configuration", () => {
  assert.deepEqual(affectedProjects(["pnpm-lock.yaml"]), {
    api: true,
    cli: true,
    web: true,
    packages: true,
    any: true,
  });
});

test("keeps a workspace dependency update isolated when its manifest changed", () => {
  assert.deepEqual(affectedProjects(["pnpm-lock.yaml", "apps/eval-cli/package.json"]), {
    api: false,
    cli: true,
    web: false,
    packages: false,
    any: true,
  });
});

test("runs everything when affected-project detection changes", () => {
  assert.deepEqual(affectedProjects(["scripts/affected-projects.mjs"]), {
    api: true,
    cli: true,
    web: true,
    packages: true,
    any: true,
  });
});

test("runs everything when a CI action changes", () => {
  assert.deepEqual(affectedProjects([".github/actions/prepare-workspace/action.yml"]), {
    api: true,
    cli: true,
    web: true,
    packages: true,
    any: true,
  });
});

test("ignores documentation-only changes", () => {
  assert.deepEqual(affectedProjects(["README.md"]), {
    api: false,
    cli: false,
    web: false,
    packages: false,
    any: false,
  });
});

test("deploys the API when its deployment files change", () => {
  assert.deepEqual(affectedProjects(["infra/aws/deploy/compose.yaml"]), {
    api: true,
    cli: false,
    web: false,
    packages: false,
    any: true,
  });
});

test("runs everything when the sp-platform submodule pointer moves", () => {
  for (const file of ["vendor/sp-platform", ".gitmodules"]) {
    assert.deepEqual(affectedProjects([file]), {
      api: true,
      cli: true,
      web: true,
      packages: true,
      any: true,
    });
  }
});
