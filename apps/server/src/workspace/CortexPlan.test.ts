import { describe, expect, it } from "@effect/vitest";

import { markCortexPlanTaskComplete } from "./CortexPlan.ts";

describe("markCortexPlanTaskComplete", () => {
  it("marks only the named open task and preserves every other byte", () => {
    const before = [
      "# Plan",
      "",
      "- [x] P0 Already done",
      "- [ ] P1 First task",
      "  deps: P0",
      "- [ ] P2 Second task",
      "",
    ].join("\r\n");

    expect(markCortexPlanTaskComplete(before, "P1")).toBe(
      [
        "# Plan",
        "",
        "- [x] P0 Already done",
        "- [x] P1 First task",
        "  deps: P0",
        "- [ ] P2 Second task",
        "",
      ].join("\r\n"),
    );
  });

  it("leaves the plan unchanged when the task is already complete or absent", () => {
    const plan = "# Plan\n- [x] P0 Done\n- [ ] P1 Next\n";
    expect(markCortexPlanTaskComplete(plan, "P0")).toBe(plan);
    expect(markCortexPlanTaskComplete(plan, "P9")).toBe(plan);
  });
});
