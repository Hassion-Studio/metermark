import { installCommand, installCommandWindows } from "@/lib/install/command";

/** Every URL an email can point at, built from this server's own address. */
export interface Links {
  base: string;
  dashboard: string;
  people: string;
  person: (email: string) => string;
  team: string;
  settings: string;
  docsSelfInstall: string;
  docsMdm: string;
  docsApi: string;
  docsSecurity: string;
  demo: string;
  /** The one-line install commands the onboarding emails repeat. */
  install: string;
  installWindows: string;
}

export function linksFor(base: string): Links {
  const b = base.replace(/\/+$/, "");
  return {
    base: b,
    dashboard: `${b}/dashboard`,
    people: `${b}/dashboard/people`,
    person: (email) => `${b}/dashboard/people/${encodeURIComponent(email)}`,
    team: `${b}/dashboard/team`,
    settings: `${b}/settings`,
    docsSelfInstall: `${b}/docs/self-install`,
    docsMdm: `${b}/docs/mdm`,
    docsApi: `${b}/docs/api-and-mcp`,
    docsSecurity: `${b}/docs/security-review`,
    demo: `${b}/demo`,
    install: installCommand(b),
    installWindows: installCommandWindows(b),
  };
}
