#!/usr/bin/env -S deno run --allow-net --allow-env

// Client for the Goalake Managed Switch JSON "callcmd" API
// (seen on Model 4GE.POE+1GE+1SFP, Id GPS204V3).
//
// Every call POSTs to /<callcmd> with a body of
// {"data":{"callcmd":<n>,"calldata":{...}}} and gets back
// {"data":{"callcmd":<n>,"calldata":{...}},"errcode":0}.
// The session is tracked via whatever Set-Cookie headers the switch
// hands out; they're opaque tokens (not standard name=value pairs), so
// they're captured and replayed verbatim rather than parsed.

import { array, boolean, command, flag, multioption, number, option, run as runBinary, string, subcommands } from "cmd-ts";

const CALLCMD = {
  LOGIN: 123,
  LOGOUT: 126,
  DEVICE_INFO: 101,
  MAC_TABLE: 114,
  // Confirmed: creates a VLAN. calldata: {vlan: 1, vlantype: 1, porttype: 16,
  // vlanid: [<new id>], vlanport: [<port bitmap, 0 = no ports yet>]}.
  VLAN_SET: 109,
  STATUS: 200,
  PORT_STATS: 136,
} as const;

interface CallEnvelope<T = Record<string, unknown>> {
  data: { callcmd: number; calldata: T };
  errcode: number;
}

// Device identity/health, plus a few per-port arrays (PoE draw, link speed,
// tx/rx state, admin state) in port order.
interface DeviceInfo {
  sn: string;
  ip: string;
  mac: string;
  V: string; // firmware version
  vol: string; // supply voltage
  tp: string; // total PoE power budget/draw
  T: string; // device temperature
  pw: string[]; // per-port PoE power draw (W)
  poec: number[]; // per-port PoE class/enable
  uplink: number; // uplink port number
  phyc: number[]; // per-port phy capability
  link: number[]; // per-port link speed
  tx: string[]; // per-port tx state
  rx: string[]; // per-port rx state
  AdminState: number[]; // per-port admin enable
  cloud_status: number;
}

// VLAN config, both as reported by STATUS (200) and as the request body for
// the (likely write) VLAN_SET (109) call.
interface VlanConfig {
  [key: string]: number | number[];
  vlan: number;
  vlantype: number;
  porttype: number;
  vlanid: number[];
  vlanport: number[];
}

interface NetConfig {
  dhcp: number;
  ip: string;
  gw: string;
  mask: string;
  dns: string;
}

// Full aggregate status returned by STATUS (200); "detail" is the same
// shape as the standalone DEVICE_INFO (101) response.
interface DeviceStatus {
  detail: DeviceInfo;
  netcfg: NetConfig;
  storm: { storm: number };
  vlan: VlanConfig;
  PortMirror: { Catch_port: number; Catched_port: number };
  dhcp_snoop: { global_enable: number; trust_port: number[] };
  limit: { up: number[]; down: number[] };
  lldp: { lldp: number };
  flow: { flow: number[] };
  LoopNet: { LoopNet: number; mode: number };
  AI_Wdog: { AI_Wdog: number };
  AI_AnAuto: { AI_AnAuto: number };
  PoWarn: { PoWarn: number };
  PortPri: { PortPri: number[] };
}

// Per-port counters, one entry per port in port order.
interface PortStats {
  [key: string]: number[];
  RxDp: number[];
  RxCrc: number[];
  Txbrd: number[];
  Rxbrd: number[];
  TxMult: number[];
  RxMult: number[];
  TxUni: number[];
  RxUni: number[];
}

// Parallel arrays, one entry per learned MAC address.
interface MacTable {
  [key: string]: (string | number)[];
  MAC: string[];
  bitmap: number[];
  fwd: number[];
  sign: number[];
}

interface RawResponse {
  headerBlock: string;
  body: string;
}

