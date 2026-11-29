import "server-only";
import { hashPassword, isAdminEmail, normalizeEmail, validateEmail, validateName, validatePassword } from "./auth-core";
import { hitRateLimit, SIGNUP_EXISTS_RULE, SIGNUP_RULE } from "./repo/rate-limit";
import { createUser, getUserWithHashByEmail, type User } from "./repo/users";

export type SignUpResult = { user: User } | { error: string; fields: { email: string; name: string } };

const EXISTS = "An account with this email already exists. Log in instead.";
const tooMany = (waitSec: number) => `Too many sign-ups from this network. Try again in ${Math.ceil(waitSec / 60)} minutes.`;

/**
 * Validates and creates an account. The per-IP sign-up quota is spent only after the input is
 * valid and the email is new, so typos and "already registered" retries don't use it up.
 */
export async function registerUser(input: { email: string; name: string; password: string }, ip: string, adminEmails?: string): Promise<SignUpResult> {
  const email = normalizeEmail(input.email);
  const name = input.name.trim();
  const fields = { email, name };

  const err = validateName(name) ?? validateEmail(email) ?? validatePassword(input.password);
  if (err) return { error: err, fields };
  if (await getUserWithHashByEmail(email)) {
    // Throttled on its own quota so repeated probes can't enumerate accounts; once tripped the reply
    // is the same generic message a new email gets, revealing nothing about existence.
    const wait = await hitRateLimit(SIGNUP_EXISTS_RULE, ip);
    return wait ? { error: tooMany(wait), fields } : { error: EXISTS, fields };
  }

  const wait = await hitRateLimit(SIGNUP_RULE, ip);
  if (wait) return { error: tooMany(wait), fields };

  // The very first account becomes admin; that check happens inside the insert transaction.
  const role = isAdminEmail(email, adminEmails) ? "admin" : "user";
  try {
    return { user: await createUser({ email, name, passwordHash: await hashPassword(input.password), role, firstUserIsAdmin: true }) };
  } catch {
    // Unique email violation from a simultaneous sign-up.
    return { error: EXISTS, fields };
  }
}
