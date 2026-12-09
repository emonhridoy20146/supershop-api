/** Address matching for allow-lists (06 §12a, D-232): single addresses and CIDR ranges. */
import { BlockList, isIPv4, isIPv6 } from "node:net";

const IPV4_MAPPED_PREFIX = "::ffff:";
const CIDR_PARTS = 2;

/** `::ffff:192.0.2.1` (an IPv4 client on an IPv6 socket) is checked as `192.0.2.1`. */
function plainAddress(ip: string): string {
  const lower = ip.toLowerCase();
  const tail = lower.slice(IPV4_MAPPED_PREFIX.length);
  return lower.startsWith(IPV4_MAPPED_PREFIX) && isIPv4(tail) ? tail : lower;
}

function familyOf(address: string): "ipv4" | "ipv6" | null {
  if (isIPv4(address)) return "ipv4";
  return isIPv6(address) ? "ipv6" : null;
}

/** Whether the address is one of the addresses or CIDR ranges. */
export function ipAllowed(ip: string | null, ranges: readonly string[]): boolean {
  if (!ip) return false;
  const address = plainAddress(ip);
  const family = familyOf(address);
  if (!family) return false;
  const list = new BlockList();
  ranges.forEach((range) => {
    const parts = range.split("/");
    const [network = "", prefix] = parts;
    const rangeFamily = familyOf(network);
    if (!rangeFamily) return;
    if (parts.length === CIDR_PARTS) list.addSubnet(network, Number(prefix), rangeFamily);
    else list.addAddress(network, rangeFamily);
  });
  return list.check(address, family);
}
