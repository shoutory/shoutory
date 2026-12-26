import { AsyncLocalStorage } from "node:async_hooks";

// The mount asks the database whether an address may sign up and, on a yes, runs the library's sign-up inside this
// marker. The library's user-creation hook then only reads the marker: it makes no database call, so it never takes
// a second pool connection while the library's transaction holds one. A creator path that skips the mount gate has no
// marker and is refused, open instance or not.
//
// The marker also brings back a sign-up mail that could not be queued: the library logs what its mail callbacks throw
// and answers success, so the failure is kept here and thrown once the sign-up has returned. Each run has its own.
interface SignUp {
  readonly email: string;
  mailFailure?: { readonly error: unknown };
}
const allowed = new AsyncLocalStorage<SignUp>();

export async function allowSignup<T>(email: string, run: () => Promise<T>): Promise<T> {
  const signUp: SignUp = { email: email.toLowerCase() };
  const answer = await allowed.run(signUp, run);
  if (signUp.mailFailure) throw signUp.mailFailure.error;
  return answer;
}

export const signupAllowed = (email: string): boolean => allowed.getStore()?.email === email.toLowerCase();

/** Outside a sign-up there is nothing to bring the failure back to, so it is thrown on where it happened. */
export function keepMailFailure(error: unknown): void {
  const signUp = allowed.getStore();
  if (!signUp) throw error;
  signUp.mailFailure = { error };
}
