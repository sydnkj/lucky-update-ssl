"use strict";

const { createPrivateKey, X509Certificate } = require("crypto");
const { chmod, mkdir, rename, rm, writeFile } = require("fs/promises");
const https = require("https");
const path = require("path");
const { URL, domainToASCII } = require("url");

const axios = require("axios");
require("dotenv").config({ quiet: true });

const TIMEOUT = 20_000;
const CLOCK_SKEW = 5 * 60 * 1000; // 容忍的时钟偏差

/* ------------------------------ 配置 ------------------------------ */

function loadConfig() {
  const read = (name) => {
    const value = String(process.env[name] ?? "").trim();
    if (!value) throw new Error(`未配置 ${name}`);
    return value;
  };

  return {
    apiHost: read("LUCKY_API_HOST").replace(/\/+$/, ""),
    token: read("LUCKY_OPEN_TOKEN"),
    domain: read("DOWNLOAD_DOMAIN"),
    saveDir: read("SSL_SAVE_PATH"),
    // 默认跳过 Lucky 面板的 TLS 校验（面板多为自签证书），LUCKY_INSECURE=false 时校验
    insecure: !/^(0|false|no|off)$/i.test(String(process.env.LUCKY_INSECURE ?? "true").trim()),
  };
}

/* --------------------------- 域名规范化 --------------------------- */

