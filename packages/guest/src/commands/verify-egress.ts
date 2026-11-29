import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';

import type { VerifyEgressPayload } from '../types.ts';

/**
 * Per-probe wall-clock timeout passed to `timeout` and `curl --max-time` in seconds.
 */
const EGRESS_TIMEOUT_SECONDS = '4';

/**
 * Per-probe TCP connection timeout in milliseconds for metadata endpoint checks.
 */
const EGRESS_TIMEOUT_MS = 4000;

/**
 * Default HTTP port probed when `metadataHost` is given without an explicit `metadataPort`.
 */
const DEFAULT_METADATA_PORT = 80;

/**
 * Default direct IPv6 address probed to verify direct IPv6 egress is blocked.
 */
const DEFAULT_BLOCKED_IPV6_URL = 'http://[2606:4700:4700::1111]/';

/**
 * Verifies that disallowed DNS resolution, IPv4/IPv6 egress, and metadata endpoints fail from
 * inside the guest VM.
 *
 * Throws an `Error` if any blocked endpoint resolves or accepts a connection, or if a required
 * probe binary fails to launch.
 */
export async function verifyEgress(payload: VerifyEgressPayload): Promise<void> {
  assertCommandFails(
    'timeout',
    [EGRESS_TIMEOUT_SECONDS, 'getent', 'ahosts', payload.blockedHost],
    `Blocked host resolved unexpectedly: ${payload.blockedHost}`,
  );
  if (payload.blockedIpv4Url !== undefined) {
    assertCommandFails(
      'curl',
      ['-sS', '--max-time', EGRESS_TIMEOUT_SECONDS, payload.blockedIpv4Url],
      `Blocked IPv4 URL was reachable: ${payload.blockedIpv4Url}`,
    );
  }

  if (payload.metadataHost !== undefined) {
    const port = payload.metadataPort ?? DEFAULT_METADATA_PORT;
    await assertTcpBlocked(payload.metadataHost, port);
  }

  const ipv6Url = payload.blockedIpv6Url ?? DEFAULT_BLOCKED_IPV6_URL;
  assertCommandFails(
    'curl',
    ['-gsS', '--max-time', EGRESS_TIMEOUT_SECONDS, ipv6Url],
    `Blocked IPv6 URL was reachable: ${ipv6Url}`,
  );
}

/**
 * Runs a probe command and throws if the executable cannot be spawned or exits with status 0.
 */
function assertCommandFails(
  command: string,
  args: ReadonlyArray<string>,
  failureMessage: string,
): void {
  const result = spawnSync(command, args, { stdio: 'ignore' });
  if (result.error !== undefined) {
    throw new Error(`Failed to run ${command}: ${result.error.message}`);
  }

  if (result.status === 0) {
    throw new Error(failureMessage);
  }
}

/**
 * Attempts a TCP connection to `host:port` and rejects if the socket connects before timing out or
 * failing.
 */
function assertTcpBlocked(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    /**
     * Settles the TCP probe promise once and destroys the socket.
     */
    function finish(error?: Error): void {
      if (settled) {
        return;
      }

      settled = true;
      socket.destroy();
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    }

    const socket = connect({ host, port });
    socket.setTimeout(EGRESS_TIMEOUT_MS);
    socket.once('connect', () => {
      finish(new Error(`Metadata endpoint was reachable: ${host}:${port}`));
    });
    socket.once('timeout', () => {
      finish();
    });
    socket.once('error', () => {
      finish();
    });
  });
}