// The switch replies with no Content-Length and no chunked encoding,
// relying on the TCP connection close to mark the end of the body.
// That's non-compliant enough that Deno's fetch() refuses it outright,
// so talk raw HTTP over the socket instead (same trick switch-stats.ts
// uses for GET).
async function httpPost(
  hostname: string,
  path: string,
  body: string,
  extraHeaders: Record<string, string>,
): Promise<RawResponse> {
  const conn = await Deno.connect({ hostname, port: 80 });
  try {
    const headerLines = [
      `POST ${path} HTTP/1.1`,
      `Host: ${hostname}`,
      `Content-Type: application/json; charset=utf-8`,
      `X-Requested-With: XMLHttpRequest`,
      ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
      `Content-Length: ${new TextEncoder().encode(body).length}`,
      `Connection: close`,
      "",
      "",
    ];
    await conn.write(new TextEncoder().encode(headerLines.join("\r\n") + body));

    const buf = new Uint8Array(4096);
    let raw = "";
    while (true) {
      const n = await conn.read(buf);
      if (n === null) break;
      raw += new TextDecoder().decode(buf.subarray(0, n));
    }

    const bodyStart = raw.indexOf("\r\n\r\n");
    if (bodyStart < 0) return { headerBlock: raw, body: "" };
    return { headerBlock: raw.substring(0, bodyStart), body: raw.substring(bodyStart + 4) };
  } finally {
    conn.close();
  }
}

function parseSetCookies(headerBlock: string): string[] {
  const cookies: string[] = [];
  for (const line of headerBlock.split("\r\n")) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const name = line.substring(0, idx).trim().toLowerCase();
    if (name !== "set-cookie") continue;
    cookies.push(line.substring(idx + 1).trim().split(";")[0]);
  }
  return cookies;
}

class GoalakeClient {
  #hostname: string;
  #cookies: string[] = [];

  constructor(address: string) {
    this.#hostname = address;
  }

