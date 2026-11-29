// Parser tests for the ported SKS7300 CLI driver.
// Fixtures are real captured output (SKS7300-4X4T, software 1.0.1.7).

import {
  expandRanges,
  parseDottedBlock,
  parseGlobal,
  parseInterfaces,
  parseMacTable,
  parsePorts,
  parseSwitchBlock,
  parseVlanDetail,
  parseVlanList,
  parseVlanNames,
} from "./xike-7300.ts";
import { formatVlanRanges } from "./switch-adapter.ts";
import { buildSwitchPlan, type VlanConfig } from "./vlan-transformer.ts";
import { xike7300Adapter } from "./xike-7300.ts";

const PORTS = `\
                 Admin     Physical   Physical   Link   Link    LACP   Flow
Intf      Type   Mode      Mode       Status     Status Trap    Mode   Mode
--------- ------ --------- ---------- ---------- ------ ------- ------ -------
0/1              Enable    10G Full   10G Full   Up     Enable  Enable Disable
0/5              Enable    Auto       2.5G Full  Up     Enable  Enable Disable
0/6              Enable    Auto                  Down   Enable  Enable Disable
1/1              Enable                          Down   Disable N/A    Disable
`;

const VLAN_LIST = `\
VLAN ID VLAN Name                        VLAN Type
------- -------------------------------- -------------------
1       default                          Default
128     FOR-128                          Static
1128    TEST-HOME-LAN                    Static
`;

const VLAN_DETAIL = `\
VLAN ID: 128
VLAN Name: FOR-128
VLAN Type: Static

Interface   Current   Configured   Tagging
----------  --------  -----------  --------
0/1         Include   Include      Untagged
0/7         Include   Include      Tagged
1/1         Exclude   Autodetect   Untagged
`;

const MAC = `\
VLAN ID  MAC Address         Interface              IfIndex  Status
-------  ------------------  ---------------------  -------  ------------
128      00:00:C0:A8:80:01   0/3                    3        Learned
128      8C:A6:82:70:EB:E4   3/1                    65       Management
`;

const VERSION = `\
Switch: 1

System Description............................. SKS7300-4X4T
Serial Number.................................. SKS9630525030610
Software Version............................... 1.0.1.7
System Up Time................................. 43 days 5 hrs 6 mins 59 secs
`;

const NETWORK = `\
Interface Status............................... Up
IP Address..................................... 192.168.128.254
Subnet Mask.................................... 255.255.255.0
Default Gateway................................ 192.168.128.1
Management VLAN ID............................. 128
`;

const RUNNING = `\
hostname "mam-hh-sw4x4.mam-hh.adviser.com"
network parms 192.168.128.254 255.255.255.0 192.168.128.1
network mgmt_vlan 128
vlan database
vlan name 128 "FOR-128"
vlan name 129 "MAM-HH-DMZ"
exit
configure
interface 0/1
description 'to-dn-sw'
vlan pvid 128
vlan participation include 128-132,134-135
vlan tagging 129-132,134-135
media-type fiber10g
exit
interface 0/5
description 'to-avm'
switchport mode access
switchport access vlan 1280
exit
`;

function assertEquals<T>(actual: T, expected: T): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

Deno.test("parsePorts", () => {
  const ports = parsePorts(PORTS);
  assertEquals(ports.map((p) => p.port), ["0/1", "0/5", "0/6", "1/1"]);
  assertEquals(ports[0].admin, "Enable");
  assertEquals(ports[0].physical_mode, "10G Full");
  assertEquals(ports[0].physical_status, "10G Full");
  assertEquals(ports[0].link, "Up");
  assertEquals(ports[1].physical_mode, "Auto");
  assertEquals(ports[1].physical_status, "2.5G Full");
  assertEquals(ports[2].physical_status, "");
  assertEquals(ports[3].lacp, "N/A");
  assertEquals(ports[3].link_trap, "Disable");
});

Deno.test("parseVlanList", () => {
  assertEquals(parseVlanList(VLAN_LIST), [
    { id: 1, name: "default", type: "Default" },
    { id: 128, name: "FOR-128", type: "Static" },
    { id: 1128, name: "TEST-HOME-LAN", type: "Static" },
  ]);
});

