import { describe, expect, it } from "vitest";
import { EvalActions, iamActions } from "./actions.js";

describe("IAM action catalog", () => {
  it("lists each action once and names every action the code checks", () => {
    const listed = iamActions.map((entry) => entry.action);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).toEqual(expect.arrayContaining(Object.values(EvalActions)));
    for (const action of listed) expect(action).toMatch(/^eval:[a-z_]+:[a-z_]+$/);
  });
});
