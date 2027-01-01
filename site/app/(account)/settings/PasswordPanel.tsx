import { Field, NewPassword } from "@/components/auth/AuthCard";

const MESSAGES: Record<string, string> = {
  changed: "Password changed. Your other sessions have ended.",
  credentials: "The current password is not right.",
  invalid: "The new password is too short.",
  too_many: "Too many attempts. Wait a few minutes and try again.",
  origin: "This form was sent from a different address than the server expects.",
};

export function PasswordPanel({ status }: { status?: string }) {
  return (
    <section id="password" className="mm-card c6" aria-label="Password">
      <header className="mm-card-head"><div><h3>Password</h3><p>Changing it signs you out everywhere else. The agent and your API keys keep working.</p></div></header>
      {status ? <p role="status" className="small">{MESSAGES[status] ?? "Something went wrong. Try again."}</p> : null}
      <form method="post" action="/auth/password" className="mm-auth-form">
        <Field label="Current password" name="current" type="password" required autoComplete="current-password" />
        <NewPassword label="New password" />
        <button type="submit" className="mm-btn">Change password</button>
      </form>
    </section>
  );
}