/** 统一为小写 ASCII，保留 *. 前缀；无法解析时返回空串 */
function toPattern(input) {
  const raw = String(input ?? "")
    .trim()
    .replace(/^DNS:/i, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (!raw) return "";

  const wildcard = raw.startsWith("*.");
  const base = domainToASCII(wildcard ? raw.slice(2) : raw).replace(/\.$/, "");
  return base ? (wildcard ? "*." : "") + base : "";
}

/** DOWNLOAD_DOMAIN → { pattern, host }；host 为空表示通配符目标，按 SAN 精确比对 */
function parseTarget(input) {
  const raw = String(input ?? "").trim();
  const host = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? new URL(raw).hostname // https://a.com:443/x → a.com
    : raw.split(/[/?#]/)[0].replace(/^.*@/, "").replace(/:\d+$/, ""); // 去路径、userinfo、端口

  const pattern = toPattern(host);
  if (!pattern) throw new Error(`无法解析 DOWNLOAD_DOMAIN：${input}`);

  return { pattern, host: pattern.startsWith("*.") ? "" : pattern };
}

/** RFC 6125：*.example.com 覆盖 a.example.com，不覆盖 example.com 与 a.b.example.com */
function coversHost(pattern, host) {
  const p = toPattern(pattern);
  if (p === host) return true;
  if (!p.startsWith("*.") || !host.includes(".")) return false;
  return host.slice(host.indexOf(".") + 1) === p.slice(2);
}

/* --------------------------- 证书列表 --------------------------- */

/** 接口中所有能代表覆盖范围的字段取并集（SANs > Domains > SAN，不用 Remark） */
function certPatterns(item) {
  const info = item?.CertsInfo ?? {};
  const raw = [
    ...(Array.isArray(info.SANs) ? info.SANs : []),
    ...(Array.isArray(info.Domains) ? info.Domains : []),
    ...(typeof info.SAN === "string" ? info.SAN.split(/[,\s;]+/) : []),
  ];
  return [...new Set(raw.map(toPattern).filter(Boolean))];
}

/** "2026-10-29 04:54:27" 按 UTC 理解；仅用于排序，有效期最终以证书为准 */
function luckyTime(value) {
  const s = String(value ?? "").trim();
  if (!s) return 0;
  return Date.parse(s.includes("T") ? s : `${s.replace(" ", "T")}Z`) || 0;
}

/** 启用 → 到期晚 → ACME 签发，依次优先 */
function compareCandidates(a, b) {
  const rank = (item) => [
    item?.Enable === true ? 1 : 0,
    luckyTime(item?.CertsInfo?.NotAfterTime),
    String(item?.AddFrom ?? "").toUpperCase() === "ACME" ? 1 : 0,
  ];
  const [ea, endA, acmeA] = rank(a);
  const [eb, endB, acmeB] = rank(b);
  return eb - ea || endB - endA || acmeB - acmeA;
}

/* --------------------------- 下载与校验 --------------------------- */

function fromBase64Pem(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const pem = Buffer.from(value, "base64").toString("utf8").trim();
  return pem.includes("-----BEGIN") ? `${pem}\n` : "";
}

async function download(client, key) {
  const { data } = await client.get(`/ssl/${encodeURIComponent(key)}`);
  const info = data?.info ?? {};
  const material = { keyPem: fromBase64Pem(info.KeyBase64), certPem: fromBase64Pem(info.CertBase64) };
  if (!material.keyPem) throw new Error("接口未返回 KeyBase64");
  if (!material.certPem) throw new Error("接口未返回 CertBase64");
  return material;
}

function sanList(cert) {
  return String(cert.subjectAltName ?? "")
    .split(/,\s*/)
    .filter((entry) => /^DNS:/i.test(entry))
    .map(toPattern)
    .filter(Boolean);
}

/** 只认证书本身：覆盖目标域名 + 私钥配对 + 在有效期内 */
function verify({ keyPem, certPem }, target) {
  const leaf = new X509Certificate(certPem); // PEM 中的第一张即叶子证书
  const sans = sanList(leaf);

  const covered = target.host ? Boolean(leaf.checkHost(target.host)) : sans.includes(target.pattern);
  if (!covered) {
    const reason = target.host ? `不覆盖 ${target.host}` : `不含 ${target.pattern}`;
    throw new Error(`证书${reason}（SAN: ${sans.join(", ") || "无"}）`);
  }

  if (!leaf.checkPrivateKey(createPrivateKey(keyPem))) throw new Error("私钥与证书不匹配");

  const now = Date.now();
  if (now > Date.parse(leaf.validTo) + CLOCK_SKEW) throw new Error(`证书已过期（${leaf.validTo}）`);
  if (now < Date.parse(leaf.validFrom) - CLOCK_SKEW) throw new Error(`证书尚未生效（${leaf.validFrom}）`);

  return { leaf, sans, chainLength: certPem.split("-----BEGIN CERTIFICATE-----").length - 1 };
}

/* ------------------------------ 落盘 ------------------------------ */

const fileNameOf = (pattern) =>
  String(pattern).replace(/\*/g, "_").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || "certificate";

/** 临时文件 + rename，避免业务进程读到半截文件 */
async function writeAtomic(dir, name, data, mode) {
  const file = path.join(dir, name);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, data, { mode });
    await chmod(tmp, mode);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  return file;
}

async function save(dir, base, { keyPem, certPem }) {
  const absDir = path.resolve(dir);
  await mkdir(absDir, { recursive: true });
  const pem = await writeAtomic(absDir, `${base}.pem`, certPem, 0o644); // 先证书，再私钥
  const key = await writeAtomic(absDir, `${base}.key`, keyPem, 0o600);
  return { key, pem };
}

/* ------------------------------ 主流程 ------------------------------ */

const message = (err) => err?.message || String(err);

async function main() {
  const cfg = loadConfig();
  const target = parseTarget(cfg.domain);

  if (cfg.insecure) console.warn("⚠️  已跳过 Lucky 面板的 TLS 校验（LUCKY_INSECURE=true）");

  const client = axios.create({
    baseURL: cfg.apiHost,
    timeout: TIMEOUT,
    headers: { openToken: cfg.token },
    httpsAgent: new https.Agent(
      cfg.insecure ? { rejectUnauthorized: false, checkServerIdentity: () => undefined } : {}
    ),
  });

  const { data } = await client.get("/ssl");
  const list = Array.isArray(data?.list) ? data.list : [];

  const candidates = list
    .filter((item) => {
      const patterns = certPatterns(item);
      return target.host
        ? patterns.some((p) => coversHost(p, target.host))
        : patterns.includes(target.pattern);
    })
    .sort(compareCandidates);

  if (candidates.length === 0) {
    throw new Error(`Lucky 列表中 ${list.length} 张证书，没有能覆盖 ${cfg.domain} 的`);
  }

  const base = fileNameOf(target.pattern);
  for (const item of candidates) {
    const label = `[${item.Key}] ${item.Remark ?? "-"}`;
    try {
      const material = await download(client, item.Key);
      const { leaf, sans, chainLength } = verify(material, target);
      const files = await save(cfg.saveDir, base, material);
      const expiry = new Date(leaf.validTo).toISOString().slice(0, 10);

      console.log(`✅ ${target.pattern} ← ${label}（到期 ${expiry}）`);
      console.log(`   SAN : ${sans.join(", ")}`);
      console.log(`   key : ${files.key}`);
      console.log(`   pem : ${files.pem}${chainLength > 1 ? `（链 ${chainLength} 张）` : ""}`);
      return;
    } catch (err) {
      console.warn(`↷ 跳过 ${label}：${message(err)}`);
    }
  }

  throw new Error(`${cfg.domain} 的 ${candidates.length} 张候选证书都不可用`);
}

main().catch((err) => {
  console.error(`❌ ${message(err)}`);
  process.exitCode = 1;
});
