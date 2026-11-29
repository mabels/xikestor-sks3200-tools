// XikeStor SKS7300 (auth type "xike-7300"): flat, Cisco-like CLI over SSH.
//
// Ported from the former ssh-cli Python package so vlan-transform stays a
// single Deno binary.  The switch only offers password authentication, so the
// password comes from vlans.yaml (auth.user / auth.pass).
//
// Everything below the adapter (SshCliSession, parsers, Sks7300) is a faithful
// port of that Python driver: prompt detection anchored on
// `(host) [(Mode)]#`, ANSI/CR stripping, hard timeouts, `--More--` handling
// and `write memory` confirmation.

// Pure-Deno fork of ssh2 (JSR, no native bindings), async/await API.
import { type Channel, Client } from "ssh2";
import { createHash } from "node:crypto";
import {
  type ApplyOptions,
  type ApplyResult,
  formatVlanRanges,
  type SwitchAdapter,
  type SwitchPlan,
} from "./switch-adapter.ts";

// ---------------------------------------------------------------------------
// transport

const ERROR_PATTERNS = [
  "Invalid input detected",
  "Unrecognized command",
  "Incomplete command",
  "Command not found",
  "Ambiguous command",
];

const PROMPT_TMPL =
  /(?:^|\n)\(([^)\r\n]+)\)(?:[ \t]*\(([^)\r\n]+)\))?[ \t]*([>#])[ \t]*$/g;

function stripAnsi(text: string): string {
  return text
    // deno-lint-ignore no-control-regex
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, "")
    .replace(/\r/g, "");
}

function promptMatches(text: string): RegExpExecArray[] {
  return [...text.matchAll(PROMPT_TMPL)];
}

export class CliError extends Error {}
export class CliDisconnected extends CliError {}
export class CliTimeout extends CliError {}

export class CliCommandError extends CliError {
  constructor(readonly command: string, readonly output: string) {
    super(`command rejected: ${JSON.stringify(command)}\n${output.trim()}`);
  }
}

export interface SshCliConfig {
  host: string;
  username: string;
  password: string;
  port?: number;
  /** TCP + banner + auth timeout. */
  connectTimeoutMs?: number;
  /** Time allowed for a prompt to come back after a command. */
  promptTimeoutMs?: number;
  /** Pinned host-key fingerprint (SHA256 base64); any value is accepted when unset. */
  fingerprint?: string;
}

export class SshCliSession {
  #client: Client | null = null;
  #stream: Channel | null = null;
  #decoder = new TextDecoder();
  #inbox = "";
  #waiters: (() => void)[] = [];
  #closed = false;
  #failure: Error | null = null;
  #hostname: string | null = null;
  #mode = ">";
  #submode: string | null = null;
  hostKeyFingerprint: string | null = null;

  constructor(private readonly cfg: SshCliConfig) {}

  // -- lifecycle -----------------------------------------------------------

  async connect(): Promise<void> {
    const client = new Client();
    const timeout = this.cfg.connectTimeoutMs ?? 10_000;
    client.on("error", (err: Error) => {
      this.#failure = err;
      this.#closed = true;
      this.#wake();
    });

    await client.connect({
      host: this.cfg.host,
      port: this.cfg.port ?? 22,
      username: this.cfg.username,
      password: this.cfg.password,
      readyTimeout: timeout,
      hostVerifier: (key: Uint8Array | string) => {
        const fingerprint = typeof key === "string"
          ? key
          : createHash("sha256").update(key).digest("base64").replace(
            /=+$/,
            "",
          );
        this.hostKeyFingerprint = `SHA256:${fingerprint}`;
        const pin = this.cfg.fingerprint?.trim().replace(/^SHA256:/, "");
        if (pin) return pin === fingerprint;
        return true; // TOFU: the fingerprint is logged for pinning.
      },
    });
    this.#client = client;

    const stream = await client.shell({
      pty: { term: "vt100", cols: 512, rows: 200 },
    });
    this.#stream = stream;
    // ssh2-ts delivers stdout through the channel's ReadableStream, not a
    // Node-style "data" event, so pump it into the inbox.
    void this.#pump(stream);
    stream.on("close", () => {
      this.#closed = true;
      this.#wake();
    });
    stream.on("error", (err: Error) => {
      this.#failure = err;
      this.#closed = true;
      this.#wake();
    });

    await this.readUntilPrompt();
    this.discoverHostname();
    await this.enterEnable();
  }

  async #pump(stream: Channel): Promise<void> {
    const reader = stream.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        const piece = stripAnsi(this.#decoder.decode(value, { stream: true }));
        if (piece) {
          this.#inbox += piece;
          this.#wake();
        }
      }
    } catch (err) {
      this.#failure = err instanceof Error ? err : new Error(String(err));
    } finally {
      this.#closed = true;
      this.#wake();
    }
  }

  close(): void {
    try {
      void this.#stream?.write("logout\r");
      this.#stream?.close();
    } catch {
      // ignore
    }
    this.#stream = null;
    try {
      this.#client?.end();
    } catch {
      // ignore
    }
    this.#client = null;
  }

  get hostname(): string | null {
    return this.#hostname;
  }

  /** "exec" (privileged), "user", or the current config submode name. */
  get mode(): string {
    if (this.#submode) return this.#submode;
    return this.#mode === "#" ? "exec" : "user";
  }

  // -- prompting -----------------------------------------------------------

  discoverHostname(): void {
    const matches = promptMatches(this.#inbox);
    const last = matches.at(-1);
    if (last?.[1]) this.#hostname = last[1];
    this.#mode = ">";
    this.#submode = null;
  }

  async enterEnable(): Promise<void> {
    if (this.#mode === "#") return;
    this.send("enable");
    await this.readUntilPrompt();
    this.#mode = "#";
    this.send("terminal length 0");
    await this.readUntilPrompt();
  }

  #trackPrompt(match: RegExpExecArray): void {
    this.#mode = match[3];
    this.#submode = match[2] ?? null;
    if (match[1]) this.#hostname = match[1];
  }

  // -- io ------------------------------------------------------------------

  send(line: string): void {
    const stream = this.#stream;
    if (!stream) throw new CliDisconnected("not connected");
    stream.write(line + "\r").catch((err: Error) => {
      this.#failure = err;
      this.#closed = true;
      this.#wake();
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  #waitForData(ms: number): Promise<void> {
    if (this.#closed || this.#inbox.length > 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.#waiters.push(finish);
    });
  }

  async readUntilPrompt(
    timeoutMs?: number,
    confirmers?: Map<string, string>,
  ): Promise<string> {
    if (!this.#stream) throw new CliDisconnected("not connected");
    const timeout = timeoutMs ?? this.cfg.promptTimeoutMs ?? 20_000;
    const deadline = performance.now() + timeout;
    const pending = new Map(confirmers ?? []);
    let text = this.#inbox;
    this.#inbox = "";

    for (;;) {
      const last = promptMatches(text).at(-1);
      if (last && last.index + last[0].length >= text.trimEnd().length) {
        this.#trackPrompt(last);
        return text;
      }

      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        this.#inbox = text + this.#inbox;
        throw new CliTimeout(
          `no prompt within ${Math.round(timeout / 1000)}s ` +
            `(host=${this.cfg.host}, tail=${JSON.stringify(text.slice(-120))})`,
        );
      }

      let added = "";
      if (this.#inbox.length > 0) {
        added = this.#inbox;
        this.#inbox = "";
      } else {
        await this.#waitForData(Math.min(200, remaining));
        if (this.#failure) throw new CliDisconnected(this.#failure.message);
        if (this.#closed && this.#inbox.length === 0) {
          throw new CliDisconnected("channel closed by peer");
        }
        added = this.#inbox;
        this.#inbox = "";
      }
      if (!added) continue;
      text += added;

      for (const [needle, reply] of [...pending]) {
        if (added.includes(needle)) {
          this.send(reply);
          pending.delete(needle);
        }
      }
      if (added.includes("--More--") || added.includes(" or (q)uit")) {
        this.send(" ");
      }
    }
  }

  async rawCommand(command: string, timeoutMs?: number): Promise<string> {
    this.#drain();
    this.send(command);
    const raw = await this.readUntilPrompt(timeoutMs);

    let lines = stripAnsi(raw).split("\n");
    if (lines[0]?.trim().endsWith(command.trim())) lines = lines.slice(1);
    const last = lines.at(-1)?.trim();
    if (last && this.#hostname && last.startsWith(`(${this.#hostname})`)) {
      lines = lines.slice(0, -1);
    }
    return lines.join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
  }

  checkOutput(command: string, text: string): void {
    for (const pattern of ERROR_PATTERNS) {
      if (text.includes(pattern)) throw new CliCommandError(command, text);
    }
  }

  #drain(): void {
    this.#inbox = "";
  }

  // -- modes ---------------------------------------------------------------

  /** Leave any config submode and get back to privileged exec. */
  async ensureExec(): Promise<void> {
    while (this.#submode !== null) {
      this.send("exit");
      await this.readUntilPrompt();
    }
    if (this.#mode !== "#") await this.enterEnable();
  }

  async enterConfig(): Promise<void> {
    await this.ensureExec();
    await this.rawCommand("configure");
  }

  async enterVlanDb(): Promise<void> {
    await this.ensureExec();
    await this.rawCommand("vlan database");
  }

  async enterInterface(name: string): Promise<void> {
    if (this.#submode !== null && this.#submode !== "Config") {
      await this.ensureExec();
    }
    if (this.#submode !== "Config") await this.enterConfig();
    await this.rawCommand(`interface ${name}`);
  }

  async exitMode(): Promise<void> {
    if (this.#submode === null) return;
    await this.rawCommand("exit");
  }

  // -- commands ------------------------------------------------------------

  /** Run one command in privileged exec mode. */
  async run(
    command: string,
    check = true,
    timeoutMs?: number,
  ): Promise<string> {
    await this.ensureExec();
    const text = await this.rawCommand(command, timeoutMs);
    if (check) this.checkOutput(command, text);
    return text;
  }

  async runMany(commands: Iterable<string>, check = true): Promise<string[]> {
    const out: string[] = [];
    for (const command of commands) out.push(await this.run(command, check));
    return out;
  }

  /** Run one line in the current (possibly config) mode. */
  async runInMode(line: string, check = true): Promise<string> {
    const text = await this.rawCommand(line);
    if (check) this.checkOutput(line, text);
    return text;
  }

  /** Enter configure, run each line, then return to exec. */
  async runConfig(lines: Iterable<string>, check = true): Promise<string[]> {
    await this.enterConfig();
    const outputs: string[] = [];
    try {
      for (const line of lines) {
        const text = await this.rawCommand(line);
        if (check) this.checkOutput(line, text);
        outputs.push(text);
      }
    } finally {
      await this.ensureExec();
    }
    return outputs;
  }

  /** `write memory`, answering the switch's save confirmation. */
  async save(): Promise<string> {
    await this.ensureExec();
    this.#drain();
    this.send("write memory");
    const raw = await this.readUntilPrompt(
      undefined,
      new Map([["Are you sure", "y"]]),
    );
    const out = stripAnsi(raw)
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("write memory"))
      .join("\n");
    this.checkOutput("write memory", out);
    return out;
  }
}

// ---------------------------------------------------------------------------
// parsers for CLI output (kept for reads and tests)

/** Generic `Key.....value` blocks (`show version`, `show network`, ...). */
export function parseDottedBlock(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(.+?)\s*\.{3,}\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1].trim()] = m[2];
  }
  return out;
}

/** `show version` starts with `Switch: N` before the dotted block. */
export function parseSwitchBlock(text: string): Record<string, string> {
  const out = parseDottedBlock(text);
  const m = /^\s*Switch:\s*(\d+)\s*$/m.exec(text);
  if (m) out["Switch"] = m[1];
  return out;
}

export function parseVlanList(
  text: string,
): { id: number; name: string; type: string }[] {
  const vlans: { id: number; name: string; type: string }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s{2,}(\S+)\s*$/.exec(line);
    if (!m) continue;
    vlans.push({ id: Number(m[1]), name: m[2].trim(), type: m[3].trim() });
  }
  return vlans;
}

