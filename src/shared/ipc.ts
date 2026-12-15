/**
 * 主进程 ↔ 渲染进程 IPC 契约（唯一事实来源）
 * preload 的 contextBridge 与渲染进程的类型声明都从这里推导。
 */
import type {
  AccountSlotView,
  AppSettings,
  BackupFileInfo,
  BackupImportResult,
  BitBrowserProfile,
  BitBrowserStatus,
  ComplianceCheck,
  ConfigPreview,
  HandshakeResult,
  HealthSnapshot,
  LaunchResult,
  LogLine,
  LogLevel,
  PortProbe,
  Profile,
  ProfileView,
  ProxySyncResult,
  ResidentialNodeView,
  ResidentialSource,
  RuntimePaths,
  SidecarStatus,
  TransitNodeView,
  TransitProtocol,
} from './domain'
import type { FieldError } from './validate'

export interface IpcFailure {
  code: string
  message: string
  details: FieldError[]
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: IpcFailure }

export interface ProfileDraft {
  /** 新建时为空，更新时必须存在 */
  id?: string
  name: string
  remark: string
  enabled: boolean
  type: Profile['type']
  server: string
  serverPort: number
  sni: string
  skipCertVerify: boolean
  username: string
  /** 留空表示沿用已存凭据 */
  password: string
  method: string
  /** 留空表示沿用已存凭据 */
  uuid: string
  alterId: number
  security: string
  tls: boolean
  flow: string
  /** 留空表示关闭 / 沿用已存凭据 */
  obfsPassword: string
}

export interface ActivateResult {
  profileId: string
  configPath: string
  configUpdatedAt: number
  sidecarRestarted: boolean
  sidecar: SidecarStatus
}

export interface DiagnosticsReport {
  generatedAt: number
  paths: RuntimePaths
  settings: AppSettings
  sidecar: SidecarStatus
  portProbes: PortProbe[]
  profileCount: number
  configValid: boolean
}

export interface LogStreamEvent {
  line: LogLine
}

export interface StatusStreamEvent {
  status: SidecarStatus
}

/* ============================================================
 * Phase 2 / Phase 3 IPC 契约
 * ============================================================ */

export interface ResidentialDraftInput {
  id?: string
  label: string
  host: string
  port: number
  username: string
  /** 留空表示沿用已存密码 */
  password: string
  source: ResidentialSource
  enabled: boolean
}

export interface ResidentialImportInput {
  text: string
  sourceHint: ResidentialSource
  labelPrefix?: string
}

export interface ResidentialImportResult {
  totalLines: number
  inserted: number
  skippedExisting: number
  /** 逐行解析错误，便于用户定位粘错的格式 */
  errors: { line: number; raw: string; reason: string }[]
}

export interface TransitDraftInput {
  id?: string
  label: string
  protocol: TransitProtocol
  host: string
  port: number
  username: string
  /** 留空表示沿用已存凭据 */
  password: string
  method: string
  /** 留空表示沿用已存凭据 */
  uuid: string
  sni: string
  tls: boolean
  enabled: boolean
}

export interface SlotDraftInput {
  id?: string
  name: string
  residentialId: string | null
  transitId: string | null
  useTransit: boolean
  targetCountry: string
  localPort: number
  enabled: boolean
  /** 传 null 表示解除绑定；不传则沿用已保存的环境 */
  bitbrowserId?: string | null
  bitbrowserName?: string | null
  accountHandle?: string
  notes?: string
  platform?: string
}

/** 槽位写入后的自动重载结果。配置或代理失败不回滚已入库的槽位。 */
export interface SlotReconcileReport {
  configApplied: boolean
  sidecarRestarted: boolean
  kernelChecked: boolean
  warnings: string[]
  configError: string | null
  proxy: { slotId: string; synced: boolean; detail: string }[]
}

export interface SlotWriteResult {
  slot: AccountSlotView
  reconcile: SlotReconcileReport
}

export interface SlotDeleteResult {
  deleted: boolean
  reconcile: SlotReconcileReport
}

/** 矩阵页一行所需的全部信息（视图 + 最新体检结论） */
export interface SlotMatrixRow {
  slot: AccountSlotView
  latest: ComplianceCheck | null
}

export interface SlotConfigApplyResult {
  slotCount: number
  twoHopCount: number
  configPath: string
  configUpdatedAt: number
  kernelChecked: boolean
  sidecarRestarted: boolean
  sidecar: SidecarStatus
  warnings: string[]
}

/* ============================================================
 * Phase 4 IPC 契约
 * ============================================================ */

export interface LaunchPayload {
  slotId: string
  /** WARN 状态下二次确认放行 */
  forceWarn?: boolean
  /** 覆盖 BitBrowser 端口（测试用） */
  port?: number
}

export interface SlotImportItem {
  bitbrowserId: string
  name: string
  platform: string
  accountHandle?: string
  /** 该行单独指定的住宅节点；缺省时回退到批次 residentialId */
  residentialId?: string
  transitId?: string | null
  useTransit?: boolean
  targetCountry?: string
}

