export interface AddressCheck {
  url: string | null;
  error: string | null;
  warning: string | null;
}

const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const PLAIN = new Set(["ws:", "http:"]);
const SECURE = new Set(["wss:", "https:"]);

export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127(\.\d{1,3}){3}$/.test(bare);
}

function invalid(error: string): AddressCheck {
  return { url: null, error, warning: null };
}

export function checkServerAddress(input: string, allowInsecure: boolean): AddressCheck {
  const value = input.trim();
  if (value === "") return invalid("Enter the address of your server.");
  if (/\s/.test(value)) return invalid("The address cannot contain spaces.");
  const match = SCHEME.exec(value);
  const scheme = match ? `${match[1].toLowerCase()}:` : null;
  if (scheme && !PLAIN.has(scheme) && !SECURE.has(scheme)) {
    return invalid(`Unsupported scheme "${scheme}//". Use https:// or wss://.`);
  }
  const withScheme = scheme ? value : `${allowInsecure ? "http" : "https"}://${value}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return invalid("That does not look like a valid address.");
  }
  if (parsed.hostname === "") return invalid("That does not look like a valid address.");
  const plain = PLAIN.has(parsed.protocol);
  const loopback = isLoopbackHost(parsed.hostname);
  if (plain && !loopback && !allowInsecure) {
    return invalid(
      'Plain http:// and ws:// are blocked. Use https://, or turn on "Allow insecure LAN" for a network you trust.',
    );
  }
  return {
    url: withScheme,
    error: null,
    warning:
      plain && !loopback
        ? "This connection is not encrypted. Only use it on a network you trust."
        : null,
  };
}

export function serverHttpUrl(serverUrl: string | null, path: string): string | null {
  if (!serverUrl) return null;
  const raw = SCHEME.test(serverUrl) ? serverUrl : `http://${serverUrl}`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const secure = parsed.protocol === "wss:" || parsed.protocol === "https:";
  const base = parsed.pathname.replace(/\/ws\/?$/, "").replace(/\/+$/, "");
  const target = new URL(`${secure ? "https" : "http"}://${parsed.host}`);
  const [pathname, query = ""] = path.split("?");
  target.pathname = `${base}${pathname.startsWith("/") ? "" : "/"}${pathname}`;
  target.search = query ? `?${query}` : "";
  return target.toString();
}
