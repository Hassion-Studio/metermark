/** The centred card every signed-out page uses: sign in, first-run setup, invitations. */
import "@/app/dashboard/dashboard.css";
import "@/app/auth/login/login.css";
import { Wordmark } from "@/components/Logo";
import { PASSWORD_MAX, PASSWORD_MIN } from "@/lib/auth/password";

const THEME_FLAG = "try{var t=localStorage.getItem('mm-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t)}catch(e){}";

/** What `?error=` means on any of these pages. */
export const AUTH_ERRORS: Record<string, string> = {
  credentials: "That email and password do not match.",
  too_many: "Too many attempts. Wait a few minutes and try again.",
  origin: "This form was sent from a different address than the server expects. Open the page at the server's own address and try again.",
  invalid: `Check the details: a valid email, an organization name, and a password of at least ${PASSWORD_MIN} characters.`,
  setup_token: "That setup token does not match SETUP_TOKEN on the server.",
  exists: "That address is already in the database. Sign in, or have the operator set its password with `bun run set-password`.",
  closed: "This install already has an owner. Sign in, or ask them for an invitation.",
  unknown_user: "That email is not a user here. Pick one below, or run the seed first.",
  no_membership: "That user has no organization membership yet.",
};

export function AuthCard({ title, error, badge, children }: { title: string; error?: string; badge?: string; children: React.ReactNode }) {
  return (
    <div className="mm mm-login">
      <script dangerouslySetInnerHTML={{ __html: THEME_FLAG }} />
      <div className="mm-card mm-login-card">
        <header>
          <span className="mm-brand"><Wordmark size={22} /></span>
          {badge ? <span className="mm-badge"><i style={{ background: "var(--mm-orange)" }} />{badge}</span> : null}
        </header>
        <h1>{title}</h1>
        {error ? <div className="mm-notice mm-notice-err" role="alert"><i /><span>{AUTH_ERRORS[error] ?? "Something went wrong. Try again."}</span></div> : null}
        {children}
      </div>
    </div>
  );
}

export function Field({ label, hint, ...input }: { label: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="mm-field">
      <span>{label}</span>
      <input className="mm-input" {...input} />
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export function NewPassword({ label = "Password" }: { label?: string }) {
  return <Field label={label} name="password" type="password" required minLength={PASSWORD_MIN} maxLength={PASSWORD_MAX} autoComplete="new-password" hint={`At least ${PASSWORD_MIN} characters.`} />;
}

export function MissingSecret() {
  return (
    <AuthCard title="Set AUTH_SECRET to turn on sign-in">
      <p>Sessions are signed with <code>AUTH_SECRET</code>, and this server has none, or one shorter than 32 characters. Generate one with <code>openssl rand -base64 32</code>, set it in the server&apos;s environment, and restart.</p>
    </AuthCard>
  );
}