export interface VlanDetailPort {
  port: string;
  current: string;
  configured: string;
  tagging: string;
}

export function parseVlanDetail(text: string): {
  id: number | null;
  name: string | null;
  type: string | null;
  ports: VlanDetailPort[];
} {
  const info = {
    id: null as number | null,
    name: null as string | null,
    type: null as string | null,
    ports: [] as VlanDetailPort[],
  };
  for (const line of text.split("\n")) {
    let m = /^\s*VLAN ID:\s*(\d+)\s*$/.exec(line);
    if (m) {
      info.id = Number(m[1]);
      continue;
    }
    m = /^\s*VLAN Name:\s*(.+?)\s*$/.exec(line);
    if (m) {
      info.name = m[1];
      continue;
    }
    m = /^\s*VLAN Type:\s*(.+?)\s*$/.exec(line);
    if (m) {
      info.type = m[1];
      continue;
    }
    m = /^\s*(\d+\/\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (m) {
      info.ports.push({
        port: m[1],
        current: m[2],
        configured: m[3],
        tagging: m[4],
      });
    }
  }
  return info;
}

const PORT_FIELDS = [
  "port",
  "type",
  "admin",
  "physical_mode",
  "physical_status",
  "link",
  "link_trap",
  "lacp",
  "flow_control",
] as const;

function portColumns(lines: string[]): number[] | null {
  for (const line of lines) {
    if (line.trim().startsWith("Intf") && line.includes("Type")) {
      const offsets: number[] = [];
      const re = /\S+/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) offsets.push(m.index);
      if (offsets.length === 9) return offsets;
    }
  }
  return null;
}

