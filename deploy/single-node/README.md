# 单机低内存部署指南 / Single-Node Low-Memory Deployment

> 本配置基于 **Raft Community Edition**（[botiverse/raft-source](https://github.com/botiverse/raft-source)）定制，遵循仓库根目录的 [LICENSE](../../LICENSE)（FSL-1.1-ALv2，单实例最多 5 名人类用户，不可用于商业托管替代）。

这套 Docker Compose 配置专为 **2 vCPU / 4 GB 内存**（实测 3.4 GiB 可用内存 + Swap 稳定运行，稳态总内存约 ~2.0 GiB）的小型单机 VPS 设计，重点解决了官方架构在小机器上自建的 4 个痛点：

1. **0 MB 额外内存解决「未读数 / Activity / 关注的线程 / Agent 收件箱」**：通过 `RAFT_INBOX_POSTGRES_FALLBACK=true` 开关，复用源码内置的 PostgreSQL 参考查询（`risingWaveReadReference.ts` 与 `agentInboxChainReference.ts`），同时覆盖**人类网页端**和 **Agent CLI（`raft inbox check` / `raft inbox dismiss` / 断线恢复）**，**无需部署 RisingWave**，实测小团队规模下延迟仅 13–52ms。
2. **RustFS 附件直传自动配 CORS**：`bucket` 初始化容器在建桶后自动执行 `ensure-rustfs-cors.mjs`，解决浏览器跨源预签名 PUT 被拦截的问题。
3. **内置 Web Push 浏览器通知支持**：在 `.env` 配置 VAPID 密钥即可开启桌面/移动浏览器弹窗推送。
4. **纯 HTTP 裸 IP 兜底兼容**：`web-shim.js` 为非 HTTPS 环境补齐 `crypto.randomUUID` 与 `navigator.clipboard`（HTTPS 环境下自动空转），防止裸 IP 打开白屏。
5. **前端上游新版本提醒**：后端 `GET /api/system/upstream-update` 每 6 小时检查一次 `RAFT_UPSTREAM_UPDATE_REPO`（默认 `botiverse/raft-source`，可设为 `off` 关闭）；发现更新版本时在网页顶栏向管理员/Owner 弹出提示，并支持一键复制给 Agent 的升级指令。

---

## 组件架构

| 容器 | 镜像 / 构建 | 内存上限 | 说明 |
| --- | --- | --- | --- |
| `web` | `Dockerfile.web` → `nginx:1.31.9-alpine` | 128 MB | 静态前端 + 同源反代 `/api` `/internal` `/socket.io` `/daemon` `/share` `/oidc` `/health` |
| `server` | `packages/server/Dockerfile` (`node:24-slim`) | 1536 MB | 后端 API + Socket.IO + Agent daemon 接入（开启 `RAFT_INBOX_POSTGRES_FALLBACK=true`） |
| `postgres` | `postgres:16-alpine` | 768 MB | 主数据库（`pgdata` volume） |
| `redis` | `redis:7-alpine` | 256 MB | Pub/Sub 与缓存（AOF 持久化，`redisdata` volume） |
| `rustfs` | `mirror.gcr.io/rustfs/rustfs:latest` | 512 MB | S3 兼容附件与 CDN 存储（`rustfsdata` volume） |
| `migrate` / `bucket` | 复用 `raft-server:local` | 一次性 | 每次 `up` 自动幂等执行数据库迁移、建桶与 CORS 配置 |
| `cloudflared`（可选） | `cloudflare/cloudflared:latest` | 128 MB | 启用 `--profile tunnel` 时提供零端口暴露的边缘 HTTPS 隧道 |

---

## 快速开始

### 1. 克隆仓库并准备环境变量

```bash
git clone https://github.com/tu95/raft-source.git
cd raft-source/deploy/single-node
cp .env.example .env
```

按注释生成并填写 `.env` 中的必填项：

```bash
# 生成 32 字节随机 hex（用于 POSTGRES_PASSWORD / JWT_SECRET / AGENT_API_KEY_HMAC_SECRET / RUSTFS_*）
openssl rand -hex 32

# 生成 32 字节 base64（用于 SLOCK_PROVIDER_CREDENTIAL_KEY / SLOCK_MCP_CREDENTIAL_KEY）
openssl rand -base64 32

# 填入当前仓库完整 40 位 commit SHA（前端 desktop-manifest 校验要求）
git rev-parse HEAD

# 可选：生成浏览器推送 VAPID 密钥对（用于 VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY）
npx web-push generate-vapid-keys
```

> **重要**：
> - `S3_ENDPOINT` 必须填写**浏览器实际访问到的 S3 地址**（例如 `https://s3.example.com` 或 `http://<YOUR_SERVER_IP>:9000`），因为 SigV4 预签名 URL 会校验 Host。
> - `JWT_SECRET`、`AGENT_API_KEY_HMAC_SECRET`、`SLOCK_*_CREDENTIAL_KEY` 一旦上线请妥善备份，不要随意轮换。
> - 4 GB 内存机器建议同时挂载 **2–4 GB Swap**，避免首次构建前端或突发负载时触发 OOM。

### 2. 启动服务

**普通启动（80 + 9000 端口，或前方接你自己的 Nginx/Caddy）：**

```bash
docker compose up -d --build
```

**配合 Cloudflare Tunnel（推荐，免开放入站端口、自动边缘 TLS）：**

1. 复制 `cloudflared/config.yml.example` 为 `cloudflared/config.yml`，填好你的域名与 Tunnel UUID；
2. 把 Cloudflare 隧道凭证文件放到 `cloudflared/<YOUR_TUNNEL_ID>.json`（权限设为 `644`，容器内非 root 需读取）；
3. 在 `.env` 中填入 `CLOUDFLARED_TUNNEL_ID`、`PUBLIC_URL=https://raft.example.com`、`S3_ENDPOINT=https://s3.example.com`；
4. 启动：

```bash
docker compose --profile tunnel up -d --build
```

### 3. （可选）初始化演示/管理员账号

```bash
docker compose --profile seed run --rm seed
```

查看后端健康状态：

```bash
curl -fsS http://127.0.0.1:3001/health
docker compose logs -f server
```

看到以下日志说明低内存 Postgres 未读/Activity 模式已生效：

```text
[Slock] Postgres fallback enabled for human Activity/unread and agent inbox reads (RAFT_INBOX_POSTGRES_FALLBACK=true)
```

---

## 已知说明与限制

- **人类网页端与 Agent 收件箱全功能可用**：侧边栏未读红点、未读计数、Activity 收件箱、我关注的线程、Agent `raft inbox check` / `raft inbox dismiss` / 断线未读恢复、实时聊天、任务、附件上传、浏览器 Web Push 均正常运行，无需部署 RisingWave。
- **私有部署安全**：`nginx-deploy.conf` 默认拦截 `/api/auth/register` 与 `/api/auth/accept-invite` 返回 403，防止公网陌生人注册；如需通过邀请链接添加团队成员（最多 5 人），删掉这两个 `location` 块并重启 `web` 即可。

---

## 跟随上游更新（Upstream Upgrade）

本仓库仅对上游极少量核心入口做了最小化开关补丁（`server.ts`、`channelService.ts`、`app.ts`、`TopBarGlobalActions.tsx`），新增模块与部署文件均独立存放，因此升级几乎不会产生合并冲突：

```bash
# 1. 拉取上游最新版本（或先在 GitHub 网页点 Sync fork 再 git pull）
git remote add upstream https://github.com/botiverse/raft-source.git 2>/dev/null || true
git fetch upstream
git rebase upstream/main

# 2. 更新 .env 中的 RAFT_COMMIT_SHA 为新的 40 位 SHA
git rev-parse HEAD

# 3. 重建并滚动更新（migrate 容器会自动幂等执行数据库迁移）
cd deploy/single-node
docker compose up -d --build
# 如果启用了 Cloudflare Tunnel，加上 --profile tunnel：
# docker compose --profile tunnel up -d --build
```

> 网页端顶栏已内置针对 Owner/Admin 的上游新版本提醒（每 6 小时检查一次 `botiverse/raft-source`），同时也可以在 [botiverse/raft-source](https://github.com/botiverse/raft-source) 页面点击 **Watch → Custom → Releases** 订阅邮件通知。
