import { redirect } from "next/navigation";

/** The app is the dashboard; it sends signed-out visitors to sign in, and a new install to /setup. */
export default function Page() {
  redirect("/dashboard");
}