export interface BitbrowserImportPayload {
  items: SlotImportItem[]
  /** 本批槽位共用的静态住宅节点 */
  residentialId: string
  transitId?: string | null
  useTransit?: boolean
  targetCountry?: string
  port?: number
}

export interface BitbrowserImportResult {
  created: AccountSlotView[]
  failed: { name: string; reason: string }[]
  /** 一个都没建成时为 null，避免空跑一次内核重载 */
  reconcile: SlotReconcileReport | null
}

export interface BackupImportPayload {
  fileName: string
}

/** 文件框还原的结果。cancelled 为 true 时没有写入。 */
export interface BackupRestoreResult {
  cancelled: boolean
  fileName: string
  residential: number
  transit: number
  slots: number
  settingsRestored: boolean
  reconcile: SlotReconcileReport | null
}

export interface OpsMetrics {
  activePorts: number
  passSlots: number
  warnSlots: number
  blockSlots: number
  uncheckedSlots: number
  transitSlots: number
  totalSlots: number
  bitbrowserOnline: boolean
  bitbrowserEndpoint: string
  bitbrowserError: string | null
  residentialCount: number
  transitCount: number
}

/** 通道名集中管理，避免字符串漂移 */
export const IPC_CHANNELS = {
  health: 'netanchor:health',
  paths: 'netanchor:paths',
  settingsGet: 'netanchor:settings:get',
  settingsUpdate: 'netanchor:settings:update',
  profilesList: 'netanchor:profiles:list',
  profilesUpsert: 'netanchor:profiles:upsert',
  profilesDelete: 'netanchor:profiles:delete',
  profilesActivate: 'netanchor:profiles:activate',
  configPreview: 'netanchor:config:preview',
  sidecarStart: 'netanchor:sidecar:start',
  sidecarStop: 'netanchor:sidecar:stop',
  sidecarRestart: 'netanchor:sidecar:restart',
  sidecarStatus: 'netanchor:sidecar:status',
  sidecarPing: 'netanchor:sidecar:ping',
  diagnostics: 'netanchor:diagnostics',
  logsTail: 'netanchor:logs:tail',
  logsClear: 'netanchor:logs:clear',
  openRuntimeDir: 'netanchor:shell:open-runtime',
  revealFile: 'netanchor:shell:reveal',
  eventLog: 'netanchor:event:log',
  eventStatus: 'netanchor:event:status',

  // ---- Phase 2：静态住宅节点池 ----
  residentialList: 'netanchor:residential:list',
  residentialUpsert: 'netanchor:residential:upsert',
  residentialDelete: 'netanchor:residential:delete',
  residentialPreview: 'netanchor:residential:preview',
  residentialImport: 'netanchor:residential:import',

  // ---- Phase 2：跨境中转节点 ----
  transitList: 'netanchor:transit:list',
  transitUpsert: 'netanchor:transit:upsert',
  transitDelete: 'netanchor:transit:delete',
  transitTest: 'netanchor:transit:test',

  // ---- Phase 2：账号槽位 ----
  slotList: 'netanchor:slot:list',
  slotUpsert: 'netanchor:slot:upsert',
  slotDelete: 'netanchor:slot:delete',
  slotSetTransit: 'netanchor:slot:set-transit',
  slotProbePort: 'netanchor:slot:probe-port',
  slotApplyConfig: 'netanchor:slot:apply-config',

  // ---- Phase 3：合规体检 ----
  complianceRun: 'netanchor:compliance:run',
  complianceMatrix: 'netanchor:compliance:matrix',
  complianceHistory: 'netanchor:compliance:history',

  // ---- Phase 4：BitBrowser 集成 ----
  bitbrowserTest: 'netanchor:bitbrowser:test',
  bitbrowserProfiles: 'netanchor:bitbrowser:profiles',
  bitbrowserUnbound: 'netanchor:bitbrowser:unbound',
  bitbrowserSyncProxy: 'netanchor:bitbrowser:sync-proxy',
  bitbrowserLaunch: 'netanchor:bitbrowser:launch',
  bitbrowserClose: 'netanchor:bitbrowser:close',
  bitbrowserImport: 'netanchor:bitbrowser:import',

  // ---- Phase 4：配置备份 ----
  backupList: 'netanchor:backup:list',
  backupExport: 'netanchor:backup:export',
  backupImport: 'netanchor:backup:import',
  backupDelete: 'netanchor:backup:delete',
  backupPreview: 'netanchor:backup:preview',
  backupRestore: 'netanchor:backup:restore',

  // ---- Phase 4：运营总览指标 ----
  opsMetrics: 'netanchor:ops:metrics',
} as const

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS]