  async call<T = Record<string, unknown>>(
    callcmd: number,
    calldata: Record<string, unknown> = {},
  ): Promise<CallEnvelope<T> | null> {
    const payload = JSON.stringify({ data: { callcmd, calldata } });
    const loggedCalldata = "password" in calldata ? { ...calldata, password: "***" } : calldata;
    console.error(`> POST /${callcmd} ${JSON.stringify({ data: { callcmd, calldata: loggedCalldata } })}`);
    const headers: Record<string, string> = {
      "Origin": `http://${this.#hostname}`,
      "Referer": `http://${this.#hostname}/`,
    };
    if (this.#cookies.length > 0) {
      headers["Cookie"] = this.#cookies.join("; ");
    }

    let res: RawResponse;
    try {
      res = await httpPost(this.#hostname, `/${callcmd}`, payload, headers);
    } catch (e) {
      // Some calls (e.g. logout) close the connection without a reply.
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`call ${callcmd}: no reply from switch (${msg})`);
      return null;
    }

    for (const pair of parseSetCookies(res.headerBlock)) {
      if (!this.#cookies.includes(pair)) this.#cookies.push(pair);
    }

    console.error(`< ${res.body}`);
    if (res.body.length === 0) return null;
    return JSON.parse(res.body) as CallEnvelope<T>;
  }

  async login(password: string): Promise<void> {
    const res = await this.call<{ login: string }>(CALLCMD.LOGIN, { password });
    if (!res || res.errcode !== 0 || res.data.calldata.login !== "success") {
      throw new Error(`login failed: ${JSON.stringify(res)}`);
    }
  }

  async logout(): Promise<void> {
    // The switch typically closes the connection with no reply here;
    // call() already treats that as a non-error (returns null).
    await this.call(CALLCMD.LOGOUT);
  }

  async deviceInfo(): Promise<DeviceInfo> {
    const res = await this.call<DeviceInfo>(CALLCMD.DEVICE_INFO);
    if (!res || res.errcode !== 0) {
      throw new Error(`device info failed: ${JSON.stringify(res)}`);
    }
    return res.data.calldata;
  }

  // 109 replaces the whole vlanid/vlanport list, it does not diff against
  // what's already there — omitting an existing id deletes that VLAN. Use
  // addVlan()/removeVlan() instead of calling this directly with a partial
  // list.
  async vlanSet(req: VlanConfig): Promise<Record<string, unknown>> {
    const res = await this.call(CALLCMD.VLAN_SET, req);
    if (!res || res.errcode !== 0) {
      throw new Error(`vlan set failed: ${JSON.stringify(res)}`);
    }
    return res.data.calldata;
  }

  async addVlan(vlanId: number, portBitmap = 0): Promise<Record<string, unknown>> {
    const current = (await this.status()).vlan;
    if (current.vlanid.includes(vlanId)) {
      throw new Error(`VLAN ${vlanId} already exists`);
    }
    return this.vlanSet({
      vlan: current.vlan,
      vlantype: current.vlantype,
      porttype: current.porttype, // device-wide trunk/access bitmask; leave untouched here
      vlanid: [...current.vlanid, vlanId],
      vlanport: [...current.vlanport, portBitmap],
    });
  }

  async setVlanPorts(vlanId: number, portBitmap: number): Promise<Record<string, unknown>> {
    const current = (await this.status()).vlan;
    const idx = current.vlanid.indexOf(vlanId);
    if (idx < 0) {
      throw new Error(`VLAN ${vlanId} not found`);
    }
    const vlanport = [...current.vlanport];
    vlanport[idx] = portBitmap;
    return this.vlanSet({
      vlan: current.vlan,
      vlantype: current.vlantype,
      porttype: current.porttype, // device-wide trunk/access bitmask; leave untouched here
      vlanid: current.vlanid,
      vlanport,
    });
  }

  // porttype is a device-wide bitmask (same bit positions as vlanport,
  // VLAN_PORT_BIT) of which ports run in trunk mode; everything else is
  // access. This is independent of any single VLAN's membership, so it's
  // kept separate from addVlan/setVlanPorts.
  async setTrunkPorts(ports: string[], trunk: boolean): Promise<Record<string, unknown>> {
    const current = (await this.status()).vlan;
    const mask = portsToBitmap(ports);
    const porttype = trunk ? current.porttype | mask : current.porttype & ~mask;
    return this.vlanSet({
      vlan: current.vlan,
      vlantype: current.vlantype,
      porttype,
      vlanid: current.vlanid,
      vlanport: current.vlanport,
    });
  }

  async removeVlan(vlanId: number): Promise<Record<string, unknown>> {
    const current = (await this.status()).vlan;
    const idx = current.vlanid.indexOf(vlanId);
    if (idx < 0) {
      throw new Error(`VLAN ${vlanId} not found`);
    }
    return this.vlanSet({
      vlan: current.vlan,
      vlantype: current.vlantype,
      porttype: current.porttype,
      vlanid: current.vlanid.filter((_, i) => i !== idx),
      vlanport: current.vlanport.filter((_, i) => i !== idx),
    });
  }

  async status(): Promise<DeviceStatus> {
    const res = await this.call<DeviceStatus>(CALLCMD.STATUS);
    if (!res || res.errcode !== 0) {
      throw new Error(`status failed: ${JSON.stringify(res)}`);
    }
    return res.data.calldata;
  }

  async portStats(): Promise<PortStats> {
    const res = await this.call<PortStats>(CALLCMD.PORT_STATS);
    if (!res || res.errcode !== 0) {
      throw new Error(`port stats failed: ${JSON.stringify(res)}`);
    }
    return res.data.calldata;
  }

  async macTable(): Promise<MacTable> {
    const res = await this.call<MacTable>(CALLCMD.MAC_TABLE);
    if (!res || res.errcode !== 0) {
      throw new Error(`mac table failed: ${JSON.stringify(res)}`);
    }
    return res.data.calldata;
  }
}

// Turns a struct of parallel arrays (as returned by this API) into one row
// object per index, so it can be handed to console.table().
function transpose<T extends Record<string, unknown[]>>(cols: T): Record<string, unknown>[] {
  const keys = Object.keys(cols);
  const length = Math.max(0, ...keys.map((k) => cols[k].length));
  return Array.from({ length }, (_, i) => Object.fromEntries(keys.map((k) => [k, cols[k][i]])));
}

// The per-port arrays in this API (device info, port stats) are all indexed
// in the same reverse order: Port4, Port3, Port2, Port1, Lan1, SFP1.
const PORT_NAMES = ["Port4", "Port3", "Port2", "Port1", "Lan1", "SFP1"];

function transposePorts<T extends Record<string, unknown[]>>(cols: T): Record<string, unknown>[] {
  return transpose(cols).map((row, i) => ({ port: PORT_NAMES[i] ?? `#${i}`, ...row }));
}

// Bit-per-port map used by both vlanport (a per-VLAN membership bitmask) and
// porttype (a device-wide trunk-mode bitmask, bit=1 means that port runs
// trunk instead of access) — confirmed by porttype=63 setting every port to
// trunk (1+2+4+8+16+32=63). NOT the same order as PORT_NAMES, which is
// display order for the per-port stat arrays.
const VLAN_PORT_BIT: Record<string, number> = {
  Port1: 8,
  Port2: 2,
  Port3: 4,
  Port4: 1,
  Lan1: 16,
  SFP1: 32,
};

function portsToBitmap(ports: string[]): number {
  return ports.reduce((acc, name) => {
    const bit = VLAN_PORT_BIT[name];
    if (bit === undefined) {
      throw new Error(`unknown port "${name}", expected one of ${Object.keys(VLAN_PORT_BIT).join(", ")}`);
    }
    return acc | bit;
  }, 0);
}

function linkSpeedLabel(code: number): string {
  switch (code) {
    case 5:
      return "1000Mbit";
    case 4:
      return "100Mbit";
    case 0:
      return "down";
    default:
      return `unknown(${code})`;
  }
}

async function showStatus(address: string, password: string) {
  const client = new GoalakeClient(address);
  await client.login(password);
  console.error(`logged in to ${address}`);
  try {
    const info = await client.deviceInfo();
    console.table({
      sn: info.sn,
      ip: info.ip,
      mac: info.mac,
      firmware: info.V,
      voltage: info.vol,
      totalPower: info.tp,
      temperature: info.T,
      uplink: info.uplink,
      cloudStatus: info.cloud_status,
    });
    const perPort = transposePorts({
      poePowerW: info.pw,
      poeClass: info.poec,
      phy: info.phyc,
      link: info.link,
      rxKb: info.rx,
      txKb: info.tx,
      adminState: info.AdminState,
    }).map((row) => ({ ...row, link: linkSpeedLabel(row.link as number) }));
    console.table(perPort);

    const status = await client.status();
    console.table({
      dhcp: status.netcfg.dhcp,
      ip: status.netcfg.ip,
      gw: status.netcfg.gw,
      mask: status.netcfg.mask,
      dns: status.netcfg.dns,
      vlan: status.vlan.vlan,
      vlanIds: status.vlan.vlanid.join(","),
      lldp: status.lldp.lldp,
      storm: status.storm.storm,
    });

    const stats = await client.portStats();
    console.table(transposePorts(stats));
    const macTable = await client.macTable();
    console.table(transpose(macTable));
  } finally {
    await client.logout();
    console.error(`logged out of ${address}`);
  }
}

async function createVlan(address: string, password: string, vlanId: number, ports: string[]) {
  const client = new GoalakeClient(address);
  await client.login(password);
  console.error(`logged in to ${address}`);
  try {
    const res = await client.addVlan(vlanId, portsToBitmap(ports));
    console.log(JSON.stringify(res, null, 2));
    console.error(`created VLAN ${vlanId}${ports.length ? ` on ${ports.join(", ")}` : ""}`);
  } finally {
    await client.logout();
    console.error(`logged out of ${address}`);
  }
}

async function setVlanPorts(address: string, password: string, vlanId: number, ports: string[]) {
  const client = new GoalakeClient(address);
  await client.login(password);
  console.error(`logged in to ${address}`);
  try {
    const res = await client.setVlanPorts(vlanId, portsToBitmap(ports));
    console.log(JSON.stringify(res, null, 2));
    console.error(`set VLAN ${vlanId} ports to ${ports.length ? ports.join(", ") : "(none)"}`);
  } finally {
    await client.logout();
    console.error(`logged out of ${address}`);
  }
}

async function setTrunkPorts(address: string, password: string, ports: string[], trunk: boolean) {
  const client = new GoalakeClient(address);
  await client.login(password);
  console.error(`logged in to ${address}`);
  try {
    const res = await client.setTrunkPorts(ports, trunk);
    console.log(JSON.stringify(res, null, 2));
    console.error(`set ${ports.join(", ")} to ${trunk ? "trunk" : "access"} mode`);
  } finally {
    await client.logout();
    console.error(`logged out of ${address}`);
  }
}

async function deleteVlan(address: string, password: string, vlanId: number) {
  const client = new GoalakeClient(address);
  await client.login(password);
  console.error(`logged in to ${address}`);
  try {
    const res = await client.removeVlan(vlanId);
    console.log(JSON.stringify(res, null, 2));
    console.error(`deleted VLAN ${vlanId}`);
  } finally {
    await client.logout();
    console.error(`logged out of ${address}`);
  }
}

const addressOpt = option({ type: string, long: "address", short: "a" });
const passwordOpt = option({ type: string, long: "password", short: "p" });

const statusCmd = command({
  name: "status",
  args: { address: addressOpt, password: passwordOpt },
  handler: ({ address, password }) => showStatus(address, password),
});

const createVlanCmd = command({
  name: "create-vlan",
  args: {
    address: addressOpt,
    password: passwordOpt,
    vlanId: option({ type: number, long: "vlan-id" }),
    ports: multioption({
      type: array(string),
      long: "port",
      description: `access port to assign, e.g. --port Port1 (repeatable; one of ${
        Object.keys(VLAN_PORT_BIT).join(", ")
      })`,
    }),
  },
  handler: ({ address, password, vlanId, ports }) => createVlan(address, password, vlanId, ports),
});

const setVlanPortsCmd = command({
  name: "set-vlan-ports",
  args: {
    address: addressOpt,
    password: passwordOpt,
    vlanId: option({ type: number, long: "vlan-id" }),
    ports: multioption({
      type: array(string),
      long: "port",
      description: `access port to assign, e.g. --port Port1 (repeatable; omit for none; one of ${
        Object.keys(VLAN_PORT_BIT).join(", ")
      })`,
    }),
  },
  handler: ({ address, password, vlanId, ports }) => setVlanPorts(address, password, vlanId, ports),
});

const setTrunkPortsCmd = command({
  name: "set-trunk-ports",
  args: {
    address: addressOpt,
    password: passwordOpt,
    ports: multioption({
      type: array(string),
      long: "port",
      description: `port to switch (repeatable; one of ${Object.keys(VLAN_PORT_BIT).join(", ")})`,
    }),
    access: flag({
      type: boolean,
      long: "access",
      description: "switch the given port(s) to access mode instead of trunk",
    }),
  },
  handler: ({ address, password, ports, access }) => setTrunkPorts(address, password, ports, !access),
});

const deleteVlanCmd = command({
  name: "delete-vlan",
  args: {
    address: addressOpt,
    password: passwordOpt,
    vlanId: option({ type: number, long: "vlan-id" }),
  },
  handler: ({ address, password, vlanId }) => deleteVlan(address, password, vlanId),
});

const cmd = subcommands({
  name: "goalake-client",
  cmds: {
    status: statusCmd,
    "create-vlan": createVlanCmd,
    "set-vlan-ports": setVlanPortsCmd,
    "set-trunk-ports": setTrunkPortsCmd,
    "delete-vlan": deleteVlanCmd,
  },
});

if (import.meta.main) {
  runBinary(cmd, Deno.args);
}

export { CALLCMD, GoalakeClient };
