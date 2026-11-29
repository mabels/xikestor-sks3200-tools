// vlans.yaml reader, desired-state model and apply orchestration.
//
// This module knows nothing about a specific switch family: it validates the
// file, resolves each port's VLAN roles and hands a SwitchPlan to the adapter
// registered for the switch's auth type (see switch-adapter.ts, xike-3200.ts,
// xike-7300.ts).

import { parse } from "@std/yaml";
import { readFile } from "node:fs/promises";
import { type } from "arktype";
import {
  type ApplyOptions,
  type ApplyResult,
  type SwitchAdapter,
  type SwitchPlan,
  type SwitchPortState,
  type SwitchVlanState,
  type VlanRole,
} from "./switch-adapter.ts";
import { xike3200Adapter } from "./xike-3200.ts";
import { xike7300Adapter } from "./xike-7300.ts";

const PortSchema = type({ name: "string", template: "string" });

// SKS3200: web/CGI only, authenticated with a precomputed md5 cookie.
// "xike" is the historical name and is treated as xike-3200.
const Xike3200Auth = type({
  type: "'xike-3200' | 'xike'",
  user: "string",
  pass: "string",
  resp: "string",
});

// SKS7300: SSH CLI; password auth only.
const Xike7300Auth = type({
  type: "'xike-7300'",
  user: "string",
  pass: "string",
  "resp?": "string",
  "fingerprint?": "string",
});

const AuthSchema = Xike3200Auth.or(Xike7300Auth);

const VlanConfigSchema = type({
  vlans: { "[string]": "string" },
  templates: { "[string]": { "[string]": "'tagged' | 'pvid'" } },
  switches: {
    "[string]": {
      name: "string",
      address: "string",
      auth: AuthSchema,
      ports: PortSchema.array(),
    },
  },
});

export type VlanConfig = typeof VlanConfigSchema.infer;
export type SwitchConfig = VlanConfig["switches"][string];

export interface VlanPortMembership {
  vlanId: number;
  vlanName: string;
  ports: Record<string, VlanRole>;
}

/** JSON view of the desired state (`vlan-transform` without --http). */
export interface TransformedSwitch {
  switch: string;
  name: string;
  address: string;
  vlans: VlanPortMembership[];
}

// ---------------------------------------------------------------------------
// adapter registry: add a new switch family here

const ADAPTERS = new Map<string, SwitchAdapter>([
  [xike3200Adapter.type, xike3200Adapter],
  [xike7300Adapter.type, xike7300Adapter],
]);

/** Legacy alias: `type: xike` means the SKS3200 web/CGI adapter. */
const AUTH_ALIASES: Record<string, string> = { xike: "xike-3200" };

export function adapterFor(authType: string): SwitchAdapter | undefined {
  return ADAPTERS.get(AUTH_ALIASES[authType] ?? authType);
}

// ---------------------------------------------------------------------------
// reading and filtering

export async function loadConfig(path: string): Promise<VlanConfig> {
  const content = await readFile(path, "utf-8");
  const parsed = parse(content);
  const result = VlanConfigSchema(parsed);
  if (result instanceof type.errors) {
    throw new Error(`invalid configuration file:\n${result.summary}`);
  }
  return result;
}

export function filterConfig(
  config: VlanConfig,
  switchFilters: string[],
  vlanFilters: string[],
): VlanConfig {
  const filtered: VlanConfig = {
    vlans: {},
    templates: config.templates,
    switches: {},
  };

  if (vlanFilters.length > 0) {
    for (const [vlanId, vlanName] of Object.entries(config.vlans)) {
      const matches = vlanFilters.some((filter) => {
        const filterNum = parseInt(filter);
        const isNumeric = !isNaN(filterNum);
        return (isNumeric && filterNum.toString() === vlanId) ||
          vlanName.toLowerCase() === filter.toLowerCase();
      });
      if (matches) filtered.vlans[vlanId] = vlanName;
    }
    if (Object.keys(filtered.vlans).length === 0) {
      console.error(
        `Warning: No VLAN found matching any of: ${vlanFilters.join(", ")}`,
      );
    }
  } else {
    filtered.vlans = config.vlans;
  }

  if (switchFilters.length > 0) {
    for (const [switchKey, switchData] of Object.entries(config.switches)) {
      if (
        switchFilters.includes(switchKey) ||
        switchFilters.includes(switchData.name)
      ) {
        filtered.switches[switchKey] = switchData;
      }
    }
    if (Object.keys(filtered.switches).length === 0) {
      console.error(
        `Warning: No switch found matching any of: ${
          switchFilters.join(", ")
        } (by key or name)`,
      );
    }
  } else {
    filtered.switches = config.switches;
  }

  return filtered;
}

