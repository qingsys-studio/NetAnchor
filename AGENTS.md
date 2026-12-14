# NetAnchor 工程开发规范（强制）

> 本文件是项目级硬约束。任何改动若与本文冲突，以本文为准；确需突破时必须在 PR 中显式说明理由与风险。

## 1. 技术栈锁定

| 层 | 技术 | 约束 |
| --- | --- | --- |
| 桌面壳 / 后端 | Electron + Node.js + TypeScript | Electron ≥ 45，TS strict 模式 |
| 数据库 | SQLite via `better-sqlite3` | 仅此一种，禁止换 ORM 或换驱动 |
| 前端 | Vue 3（Composition API `<script setup>`） | 禁止 Options API 新增组件 |
| 构建 | Vite（经 `electron-vite`） | 三端（main / preload / renderer）分离构建 |
| 样式 | Tailwind CSS v4（`@tailwindcss/vite`） | 深色专业极客控制台风格 |
| 图标 | Lucide（`@lucide/vue`） | 禁止混入第二套图标库 |
| 代理数据面 | 本地 `sing-box` 二进制 sidecar | **严禁**引入 mimalloc/clash-node 等重型代理 SDK |

视觉基调：Dark HUD / DevOps 仪表盘。深底色（`#07090e`）、细边框（`#1c2432`）、青色主强调（`#22d3ee`）、等宽字体展示数值与路径。

## 2. 目录与路径隔离红线

**所有运行时文件只能落在项目根的 `./runtime/` 内。**

```
runtime/
├── bin/            sing-box 二进制（sing-box.exe / sing-box）
├── config/         active_config.json 及 .tmp 临时文件
├── db/             netanchor.db (+ -wal / -shm)
├── logs/           app.log、sing-box.log
└── userdata/       Electron userData / sessionData / crashDumps
```

- 路径统一由 `src/main/paths.ts:getRuntimePaths()` 解析，**禁止**在其它模块硬编码拼接。
- 禁止读写 `app.getPath('userData')` 的默认值（`C:\Users\...\AppData`）。启动时 `redirectUserData()` 已把它改指向 `runtime/userdata`，且必须在 `app.whenReady()` 之后、创建窗口之前执行。
- 子进程环境需显式覆盖 `TMPDIR`，避免 sidecar 把临时文件写到系统盘。
- 渲染进程无法直接拼接路径；`shell.reveal` 类接口必须经 `isInsideRuntime()` 越界校验。
- 新增任何落盘行为前，先确认目标路径来自 `getRuntimePaths()`。

## 3. 确定性与安全门禁

### 3.1 配置生成流程（不可跳过、不可重排）

```
参数校验 → 端口实际占用探测 → 构建对象 → 结构自检 → 序列化 → 严格 JSON 解析
        → 写 .tmp → sing-box check → rename 原子替换 active_config.json
```

任何一步失败，`active_config.json` **必须保持原样**，不得出现"半写"状态。

- 参数校验：`validateBeforeBuild()` —— 端口范围、端口冲突（监听端口 vs 控制端口 vs 远端端口）、必填字段非空、地址格式、`0.0.0.0` 必须配 `allowLan`。
- 端口占用探测：`probeAppPorts()` —— 用 bind 试探而非查表，能识别 Hyper-V/WSL 保留区间等 netstat 不可见占用。**注意**：sidecar 自身持有端口时（重启/重载场景）必须传 `portsHeldBySelf: true` 跳过，否则会把自身占用误判为冲突；纯预览传 `skipPortProbe: true`。
- 结构自检：`selfCheck()` —— outbound tag 唯一、`route.final` 不得悬空引用、远端出站必须有 `server`/`server_port`。
- 二进制校验：`sing-box check -c <tmp>`，超时 10s。二进制缺失时降级为"跳过并告警"，但必须在 UI 与日志中可见。
- 激活语义：**先生成配置并落盘，成功后才写入 `activeProfileId`**。反过来会在校验失败时留下"已激活但无配置"的悬空状态。

