#!/usr/bin/env -S deno run --allow-read --allow-env --allow-net

// CLI entry point.  All switch knowledge lives in the adapters:
//   vlan-transformer.ts - YAML reader, desired-state model, orchestration
//   switch-adapter.ts   - the SwitchAdapter interface and shared types
//   xike-3200.ts        - SKS3200 web/CGI (HTTP)
//   xike-7300.ts        - SKS7300 Cisco-like CLI (SSH)

import {
  array,
  command,
  flag,
  multioption,
  option,
  run as runBinary,
  string,
} from "cmd-ts";
import { type ApplyOptions, type SwitchPlan } from "./switch-adapter.ts";
import {
  adapterFor,
  applyPlan,
  buildSwitchPlans,
  describePlan,
  filterConfig,
  loadConfig,
  transformVlans,
} from "./vlan-transformer.ts";

const cmd = command({
  name: "vlan-transform",
  description: "Transform vlans.yaml into switch port configuration",
  version: "2.0.0",
  args: {
    file: option({
      type: string,
      long: "file",
      short: "f",
      description: "Path to vlans.yaml file",
      defaultValue: () => "vlans.yaml",
    }),
    http: flag({
      long: "http",
      description:
        "Show the plan instead of JSON, or before applying with --execute",
      defaultValue: () => false,
    }),
    switch: multioption({
      type: array(string),
      long: "switch",
      short: "s",
      description: "Filter by switch key or name (can be repeated)",
    }),
    vlan: multioption({
      type: array(string),
      long: "vlan",
      short: "v",
      description: "Filter by VLAN ID or name (can be repeated)",
    }),
    execute: flag({
      long: "execute",
      short: "x",
      description: "Apply the plan to the switches",
      defaultValue: () => false,
    }),
    dryRun: flag({
      long: "dry-run",
      description: "Show the plan and make no changes (implies --http)",
      defaultValue: () => false,
    }),
    verbose: flag({
      long: "verbose",
      description: "Show per-command progress when executing",
      defaultValue: () => false,
    }),
    save: flag({
      long: "save",
      description: "Persist the config after applying (requires --execute)",
      defaultValue: () => false,
    }),
  },
  handler: async (
    {
      file,
      http,
      dryRun,
      switch: switchFilter,
      vlan: vlanFilter,
      execute,
      verbose,
      save,
    },
  ) => {
    try {
      if (dryRun && execute) {
        console.error("Error: --dry-run cannot be combined with --execute");
        Deno.exit(1);
      }
      if (save && !execute) {
        console.error("Error: --save requires --execute flag");
        Deno.exit(1);
      }

      const config = filterConfig(
        await loadConfig(file),
        switchFilter,
        vlanFilter,
      );
      const plans = buildSwitchPlans(config, vlanFilter.length > 0);

      // Default: print the resolved JSON model.
      if (!http && !dryRun && !execute) {
        console.log(JSON.stringify(transformVlans(config), null, 2));
        return;
      }

      if (dryRun) console.log("# DRY RUN: nothing will be sent or saved\n");

      if (!execute) {
        for (const plan of plans) {
          const section = describePlan(plan, save);
          console.log(
            `\n# Switch: ${plan.key} (${plan.name}, ${plan.address}) [${section.adapter}]`,
          );
          console.log(section.text);
        }
        return;
      }

      // --execute: optionally print the plan first, then apply.
      if (http) {
        for (const plan of plans) {
          const section = describePlan(plan, save);
          console.log(
            `\n# Plan for ${plan.key} (${plan.name}, ${plan.address}) [${section.adapter}]`,
          );
          console.log(section.text);
        }
      }

      let failed = 0;
      for (const plan of plans) {
        console.log(
          `\n# Configuring switch: ${plan.key} (${plan.name}, ${plan.address}) [${
            adapterFor(plan.auth.type)?.type ?? plan.auth.type
          }]`,
        );
        const result = await runPlan(plan, { save, verbose });
        for (const error of result.errors) console.error(`  ✗ ${error}`);
        if (result.ok) {
          console.log(`Completed ${plan.key} (${result.applied} changes)\n`);
        } else {
          failed++;
          console.error(`Failed ${plan.key} (${result.applied} applied)\n`);
        }
      }
      if (failed > 0) Deno.exitCode = 1;
    } catch (error) {
      console.error(
        "Error:",
        error instanceof Error ? error.message : String(error),
      );
      Deno.exit(1);
    }
  },
});

async function runPlan(
  plan: SwitchPlan,
  opts: { save: boolean; verbose: boolean },
) {
  const applyOptions: ApplyOptions = {
    save: opts.save,
    verbose: opts.verbose,
    log: (line) => console.log(line),
  };
  return await applyPlan(plan, applyOptions);
}

runBinary(cmd, Deno.args);