export function parsePorts(text: string): Record<string, string>[] {
  const lines = text.split("\n");
  const offsets = portColumns(lines);
  if (!offsets) return [];

  const ports: Record<string, string>[] = [];
  for (const line of lines) {
    if (!/^\d+\/\d+\s/.test(line)) continue;
    const cells = offsets.map((start, i) => {
      const end = i + 1 < offsets.length ? offsets[i + 1] : line.length;
      return line.slice(start, end).trim();
    });
    const row: Record<string, string> = {};
    PORT_FIELDS.forEach((field, i) => row[field] = cells[i]);
    ports.push(row);
  }
  return ports;
}

export interface MacRow {
  vlan: number;
  mac: string;
  port: string;
  if_index: number;
  status: string;
}

export function parseMacTable(text: string): MacRow[] {
  const rows: MacRow[] = [];
  for (const line of text.split("\n")) {
    const m =
      /^\s*(\d+)\s+([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\s+(\S+)\s+(\d+)\s+(\S+)\s*$/
        .exec(line);
    if (!m) continue;
    rows.push({
      vlan: Number(m[1]),
      mac: m[2].toUpperCase(),
      port: m[3],
      if_index: Number(m[4]),
      status: m[5],
    });
  }
  return rows;
}

/** "128-132,134-135" -> [128, ..., 132, 134, 135] */
export function expandRanges(spec: string): number[] {
  const out: number[] = [];
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.includes("-")) {
      const [start, end] = trimmed.split("-", 2);
      for (let n = Number(start); n <= Number(end); n++) out.push(n);
    } else {
      out.push(Number(trimmed));
    }
  }
  return out;
}

