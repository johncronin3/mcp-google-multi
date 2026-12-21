/**
 * Fallback From display names when Gmail sendAs has none for the address.
 * One map — do not copy these names into handlers.
 */
export const FROM_DISPLAY_FALLBACKS: Readonly<Record<string, string>> = {
  stromback: 'John Cronin',
  'usa-house': 'John Cronin',
  personal: 'John Cronin',
  opcenter: 'John Cronin',
  buildcoin: 'John Cronin',
  olga: 'Olga Voss',
  'olga-usa-house': 'Olga Voss',
};

/** Send-as settings change rarely; a failed lookup is not cached so the next send retries. */
const SENDAS_CACHE_TTL_MS = 15 * 60 * 1000;

export interface SendAsEntry {
  sendAsEmail?: string | null;
  displayName?: string | null;
}

export interface SendAsListClient {
  users: {
    settings: {
      sendAs: {
        list: (args: { userId: string }) => Promise<{ data: { sendAs?: SendAsEntry[] | null } }>;
      };
    };
  };
}

interface CacheEntry {
  expires: number;
  byEmail: Map<string, string>;
}

const sendAsCache = new Map<string, CacheEntry>();

export function clearSendAsDisplayCache(): void {
  sendAsCache.clear();
}

export function fallbackFromDisplayName(alias: string): string | undefined {
  return FROM_DISPLAY_FALLBACKS[alias];
}

/** Name <addr> or "Name" <addr>. A bare addr-spec has no display name. */
export function fromHeaderHasDisplayName(value: string): boolean {
  const trimmed = value.trim();
  const match = trimmed.match(/^(.*)<([^>]+)>$/);
  if (!match) return false;
  const name = match[1].trim().replace(/^"(.*)"$/, '$1').trim();
  return name !== '';
}

export function bareAddress(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/<([^>]+)>\s*$/);
  return (match ? match[1] : trimmed).trim();
}

function cleanDisplayName(name: string): string {
  return name.replace(/[\r\n]+/g, ' ').trim();
}

/** `Name <address>`, or the bare address when there is no name. MailComposer / encodeAddressHeader apply RFC 2047. */
export function formatMailbox(displayName: string | undefined, address: string): string {
  const name = displayName ? cleanDisplayName(displayName) : '';
  if (!name) return address;
  return `${name} <${address}>`;
}

export function chooseFromHeader(opts: {
  explicitFrom?: string;
  address: string;
  sendAsDisplayName?: string;
  alias: string;
}): string {
  const explicit = opts.explicitFrom?.trim();
  if (explicit && fromHeaderHasDisplayName(explicit)) return explicit;
  const address = explicit ? bareAddress(explicit) : opts.address.trim();
  const name = cleanDisplayName(opts.sendAsDisplayName ?? '') || fallbackFromDisplayName(opts.alias);
  return formatMailbox(name, address);
}

async function loadSendAsNames(gmail: SendAsListClient, account: string): Promise<Map<string, string>> {
  const now = Date.now();
  const hit = sendAsCache.get(account);
  if (hit && hit.expires > now) return hit.byEmail;
  const res = await gmail.users.settings.sendAs.list({ userId: 'me' });
  const byEmail = new Map<string, string>();
  for (const entry of res.data.sendAs ?? []) {
    const email = entry.sendAsEmail?.trim().toLowerCase();
    const name = entry.displayName ? cleanDisplayName(entry.displayName) : '';
    if (email && name) byEmail.set(email, name);
  }
  sendAsCache.set(account, { expires: now + SENDAS_CACHE_TTL_MS, byEmail });
  return byEmail;
}

/**
 * From header for a message this server composes.
 * Prefers the sendAs displayName for the address. Lookup failure or an empty
 * name falls through to FROM_DISPLAY_FALLBACKS and never throws.
 * An explicit From that already has a display name is returned unchanged.
 */
export async function resolveComposeFrom(args: {
  gmail: SendAsListClient;
  account: string;
  primaryEmail: string;
  explicitFrom?: string;
}): Promise<string> {
  const explicit = args.explicitFrom?.trim();
  if (explicit && fromHeaderHasDisplayName(explicit)) return explicit;
  const address = explicit ? bareAddress(explicit) : args.primaryEmail.trim();
  let sendAsDisplayName: string | undefined;
  try {
    const names = await loadSendAsNames(args.gmail, args.account);
    sendAsDisplayName = names.get(address.toLowerCase());
  } catch {
    sendAsDisplayName = undefined;
  }
  return chooseFromHeader({
    explicitFrom: explicit,
    address: args.primaryEmail,
    sendAsDisplayName,
    alias: args.account,
  });
}
