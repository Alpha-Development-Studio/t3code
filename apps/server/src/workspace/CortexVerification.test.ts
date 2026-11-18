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
  it("does not treat a safety scan or a missing check as verification", () => {
    expect(
      evaluateCortexVerification(emptySpec, { commands: [], secrets: "passed" }, gitContext),
    ).toMatchObject({ state: "unavailable", unavailable: ["verification"] });
    const spec = { ...emptySpec, commands: ["test"] };
    expect(evaluateCortexVerification(spec, { commands: ["passed"] }, gitContext)).toMatchObject({
      state: "unavailable",
      unavailable: ["change-tracking", "secrets"],
    });
    expect(
      evaluateCortexVerification(
        spec,
        { commands: [] },
        { ...gitContext, gitChecksRequired: false },
      ),
    ).toMatchObject({ state: "unavailable", unavailable: ["command:1"] });
  });

  it("requires all configured checks and fails closed for incomplete or unsafe evidence", () => {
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
    ).toMatchObject({ state: "unavailable", unavailable: ["cross-review"] });
    expect(
      evaluateCortexVerification(spec, { ...evidence, commands: ["failed"] }, context),
    ).toMatchObject({ state: "failed", failed: ["command:1"] });
    expect(
      evaluateCortexVerification(spec, { ...evidence, filePolicy: "unavailable" }, context),
    ).toMatchObject({ state: "unavailable", unavailable: ["file-policy"] });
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
