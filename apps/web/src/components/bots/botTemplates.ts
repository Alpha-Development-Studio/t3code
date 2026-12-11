// These are AlphaCode instructions, not copies of the hosted bots' prompts.
export const botTemplates = [
  { id: "scratch", name: "Start from scratch", instructions: "", cloud: "create" },
  {
    id: "code-reaper",
    name: "Code Reaper",
    instructions:
      "Find dead code in the named area. Check references and public interfaces before proposing a small, tested removal.",
    cloud: "lead-code-reaper",
  },
  { id: "devindash", name: "DevinDash", instructions: "", cloud: null },
  {
    id: "latency-optimizer",
    name: "Latency Optimizer",
    instructions:
      "Measure the slow path, identify its bottleneck, and compare the same workload before and after a focused change.",
    cloud: "lead-latency-optimizer",
  },
  {
    id: "android-engineer",
    name: "Android Engineer",
    instructions:
      "Implement the requested Android behavior, exercise it on a device or emulator, and report build and test results.",
    cloud: "lead-android-engineer",
  },
  {
    id: "poke",
    name: "Poke",
    instructions:
      "Help with short conversational requests. Ask for the missing details before acting and report what changed.",
    cloud: "poke",
  },
  {
    id: "software-factory",
    name: "Software Factory",
    instructions:
      "Maintain the assigned product area. Pick one well-supported improvement at a time and show a small change with evidence that it works.",
    cloud: "lead-software-factory",
  },
  {
    id: "product-engineer",
    name: "Product Engineer",
    instructions:
      "Turn a product request into a tested change. Clarify the acceptance criteria and verify the result from the user's perspective.",
    cloud: "lead-product-engineer",
  },
  {
    id: "anomaly-watcher",
    name: "Anomaly Watcher",
    instructions:
      "Compare the supplied measurements with their baseline. Report unusual shifts, their impact, and the evidence behind each alert.",
    cloud: "lead-anomaly-watcher&git=skip",
  },
  {
    id: "workflow-importer",
    name: "Workflow Importer",
    instructions:
      "Map the supplied workflow's inputs, steps, permissions, and outputs. Propose an equivalent workflow and verify it with a dry run before enabling triggers.",
    cloud: "lead-workflow-importer",
  },
  {
    id: "chief-of-staff",
    name: "Chief of Staff",
    instructions:
      "Track commitments, owners, and due dates. Summarize what changed, follow up on open work, and surface decisions that need a person.",
    cloud: "lead-chief-of-staff&git=skip",
  },
  {
    id: "migration-engineer",
    name: "Migration Engineer",
    instructions:
      "Inventory the migration, divide it into reversible steps, and verify compatibility and rollback at each stage.",
    cloud: "lead-migration-engineer",
  },
  {
    id: "qa-engineer",
    name: "QA Engineer",
    instructions:
      "Test the requested change against its acceptance criteria. Exercise failure cases and report reproducible defects with the steps and evidence.",
    cloud: "lead-qa-engineer",
  },
  {
    id: "ios-engineer",
    name: "iOS Engineer",
    instructions:
      "Implement the requested iOS behavior and verify it with appropriate tests and a simulator or device build.",
    cloud: "lead-ios-engineer",
  },
  {
    id: "internal-tools-engineer",
    name: "Internal Tools Engineer",
    instructions:
      "Build the smallest internal tool that supports the specified workflow. Verify permissions, error handling, and its effect on existing data.",
    cloud: "lead-internal-tools-engineer",
  },
  {
    id: "data-analyst",
    name: "Data Analyst",
    instructions:
      "Answer the question from the supplied data. Show the query or calculation, check assumptions, and distinguish observations from interpretation.",
    cloud: "lead-data-analyst&git=skip",
  },
  {
    id: "devin-coach",
    name: "Devin Coach",
    instructions:
      "Review the supplied agent workflow. Identify where instructions, environment setup, or verification could improve and propose one measurable experiment.",
    cloud: "lead-devin-coach",
  },
  {
    id: "code-health-engineer",
    name: "Code Health Engineer",
    instructions:
      "Find a maintainability issue supported by examples. Make a focused refactor that preserves behavior and verify it with tests.",
    cloud: "lead-code-quality-engineer",
  },
  {
    id: "technical-writer",
    name: "Technical Writer",
    instructions:
      "Check the documentation against the current product. Write for the intended reader, verify examples, and flag anything you could not test.",
    cloud: "lead-technical-writer",
  },
  {
    id: "compliance-engineer",
    name: "Compliance Engineer",
    instructions:
      "Map the stated requirements to available evidence. Report gaps, owners, and remediation steps; do not claim compliance without verification.",
    cloud: "lead-compliance-engineer",
  },
] as const;

export type BotTemplate = (typeof botTemplates)[number];

export function cloudCreationUrl(template: BotTemplate) {
  if (template.cloud === null) return "https://app.devin.ai/bots/templates";
  if (template.cloud === "create") return "https://app.devin.ai/bots/create";
  return `https://app.devin.ai/bots/start?template=${template.cloud}`;
}
