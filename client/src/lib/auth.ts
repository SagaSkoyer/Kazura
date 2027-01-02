import type { User } from "@/lib/user";

export type AuthAction = "signin" | "signup";
export type Credentials = { username: string; password: string };

/** Sign in or create an account. The response sets the session cookie.
 *  Throws an Error whose message is meant for the user. */
export async function authenticate(action: AuthAction, credentials: Credentials): Promise<User> {
  const signingUp = action === "signup";
  let response: Response;
  try {
    response = await fetch(signingUp ? "/api/auth/register" : "/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(credentials),
    });
  } catch (error) {
    console.error("Auth error:", error);
    throw new Error("Could not reach the server. Check your connection and try again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.user) {
    throw new Error(data?.message || (signingUp ? "Could not create the account." : "Sign-in failed."));
  }
  return data.user;
}