### 3.2 进程间通信

- 必须 `contextBridge` + `contextIsolation: true`。**严禁 `nodeIntegration: true`**。
- 通道名集中在 `src/shared/ipc.ts:IPC_CHANNELS`，禁止散落字符串。
- 所有 handler 返回 `IpcResult<T>`（判别联合），不向渲染进程抛异常。
- 渲染进程只能拿到 `window.netanchor` 白名单方法，`ipcRenderer` 本体不得暴露。
- 凭据（UUID / 密码）**永不回传渲染进程**，只下发 `secretSet: boolean`；编辑时留空 = 保持原值。
- 新增能力：`IPC_CHANNELS` → `NetAnchorApi` 接口 → preload 实现 → handler，四处同步改。

### 3.3 其他硬规则

- 主进程统一错误收敛在 `guard()`，禁止裸 `ipcMain.handle` 抛出。
- 渲染进程禁止导航到远端页面；外链一律 `shell.openExternal`（已在 `will-navigate` / `setWindowOpenHandler` 兜底）。
- CSP 不得放宽 `script-src 'self'`。
- TypeScript `strict` + `noUncheckedIndexedAccess` 保持开启。

### 3.4 窗口显示

窗口显示**不得只依赖 `ready-to-show`**。该事件在部分场景（隐藏窗口上开 DevTools、渲染失败）不会触发，窗口会永远隐藏，表现为 `npm run dev` 卡在 `starting electron app...`。

必须三路兜底：`ready-to-show` + `did-finish-load` + 3s 定时器，任意一条先到即显示。DevTools 不自动打开（需要时按 `F12`）。

### 3.5 进程隔离

验证类运行（`smoke` / `e2e` / `live` / `seed` / `shot`）必须使用 `runtime/.verify` 独立目录，禁止与正常运行实例共用数据库、配置与 Chromium profile——共用会让缓存互锁，直接把渲染进程搞崩（窗口纯白、按钮全无响应）。

排查线上异常前先取硬证据（如 `MainWindowHandle`），不要靠推测；测试进程用完必须清理。

## 4. 代码风格

- 注释用简体中文，只解释"为什么"，不复述代码在做什么。
- 单文件职责单一；主进程按 `paths / logger / store / configBuilder / configWriter / sidecar / profileService / settingsService / ipc / verify` 分层，禁止跨层直连。
- `index.ts` 只负责应用生命周期与窗口装配，**不得**堆积验证逻辑；自检流程放 `verify.ts`。
- 渲染进程状态集中在 `src/renderer/src/stores/app.ts`，组件不直接调 `window.netanchor`。
- 命名：领域模型用 `Profile`，渲染层视图用 `ProfileView`（已剥离凭据）。

## 5. 验收基线

提交前必须全部通过：

```bash
npm run typecheck     # 主进程 + 渲染进程双端类型检查
npm run build         # 三端构建
npm run smoke:app     # 无头自检（路径隔离 / 门禁 / 配置构建 / JSON 解析）
npm run e2e           # 端到端（入库 → 激活 → 原子落盘，断言磁盘产物）
npm run e2e:live      # 真实进程（拉起 sing-box、端口监听、TCP 握手）
```

环境异常时的复位手段：

```bash
npm run clean:procs             # 结束残留的 electron / sing-box 进程
npm run clean:runtime           # 清数据库/配置/日志/缓存（保留 sing-box 二进制）
npm run clean:runtime -- --all  # 连验证目录 .verify 一并清理
```

`smoke` 覆盖的关键断言：

1. `runtime` 位于项目根内，未含 `AppData` 路径段
2. `userData` 已重定向至 `runtime`
3. 未选激活档案时配置生成被拒绝
4. 直连档案可正常构建，`route.final` 引用有效
5. 非法端口、端口冲突、端口被占用均被拒绝

