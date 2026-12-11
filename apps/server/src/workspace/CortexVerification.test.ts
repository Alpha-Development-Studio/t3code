import { describe, expect, it } from "vite-plus/test";
import {
  checkCortexSelfCheck,
  evaluateCortexVerification,
  hasCortexCitation,
} from "./CortexVerification.ts";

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

  it("does not verify a passing command when the secrets check is unavailable", () => {
    expect(
      evaluateCortexVerification(
        { ...emptySpec, commands: ["pnpm test"] },
        { commands: ["passed"], changeTracking: "passed", secrets: "unavailable" },
        gitContext,
      ),
    ).toMatchObject({ state: "unavailable", unavailable: ["secrets"] });
  });

  it("does not verify a passing command when the file policy check is unavailable", () => {
    expect(
      evaluateCortexVerification(
        { ...emptySpec, commands: ["pnpm test"] },
        {
          commands: ["passed"],
          changeTracking: "passed",
          secrets: "passed",
          filePolicy: "unavailable",
        },
        { gitChecksRequired: true, filePolicyConfigured: true },
      ),
    ).toMatchObject({ state: "unavailable", unavailable: ["file-policy"] });
  });

  it("does not verify when the required cross-review is unavailable", () => {
    expect(
      evaluateCortexVerification(
        { ...emptySpec, commands: ["pnpm test"], crossReview: true },
        {
          commands: ["passed"],
          changeTracking: "passed",
          secrets: "passed",
          crossReview: "unavailable",
        },
        gitContext,
      ),
    ).toMatchObject({ state: "unavailable", unavailable: ["cross-review"] });
  });

  it("does not verify when the required research citation check is unavailable", () => {
    expect(
      evaluateCortexVerification(
        { ...emptySpec, commands: ["pnpm test"], researchCitations: true },
        {
          commands: ["passed"],
          changeTracking: "passed",
          secrets: "passed",
          researchCitations: "unavailable",
        },
        gitContext,
      ),
    ).toMatchObject({ state: "unavailable", unavailable: ["research-citations"] });
  });

  it("recognizes only URL-shaped research citations", () => {
    expect(hasCortexCitation("Source: https://example.com/paper")).toBe(true);
    expect(hasCortexCitation("No source was included.")).toBe(false);
  });

  it("fails closed on unavailable required checks and needs one decisive pass", () => {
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
    for (const check of ["changes", "selfCheck", "changeTracking"] as const) {
      expect(
        evaluateCortexVerification(spec, { ...evidence, [check]: "unavailable" }, context).state,
      ).toBe("unavailable");
    }
    expect(
      evaluateCortexVerification({ ...spec, commands: ["first", "second"] }, evidence, context),
    ).toMatchObject({ state: "unavailable", unavailable: ["command:2"] });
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
