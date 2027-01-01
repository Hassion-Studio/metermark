/**
 * Onboarding: welcome (first sign-in), first sync (the first rows landed), the install nudge (a
 * day and three days with nothing synced), and "your agent went quiet".
 */
import { count, dayLong, dayShort, firstName, plural } from "../format";
import type { Block, EmailDoc, Part } from "../layout";
import type { Links } from "../links";

export interface OptionalFooter { preferencesUrl: string; unsubscribeUrl: string }

const installSteps = (links: Links): Block[] => [
  {
    type: "steps",
    items: [
      { title: "Install the agent", parts: ["One command on the laptop that has your sessions. It lives in your home folder; nothing needs admin rights."] },
      { title: "Paste an API key", parts: ["Create one in ", { text: "Settings", href: links.settings }, ". The agent imports your Claude Code, Codex, and Cursor history and starts syncing every 15 minutes on its own."] },
      { title: "Watch the dashboard fill in", parts: ["The first sync lands within a minute. After that there is nothing to run by hand, ever."] },
    ],
  },
  { type: "code", text: links.install, caption: `Windows, in PowerShell: ${links.installWindows}` },
  {
    type: "callout",
    title: "What leaves your machine, and what is kept",
    parts: ["Labels and numbers are stored: what kind of work a session was, tokens, cost, commits. To label a session, a short sample of its prompts goes to this server and the model it is set up with, and is not kept. ", { text: "How that is enforced", href: links.docsSecurity }, "."],
  },
];

// ---------- welcome ----------

export interface WelcomeInput {
  to: string;
  name: string | null;
  org: { name: string };
  links: Links;
}

export function welcomeEmail(i: WelcomeInput): EmailDoc {
  const first = firstName(i.name, i.to);
  return {
    kind: "onboarding.welcome",
    category: "transactional",
    to: i.to,
    subject: `Welcome to ${i.org.name} on Metermark`,
    preheader: "Install the agent, paste a key once, and your dashboard fills in as you work.",
    eyebrow: "Getting started",
    heading: `Welcome, ${first}.`,
    lead: [`You are in ${i.org.name}. Metermark measures what the team's AI tools actually return, by kind of work, and shows the habits behind the best results. Your sessions count the moment the agent is on your machine.`],
    blocks: [
      { type: "section", title: "Three steps, two minutes" },
      ...installSteps(i.links),
      { type: "button", label: "Open your dashboard", href: i.links.dashboard, secondary: { label: "Install guide", href: i.links.docsSelfInstall } },
    ],
    footer: { reason: `You created a Metermark account with ${i.to}.` },
  };
}

// ---------- first sync ----------

export interface FirstSyncInput {
  to: string;
  name: string | null;
  org: { name: string; kind?: "personal" | "company" };
  sessions: number;
  usageDays: number;
  tools: string[];
  /** Earliest and latest session in the upload, ISO. */
  span: { from: string; to: string } | null;
  people: number;
  labeled: number;
  quotaLimit: number | null;
  links: Links;
}

export function firstSyncEmail(i: FirstSyncInput): EmailDoc {
  const first = firstName(i.name, i.to);
  const toolList = i.tools.length ? i.tools.join(", ") : "your tools";
  const what = i.sessions ? plural(i.sessions, "session") : plural(i.usageDays, "usage day");
  const stats: Extract<Block, { type: "stats" }>["items"] = [
    { value: count(i.sessions || i.usageDays), label: i.sessions ? "sessions synced" : "usage days synced" },
    { value: String(i.tools.length || 1), label: i.tools.length === 1 ? "tool" : "tools" },
    ...(i.people > 1 ? [{ value: count(i.people), label: "people" }] : i.span ? [{ value: dayShort(new Date(i.span.from)), label: "earliest session" }] : []),
  ];
  const next: Part[][] = [
    ["The agent syncs every 15 minutes. New sessions appear on the dashboard as you work, with nothing to run."],
    i.labeled > 0
      ? [`${plural(i.labeled, "session")} already carry a label. The rest are labeled newest first`, i.quotaLimit != null ? `, up to ${count(i.quotaLimit)} a month.` : "."]
      : [`Classification labels the newest sessions first${i.quotaLimit != null ? `, up to ${count(i.quotaLimit)} a month` : ""}. Labels are what turn a ledger into work by kind and habits.`],
    ["Your first weekly recap arrives on Monday: what you worked on, what it returned, and one habit to try."],
  ];
  return {
    kind: "onboarding.first_sync",
    category: "transactional",
    to: i.to,
    subject: `Your first sync landed: ${what} from ${toolList}`,
    preheader: `${what} are in. The agent keeps syncing every 15 minutes from here.`,
    eyebrow: `First sync · ${i.span ? dayShort(new Date(i.span.to)) : "today"}`,
    heading: `It's working, ${first}. ${what} are in.`,
    lead: [`Metermark just received the first rows from ${toolList}${i.span ? `, going back to ${dayLong(new Date(i.span.from))}` : ""}. From here the dashboard fills in on its own.`],
    blocks: [
      { type: "stats", items: stats },
      { type: "section", title: "What happens next" },
      { type: "list", items: next },
      { type: "button", label: "Open your dashboard", href: i.links.dashboard, secondary: { label: "What the numbers mean", href: i.links.docsApi } },
    ],
    footer: { reason: i.org.kind === "personal" ? `You have a Metermark account with ${i.to}.` : `You have a Metermark account in ${i.org.name}.` },
  };
}