// ---------------------------------------------------------------------------
// desired-state resolution

function roleFor(
  config: VlanConfig,
  switchKey: string,
  portName: string,
  templateName: string,
  vlanId: number,
): VlanRole {
  const template = config.templates[templateName];
  if (!template) {
    console.error(
      `Warning: Template '${templateName}' not found for ${switchKey}:${portName}`,
    );
    return "not-member";
  }
  return template[vlanId] ?? "not-member";
}

/** Resolve one switch into the neutral model handed to adapters. */
export function buildSwitchPlan(
  config: VlanConfig,
  switchKey: string,
  switchData: SwitchConfig,
  filtered = false,
): SwitchPlan {
  const vlanIds = Object.keys(config.vlans).map(Number).sort((a, b) => a - b);

  const ports: SwitchPortState[] = switchData.ports.map((port) => {
    const vlans: Record<number, VlanRole> = {};
    for (const vlanId of vlanIds) {
      vlans[vlanId] = roleFor(
        config,
        switchKey,
        port.name,
        port.template,
        vlanId,
      );
    }
    // Decide access mode from the full template: a --vlan filter removes
    // tagged VLANs from `vlans` and must not make a trunk look like access.
    const template = config.templates[port.template];
    const access = template !== undefined &&
      !Object.values(template).includes("tagged");
    return { name: port.name, access, vlans };
  });

  const vlans: SwitchVlanState[] = vlanIds.map((vlanId) => {
    const state: SwitchVlanState = {
      id: vlanId,
      name: config.vlans[vlanId],
      ports: {},
    };
    for (const port of ports) state.ports[port.name] = port.vlans[vlanId];
    return state;
  });

  return {
    key: switchKey,
    name: switchData.name,
    address: switchData.address,
    auth: switchData.auth,
    filtered,
    vlans,
    ports,
  };
}

export function buildSwitchPlans(
  config: VlanConfig,
  filtered = false,
): SwitchPlan[] {
  return Object.entries(config.switches).map(([key, data]) =>
    buildSwitchPlan(config, key, data, filtered)
  );
}

/** JSON view kept for backwards compatibility with the old output. */
export function transformVlans(config: VlanConfig): TransformedSwitch[] {
  return buildSwitchPlans(config).map((plan) => ({
    switch: plan.key,
    name: plan.name,
    address: plan.address,
    vlans: plan.vlans.map((vlan) => ({
      vlanId: vlan.id,
      vlanName: vlan.name,
      ports: vlan.ports,
    })),
  }));
}

// ---------------------------------------------------------------------------
// apply / describe

export interface DescribeSection {
  key: string;
  name: string;
  address: string;
  adapter: string;
  text: string;
}

export function describePlan(plan: SwitchPlan, save: boolean): DescribeSection {
  const adapter = adapterFor(plan.auth.type);
  if (!adapter) {
    return {
      key: plan.key,
      name: plan.name,
      address: plan.address,
      adapter: plan.auth.type,
      text: `# no adapter registered for auth type '${plan.auth.type}'`,
    };
  }
  return {
    key: plan.key,
    name: plan.name,
    address: plan.address,
    adapter: adapter.type,
    text: adapter.describe(plan, { save }),
  };
}

export async function applyPlan(
  plan: SwitchPlan,
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const adapter = adapterFor(plan.auth.type);
  if (!adapter) {
    return {
      ok: false,
      applied: 0,
      failed: 0,
      errors: [`no adapter registered for auth type '${plan.auth.type}'`],
    };
  }
  return await adapter.apply(plan, opts);
}
