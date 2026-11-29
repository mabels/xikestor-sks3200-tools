// One interface every switch adapter implements.
//
// vlan-transformer.ts reads vlans.yaml, resolves the desired VLAN membership
// per port and hands each switch a SwitchPlan.  An adapter then turns that
// plan into whatever its firmware speaks (CGI over HTTP for the SKS3200,
// Cisco-like CLI over SSH for the SKS7300) and applies it.
//
// To support a new switch family, add a module that exports a SwitchAdapter
// and register it in vlan-transformer.ts; nothing else needs to change.

export type VlanRole = "pvid" | "tagged" | "not-member";

export interface SwitchPortState {
  /** Port name as written in vlans.yaml (e.g. "port1", "0/1", "lag1"). */
  name: string;
  /**
   * True when the port's template grants only a PVID and no tagged VLANs.
   * Computed from the full template, not the (possibly --vlan-filtered) plan,
   * so filtering cannot turn a trunk into an access port.
   */
  access: boolean;
  /** VLAN id -> role on this port. */
  vlans: Record<number, VlanRole>;
}

export interface SwitchVlanState {
  id: number;
  name: string;
  /** Port name -> role in this VLAN. */
  ports: Record<string, VlanRole>;
}

export interface SwitchAuth {
  /** Adapter selector: "xike-3200", "xike-7300", ... */
  type: string;
  user: string;
  pass: string;
  /** SKS3200 only: precomputed md5 cookie value. */
  resp?: string;
  /** xike-7300 only: pinned host-key fingerprint, e.g. "SHA256:abC...". */
  fingerprint?: string;
}

/** Fully resolved desired state for one switch. */
export interface SwitchPlan {
  /** Key from the `switches:` map. */
  key: string;
  name: string;
  address: string;
  auth: SwitchAuth;
  /** True when --vlan reduced the VLAN set; the plan is then partial. */
  filtered: boolean;
  /** VLANs sorted by id. */
  vlans: SwitchVlanState[];
  /** Ports in the order they appear in vlans.yaml. */
  ports: SwitchPortState[];
}

export interface ApplyOptions {
  /** Persist the changes on the device (write memory / save.cgi). */
  save: boolean;
  verbose: boolean;
  log: (line: string) => void;
}

export interface ApplyResult {
  ok: boolean;
  /** Number of configuration units accepted by the switch. */
  applied: number;
  /** Number of configuration units rejected or short-circuited. */
  failed: number;
  errors: string[];
}

export interface SwitchAdapter {
  /** Must match SwitchAuth.type (an alias may map here, see adapterFor). */
  readonly type: string;

  /** Human-readable rendering of what apply() would send. No side effects. */
  describe(plan: SwitchPlan, opts: { save: boolean }): string;

  /** Connect to the switch and push the plan. */
  apply(plan: SwitchPlan, opts: ApplyOptions): Promise<ApplyResult>;
}

/** "128-130,132" from [128, 129, 130, 132]; "" for no ids. */
export function formatVlanRanges(values: number[]): string {
  const nums = [...new Set(values)].sort((a, b) => a - b);
  if (nums.length === 0) return "";
  const chunks: string[] = [];
  let start = nums[0];
  let prev = nums[0];
  for (const n of nums.slice(1)) {
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    chunks.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = prev = n;
  }
  chunks.push(start === prev ? `${start}` : `${start}-${prev}`);
  return chunks.join(",");
}
