# Tracking Harness 服务器平滑升级部署指南

本目录提供单机 Docker Compose 蓝绿零中断发布套件，确保发版更新 `control-plane`、`sandbox`、`admin`、`web` 时，正在工作中的云端 Agent 不会被强制中断关闭，在线用户也不会被误登出。

## 核心架构

1. **常驻平滑反代 (`th-edge`)**：
   - 对外承接 `17721`（中控 API / WS / SSE / PTY / noVNC）、`17722`（管理台 Admin）与 `17723`（工作台 Web）；
   - 在内部桥接网络 `th_sandbox_internal` 中注册别名 `control-plane`，沙箱容器内 `CONTROL_PLANE_INTERNAL_URL=http://control-plane:17721` 经由 `th-edge` 回调中控 `/llm`、`/web-tools` 与 `/mcp-oauth`；
   - 发版切流时通过 `nginx -s reload` 零丢包切换，旧 worker 保持高达 `600s` 宽限期，确保旧槽位上的流式 LLM 推理与在途任务完整结束。
2. **中控蓝绿双槽 (`control-plane-blue` / `control-plane-green`)**：
   - 新槽位启动并幂等完成静态 DDL 迁移（带 PostgreSQL 事务级 advisory lock 防止并发冲突），通过 `/health/ready` 就绪后切流；
   - 一次性 WS/SSE/PTY/VNC 票据持久化在 `cc_ws_tickets` 表，蓝绿双槽无状态共享；
   - 定时任务与后台升级巡检通过 `cc_control_plane_leases` 分布式租约保证单活；旧槽位进入排空后立即释放租约，新槽位接管，旧槽位等待全部在途 `/llm` 流与云端 Bot 收件箱任务自然完成后再向残余 WS 发送 `1012`（客户端静默快连并按 `afterSeq` 断点续传）优雅退出；
   - 中控退出绝不停止任何正在运行的云端沙箱容器。
3. **云端沙箱全自动零打断滚动升级 (`sandbox`)**：
   - 系统包与 Chromium 预装在 `tracking-harness/sandbox-base:bookworm`，日常发版复用，只重编应用层；改系统包或 Playwright 版本时执行 `./deploy.sh build-sandbox-base`；
   - 发布新版 `tracking-harness/sandbox:latest` 后，自动触发中控 `/internal/ops/sandbox-rollout`；
   - 新建与已停止再唤醒的会话自动使用最新镜像；
   - 运行中且空闲的容器经 `/internal/drain` 原子锁确认后，保留 `/workspace` 与 `/data` 持久化卷换镜重建（重建期间并发 RPC 自动排队等待）；
   - **运行中且正在工作的 Agent / Bot / 交互终端 / 等待人工处理的容器绝不打断**，自动标记为「待升级」，待其任务结束并空闲满静默期（默认 60 秒）后由中控后台自动升级，也可在管理台「会话空间」实时查看进度。

## 首次部署与老环境迁移

```bash
cd deploy
cp .env.deploy.example .env
chmod 600 .env
# 编辑 .env，填入真实密钥与 CONTROL_CENTER_URL（含空格的值需加双引号）
```

> **从原有原地重建环境首次切换至蓝绿编排**：
> 1. 保持原 `th-postgres` 与所有 `th-sandbox-*` 容器及持久化卷不动；
> 2. 一次性停止旧的单槽容器 `th-control-plane`、`th-admin`、`th-web` 以释放 `17721/17722/17723` 给 `th-edge`；
> 3. 执行 `./deploy.sh init && ./deploy.sh --skip-pull` 完成初始化。之后所有发版均为全自动零中断切换。

## 日常平滑发版与运维

```bash
# 导入离线源码 bundle（适用于服务器访问 GitHub 不稳定场景）
./deploy.sh import-bundle /data/tracking-harness/tracking-harness.bundle

# 发布全部服务（零中断蓝绿切换 + 沙箱零打断滚动升级）
./deploy.sh --skip-pull

# 按需发布单个或多个服务
./deploy.sh --skip-pull control-plane
./deploy.sh --skip-pull sandbox
./deploy.sh --skip-pull admin web

# 查看蓝绿活跃槽位、在途 LLM/Bot 任务与沙箱升级进度
./deploy.sh status

# 手动再次触发空闲沙箱零打断滚动升级
./deploy.sh rollout-sandboxes

# 秒级无中断回滚到上一槽位
./deploy.sh rollback control-plane
./deploy.sh rollback web
./deploy.sh rollback admin
```

## Desktop 安装包与自动更新

桌面 Windows 安装包由本机递增版本号、minisign 签名构建并上传。在安装了 pnpm、Rust/Tauri 构建依赖，且 SSH 账号可写测试机下载目录的本机，从仓库根目录手动执行：

```powershell
# 默认自动递增 patch 版本号（如 0.1.0 -> 0.1.1）并签名发布
bash deploy/publish-desktop.sh user@172.31.128.29

# 指定递增级别或显式版本号，并附带客户端更新说明
bash deploy/publish-desktop.sh user@172.31.128.29 --bump minor --notes "新增客户端自动更新支持"
bash deploy/publish-desktop.sh user@172.31.128.29 --version 0.2.0 --notes-file ./RELEASE_NOTES.md
```

脚本会同步递增 `apps/desktop/package.json`、`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/src-tauri/Cargo.toml`（不自动提交 Git），读取 `~/.tauri/tracking-harness.key`（或 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PATH` 环境变量）签名构建 NSIS `.exe` 与 `.exe.sig`，最后上传到测试机 `/data/tracking-harness/desktop-releases` 并原子切换 `latest`。

首次请在测试机 `deploy/.env` 中设置 `DESKTOP_RELEASE_DIR=/data/tracking-harness/desktop-releases`，并部署含只读挂载的 `control-plane` 与 `admin`：
- **中控更新端点**：`control-plane` 通过 `/api/desktop/updates/latest.json` 与 `/api/desktop/updates/files/:releaseId/:fileName` 向桌面端提供 Tauri updater 自动更新；
- **网页首次下载**：`admin` 继续通过 `/downloads/desktop/latest/tracking-harness-windows.exe` 提供首次安装包下载；
- 后续发布新版客户端无需重启任何容器。

## 数据库迁移兼容性红线（Expand-Contract）

由于蓝绿切流期间新旧两个 `control-plane` 槽位会短暂共享同一个 PostgreSQL 实例，新增数据库迁移脚本必须遵守 **Expand-Contract（先扩后缩）** 原则：
1. 只能使用静态 DDL（禁止 `PREPARE EXECUTE`）；
2. 新增表、新增可空列或带默认值的列可在单次发布完成；
3. 删除列、重命名列或收紧约束必须拆分为两个版本：第一版兼容读写旧结构，待全量切换完成后在下一版再清理旧列。
