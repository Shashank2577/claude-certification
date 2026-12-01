"use server";

import { redirect } from "next/navigation";
import { clientIp, createSession, destroySession } from "@/lib/auth";
import { hitRateLimit, LOGIN_EMAIL_RULE, LOGIN_IP_RULE, LOGIN_RULE, resetRateLimit } from "@/lib/repo/rate-limit";
import { registerUser } from "@/lib/signup";
import { safeNext } from "@/lib/safe-next";
import { normalizeEmail, verifyPassword } from "@/lib/auth-core";
import { getUserWithHashByEmail } from "@/lib/repo/users";

export interface AuthState {
  error?: string;
  fields?: { email?: string; name?: string };
}

// Spend comparable time whether or not the email exists, so response timing doesn't reveal accounts.
const DUMMY_HASH = "$2b$12$ObUNokHPDjSxpu.nGgrohuRx.tXXmTRo3VPDhT4vkDxd5rsn1v.gy";

export async function signUp(_: AuthState, form: FormData): Promise<AuthState> {
  const r = await registerUser(
    { email: String(form.get("email") ?? ""), name: String(form.get("name") ?? ""), password: String(form.get("password") ?? "") },
    await clientIp(),
    process.env.ADMIN_EMAILS,
  );
  if ("error" in r) return r;
  await createSession(r.user);
  redirect("/onboarding");
}

export async function logIn(_: AuthState, form: FormData): Promise<AuthState> {
  const email = normalizeEmail(String(form.get("email") ?? ""));
  const password = String(form.get("password") ?? "");
  const fields = { email };

  const ip = await clientIp();
  // Per account+IP (stops guessing one password), per IP (stops spraying many accounts), and per
  // account alone (holds even if the client IP can be rotated or spoofed).
  const wait = Math.max(
    await hitRateLimit(LOGIN_RULE, `${ip}:${email}`),
    await hitRateLimit(LOGIN_IP_RULE, ip),
    await hitRateLimit(LOGIN_EMAIL_RULE, email),
  );
  if (wait) return { error: `Too many attempts. Try again in ${Math.ceil(wait / 60)} minutes.`, fields };

  const user = await getUserWithHashByEmail(email);
  const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) return { error: "That email and password don't match an account.", fields };

  await resetRateLimit(LOGIN_RULE, `${ip}:${email}`);
  await resetRateLimit(LOGIN_EMAIL_RULE, email);
  await createSession(user);
  redirect(safeNext(form.get("next")));
}

export async function logOut() {
  await destroySession();
  redirect("/login");
}
