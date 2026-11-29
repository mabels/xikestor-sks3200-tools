// XikeStor SKS3200 (auth type "xike-3200"): web UI only, driven over HTTP/CGI.
//
// VLAN membership is one POST per VLAN to /vlan.cgi?page=static with a
// vlanPort_<index> field per port (positional, in vlans.yaml order), and PVIDs
// go to /vlan.cgi?page=port_based.  Authentication is a precomputed
// `admin=<md5(user+pass)>` cookie.

import { createHash } from "node:crypto";
import {
  type ApplyOptions,
  type ApplyResult,
  type SwitchAdapter,
  type SwitchPlan,
} from "./switch-adapter.ts";

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface PlanRequests {
  requests: HttpRequest[];
  saveRequest?: HttpRequest;
}

function cookieValue(plan: SwitchPlan): string {
  const resp = plan.auth.resp ??
    createHash("md5").update(plan.auth.user + plan.auth.pass).digest("hex");
  return `${plan.auth.user}=${resp}`;
}

function headers(
  plan: SwitchPlan,
  cookie: string,
  body: string,
): Record<string, string> {
  return {
    "Host": plan.address,
    "User-Agent": "curl/8.7.1",
    "Accept": "*/*",
    "Cookie": cookie,
    "Content-Length": String(body.length),
    "Content-Type": "application/x-www-form-urlencoded",
  };
}

function buildRequests(plan: SwitchPlan, save: boolean): PlanRequests {
  const cookie = cookieValue(plan);
  const requests: HttpRequest[] = [];

  for (const vlan of plan.vlans) {
    const params = [`vid=${vlan.id}`, `name=${encodeURIComponent(vlan.name)}`];
    plan.ports.forEach((port, index) => {
      const role = port.vlans[vlan.id] ?? "not-member";
      // 0 = pvid/untagged, 1 = tagged, 2 = not-member
      const value = role === "pvid" ? 0 : role === "tagged" ? 1 : 2;
      params.push(`vlanPort_${index}=${value}`);
    });
    const body = params.join("&");
    requests.push({
      method: "POST",
      url: "/vlan.cgi?page=static",
      headers: headers(plan, cookie, body),
      body,
    });
  }

  plan.ports.forEach((port, index) => {
    const pvid = Object.entries(port.vlans)
      .find(([, role]) => role === "pvid")?.[0];
    if (pvid === undefined) return;
    const body = `ports=${index}&pvid=${pvid}&vlan_accept_frame_type=0`;
    requests.push({
      method: "POST",
      url: "/vlan.cgi?page=port_based",
      headers: headers(plan, cookie, body),
      body,
    });
  });

  const saveRequest: HttpRequest | undefined = save
    ? {
      method: "POST",
      url: "/save.cgi",
      headers: headers(plan, cookie, ""),
      body: "",
    }
    : undefined;

  return { requests, saveRequest };
}

function formatRequest(req: HttpRequest): string {
  let output = `${req.method} ${req.url} HTTP/1.1\n`;
  for (const [key, value] of Object.entries(req.headers)) {
    output += `${key}: ${value}\n`;
  }
  return `${output}\n${req.body}\n`;
}

interface SimpleResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text: () => Promise<string>;
}

const HTTP_TIMEOUT_MS = 10_000;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

const CRLFCRLF = new TextEncoder().encode("\r\n\r\n");
const CHUNK_END = new TextEncoder().encode("\r\n0\r\n\r\n");

