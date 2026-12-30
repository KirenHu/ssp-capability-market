/**
 * iKuai router HTTP/HTTPS client (zero-dependency Node ESM, strictly env/param driven).
 */
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { URL } from "node:url";

const DEFAULT_URL = "https://192.168.1.1";
const DEFAULT_USER = "admin";
function normalizeUrl(raw) {
  let v = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!v) v = DEFAULT_URL;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = `https://${v}`;
  let url;
  try {
    url = new URL(v);
  } catch {
    throw new Error(`IKUAI_URL 不是合法地址：${raw}（示例 https://192.168.1.1 或 http://192.168.1.1:81）`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`IKUAI_URL 只支持 http/https：${v}`);
  }
  return url;
}

let CFG = { url: DEFAULT_URL, user: DEFAULT_USER, pass: "", allowWrites: false, timeoutMs: 15000, source: {} };
export function loadConfig(overrides = {}) {
  const pick = (key, overrideVal, fallback) => {
    if (overrideVal !== undefined && overrideVal !== "") return { value: overrideVal, from: "param" };
    const e = process.env[key];
    if (e !== undefined && e !== "") return { value: e, from: "env" };
    return { value: fallback, from: "default" };
  };
  const url = pick("IKUAI_URL", overrides.url, DEFAULT_URL);
  const user = pick("IKUAI_USERNAME", overrides.user, DEFAULT_USER);
  const pass = pick("IKUAI_PASSWORD", overrides.pass, "");
  const writes = pick("IKUAI_ALLOW_WRITES", overrides.allowWrites, "0");
  const timeout = pick("IKUAI_TIMEOUT_MS", overrides.timeoutMs, "15000");
  CFG = {
    url: String(url.value).trim().replace(/\/+$/, ""),
    user: String(user.value),
    pass: String(pass.value),
    allowWrites: ["1", "true", "yes", "on"].includes(String(writes.value).toLowerCase()),
    timeoutMs: Number(timeout.value) || 15000,
    source: { url: url.from, user: user.from, pass: pass.from, allowWrites: writes.from },
  };
  return CFG;
}
loadConfig();

/** 只读动作集合：写闸门用它放行；会话失效重登也只对这些动作重放，避免写请求被重复执行。 */
const READ_ONLY_ACTIONS = new Set(["show", "get", "list", "query", "search"]);

const PROTOCOL_VERSION = "2024-11-05";

/** 版本号直接读同包的 package.json，避免和 package.json 漂移。 */

const log = (msg) => process.stderr.write(`[ikuai-mcp] ${msg}\n`);

// ---------------------------------------------------------------------------
// iKuai HTTP client (session cookie + auto re-login)
// ---------------------------------------------------------------------------

class IKuaiClient {
  constructor() {
    this.url = null;
    this.cookie = null;
    this.loginAt = 0;
  }

  /**
   * 解析当前的管理地址。惰性 + 每次取用重新归一化：
   * 地址非法时只在工具调用里报错，绝不让 server 在 import 阶段崩掉
   * （那样 mcp-client 只会静默地一个工具都不注册）。
   */
  endpoint() {
    this.url = normalizeUrl(CFG.url);
    return this.url;
  }