`e2e` 额外断言：非法档案不入库、凭据不泄漏到渲染层、磁盘配置含对应出站且无 `.tmp` 残留。

`e2e:live` 额外断言：真实 `sing-box` 进程进入 running、pid 存在、代理端口 TCP 可连通、可正常停止。

验证流程会自动挑选空闲端口，**不得**依赖本机固定端口（常见 9090 常被其它客户端占用）。

## 6. sing-box 二进制约定

- 放置位置：`runtime/bin/sing-box.exe`（Windows）/ `runtime/bin/sing-box`（*nix）。
- 应用不做自动下载；缺失时 UI 显式提示 `BIN MISSING`，配置校验降级为静态自检。
- 启动参数固定为 `run -c <active_config.json>`，工作目录固定为 `runtime`。
- 崩溃自动重启上限 3 次，退避 500ms / 1500ms / 3000ms，超限进入 `crashed` 终态等人为介入。

## 7. Phase 4：BitBrowser 集成与风控硬互锁

### 7.1 数据库迁移

- 表结构升级**只能** `ALTER TABLE ADD COLUMN`，不得重建表——重建会丢失已录入的槽位数据。
- 迁移前用 `PRAGMA table_info(<table>)` 检测缺失列，逐列补齐，保证可重复执行。
- v3 为 `account_slots` 增加：`bitbrowser_id`、`bitbrowser_name`、`account_handle`、`notes`、`health_status`、`health_checked_at`、`platform`。

### 7.2 BitBrowser 适配器（`src/main/integrations/bitbrowser.ts`）

- 默认 `http://127.0.0.1:54345`，端口可在设置页自定义（`settings.bitbrowserPort`）。
- **所有请求 3 秒超时**；失败以结构化结果返回，不向上抛异常。
- `syncSlotProxy` 固定写入 `proxyType=socks5`、`host=127.0.0.1`、`port=<slot.local_port>`，并**显式清空账密**——上游认证由 sing-box 托管，比特侧不得保存凭据。

### 7.3 风控硬互锁（`checkHealthGate` / `checkLaunchGate`）

启动窗口的拦截**必须在主进程**实施，前端禁用按钮只是体验优化。判定顺序：

1. `sidecar.phase !== 'running'` → `sidecar_down`
2. 未绑定比特环境 → `not_bound`
3. 无体检记录 → `health_missing`
4. `BLOCK` → `health_block`（**即使 `forceWarn` 也不放行**）
5. `WARN` 且未传 `forceWarn` → `health_warn`（可二次确认放行）
6. 其余放行；放行前先同步代理，再调用 `/browser/open`

体检完成后必须调用 `updateSlotHealth()` 回写状态，否则门禁永远认为「未体检」。

### 7.4 配置备份

- 产物固定在 `runtime/backups/`，文件名带时间戳。
- 快照含住宅/中转/槽位（**含凭据**），属敏感文件。
- 导入时：住宅按唯一键去重、中转按 id 覆盖、槽位按 `local_port` 与 `bitbrowser_id` 跳过冲突，避免破坏运行中的隔离映射。
- 导入前必须校验 `schemaVersion`，拒绝高于当前支持的版本。

## 8. Phase 4 验收要点

`e2e:live` 在 `runtime/.verify` 内起本地模拟 BitBrowser HTTP 服务，断言：

1. 适配器 `testConnection` / `fetchProfiles` 可用
2. Sidecar 未运行、未绑定环境、未体检三种情况均被拒绝
3. **BLOCK 状态硬拦截，即使 `forceWarn` 也不放行**
4. WARN 需二次确认，`forceWarn` 后可放行
5. PASS 放行，且 `/browser/proxy/update` 收到 `socks5 + 127.0.0.1 + <local_port>`、账密为空
6. `/browser/open` 载荷携带正确环境 id

界面验证：5 个视图全部渲染且渲染进程零错误（可用 CDP 截图确认）。
