/**
 * The invitation email. It now renders through the shared email layout (lib/email/layout.ts) with
 * the rest of the program; this module keeps the import path the invite route and its tests use.
 */
export { invitationEmail, invitationDoc, type InvitationEmailInput } from "@/lib/email/templates/team";
export { esc as escapeHtml } from "@/lib/email/layout";