  post(path, body) {
    const url = this.endpoint();
    return new Promise((resolve, reject) => {
      const isHttps = url.protocol === "https:";
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      const req = (isHttps ? https : http).request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": payload.length,
            ...(this.cookie ? { Cookie: this.cookie } : {}),
          },
          // 爱快 web 用自签证书（O=iKuai, CN=ikuai8.com），必须放开校验
          rejectUnauthorized: false,
          timeout: CFG.timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const setCookie = res.headers["set-cookie"];
            if (Array.isArray(setCookie) && setCookie.length) {
              this.cookie = setCookie.map((c) => c.split(";")[0].trim()).join("; ");
            }
            let json = null;
            try {
              json = JSON.parse(raw);
            } catch {
              /* 非 JSON（登录页 / 反代错误页） */
            }
            resolve({ status: res.statusCode, json, raw });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`请求超时 ${CFG.timeoutMs}ms：${url.origin}${path}`)));
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
  }

  async login() {
    loadConfig({ url: this.overrideUrl });
    this.loginAt = 0;
    if (!CFG.pass) {
      throw new Error(
        "未配置 IKUAI_PASSWORD（请通过运行时环境变量 IKUAI_PASSWORD 注入）");
    }
    const md5 = crypto.createHash("md5").update(CFG.pass, "utf8").digest("hex");
    const res = await this.post("/Action/login", { username: CFG.user, passwd: md5, pass: md5 });
    const data = res.json;
    if (!data) {
      throw new Error(
        `登录响应不是 JSON（HTTP ${res.status}）。检查 IKUAI_URL 是否为爱快 web 管理地址（爱快默认是 HTTPS 443）。`,
      );
    }
    if (loginOk(data)) {
      this.loginAt = Date.now();
      log(`登录成功 ${CFG.url} (${CFG.user}，密码来源：${CFG.source.pass})`);
      return true;
    }
    const cleanMsg = String(data.message || data.ErrMsg || "").split(CFG.pass).join("[REDACTED]").split(md5).join("[REDACTED]");
    if (data.code === 1005) {
      throw Object.assign(new Error(`登录失败：用户名或密码错误（code=1005）`), { code: "E_IKUAI_AUTH" });
    }
    throw Object.assign(new Error(`登录失败：code=${data.code ?? data.Result ?? "unknown"} ${cleanMsg}`.trim()), { code: "E_IKUAI_AUTH" });
  }

  async ensureSession() {
    if (!this.cookie || Date.now() - this.loginAt > 600_000) await this.login();
  }

  async call(funcName, action = "show", param) {
    const data = await this.raw({ func_name: funcName, action, ...wrapParam(param) });
    if (data.code !== 0) throw new Error(`爱快 API 错误 code=${data.code}：${data.message || "未知错误"}（func_name=${funcName}, action=${action}）`);
    return data.results ?? data;
  }

  /** 不抛错版本：返回原始 {code,message,results} */
  async raw(body) {
    loadConfig({ url: this.overrideUrl });
    await this.ensureSession();
    // 只有只读动作才允许「重登 + 重放」：写请求一旦被重放就是重复执行。
    const retriable = READ_ONLY_ACTIONS.has(String(body?.action ?? "show").toLowerCase());
    let res = await this.post("/Action/call", body);
    if (retriable && res.json && isSessionExpired(res.json)) {
      log("会话已失效，重新登录后重试一次只读请求");
      await this.login();
      res = await this.post("/Action/call", body);
    }
    if (!res.json) throw new Error(`响应不是 JSON（HTTP ${res.status}）：${String(res.raw).slice(0, 200)}`);
    return res.json;
  }

  /**
   * 依次尝试候选 func_name（爱快 V3 与 V4 命名不同，例：dhcp_addr_bind → dhcp_static、
   * port_mapping → dnat），返回第一个成功的 {func_name, results}。
   */
  async callAny(candidates, action = "show", param) {
    const tried = [];
    for (const func_name of candidates) {
      const data = await this.raw({ func_name, action, ...wrapParam(param) });
      if (data.code === 0) return { func_name, results: data.results ?? data };
      tried.push(`${func_name}(code=${data.code} ${data.message || ""})`.trim());
      if (data.code !== 1003) break;
    }
    throw new Error(
      `此固件不提供这些模块名：${tried.join("；")}。` +
        `用 ikuai_api_call 手动指定 func_name 可继续（先 show 试探）。`,
    );
  }
}

function wrapParam(param) {
  return param && Object.keys(param).length ? { param } : {};
}