export interface InterfaceConfig {
  port: string;
  participation: number[];
  tagging: number[];
  description?: string;
  pvid?: number;
  participation_action?: string;
  mode?: string;
  access_vlan?: number;
  media_type?: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 && trimmed[0] === trimmed[trimmed.length - 1] &&
    (trimmed[0] === "'" || trimmed[0] === '"')
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Map port -> config as seen in `show running-config`. */
export function parseInterfaces(
  runningConfig: string,
): Record<string, InterfaceConfig> {
  const result: Record<string, InterfaceConfig> = {};
  let current: InterfaceConfig | null = null;
  for (const raw of runningConfig.split("\n")) {
    const line = raw.trim();
    let m = /^interface\s+(\d+\/\d+)\s*$/.exec(line);
    if (m) {
      current = { port: m[1], participation: [], tagging: [] };
      result[m[1]] = current;
      continue;
    }
    if (current === null) continue;
    if (line === "exit") {
      current = null;
      continue;
    }
    m = /^description\s+(.+)$/.exec(line);
    if (m) {
      current.description = unquote(m[1]);
      continue;
    }
    m = /^vlan pvid\s+(\d+)$/.exec(line);
    if (m) {
      current.pvid = Number(m[1]);
      continue;
    }
    m = /^vlan participation\s+(include|exclude)\s+(.+)$/.exec(line);
    if (m) {
      current.participation_action = m[1];
      current.participation = expandRanges(m[2].replace(/ /g, ""));
      continue;
    }
    m = /^vlan tagging\s+(\S+)$/.exec(line);
    if (m) {
      current.tagging = expandRanges(m[1]);
      continue;
    }
    m = /^switchport mode\s+(\S+)$/.exec(line);
    if (m) {
      current.mode = m[1];
      continue;
    }
    m = /^switchport access vlan\s+(\d+)$/.exec(line);
    if (m) {
      current.access_vlan = Number(m[1]);
      continue;
    }
    m = /^media-type\s+(\S+)$/.exec(line);
    if (m) current.media_type = m[1];
  }
  return result;
}

export function parseVlanNames(runningConfig: string): Record<number, string> {
  const names: Record<number, string> = {};
  for (const line of runningConfig.split("\n")) {
    const m = /^\s*vlan name\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) names[Number(m[1])] = unquote(m[2]);
  }
  return names;
}