// The SKS3200 CGI servers are HTTP/1.1 but not fetch-compatible, so speak the
// protocol directly. Read the complete response: parse Content-Length or the
// chunked terminator, never assume one socket read is the whole body.
async function httpFetch(
  url: string,
  options: { method: string; headers: Record<string, string>; body: string },
): Promise<SimpleResponse> {
  const urlObj = new URL(url);
  const port = urlObj.port ? Number(urlObj.port) : 80;
  const path = urlObj.pathname + urlObj.search;

  const conn = await Deno.connect({
    hostname: urlObj.hostname,
    port,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      conn.close();
    } catch {
      // already closed
    }
  }, HTTP_TIMEOUT_MS);

  try {
    let request = `${options.method} ${path} HTTP/1.1\r\n`;
    for (const [key, value] of Object.entries(options.headers)) {
      request += `${key}: ${value}\r\n`;
    }
    request += `\r\n${options.body}`;
    await conn.write(new TextEncoder().encode(request));

    let received: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    let bodyStart = -1;
    let contentLength = -1;
    let chunked = false;
    const buffer = new Uint8Array(16_384);

    try {
      for (;;) {
        if (bodyStart >= 0) {
          const have = received.length - bodyStart;
          if (contentLength >= 0 && have >= contentLength) break;
          if (
            chunked &&
            indexOfBytes(received.subarray(bodyStart), CHUNK_END) >= 0
          ) break;
        }
        const read = await conn.read(buffer);
        if (read === null) break;
        received = concatBytes(received, buffer.subarray(0, read));
        if (bodyStart < 0) {
          const end = indexOfBytes(received, CRLFCRLF);
          if (end >= 0) {
            bodyStart = end + CRLFCRLF.length;
            const head = new TextDecoder().decode(received.subarray(0, end));
            const length = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(head);
            contentLength = length ? Number(length[1]) : -1;
            chunked = /(?:^|\r\n)transfer-encoding:\s*chunked/i.test(head);
          }
        }
      }
    } catch (error) {
      if (timedOut) {
        throw new Error(`request timed out after ${HTTP_TIMEOUT_MS}ms`);
      }
      throw error;
    }

    if (timedOut) {
      throw new Error(`request timed out after ${HTTP_TIMEOUT_MS}ms`);
    }
    if (bodyStart < 0) throw new Error("Invalid HTTP response");

    const head = new TextDecoder().decode(received.subarray(0, bodyStart));
    const statusMatch = /^HTTP\/1\.\d (\d+) ?(.*?)\r?$/m.exec(head);
    if (!statusMatch) throw new Error("Invalid HTTP response");
    const body = received.subarray(bodyStart);
    return {
      ok: Number(statusMatch[1]) >= 200 && Number(statusMatch[1]) < 300,
      status: Number(statusMatch[1]),
      statusText: statusMatch[2]?.trim() ?? "",
      text: () => Promise.resolve(new TextDecoder().decode(body)),
    };
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch {
      // already closed
    }
  }
}

async function execute(
  plan: SwitchPlan,
  req: HttpRequest,
  verbose: boolean,
  log: (line: string) => void,
): Promise<
  { ok: boolean; status: number; statusText: string; error?: string }
> {
  try {
    const response = await httpFetch(`http://${plan.address}${req.url}`, req);
    if (verbose) {
      const body = await response.text();
      log(
        `  ${req.method} ${req.url} -> ${response.status} ${response.statusText}`,
      );
      if (body) log(`  ${body.slice(0, 200)}`);
    }
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      statusText: "",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function describeBody(body: string): string {
  const vlan = /vid=(\d+)&name=([^&]+)/.exec(body);
  if (vlan) return `VLAN ${vlan[1]} (${decodeURIComponent(vlan[2])})`;
  const pvid = /ports=(\d+)&pvid=(\d+)/.exec(body);
  if (pvid) return `Port ${pvid[1]} PVID ${pvid[2]}`;
  return "save";
}

export const xike3200Adapter: SwitchAdapter = {
  type: "xike-3200",

  describe(plan, opts) {
    const { requests, saveRequest } = buildRequests(plan, opts.save);
    const parts = [
      `# ${requests.length} configuration requests (VLAN membership + PVID)`,
      "",
    ];
    requests.forEach((req, i) => {
      parts.push(`## Request ${i + 1}: ${describeBody(req.body)}`);
      parts.push(formatRequest(req), "---", "");
    });
    if (saveRequest) {
      parts.push("## Save", formatRequest(saveRequest), "---", "");
    }
    return parts.join("\n");
  },

  async apply(plan, opts: ApplyOptions): Promise<ApplyResult> {
    const { requests, saveRequest } = buildRequests(plan, opts.save);
    const errors: string[] = [];
    let applied = 0;
    let failed = 0;

    opts.log(
      `# ${requests.length} configuration requests (VLAN membership + PVID)`,
    );
    for (const req of requests) {
      const label = describeBody(req.body);
      const result = await execute(plan, req, opts.verbose, opts.log);
      if (result.ok) {
        applied++;
        opts.log(`  ✓ ${label}`);
      } else {
        failed++;
        const message = `${label}: ${
          result.error ?? `${result.status} ${result.statusText}`
        }`;
        errors.push(message);
      }
    }

    if (saveRequest && errors.length > 0) {
      opts.log("  ✗ skipping save: earlier requests failed");
    } else if (saveRequest) {
      opts.log("Saving configuration...");
      const result = await execute(plan, saveRequest, opts.verbose, opts.log);
      if (result.ok) {
        opts.log("  ✓ saved");
      } else {
        failed++;
        const message = `save: ${
          result.error ?? `${result.status} ${result.statusText}`
        }`;
        errors.push(message);
      }
    }

    return { ok: errors.length === 0, applied, failed, errors };
  },
};
