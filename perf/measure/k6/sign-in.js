// Who a virtual user is and how one signs in. It imports nothing from k6, so the script and its tests load the same code.

/** The person a virtual user is, numbered from 1 as k6 numbers them: no two share one while users do not outnumber people. */
export const personOf = (people, vu) => people[(vu - 1) % people.length];

// The sign-in request of one iteration.
//
// Each iteration signs in as the next seeded user and from its own forwarded address: the app counts sign-ins per client
// address in a bucket that refills one token in fifteen seconds, so one address would be limited at its first stage and
// the limiter, not the app, would set the breakpoint. The addresses are in 198.18.0.0/15, a range no proxy list trusts,
// so the app reads each one as the client; they are distinct for 131072 iterations in a row.
export function signInRequest(iteration, { emails, password }) {
  const email = emails[iteration % emails.length];
  const forwardedFor = `198.${18 + ((iteration >> 16) & 1)}.${(iteration >> 8) & 255}.${iteration & 255}`;
  return { email, body: JSON.stringify({ email, password }), forwardedFor };
}
