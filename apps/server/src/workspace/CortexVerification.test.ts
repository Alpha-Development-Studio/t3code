import { describe, expect, it } from "vite-plus/test";
import { checkCortexSelfCheck, evaluateCortexVerification } from "./CortexVerification.ts";

const emptySpec = {
  commands: [],
  requireChanges: false,
  selfCheck: false,
  crossReview: false,
  researchCitations: false,
} as const;

const gitContext = { gitChecksRequired: true, filePolicyConfigured: false } as const;

describe("Cortex verification", () => {
  it("never treats supporting evidence alone as verification", () => {
    expect(
      evaluateCortexVerification(emptySpec, { commands: [], secrets: "passed" }, gitContext),
    ).toMatchObject({ state: "unavailable", unavailable: ["verification"] });
    expect(
      evaluateCortexVerification(
        { ...emptySpec, requireChanges: true },
        { commands: [], changeTracking: "passed", secrets: "passed", changes: "passed" },
        gitContext,
      ),
    ).toMatchObject({ state: "unavailable", unavailable: [] });
  });

  it("records a check it cannot perform without blocking a proven pass", () => {
    expect(
      evaluateCortexVerification(
        { ...emptySpec, commands: ["pnpm test"] },
        { commands: ["passed"] },
        gitContext,
      ),
    ).toMatchObject({ state: "passed", unavailable: ["change-tracking", "secrets"] });
  });

  it("fails only on a failed check and needs one decisive pass", () => {
    const spec = {
      commands: ["test"],
      requireChanges: true,
      selfCheck: true,
      crossReview: true,
      researchCitations: true,
    };
    const evidence = {
      commands: ["passed"],
      changeTracking: "passed",
      secrets: "passed",
      filePolicy: "passed",
      changes: "passed",
      selfCheck: "passed",
      crossReview: "passed",
      researchCitations: "passed",
    } as const;
    const context = { gitChecksRequired: true, filePolicyConfigured: true } as const;
    expect(evaluateCortexVerification(spec, evidence, context).state).toBe("passed");
    expect(
      evaluateCortexVerification(spec, { ...evidence, secrets: "failed" }, context),
    ).toMatchObject({ state: "failed", failed: ["secrets"], unavailable: ["cross-review"] });
    expect(
      evaluateCortexVerification(spec, { ...evidence, crossReview: "unavailable" }, context),
    ).toMatchObject({ state: "passed", unavailable: ["cross-review"] });
    expect(
      evaluateCortexVerification(spec, { ...evidence, commands: ["failed"] }, context),
    ).toMatchObject({ state: "failed", failed: ["command:1"] });
    expect(
      evaluateCortexVerification(spec, { ...evidence, filePolicy: "unavailable" }, context),
    ).toMatchObject({ state: "passed", unavailable: ["file-policy"] });
  });

  it("matches the worker self-check against changed paths and declared test results", () => {
    const output =
      "SELF-CHECK\nFiles changed: `src/main.ts`\nTests run: npm test (exit 0)\nNot changed: docs";
    expect(checkCortexSelfCheck(output, ["src/main.ts"]).status).toBe("passed");
    expect(checkCortexSelfCheck(output, ["src/main.ts", "src/other.ts"]).status).toBe("failed");
    expect(checkCortexSelfCheck(output, []).status).toBe("failed");
    expect(
      checkCortexSelfCheck(output.replace("npm test (exit 0)", "npm test"), ["src/main.ts"]).status,
    ).toBe("failed");
    expect(
      checkCortexSelfCheck(output.replace("Not changed: docs", "Not changed: src/main.ts"), [
        "src/main.ts",
      ]).status,
    ).toBe("failed");
    expect(
      checkCortexSelfCheck("Files changed: none\nTests run: none\nNot changed: none", []).status,
    ).toBe("passed");
    expect(checkCortexSelfCheck("Files changed: none", []).status).toBe("failed");
  });
});