export function parseGlobal(
  runningConfig: string,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const line of runningConfig.split("\n")) {
    const s = line.trim();
    let m = /^hostname\s+(.+)$/.exec(s);
    if (m) {
      out.hostname = unquote(m[1]);
      continue;
    }
    m = /^network parms\s+(\S+)\s+(\S+)\s+(\S+)$/.exec(s);
    if (m) {
      out.ip = m[1];
      out.netmask = m[2];
      out.gateway = m[3];
      continue;
    }
    m = /^network mgmt_vlan\s+(\d+)$/.exec(s);
    if (m) out.mgmt_vlan = Number(m[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// driver (reads + writes)

export interface Sks7300Config {
  host: string;
  username?: string;
  password: string;
  port?: number;
  connectTimeoutMs?: number;
  promptTimeoutMs?: number;
}

export class Sks7300 {
  constructor(readonly session: SshCliSession) {}

  // -- reads ---------------------------------------------------------------

  async system(): Promise<Record<string, unknown>> {
    const version = parseSwitchBlock(await this.session.run("show version"));
    const network = parseDottedBlock(await this.session.run("show network"));
    const global = parseGlobal(await this.session.run("show running-config"));
    return {
      hostname: this.session.hostname,
      model: version["System Description"] ?? version["Machine Model"],
      serial: version["Serial Number"],
      firmware: version["Software Version"],
      bootcode: version["Bootcode Version"],
      mac: version["Burned In MAC Address"],
      uptime: version["System Up Time"],
      ip: network["IP Address"],
      netmask: network["Subnet Mask"],
      gateway: network["Default Gateway"],
      mgmt_vlan: global.mgmt_vlan,
    };
  }

  async ports(): Promise<Record<string, string>[]> {
    return parsePorts(await this.session.run("show port all"));
  }

  async vlans(): Promise<{ id: number; name: string; type: string }[]> {
    return parseVlanList(await this.session.run("show vlan"));
  }

  async vlan(vlanId: number) {
    return parseVlanDetail(await this.session.run(`show vlan ${vlanId}`));
  }

  async macTable(vlanId?: number): Promise<MacRow[]> {
    const rows = parseMacTable(await this.session.run("show mac-addr-table"));
    return vlanId === undefined ? rows : rows.filter((r) => r.vlan === vlanId);
  }

  runningConfig(): Promise<string> {
    return this.session.run("show running-config");
  }

  async portConfig(): Promise<Record<string, InterfaceConfig>> {
    return parseInterfaces(await this.runningConfig());
  }

  // -- writes --------------------------------------------------------------

  createVlan(vlanId: number, name?: string, dryRun = true): Promise<string[]> {
    const lines = [`vlan ${vlanId}`];
    if (name) lines.push(`vlan name ${vlanId} "${name}"`);
    return this.#runVlanDb(lines, dryRun);
  }

  deleteVlan(vlanId: number, dryRun = true): Promise<string[]> {
    return this.#runVlanDb([`no vlan ${vlanId}`], dryRun);
  }

  setPvid(port: string, vlanId: number, dryRun = true): Promise<string[]> {
    return this.#runInterface(port, [`vlan pvid ${vlanId}`], dryRun);
  }

  setAccessPort(
    port: string,
    vlanId: number,
    dryRun = true,
  ): Promise<string[]> {
    return this.#runInterface(
      port,
      ["switchport mode access", `switchport access vlan ${vlanId}`],
      dryRun,
    );
  }

  addParticipation(
    port: string,
    vlanIds: number[],
    tagged: boolean,
    dryRun = true,
  ): Promise<string[]> {
    const spec = formatVlanRanges(vlanIds);
    const lines = [`vlan participation include ${spec}`];
    if (tagged) lines.push(`vlan tagging ${spec}`);
    return this.#runInterface(port, lines, dryRun);
  }

  save(): Promise<string> {
    return this.session.save();
  }

  // -- internals -----------------------------------------------------------

  async #runVlanDb(lines: string[], dryRun: boolean): Promise<string[]> {
    if (!dryRun) {
      await this.session.enterVlanDb();
      try {
        for (const line of lines) await this.session.runInMode(line);
      } finally {
        await this.session.ensureExec();
      }
    }
    return ["vlan database", ...lines, "exit"];
  }

  async #runInterface(
    port: string,
    lines: string[],
    dryRun: boolean,
  ): Promise<string[]> {
    if (!dryRun) {
      await this.session.enterInterface(port);
      try {
        for (const line of lines) await this.session.runInMode(line);
      } finally {
        await this.session.ensureExec();
      }
    }
    return ["configure", `interface ${port}`, ...lines, "exit", "exit"];
  }
}

