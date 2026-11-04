# Lucky SSL 证书自动下载

从 [Lucky](https://lucky666.cn) 面板按域名挑出**真正可用**的那张证书，落盘成 `Nginx / Apache / Caddy` 直接能读的 `.key` + `.pem`。

适合：证书由 Lucky 统一签发续期，业务服务自己读证书文件的场景。

```
GET /ssl → 初筛(SANs ∪ Domains ∪ SAN) → 排序(启用 → 到期 → ACME) → 逐张下载校验 → 落盘
```

校验只认证书原文，不信接口标签：**域名覆盖**（RFC 6125，`*.example.com` 不覆盖 `example.com`）· **私钥配对** · **有效期**（容差 5 分钟）。任一项不通过就自动换下一张。

## 快速开始

```bash
git clone https://github.com/sydnkj/download-lucky-ssl && cd download-lucky-ssl
npm install
cp .env.default .env    # 填 4 个必填项
npm start               # 或 node src/app.js
```

```dotenv
LUCKY_API_HOST=https://127.0.0.1:16601   # 面板地址，可带 /lucky/api 之类前缀
LUCKY_OPEN_TOKEN=your-open-token          # Lucky「开放接口」的 token
DOWNLOAD_DOMAIN=*.example.com             # 也支持 example.com、https://example.com:443/x
SSL_SAVE_PATH=/etc/nginx/ssl              # 不存在会自动创建
LUCKY_INSECURE=true                       # 可选，默认 true；面板用正规证书时设 false
```

需要 Node.js ≥ 16，且 Lucky 已开启「开放接口」。

## 输出

`DOWNLOAD_DOMAIN=*.example.com` 会写到 `/etc/nginx/ssl/`：

| 文件 | 权限 | 内容 |
| --- | --- | --- |
| `_.example.com.key` | `0600` | 私钥 |
| `_.example.com.pem` | `0644` | 证书链，保持接口返回顺序 |

`*` 和非法字符一律替换为 `_`；写入走临时文件 + `rename`，业务进程不会读到半截文件。

```
✅ *.example.com ← [InPskYLypaffLDEm] *.example.com（到期 2027-01-27）
   SAN : *.example.com
   key : /etc/nginx/ssl/_.example.com.key
   pem : /etc/nginx/ssl/_.example.com.pem（链 2 张）
```

不可用的候选打印一行 `↷ 跳过 …` 后继续尝试；全部失败则输出一行 `❌`。退出码：`0` 成功，`1` 失败（无匹配 / 校验全挂 / 配置或网络错误）。

## 定时更新

Lucky 续期后重跑一次即可：

```cron
20 3 * * * cd /opt/download-lucky-ssl && /usr/bin/node src/app.js >> /var/log/lucky-ssl.log 2>&1 && /usr/sbin/nginx -s reload
```

## 常见问题

**`证书不覆盖 xxx`** — `DOWNLOAD_DOMAIN` 和证书范围不符。注意 `*.example.com` 不覆盖裸域 `example.com`，也不覆盖 `a.b.example.com`；看日志里的 `SAN` 列表最快。

**`私钥与证书不匹配`** — Lucky 里这对文件不是一对（手工上传贴错最常见），重新上传或重新签发。

**接口 401** — `LUCKY_OPEN_TOKEN` 不对，或没开「开放接口」。

## 注意

- `.env` 里有 token，别提交；`.gitignore` 至少包含 `.env`、`node_modules/`、`*.key`、`*.pem`。
- `.key` 以 `0600` 写入，但请顺手把 `SSL_SAVE_PATH` 本身设为 `0700`、属主为运行用户。
- `LUCKY_INSECURE=true` 会跳过面板的 TLS 校验，仅自签面板需要。
