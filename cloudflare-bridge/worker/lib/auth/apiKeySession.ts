// Who an API key stands for. A key belongs to an account (`auth_user`), and
// the account says which shop and staff member a request with the key is
// (accountSession.ts).

import { sessionOfAccount, type AccountSession } from "./accountSession";
import { createAuth } from "./createAuth";

export type ApiKeySession = AccountSession;

/**
 * The session of a key; null when API-key auth is off here, the key is
 * unknown, revoked, disabled or expired, or its account has no session (see
 * `sessionOfAccount`).
 */
export async function openApiKeySession(
  env: Env,
  requestUrl: string,
  key: string
): Promise<ApiKeySession | null> {
  const auth = createAuth(env, requestUrl);
  if (!auth || !env.SHOPIFY_API_KEY) return null;

  const verification = await auth.api.verifyApiKey({ body: { key } });
  if (!verification.valid || !verification.key) return null;

  return sessionOfAccount(env, verification.key.referenceId);
}