// ---------------------------------------------------------------------------
// vlan-transform adapter

interface CliSections {
  vlanDb: string[];
  interfaces: { name: string; lines: string[] }[];
  save: boolean;
}

function buildSections(plan: SwitchPlan, save: boolean): CliSections {
  const vlanDb: string[] = [];
  for (const vlan of plan.vlans) {
    vlanDb.push(`vlan ${vlan.id}`);
    vlanDb.push(`vlan name ${vlan.id} "${vlan.name}"`);
  }

  const interfaces: { name: string; lines: string[] }[] = [];
  for (const port of plan.ports) {
    const entries = Object.entries(port.vlans);
    const pvid = entries.find(([, role]) => role === "pvid")?.[0];
    const tagged = entries
      .filter(([, role]) => role === "tagged")
      .map(([id]) => Number(id))
      .sort((a, b) => a - b);

    const lines: string[] = [];
    if (pvid !== undefined && port.access) {
      lines.push("switchport mode access");
      lines.push(`switchport access vlan ${pvid}`);
    } else if (pvid !== undefined) {
      lines.push(`vlan pvid ${pvid}`);
    }
    const participation = pvid === undefined
      ? tagged
      : [Number(pvid), ...tagged];
    // Access ports are configured with switchport access, not participation.
    if (!port.access && participation.length > 0) {
      lines.push(
        `vlan participation include ${formatVlanRanges(participation)}`,
      );
      if (tagged.length > 0) {
        lines.push(`vlan tagging ${formatVlanRanges(tagged)}`);
      }
    }
    // Converge removals: VLANs the template excludes (except the implicit
    // default VLAN 1) must be dropped, otherwise old membership persists.
    // With --vlan the plan is partial, so only additions are safe.
    if (!plan.filtered) {
      const exclude = plan.vlans
        .map((vlan) => vlan.id)
        .filter((id) => id !== 1 && !participation.includes(id));
      if (exclude.length > 0) {
        lines.push(`vlan participation exclude ${formatVlanRanges(exclude)}`);
      }
    }
    if (lines.length > 0) interfaces.push({ name: port.name, lines });
  }

  return { vlanDb, interfaces, save };
}

function renderSections(sections: CliSections): string {
  const lines = ["vlan database", ...sections.vlanDb, "exit", "configure"];
  for (const iface of sections.interfaces) {
    lines.push(`interface ${iface.name}`, ...iface.lines, "exit");
  }
  lines.push("exit");
  if (sections.save) lines.push("write memory");
  return lines.join("\n");
}

export const xike7300Adapter: SwitchAdapter = {
  type: "xike-7300",

  describe(plan, opts) {
    return renderSections(buildSections(plan, opts.save));
  },

  async apply(plan, opts: ApplyOptions): Promise<ApplyResult> {
    const sections = buildSections(plan, opts.save);
    const session = new SshCliSession({
      host: plan.address,
      username: plan.auth.user,
      password: plan.auth.pass,
      fingerprint: plan.auth.fingerprint,
    });
    const errors: string[] = [];
    let applied = 0;
    let failed = 0;

    try {
      await session.connect();
      if (session.hostKeyFingerprint) {
        opts.log(
          `  host key ${plan.address} ${session.hostKeyFingerprint} (not verified)`,
        );
      }

      await session.enterVlanDb();
      try {
        for (const line of sections.vlanDb) {
          await session.runInMode(line);
          applied++;
          if (opts.verbose) opts.log(`  ${line}`);
        }
      } finally {
        await session.ensureExec();
      }

      for (const iface of sections.interfaces) {
        await session.enterInterface(iface.name);
        try {
          for (const line of iface.lines) {
            await session.runInMode(line);
            applied++;
            if (opts.verbose) opts.log(`  interface ${iface.name}: ${line}`);
          }
        } finally {
          await session.ensureExec();
        }
        opts.log(`  interface ${iface.name}: applied`);
      }

      if (sections.save) {
        opts.log("  write memory");
        const out = await session.save();
        if (out.trim()) opts.log(out.trim());
      }
    } catch (error) {
      failed++;
      errors.push(error instanceof Error ? error.message : String(error));
    } finally {
      session.close();
    }

    return { ok: errors.length === 0, applied, failed, errors };
  },
};