Deno.test("parseVlanDetail", () => {
  const vlan = parseVlanDetail(VLAN_DETAIL);
  assertEquals(vlan.id, 128);
  assertEquals(vlan.name, "FOR-128");
  assertEquals(vlan.ports[1], {
    port: "0/7",
    current: "Include",
    configured: "Include",
    tagging: "Tagged",
  });
});

Deno.test("parseMacTable", () => {
  const rows = parseMacTable(MAC);
  assertEquals(rows[0].mac, "00:00:C0:A8:80:01");
  assertEquals(rows[0].port, "0/3");
  assertEquals(rows[1].status, "Management");
});

Deno.test("parse dotted blocks", () => {
  const version = parseSwitchBlock(VERSION);
  assertEquals(version["Switch"], "1");
  assertEquals(version["System Description"], "SKS7300-4X4T");
  assertEquals(version["Software Version"], "1.0.1.7");
  assertEquals(parseDottedBlock(NETWORK)["IP Address"], "192.168.128.254");
});

Deno.test("ranges", () => {
  assertEquals(expandRanges("128-131,135"), [128, 129, 130, 131, 135]);
  assertEquals(formatVlanRanges([128, 129, 130, 132]), "128-130,132");
  assertEquals(formatVlanRanges([]), "");
  assertEquals(expandRanges(formatVlanRanges([1, 2, 5])), [1, 2, 5]);
});

Deno.test("parse interfaces and globals", () => {
  const ports = parseInterfaces(RUNNING);
  assertEquals(ports["0/1"].description, "to-dn-sw");
  assertEquals(ports["0/1"].pvid, 128);
  assertEquals(ports["0/1"].participation, [128, 129, 130, 131, 132, 134, 135]);
  assertEquals(ports["0/1"].tagging, [129, 130, 131, 132, 134, 135]);
  assertEquals(ports["0/1"].media_type, "fiber10g");
  assertEquals(ports["0/5"].mode, "access");
  assertEquals(ports["0/5"].access_vlan, 1280);

  assertEquals(parseVlanNames(RUNNING)[128], "FOR-128");

  assertEquals(parseGlobal(RUNNING), {
    hostname: "mam-hh-sw4x4.mam-hh.adviser.com",
    ip: "192.168.128.254",
    netmask: "255.255.255.0",
    gateway: "192.168.128.1",
    mgmt_vlan: 128,
  });
});

Deno.test("adapter keeps trunks when the plan is --vlan filtered", () => {
  const config = {
    vlans: { "128": "A", "129": "B", "1280": "C" },
    templates: {
      trunk: { "128": "pvid", "129": "tagged" },
      uplink: { "1280": "pvid" },
    },
    switches: {
      sw: {
        name: "sw",
        address: "192.0.2.1",
        auth: { type: "xike-7300", user: "u", pass: "p" },
        ports: [
          { name: "0/1", template: "trunk" },
          { name: "0/5", template: "uplink" },
        ],
      },
    },
  } as unknown as VlanConfig;

  const full = buildSwitchPlan(config, "sw", config.switches.sw, false);
  const fullText = xike7300Adapter.describe(full, { save: false });
  if (!fullText.includes("vlan participation exclude 1280")) {
    throw new Error(
      `full plan should exclude unlisted VLAN 1280:\n${fullText}`,
    );
  }
  if (!fullText.includes("switchport mode access")) {
    throw new Error(`access port should use switchport access:\n${fullText}`);
  }

  const partial = {
    ...config,
    vlans: { "128": "A" },
  } as unknown as VlanConfig;
  const partialText = xike7300Adapter.describe(
    buildSwitchPlan(partial, "sw", config.switches.sw, true),
    { save: false },
  );
  if (partialText.includes("switchport mode access")) {
    throw new Error(`filtered trunk must not become access:\n${partialText}`);
  }
  if (partialText.includes("vlan participation exclude")) {
    throw new Error(
      `filtered plan must not remove membership:\n${partialText}`,
    );
  }
  if (!partialText.includes("vlan participation include 128")) {
    throw new Error(`filtered plan should keep VLAN 128:\n${partialText}`);
  }
});
