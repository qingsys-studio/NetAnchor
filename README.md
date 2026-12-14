# NetAnchor

本地网络锚点控制台：Electron + Vue 3 + `sing-box` sidecar。

所有运行时产物严格落在项目根 `./runtime/`，不触碰系统用户目录。

## 快速开始

```bash
npm install
npm run dev          # 开发（HMR）
npm run typecheck    # 双端类型检查
npm run build        # 三端构建
npm run smoke:app    # 无头自检（路径隔离 + 安全门禁）
npm run e2e          # 端到端（入库 → 激活 → 原子落盘）
npm run e2e:live     # 真实进程（拉起 sing-box 并验证端口）
```

## 放置 sing-box

```bash
# Windows
runtime/bin/sing-box.exe
# macOS / Linux
runtime/bin/sing-box
```

未放置时应用可用，但配置校验降级为静态自检，UI 显示 `BIN MISSING`。

## 目录

```
src/
├── main/
│   ├── index.ts          启动装配、窗口、单实例、退出清理（仅生命周期）
│   ├── paths.ts          runtime 路径解析 + 路径隔离校验 + userData 重定向
│   ├── logger.ts         日志总线（内存环形缓冲 + 落盘 + 事件流）
│   ├── store.ts          better-sqlite3 连接、schema 迁移、档案/设置读写
│   ├── configBuilder.ts  参数校验 + sing-box 配置对象构建 + 结构自检
│   ├── configWriter.ts   原子落盘：端口探测 → tmp → sing-box check → rename
│   ├── sidecar.ts        sing-box 子进程生命周期 + 崩溃重启兜底
│   ├── portProbe.ts      TCP/UDP 端口实际占用探测
│   ├── profileService.ts 档案校验与持久化
│   ├── settingsService.ts 设置白名单更新 + 跨字段门禁
│   ├── ipc.ts            IPC 通道注册（统一 IpcResult 包装 + safeSend）
│   └── verify.ts         自检与验证流程（smoke / e2e / live / seed）
├── preload/              contextBridge 白名单导出
├── shared/               主/渲染共用的领域模型、校验、IPC 契约
└── renderer/             Vue 3 + Tailwind HUD 界面
```

## 安全模型

- `contextIsolation: true` + `nodeIntegration: false`，能力仅经 `window.netanchor` 暴露
- 凭据只存主进程，渲染进程仅可见 `secretSet`
- 配置原子替换，校验失败不污染现有配置
- 端口占用用 bind 实测，可识别 netstat 不可见的保留区间占用
- 外链走系统浏览器，禁止渲染进程导航到远端页面

详细规范见 [AGENTS.md](./AGENTS.md)。
