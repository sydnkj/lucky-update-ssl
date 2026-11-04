# Lucky SSL 证书自动下载

从 [Lucky](https://lucky666.cn) 反向代理面板的证书列表中，按域名自动挑选**最合适、且真正有效**的一张证书，下载并落盘为 `Nginx / Apache / Caddy` 等可直接使用的 `.key` + `.pem` 文件。

适用于：证书由 Lucky 统一申请和续期，但业务服务需要自己读证书文件的场景。

---

## 特性

- **以证书本身为准**：域名匹配、私钥配对、有效期校验全部基于下载下来的证书原文，不依赖接口返回的标签字段
- **正确的通配符语义**：遵循 RFC 6125，`*.example.com` 覆盖 `a.example.com`，不覆盖 `example.com`，也不覆盖 `a.b.example.com`
- **智能择优**：同一域名命中多张证书时，按「启用状态 → 到期时间 → ACME 签发」排序
- **自动回退**：某张证书校验失败（过期、私钥不匹配、域名不符）会自动尝试下一张
- **原子写入**：临时文件 + `rename`，避免业务进程读到半截文件；`.key` 权限 `0600`
- **零依赖膨胀**：仅需 `axios` + `dotenv`

## 工作原理

```
GET /ssl  ──►  初筛：SANs ∪ Domains ∪ SAN 中是否存在覆盖目标域名的条目
                        │
                        ▼
             按 Enable / NotAfterTime / AddFrom 排序
                        │
                        ▼
        ┌───────── 逐张下载 GET /ssl/{Key} ─────────┐
        │                                          │
        ▼                                          │
  X509Certificate.checkHost()  ── 域名是否覆盖 ─────┤
  checkPrivateKey()            ── 私钥是否配对 ─────┤
  validFrom / validTo          ── 是否在有效期 ─────┤
        │                                          │
        ▼                                          │
   全部通过 → 保存并退出          任一失败 ─────────┘（换下一张）
```

> 为什么不用 `Remark`？
> `Remark` 是备注字段，新建证书时 Lucky 会默认填成域名，因此看起来像域名，但用户可以随意修改，不可作为判断依据。可靠性排序：`CertsInfo.SANs`（★★★★★）> `CertsInfo.Domains`（★★★★☆）> `CertsInfo.SAN`（★★★☆☆）> `Remark`（★☆☆☆☆）。

## 环境要求

- Node.js **16 及以上**（依赖 `crypto.X509Certificate`，脚本启动时会自检）
- 可访问 Lucky 面板的 HTTP/HTTPS 地址
- Lucky 中已开启「开放接口」并生成 `openToken`

## 安装

```bash
git clone <your-repo> lucky-ssl-download
cd lucky-ssl-download
npm install axios dotenv
```

`package.json` 示例：

```json
{
  "name": "lucky-ssl-download",
  "version": "1.0.0",
  "private": true,
  "type": "commonjs",
  "main": "index.js",
  "scripts": {
    "start": "node index.js"
  },
  "dependencies": {
    "axios": "^1.7.0",
    "dotenv": "^17.0.0"
  }
}
```

## 配置

在项目根目录创建 `.env`：

```dotenv
# ===== 必填 =====
# Lucky 面板地址，不带结尾斜杠
LUCKY_API_HOST=https://127.0.0.1:16601
# Lucky「开放接口」的 token
LUCKY_OPEN_TOKEN=your-open-token
# 目标域名，支持三种写法：
#   example.com                         普通域名
#   https://example.com:443/path        会解析出 example.com
#   *.example.com                       通配符模式，对 SAN 做精确比对
DOWNLOAD_DOMAIN=*.example.com
# 证书保存目录，不存在会自动创建
SSL_SAVE_PATH=/etc/nginx/ssl

# ===== 可选 =====
# 是否跳过 Lucky 接口的 TLS 证书校验。默认 true（兼容自签证书）
# 若 Lucky 使用正规证书，建议设为 false
LUCKY_INSECURE=true
```

### 变量说明

| 变量 | 必填 | 默认值 | 说明 |
| --- | :---: | --- | --- |
| `LUCKY_API_HOST` | ✅ | — | Lucky 面板地址，末尾斜杠会被自动去掉 |
| `LUCKY_OPEN_TOKEN` | ✅ | — | 请求头 `openToken` 的值 |
| `DOWNLOAD_DOMAIN` | ✅ | — | 目标域名，支持 URL / 带端口 / `*.` 通配符 |
| `SSL_SAVE_PATH` | ✅ | — | 证书输出目录，递归创建 |
| `LUCKY_INSECURE` | ❌ | `true` | `false` / `0` / `no` / `off` 时启用 TLS 校验 |

## 使用

```bash
node index.js
# 或
npm start
```

### 配合 cron 定期更新

Lucky 续期后证书文件会变化，建议每天拉取一次：

```cron
# 每天 03:20 拉取，成功后重载 Nginx
20 3 * * * cd /opt/lucky-ssl-download && /usr/bin/node index.js >> /var/log/lucky-ssl.log 2>&1 && /usr/sbin/nginx -s reload
```

## 输出

假设 `DOWNLOAD_DOMAIN=*.example.com`、`SSL_SAVE_PATH=/etc/nginx/ssl`：

| 文件 | 权限 | 内容 |
| --- | --- | --- |
| `/etc/nginx/ssl/_.example.com.key` | `0600` | 私钥 |
| `/etc/nginx/ssl/_.example.com.pem` | `0644` | 证书链（保持接口返回顺序） |

文件名规则：`*` 替换为 `_`，其余非 `[a-zA-Z0-9._-]` 字符也替换为 `_`。

成功时控制台输出：

```
🔍 *.example.com 命中 1 张候选证书，开始逐张校验…
✅ 校验通过并已保存：[InPskYLypaffLDEm] Remark=*.example.com 到期=2027-01-27 04:54:26
   subject : CN=*.example.com
   SAN     : *.example.com
   有效期  : Oct 29 04:54:27 2026 GMT → Jan 27 04:54:26 2027 GMT
   SHA256  : F2:64:C8:74:...
   证书链  : 2 张
   key     : /etc/nginx/ssl/_.example.com.key
   pem     : /etc/nginx/ssl/_.example.com.pem
```

## 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 找到并通过全部校验，已成功写入 |
| `1` | 未找到匹配证书 / 所有候选均校验失败 / 配置缺失 / 网络错误 |

## 常见问题

**Q: 报「证书不覆盖 xxx」**
`DOWNLOAD_DOMAIN` 与证书的覆盖范围不符。注意 `*.example.com` 不覆盖 `example.com` 本身，也不覆盖 `a.b.example.com`。请查看输出中打印的 `SAN` 列表确认。

**Q: 报「私钥与证书不匹配」**
Lucky 中该证书的私钥与证书不是一对（常见于手工上传时贴错）。到 Lucky 面板重新上传或重新签发。

**Q: 报「证书已过期」但 Lucky 显示正常**
Lucky 列表里可能残留了旧证书。脚本会自动跳过并尝试下一张；若全部过期，说明续期任务失败，请检查 Lucky 的 ACME 日志。

**Q: 报「证书尚未生效」**
通常是服务器与 CA 的时钟偏差。脚本已容忍 5 分钟偏差，超出请校准 `ntp`。

**Q: 提示「证书链可能不完整」**
只是警告，不影响域名与私钥校验。若浏览器报链不完整，需要在 Lucky 侧确认 `CertBase64` 是否包含中间证书。

**Q: 接口报 401**
`LUCKY_OPEN_TOKEN` 错误或未开启开放接口。

**Q: 目标域名在 SAN 里但列表里没命中**
先确认 `CertsInfo.Domains` 是否为空数组。本脚本已把 `SANs`、`Domains`、`SAN` 三处取并集，正常情况下不会漏。

## 安全须知

- `.env` 含开放接口 token，**不要提交到 Git 仓库**，建议加入 `.gitignore`：

  ```gitignore
  .env
  node_modules/
  *.key
  *.pem
  ```

- `.key` 以 `0600` 写入，但请确认 `SSL_SAVE_PATH` 所在目录本身权限合理（如 `/etc/nginx/ssl` 设为 `0700`，属主为运行用户）。
- `LUCKY_INSECURE=true` 会跳过 Lucky 接口的 TLS 校验，仅在面板使用自签证书时开启，并建议限制来源 IP。
- 本文档与脚本不涉及 ACME 账号密钥；Lucky 的 `acmeDNSSecret`、`acmeDNSID` 等凭据请只保存在 Lucky 侧，勿外传。

## 目录结构

```
.
├── index.js        # 主脚本
├── package.json
├── .env            # 本地配置（不入库）
├── .env.example    # 配置模板
└── README.md
```