/** 暴露给渲染进程的能力面（window.netanchor） */
export interface NetAnchorApi {
  health(): Promise<IpcResult<HealthSnapshot>>
  paths(): Promise<IpcResult<RuntimePaths>>
  settings: {
    get(): Promise<IpcResult<AppSettings>>
    update(patch: Partial<AppSettings>): Promise<IpcResult<AppSettings>>
  }
  profiles: {
    list(): Promise<IpcResult<ProfileView[]>>
    upsert(input: ProfileDraft): Promise<IpcResult<ProfileView>>
    remove(id: string): Promise<IpcResult<{ deleted: boolean }>>
    activate(id: string): Promise<IpcResult<ActivateResult>>
  }
  config: {
    preview(id?: string): Promise<IpcResult<ConfigPreview>>
  }
  sidecar: {
    start(): Promise<IpcResult<SidecarStatus>>
    stop(): Promise<IpcResult<SidecarStatus>>
    restart(): Promise<IpcResult<SidecarStatus>>
    status(): Promise<IpcResult<SidecarStatus>>
    ping(): Promise<IpcResult<{ reachable: boolean; latencyMs: number | null; detail: string }>>
  }
  diagnostics(): Promise<IpcResult<DiagnosticsReport>>
  logs: {
    tail(limit: number): Promise<IpcResult<LogLine[]>>
    clear(): Promise<IpcResult<{ cleared: number }>>
    /** 返回取消订阅函数 */
    subscribe(listener: (line: LogLine) => void): () => void
  }
  status: {
    subscribe(listener: (status: SidecarStatus) => void): () => void
  }
  shell: {
    openRuntimeDir(): Promise<IpcResult<{ opened: boolean }>>
    reveal(path: string): Promise<IpcResult<{ opened: boolean }>>
  }
  /** Phase 2：静态住宅节点池 */
  residential: {
    list(): Promise<IpcResult<ResidentialNodeView[]>>
    upsert(input: ResidentialDraftInput): Promise<IpcResult<ResidentialNodeView>>
    remove(id: string): Promise<IpcResult<{ deleted: boolean }>>
    /** 导入前预览解析结果（不落库） */
    preview(input: { text: string; sourceHint: ResidentialSource }): Promise<IpcResult<ResidentialImportResult>>
    import(input: ResidentialImportInput): Promise<IpcResult<ResidentialImportResult>>
  }
  /** Phase 2：跨境中转节点 */
  transit: {
    list(): Promise<IpcResult<TransitNodeView[]>>
    upsert(input: TransitDraftInput): Promise<IpcResult<TransitNodeView>>
    remove(id: string): Promise<IpcResult<{ deleted: boolean }>>
    test(id: string): Promise<IpcResult<HandshakeResult>>
  }
  /** Phase 2：账号槽位 */
  slots: {
    list(): Promise<IpcResult<AccountSlotView[]>>
    upsert(input: SlotDraftInput): Promise<IpcResult<SlotWriteResult>>
    remove(id: string): Promise<IpcResult<SlotDeleteResult>>
    /** 一键切换直连 / 中转加速，并自动触发配置重载 */
    setTransit(id: string, useTransit: boolean): Promise<IpcResult<SlotConfigApplyResult>>
    probePort(port: number): Promise<IpcResult<{ available: boolean; reason: string | null }>>
    /** 按当前槽位重建配置并重载 sidecar */
    applyConfig(): Promise<IpcResult<SlotConfigApplyResult>>
  }
  /** Phase 3：合规体检 */
  compliance: {
    run(slotId: string): Promise<IpcResult<ComplianceCheck>>
    matrix(): Promise<IpcResult<SlotMatrixRow[]>>
    history(slotId: string, limit?: number): Promise<IpcResult<ComplianceCheck[]>>
  }
  /** Phase 4：BitBrowser 集成 */
  bitbrowser: {
    test(port?: number): Promise<IpcResult<BitBrowserStatus>>
    profiles(port?: number): Promise<IpcResult<BitBrowserProfile[]>>
    unbound(port?: number): Promise<IpcResult<BitBrowserProfile[]>>
    /** 勾选环境批量建槽位，端口自 21001 起自动分配 */
    importProfiles(payload: BitbrowserImportPayload): Promise<IpcResult<BitbrowserImportResult>>
    /** 把槽位隔离端口写入比特环境代理 */
    syncProxy(slotId: string, port?: number): Promise<IpcResult<ProxySyncResult>>
    /** 启动窗口（含风控硬互锁门禁） */
    launch(payload: LaunchPayload): Promise<IpcResult<LaunchResult>>
    close(slotId: string, port?: number): Promise<IpcResult<{ closed: boolean; detail: string }>>
  }
  /** Phase 4：配置备份 */
  backup: {
    list(): Promise<IpcResult<BackupFileInfo[]>>
    export(): Promise<IpcResult<BackupFileInfo>>
    import(fileName: string): Promise<IpcResult<BackupImportResult>>
    /** 系统文件框选择 JSON，确认后用快照覆盖设置、住宅、中转和槽位 */
    restore(): Promise<IpcResult<BackupRestoreResult>>
    remove(fileName: string): Promise<IpcResult<{ deleted: boolean }>>
    preview(fileName: string): Promise<IpcResult<{ residential: number; transit: number; slots: number; createdAt: number }>>
  }
  /** Phase 4：运营总览指标 */
  ops: {
    metrics(): Promise<IpcResult<OpsMetrics>>
  }
  meta: {
    platform: string
    versions: { app: string; electron: string; node: string; chrome: string }
  }
}

export type { LogLevel }
