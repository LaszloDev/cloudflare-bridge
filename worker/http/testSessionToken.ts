// Test helpers: an App Bridge session token signed like Shopify signs it, and
// the HMAC Shopify puts on launch links.

const textEncoder = new TextEncoder();

const hmacKey = (secret: string) =>
  crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export async function hmacSha256Hex(
  secret: string,
  message: string
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    textEncoder.encode(message)
  );
  return Array.from(new Uint8Array(signature), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

export async function signSessionToken(
  secret: string,
  claims: Record<string, unknown>
): Promise<string> {
  const header = base64Url(
    textEncoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  );
  const payload = base64Url(textEncoder.encode(JSON.stringify(claims)));
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      textEncoder.encode(`${header}.${payload}`)
    )
  );
  return `${header}.${payload}.${base64Url(signature)}`;
}

export const sessionClaims = (
  shopDomain: string,
  apiKey: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: apiKey,
    sub: "42",
    sid: "session-1",
    exp: nowSeconds + 60,
    nbf: nowSeconds - 5,
    iat: nowSeconds - 5,
    jti: crypto.randomUUID(),
    ...overrides,
  };
};
