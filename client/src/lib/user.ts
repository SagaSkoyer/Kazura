/* The signed-in user, as the API returns it (`/api/user` and the auth routes).
 * Only what a client may read is listed; the server's own table has more. */
export interface User {
  id: number;
  username: string | null;
  /** Null for an account made without one: signing up never asks. */
  email: string | null;
  name: string;
  /** The language being learned. */
  lastLanguage: string | null;
  /** The language translations are read in. */
  nativeLanguage: string;
}