/**
 * 会话失效判定。在 iKuai V4 (4.0.311) 上实测的信号是 code=1008 + message "会话已过期"
 * （不是 Result=10014——那个值在这台固件上没出现过，保留只为兼容别的版本）。
 * 这里刻意不再匹配泛化的 "timeout"：那类词出现在业务报错里会把写请求也判成掉线。
 */
function isSessionExpired(data) {
  if (data?.Result === 10014) return true;
  if (data?.code === 1008) return true;
  if (data?.code === 1003) {
    const m = String(data?.message ?? "").toLowerCase();
    // "Access denied" = 权限/模块名不对（V4 对不存在的 func_name 也回这个），重登没用
    return !(m.includes("access denied") || m.includes("denied") || String(data?.message ?? "").includes("权限"));
  }
  const m = String(data?.message ?? "");
  return /session|expired|重新登录|会话已过期|未登录|请先登录/i.test(m);
}

export const client = new IKuaiClient();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const json = (v) => JSON.stringify(v, null, 2);

/** 爱快部分接口把 offset/limit 合成一个 "offset,limit" 字符串 */
const range = (offset, limit) => `${offset | 0},${limit | 0}`;

/**
 * 敏感字段脱敏。按 key 名匹配：
 *  - 常规凭据词：pass/pwd/secret/token/credential/api_key/access_key/私钥/以 key 结尾的键
 *  - 云厂商 AccessKeyId：值形如 LTAI… / AKIA… / AKID… 时也盖掉（DDNS 条目把它放在 username 里）
 * 注意：这不是万无一失的——不认识的字段名仍会原样返回，所以别把本插件当成脱敏网关。
 */
const SENSITIVE_KEY = /pass|pwd|secret|token|credential|apikey|api_key|access_?key|private_?key|(^|_)key$/i;
const CLOUD_ACCESS_KEY_ID = /^(LTAI[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{12,}|AKID[A-Za-z0-9]{12,})$/;
function redact(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) || (typeof v === "string" && CLOUD_ACCESS_KEY_ID.test(v))
      ? "***"
      : redact(v, depth + 1);
  }
  return out;
}

/** monitor_lanip 只回 ip_addr_int（整数编码 IPv4），补一个可读 ip_addr 方便模型直接用 */
function decodeIpRows(results) {
  if (!results || !Array.isArray(results.data)) return results;
  results.data = results.data.map((row) => {
    if (!row || typeof row.ip_addr_int !== "number" || row.ip_addr) return row;
    const n = row.ip_addr_int >>> 0;
    return { ...row, ip_addr: [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".") };
  });
  return results;
}

/**
 * 登录成功判定。注意：爱快失败响应里也带 Result:10000
 * （实测假密码 → {"code":1005,"message":"账号或密码错误","Result":10000}），
 * 所以只有 code 字段可信；没有 code 时才退回 Result 判定。
 */
function loginOk(data) {
  if (data && typeof data.code === "number") return data.code === 0;
  return !!data && (data.Result === 10000 || data.result === "OK");
}

