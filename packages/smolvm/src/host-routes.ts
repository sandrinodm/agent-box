/**
 * Validation of the resolved allowed-host routes that smolvm writes to `resources.allowed_cidrs` in
 * a running machine's `agent.config.json`.
 *
 * Smolvm resolves each allowed host when it starts a restricted machine and records one host route
 * per address (`/32` for IPv4, `/128` for IPv6). Those routes are expected. Anything wider, any
 * malformed entry, and any route inside a denied range is treated as additional egress.
 */

/**
 * A parsed IP address.
 */
type Address = {
  /**
   * The address family: 4 for IPv4, 6 for IPv6.
   */
  readonly family: 4 | 6;

  /**
   * The address as an unsigned integer of 32 (IPv4) or 128 (IPv6) bits.
   */
  readonly value: bigint;
};

/**
 * Bits in an IPv4 address; a /32 route names one host.
 */
const IPV4_BITS = 32;

/**
 * Bits in an IPv6 address; a /128 route names one host.
 */
const IPV6_BITS = 128;

/**
 * Parses dotted-quad IPv4 without leading zeros; returns undefined for anything else.
 */
const parseIpv4 = (text: string): bigint | undefined => {
  const parts = text.split('.');
  if (parts.length !== 4) {
    return undefined;
  }

  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) {
      return undefined;
    }

    const octet = Number(part);
    if (octet > 255) {
      return undefined;
    }

    value = (value << 8n) | BigInt(octet);
  }

  return value;
};

/**
 * Parses colon-separated IPv6 groups of one to four hex digits; an empty string yields no groups.
 */
const parseHextets = (text: string): Array<number> | undefined => {
  if (text === '') {
    return [];
  }

  const groups: Array<number> = [];
  for (const group of text.split(':')) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      return undefined;
    }

    groups.push(Number.parseInt(group, 16));
  }

  return groups;
};

/**
 * Parses IPv6 text, including `::` compression and a trailing dotted IPv4 part.
 */
const parseIpv6 = (text: string): bigint | undefined => {
  let body = text;
  const tail: Array<number> = [];
  const lastColon = body.lastIndexOf(':');
  if (body.includes('.')) {
    const ipv4 = parseIpv4(body.slice(lastColon + 1));
    if (ipv4 === undefined) {
      return undefined;
    }

    tail.push(Number(ipv4 >> 16n), Number(ipv4 & 0xff_ffn));
    body = body.slice(0, lastColon + 1);
    if (body.endsWith(':') && !body.endsWith('::')) {
      body = body.slice(0, -1);
    }
  }

  const halves = body.split('::');
  if (halves.length > 2) {
    return undefined;
  }

  const head = parseHextets(halves[0] ?? '');
  const rest = halves.length === 2 ? parseHextets(halves[1] ?? '') : [];
  if (head === undefined || rest === undefined) {
    return undefined;
  }

  const explicit = head.length + rest.length + tail.length;
  if (halves.length === 1 ? explicit !== 8 : explicit > 7) {
    return undefined;
  }

  const groups = [...head, ...Array<number>(8 - explicit).fill(0), ...rest, ...tail];
  return groups.reduce((value, group) => (value << 16n) | BigInt(group), 0n);
};

/**
 * Parses an IPv4 or IPv6 address.
 */
const parseAddress = (text: string): Address | undefined => {
  const ipv4 = parseIpv4(text);
  if (ipv4 !== undefined) {
    return { family: 4, value: ipv4 };
  }

  const ipv6 = text.includes(':') ? parseIpv6(text) : undefined;
  return ipv6 === undefined ? undefined : { family: 6, value: ipv6 };
};

/**
 * Parses `address/prefix` with a decimal prefix no longer than the address family allows.
 */
const parseCidr = (text: string): { address: Address; prefix: number } | undefined => {
  const slash = text.indexOf('/');
  if (slash < 0 || !/^\d{1,3}$/.test(text.slice(slash + 1))) {
    return undefined;
  }

  const address = parseAddress(text.slice(0, slash));
  const prefix = Number(text.slice(slash + 1));
  if (address === undefined || prefix > (address.family === 4 ? IPV4_BITS : IPV6_BITS)) {
    return undefined;
  }

  return { address, prefix };
};

/**
 * The `::ffff:0:0/96` prefix of IPv4-mapped IPv6 addresses.
 */
const IPV4_MAPPED_PREFIX = 0xff_ffn << 32n;

/**
 * Returns the IPv4 address embedded in an IPv4-mapped IPv6 address, if any.
 */
const mappedIpv4 = (address: Address): Address | undefined =>
  address.family === 6 && address.value >> 32n === IPV4_MAPPED_PREFIX >> 32n
    ? { family: 4, value: address.value & 0xff_ff_ff_ffn }
    : undefined;

/**
 * Returns true when `address` lies inside `cidr` (same family only).
 */
const contains = (cidr: { address: Address; prefix: number }, address: Address): boolean => {
  if (cidr.address.family !== address.family) {
    return false;
  }

  const bits = BigInt((address.family === 4 ? IPV4_BITS : IPV6_BITS) - cidr.prefix);
  return cidr.address.value >> bits === address.value >> bits;
};

/**
 * Returns true when `value` holds anything other than single-host routes outside every denied CIDR.
 * A missing or empty list is fine; a denied CIDR that cannot be parsed makes every route suspect.
 */
export const hasUnexpectedHostRoutes = (
  value: unknown,
  deniedCidrs: ReadonlyArray<string>,
): boolean => {
  if (value === undefined || value === null) {
    return false;
  }

  if (!Array.isArray(value)) {
    return true;
  }

  if (value.length === 0) {
    return false;
  }

  const parsed = deniedCidrs.map((cidr) => parseCidr(cidr));
  const denied = parsed.filter((cidr) => cidr !== undefined);
  if (denied.length !== parsed.length) {
    return true;
  }

  return value.some((entry) => {
    const route = typeof entry === 'string' ? parseCidr(entry) : undefined;
    if (route === undefined) {
      return true;
    }

    const hostBits = route.address.family === 4 ? IPV4_BITS : IPV6_BITS;
    if (route.prefix !== hostBits) {
      return true;
    }

    const candidates = [route.address, mappedIpv4(route.address)].filter(
      (address): address is Address => address !== undefined,
    );
    return denied.some((cidr) => candidates.some((address) => contains(cidr, address)));
  });
};
