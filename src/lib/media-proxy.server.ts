// Server-only helpers for signed, same-origin media downloads.

const encoder = new TextEncoder();
const MAX_LINK_AGE_MS = 60 * 60 * 1000;

async function hmac(payload: string, signingSecret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function isPrivateIpv4(host: string): boolean {
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    return true;
  }
  const [a, b, c] = octets;
  if (a === undefined || b === undefined || c === undefined) return true;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

export function isSafeUpstream(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".test") ||
    host.endsWith(".invalid") ||
    host.endsWith(".example")
  ) {
    return false;
  }
  if (/^\d+(?:\.\d+){3}$/.test(host)) return !isPrivateIpv4(host);
  if (host.includes(":")) {
    // Only globally routable IPv6 space is accepted; block local and documentation ranges.
    return /^[23]/.test(host) && !host.startsWith("2001:db8:") && !host.startsWith("2001:10:");
  }
  return true;
}

export function sanitizeFilename(filename?: string): string | undefined {
  if (!filename) return undefined;
  const cleaned = filename
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 180);
  return cleaned || undefined;
}

/** Build a same-origin, signed, short-lived proxy path for an upstream media URL. */
export async function signMediaUrl(
  upstream: string,
  filename: string | undefined,
  signingSecret: string,
): Promise<string> {
  if (!isSafeUpstream(upstream)) throw new Error("Unsafe media source");
  const safeFilename = sanitizeFilename(filename);
  const exp = Date.now() + MAX_LINK_AGE_MS;
  const payload = `mediadrop-media-v1|${upstream}|${exp}|${safeFilename ?? ""}`;
  const sig = await hmac(payload, signingSecret);
  const params = new URLSearchParams({ u: upstream, exp: String(exp), sig });
  if (safeFilename) params.set("f", safeFilename);
  return `/api/public/stream?${params.toString()}`;
}

export async function verifyMediaUrl(
  upstream: string,
  exp: string,
  filename: string | undefined,
  sig: string,
  signingSecret: string,
): Promise<boolean> {
  const expNum = Number(exp);
  if (
    !Number.isSafeInteger(expNum) ||
    expNum < Date.now() ||
    expNum > Date.now() + MAX_LINK_AGE_MS + 60_000
  ) {
    return false;
  }
  if (!isSafeUpstream(upstream)) return false;
  const safeFilename = sanitizeFilename(filename);
  if (safeFilename !== filename) return false;
  const expected = await hmac(`mediadrop-media-v1|${upstream}|${expNum}|${safeFilename ?? ""}`, signingSecret);
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
