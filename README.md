# 井字棋 APP（MVP 骨架）

这是一个最小可运行的全栈版本：

- 主后端：Node.js（与前端同语言，便于工程化）
- 存储：PostgreSQL（房间与战绩）
- 登录：微信 OAuth（并保留开发期 mock 登录）
- 对局管理：房间创建/加入/快速匹配/观战/离开/再来一局
- 实时通道：WebSocket 推送（前端保留轮询兜底）
- 战绩：对局结果持久化到 PostgreSQL 并可在前端查看
- 竞技：Elo 评分与排行榜
- 安全：会话过期刷新、基础限流
- 安装：PWA 可安装（manifest + service worker）

## 当前包含

- 前端：图形化井字棋界面（`apps/client`）
- 后端（主）：Node HTTP + WebSocket 服务 + 规则校验 + 房间对战（`apps/server-node`）
- 联网：两位玩家可在不同浏览器/设备通过房间号联机
- 登录：
  - 真实微信登录：`/api/auth/wechat/start` -> `/api/auth/wechat/callback`
  - 当前登录态查询：`/api/auth/me`
  - 刷新登录态：`/api/auth/refresh`
  - 开发 mock（可关闭）：`/api/auth/wechat/mock`
- 房间与战绩：
  - 房间列表：`GET /api/rooms`
  - 快速匹配：`POST /api/matchmaking/quick`
  - 房间观战：`POST /api/rooms/{roomId}/watch`
  - 离开房间：`POST /api/rooms/{roomId}/leave`
  - 再来一局：`POST /api/rooms/{roomId}/rematch`
  - 我的战绩：`GET /api/records/me`
  - 排行榜：`GET /api/leaderboard`
  - 我的积分：`GET /api/profile/me`
  - 指标：`GET /api/metrics`

## 微信登录配置（真实）

Node 主后端启动时会自动加载项目根目录下的 `.env` 和 `.env.local`。优先级为：`shell 环境变量` > `.env.local` > `.env`。

先在微信开放平台创建应用，并配置授权回调域名/地址，然后在项目根目录创建 `.env`：

```bash
cp .env.example .env
```

然后编辑 `.env`：

```env
SERVER_HOST=0.0.0.0
SERVER_PORT=8000
DATABASE_URL=
PGHOST=127.0.0.1
PGPORT=5432
PGDATABASE=tictactoe
PGUSER=postgres
PGPASSWORD=postgres
PGSSL=0
WECHAT_APP_ID=你的AppID
WECHAT_APP_SECRET=你的AppSecret
WECHAT_REDIRECT_URI=https://你的域名/api/auth/wechat/callback
APP_LOGIN_SUCCESS_URL=https://你的域名/index.html
ALLOW_MOCK_LOGIN=0
SESSION_TTL_MS=86400000
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=180
MOVE_TURN_TIMEOUT_MS=45000
TURN_TIMEOUT_CHECK_INTERVAL_MS=2000
WS_HEARTBEAT_INTERVAL_MS=15000
WS_CLIENT_IDLE_TIMEOUT_MS=45000
```

配置说明：

- 优先使用 `DATABASE_URL`，未设置时使用 `PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD`。
- `WECHAT_REDIRECT_URI` 必须与微信开放平台配置一致。
- `APP_LOGIN_SUCCESS_URL` 是微信回调成功后跳回前端页面的地址。
- `MOVE_TURN_TIMEOUT_MS` 控制超时判负阈值（毫秒）。
- `RATE_LIMIT_*` 控制接口限流窗口和阈值。
- 本地 `127.0.0.1` 通常不能直接作为真实微信 OAuth 回调地址，实际调试建议用可公网访问的 HTTPS 域名。

## 启动方式

1. 安装项目内 Node（只需首次执行）：
   ```bash
   python scripts/setup_node.py
   ```
2. 安装依赖（首次）：
   ```bash
   scripts\use-node.cmd npm install
   ```
3. 确保 PostgreSQL 可连接（例如先用 Docker 启动）：
   ```bash
   docker run --name tictactoe-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=tictactoe -p 5432:5432 -d postgres:16
   ```
4. 启动 Node 主后端：
   ```bash
   scripts\use-node.cmd npm run dev
   ```
5. 打开浏览器访问：
   ```text
   http://127.0.0.1:8000
   ```
6. 如需安装为桌面/移动 Web App：在浏览器中点击页面顶部“安装应用”按钮（支持 PWA 的浏览器）。

## 快速自测

```bash
scripts\use-node.cmd npm run test:framework
```

该测试会覆盖：建房/入房、完整对局、战绩记录、再来一局、离开房间。
如果本地 PostgreSQL 未启动，测试会显示 `SKIP`。

## 最小流程

1. 玩家 A 点击“微信登录”，完成授权后回到首页
2. 玩家 A 创建房间并把房间号给玩家 B
3. 玩家 B 微信登录后输入房间号加入
4. 双方在棋盘中轮流落子，服务端判定胜负与平局
5. 对局结束后可点击“再来一局”，并在“我的战绩”查看历史结果
6. 在“排行榜”查看积分变化（Elo）

## 目录结构

```text
apps/
  client/
    index.html
    styles.css
    app.js
    app-v2.js
    manifest.webmanifest
    sw.js
    icon.svg
  server-node/
    server.js
    migrations/
      001_core.sql
  server/
    server.py
tools/
  node/
    current/
scripts/
  setup_node.py
  use-node.cmd
README.md
```

## 开发环境快速体验（不走微信审核）

如果你暂时没有微信开放平台配置，可先打开 mock：

```env
ALLOW_MOCK_LOGIN=1
```

页面上点击 “Mock 登录（仅开发）” 即可。

## 生产部署（Nginx + HTTPS）

已提供生产部署文件：

- `infra/docker-compose.prod.yml`
- `infra/Dockerfile.server`
- `infra/nginx/nginx.conf`
- `infra/nginx/conf.d/tictactoe.conf`

详细步骤见：

- `infra/DEPLOY.md`

## 进一步建议

1. 增加 Redis 做多实例 WebSocket 广播
2. 增加分赛季、封禁、举报等运营能力
3. 引入灰度发布与自动回滚
