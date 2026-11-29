/**
 * The IPv4-mapped IPv6 range in its canonical policy form.
 */
export const IPV4_MAPPED_IPV6 = '::ffff:0:0/96';

/**
 * Private and local destinations denied before any DNS-derived address can be allowed.
 */
export const DENY_CIDRS: ReadonlyArray<string> = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '::/128',
  '::1/128',
  IPV4_MAPPED_IPV6,
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
];