// ---------- install nudge ----------

export interface InstallNudgeInput {
  to: string;
  name: string | null;
  org: { name: string; kind: "personal" | "company" };
  /** Days since the account was created: 1 or 3. */
  day: 1 | 3;
  links: Links;
  footer: OptionalFooter;
}

export function installNudgeEmail(i: InstallNudgeInput): EmailDoc {
  const first = firstName(i.name, i.to);
  const third = i.day >= 3;
  return {
    kind: `onboarding.nudge_${i.day}d`,
    category: "nudges",
    to: i.to,
    subject: third ? `Still nothing synced to ${i.org.kind === "personal" ? "your workspace" : i.org.name} — two minutes to connect` : "Nothing has synced yet. Here is the one command.",
    preheader: third ? "Your dashboard is empty until the agent runs once." : "Install the agent on the laptop with your sessions and the dashboard fills in.",
    eyebrow: "Getting started",
    heading: third ? `Your dashboard is still empty, ${first}.` : `One command, ${first}, and the dashboard fills in.`,
    lead: third
      ? ["Nothing has reached Metermark since you joined. That usually means the agent never ran on the laptop with your sessions."]
      : ["You joined yesterday and nothing has synced yet. The agent installs in your home folder, asks for an API key once, and syncs every 15 minutes from then on."],
    blocks: [
      { type: "code", text: i.links.install, caption: `Windows, in PowerShell: ${i.links.installWindows}` },
      { type: "section", title: "If you would rather not" },
      {
        type: "list",
        items: [
          ["Managed fleet? IT can push a signed package with an enrollment key instead. ", { text: "The MDM guide", href: i.links.docsMdm }, "."],
          ["Not ready to install anything? ", { text: "The demo", href: i.links.demo }, " runs on synthetic data and shows every screen."],
          ["Changed your mind? Ignore this and we will not write again about it."],
        ],
      },
      { type: "button", label: "Open the install guide", href: i.links.docsSelfInstall, secondary: { label: "Your dashboard", href: i.links.dashboard } },
    ],
    footer: { reason: i.org.kind === "personal" ? `You have a Metermark account with ${i.to} and nothing has synced to it yet.` : `You have a Metermark account in ${i.org.name} and nothing has synced to it yet.`, preferencesUrl: i.footer.preferencesUrl, unsubscribeUrl: i.footer.unsubscribeUrl, unsubscribeLabel: "Stop reminders" },
  };
}

// ---------- agent went quiet ----------

export interface AgentQuietInput {
  to: string;
  name: string | null;
  org: { name: string; kind?: "personal" | "company" };
  lastSessionAt: string;
  daysQuiet: number;
  tools: string[];
  sessionsBefore: number;
  links: Links;
  footer: OptionalFooter;
}

export function agentQuietEmail(i: AgentQuietInput): EmailDoc {
  const first = firstName(i.name, i.to);
  const tools = i.tools.length ? i.tools.join(", ") : "your tools";
  return {
    kind: "engagement.agent_quiet",
    category: "nudges",
    to: i.to,
    subject: `Your Metermark agent stopped syncing ${i.daysQuiet} days ago`,
    preheader: `The last session from ${tools} landed ${dayLong(new Date(i.lastSessionAt))}. If you took a break, ignore this.`,
    eyebrow: "Agent status",
    heading: `Your agent has gone quiet, ${first}.`,
    lead: [`The last session from your machine landed on ${dayLong(new Date(i.lastSessionAt))}. If you were away, ignore this. If you were working, the agent may have been stopped, signed out, or removed by an update.`],
    blocks: [
      { type: "kv", rows: [
        { k: "Last session", v: [dayLong(new Date(i.lastSessionAt))] },
        { k: "Tools seen before", v: [tools] },
        { k: "Sessions in the 30 days before", v: [count(i.sessionsBefore)] },
      ] },
      { type: "section", title: "Two commands to check" },
      { type: "steps", items: [
        { title: "See what the agent thinks", parts: [{ text: "metermark status", mono: true }, " shows the schedule, the last run, and the signed-in account."] },
        { title: "Resume or reinstall", parts: [{ text: "metermark resume", mono: true }, " restarts a paused schedule. If the command is missing, the installer puts it back: ", { text: i.links.install, mono: true }] },
      ] },
      { type: "button", label: "Open your dashboard", href: i.links.dashboard, secondary: { label: "Agent docs", href: `${i.links.base}/docs/agent-config` } },
    ],
    footer: { reason: `${i.org.kind === "personal" ? `You have a Metermark account with ${i.to}` : `You have a Metermark account in ${i.org.name}`} and your machine was syncing until recently.`, preferencesUrl: i.footer.preferencesUrl, unsubscribeUrl: i.footer.unsubscribeUrl, unsubscribeLabel: "Stop reminders" },
  };
}