export function guardWrite(action, confirm) {
  loadConfig();
  if (READ_ONLY_ACTIONS.has(String(action).toLowerCase())) return null;
  if (!CFG.allowWrites) {
    return Object.assign(
      new Error(`写操作被拒绝（action=${action}）：当前 IKUAI_ALLOW_WRITES=0（只读锁已开启）。`),
      { code: "E_WRITE_BLOCKED" }
    );
  }
  if (confirm !== true) {
    return Object.assign(
      new Error(`写操作需要显式审批确认：请传 approved=true（action=${action}）。`),
      { code: "E_APPROVAL_REQUIRED" }
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "ikuai_status",
    description: "爱快系统状态：CPU、内存、温度、在线终端数、连接数、运行时间、固件版本、WAN 线路与实时速率。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      const sys = await client.call("homepage", "show", { TYPE: "sysstat" });
      const wan = await client.call("homepage", "show", { TYPE: "wan_stat,wan_speed,ac_status" }).catch(() => null);
      return redact({ sysstat: sys?.sysstat ?? sys, wan: wan ?? null });
    },
  },
  {
    name: "ikuai_interfaces",
    description: "LAN/WAN 接口与物理端口信息：ether_info（端口、速率、上下线）、netinfo（内外网 IP/网关）、VLAN 失败项。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      const ether = await client.call("lan", "show", { TYPE: "ether_info,snapshoot,wan_vlan_fail" });
      const net = await client.call("lan", "show", { TYPE: "netinfo,snapshoot", limit: "0,500" });
      return redact({ ether, network: net });
    },
  },
  {
    name: "ikuai_online_devices",
    description: "在线终端列表：IP、MAC、终端名、上下行流量、连接数。支持分页与排序。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        order_by: { type: "string", description: "排序字段，如 total_up / total_down / today_total / online_time（iKuai 参数名是 ORDER_BY，这里负责转换）" },
        order: { type: "string", enum: ["asc", "desc"], description: "排序方向，默认 desc" },
      },
      additionalProperties: false,
    },
    async run(a) {
      const param = { TYPE: "total,data", limit: range(a.offset ?? 0, Math.min(a.limit ?? 100, 500)) };
      // iKuai 只认大写 ORDER_BY + ORDER；小写 order_by 会被静默忽略（实测）。
      if (a.order_by) {
        param.ORDER_BY = a.order_by;
        param.ORDER = String(a.order ?? "desc").toLowerCase() === "asc" ? "asc" : "desc";
      }
      return redact(decodeIpRows(await client.call("monitor_lanip", "show", param)));
    },
  },
  {
    name: "ikuai_dhcp_pools",
    description: "DHCP 服务器地址池配置（每个 LAN/VLAN 的池、租期、网关、DNS）。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return redact(await client.call("dhcp_server", "show", { TYPE: "total,data", limit: "0,500" }));
    },
  },
  {
    name: "ikuai_dhcp_bindings",
    description:
      "DHCP 绑定/租约列表（MAC/IP ↔ 终端）。V4 的 func_name 是 dhcp_static（V3 叫 dhcp_addr_bind）。" +
      "注意：返回的是静态绑定与动态租约的混合列表，用 static_status 区分（1=静态绑定，0=动态租约）。增删改用 ikuai_api_call。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
      additionalProperties: false,
    },
    async run(a) {
      const param = { TYPE: "total,data", limit: range(a.offset ?? 0, Math.min(a.limit ?? 200, 500)) };
      return redact(await client.callAny(["dhcp_static", "dhcp_addr_bind", "dhcp_bind"], "show", param));
    },
  },
  {
    name: "ikuai_dns_config",
    description: "DNS 配置：本机 DNS 服务开关、上游 DNS、DNS 代理规则（域名→指定 DNS）、DNS 缓存状态。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      const config = await client.call("dns", "show", { TYPE: "dns_config" });
      const proxy = await client.call("dns", "show", {
        TYPE: "dns_proxy_total,dns_proxy",
        FINDS: "domain,dns_addr,src_addr,comment",
        limit: "0,500",
      }).catch(() => null);
      return redact({ config, proxy });
    },
  },
  {
    name: "ikuai_static_routes",
    description:
      "静态路由：static_rt = 用户添加的静态路由规则，static_rt_table = 当前生效的路由表（含 Direct/Static，字段 dst_addr/netmask/next_hop/gateway/interface/priority/cost）。增删改用 ikuai_api_call（func_name=static_rt）。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
      additionalProperties: false,
    },
    async run(a) {
      const limit = range(a.offset ?? 0, Math.min(a.limit ?? 200, 500));
      const rules = await client.callAny(["static_rt", "static_routing", "static_route"], "show", { TYPE: "total,data", limit });
      const table = await client
        .callAny(["static_rt_table", "route_table"], "show", { TYPE: "total,data", limit })
        .catch(() => null);
      return redact({
        func_name: rules.func_name,
        static_rt: rules.results,
        static_rt_table: table?.results ?? null,
      });
    },
  },
  {
    name: "ikuai_vlan_config",
    description: "VLAN 配置列表（VLAN ID、名称、成员端口、tag/untag、关联接口）。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
      additionalProperties: false,
    },
    async run(a) {
      return redact(await client.call("vlan", "show", { TYPE: "total,data", limit: range(a.offset ?? 0, Math.min(a.limit ?? 200, 500)) }));
    },
  },
  {
    name: "ikuai_ddns_config",
    description: "DDNS 动态域名配置与解析状态（服务商、域名、绑定线路、最近解析 IP）。密码字段已脱敏。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return redact(await client.call("ddns", "show", { TYPE: "total,data", limit: "0,500" }));
    },
  },
  {
    name: "ikuai_port_mapping",
    description: "端口映射（端口转发）列表与 UPnP 状态：外部端口→内部 IP:端口、协议、绑定线路。V4 的 func_name 是 dnat（V3 叫 port_mapping）、UPnP 是 upnpd。增删改用 ikuai_api_call。",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        offset: { type: "integer", minimum: 0, default: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
      },
      additionalProperties: false,
    },
    async run(a) {
      const limit = range(a.offset ?? 0, Math.min(a.limit ?? 200, 500));
      const mapping = await client.callAny(["dnat", "port_mapping", "portmap", "nat_port"], "show", { TYPE: "total,data", limit });
      const netmap = await client.call("netmap", "show", { TYPE: "total,data", limit }).catch(() => null);
      const upnp = await client.call("upnpd_leases", "show", { TYPE: "total,data", limit: "0,200" }).catch(() => null);
      return redact({
        func_name: mapping.func_name,
        dnat: mapping.results,
        netmap: netmap ?? null,
        upnp_leases: upnp ?? null,
      });
    },
  },
  {
    name: "ikuai_api_call",
    description:
      "爱快通用 API 调用（读+写）。在 iKuai V4 固件上实测可用的 func_name（节选）：homepage lan monitor_lanip monitor_system dhcp_server dhcp_static dhcp_lease dhcp_acl_mac dns vlan ddns dnat netmap nat_rule upnpd upnpd_leases static_rt static_rt_table lb_pcc acl acl_mac conn_limit flow_control simple_qos mac_qos domain_blacklist url_black url_keywords url_redirect url_replace domain_group ipsec-vpn openvpn-client pptp_client pppuser webuser wakeup tcpdump cflow dev_control arp mac_comment syslog-*（syslog-sysevent/syslog-webadmin/…）。" +
      "实测被拒（code=1003 Access denied）的旧名/其它名：static_routing dhcp_addr_bind port_mapping upnp mac_bind nat snat fnat route gateway policy load_balance ipgroup macgroup wireguard ike_client ike_server user admin_user。" +
      "action 例：show / add / edit / delete / enable / disable。写操作需 IKUAI_ALLOW_WRITES=1（运行时环境变量）且参数 confirm=true。建议先 show 拿到原记录（含 id/uuid），改字段后 edit 回写。" +
      "排序类参数要大写：ORDER_BY + ORDER（小写 order_by 会被 iKuai 静默忽略）。",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        func_name: { type: "string", description: "爱快模块名" },
        action: { type: "string", default: "show", description: "show / add / edit / delete / enable / disable" },
        param: { type: "object", description: "该模块的参数对象；show 常用 {TYPE:'total,data', limit:'0,500'}", additionalProperties: true },
        confirm: { type: "boolean", default: false, description: "写操作必须显式 true" },
      },
      required: ["func_name"],
      additionalProperties: false,
    },
    async run(a) {
      const action = a.action || "show";
      const blocked = guardWrite(action, a.confirm);
      if (blocked) throw blocked;
      return redact(await client.call(a.func_name, action, a.param || {}));
    },
  },
];


export { IKuaiClient, normalizeUrl, redact, decodeIpRows, loginOk, TOOLS };
