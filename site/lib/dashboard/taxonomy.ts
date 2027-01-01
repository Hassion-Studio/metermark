/** Intent taxonomy (config/taxonomy.json) with display names and the fixed categorical color slot each intent owns. */
export interface Intent { label: string; name: string; description: string; slot: number | null }

// Slots 1–5 are the validated categorical hues (indigo, orange, aqua, yellow, magenta). Everything else
// folds into the neutral "other" fill in charts; the receipt still itemizes every intent.
export const INTENTS: Intent[] = [
  { label: "build-feature", name: "Build features", description: "New product functionality: screens, endpoints, flows, integrations.", slot: 1 },
  { label: "fix-bug", name: "Fix bugs", description: "Diagnosing and fixing defects, regressions, failing tests.", slot: 2 },
  { label: "research", name: "Research", description: "Investigating options, reading docs, evaluating tools or vendors.", slot: 3 },
  { label: "writing-docs", name: "Docs & writing", description: "Documentation, READMEs, posts, emails, pitches, copy.", slot: 4 },
  { label: "product-planning", name: "Product planning", description: "Specs, roadmaps, prioritization, strategy, pricing.", slot: 5 },
  { label: "data-analysis", name: "Data analysis", description: "Querying and analyzing data; metrics, dashboards, SQL.", slot: null },
  { label: "refactor", name: "Refactor", description: "Restructuring existing code without changing behavior.", slot: null },
  { label: "test-qa", name: "Test & QA", description: "Writing or running tests, verifying behavior.", slot: null },
  { label: "infra-devops", name: "Infra & DevOps", description: "Deployment, CI/CD, environments, databases, observability.", slot: null },
  { label: "design", name: "Design", description: "Visual/UI/UX design, mockups, branding.", slot: null },
  { label: "learning", name: "Learning", description: "Understanding a concept, codebase, or tool.", slot: null },
  { label: "ops-admin", name: "Ops & admin", description: "Account setup, configuration, housekeeping.", slot: null },
  { label: "other", name: "Other", description: "Does not fit any category above.", slot: null },
];

export const INTENT_BY_LABEL: Record<string, Intent> = Object.fromEntries(INTENTS.map((i) => [i.label, i]));
export const intentName = (label: string | null | undefined): string => (label ? INTENT_BY_LABEL[label]?.name ?? label : "Unlabeled");
/** CSS color for an intent: a categorical slot or the neutral fill. */
export const intentColor = (label: string | null | undefined): string => {
  const slot = label ? INTENT_BY_LABEL[label]?.slot : null;
  return slot ? `var(--mm-s${slot})` : label ? "var(--mm-other)" : "var(--mm-unlabeled)";
};

/** `WorkRelatedness` from @metermark/core: work · personal · unattributed (nothing placed it — the honest default). */
export const WORK_KINDS: { key: string; name: string }[] = [
  { key: "work", name: "Work" },
  { key: "personal", name: "Personal" },
  { key: "unattributed", name: "Unattributed" },
];

export const HARNESS_NAME: Record<string, string> = {
  "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", "cursor-cli": "Cursor CLI",
  "claude-desktop": "Claude app", chatgpt: "ChatGPT", copilot: "Copilot", windsurf: "Windsurf", "gemini-cli": "Gemini CLI",
};
export const harnessName = (h: string | null | undefined): string => (h ? HARNESS_NAME[h] ?? h : "—");

export const VENDOR_NAME: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", cursor: "Cursor", google: "Google", github: "GitHub", unknown: "Other" };
export const vendorName = (v: string | null | undefined): string => (v ? VENDOR_NAME[v] ?? v : "—");

export const SOURCE_NAME: Record<string, string> = {
  "claude-code-local": "Claude Code · local", "claude-code-otel": "Claude Code · OTel", "codex-local": "Codex · local",
  "cursor-local": "Cursor · local", "cursor-cli-local": "Cursor CLI · local", "cursor-admin": "cursor-admin", "claude-code-analytics": "claude-code-analytics",
};

export const ROLE_NAME: Record<string, string> = { eng: "Engineer", pm: "Product manager", design: "Designer", data: "Data", growth: "Growth" };
