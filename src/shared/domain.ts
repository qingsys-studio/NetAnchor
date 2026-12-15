/**
 * NetAnchor 领域模型（主进程 / 渲染进程共用，零运行时依赖）
 */

export const OUTBOUND_TYPES = [
  'direct',
  'socks',
  'http',
  'shadowsocks',
  'vmess',
  'vless',
  'trojan',
  'hysteria2',
] as const

export type OutboundType = (typeof OUTBOUND_TYPES)[number]

export const OUTBOUND_LABELS: Record<OutboundType, string> = {
  direct: '直连',
  socks: 'SOCKS5',
  http: 'HTTP',
  shadowsocks: 'Shadowsocks',
  vmess: 'VMess',
  vless: 'VLESS',
  trojan: 'Trojan',
  hysteria2: 'Hysteria2',
}

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

export const LOG_LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal']

/** BitBrowser 本地 API 默认端口 */
export const BITBROWSER_DEFAULT_PORT = 54345
/** 所有 BitBrowser 请求的超时（毫秒） */
export const BITBROWSER_TIMEOUT_MS = 3000

/** 需要远端服务器参数的出站类型 */
export const REMOTE_OUTBOUND_TYPES: readonly OutboundType[] = [
  'socks',
  'http',
  'shadowsocks',
  'vmess',
  'vless',
  'trojan',
  'hysteria2',
]

interface ProfileCommon {
  id: string
  name: string
  remark: string
  enabled: boolean
  createdAt: number
  updatedAt: number
}

export interface RemoteFields {
  server: string
  serverPort: number
  /** TLS SNI / 证书域名，可为空 */
  sni: string
  /** 跳过证书校验（仅本地调试建议开启） */
  skipCertVerify: boolean
}

export interface DirectProfile extends ProfileCommon {
  type: 'direct'
}

export interface SocksProfile extends ProfileCommon, RemoteFields {
  type: 'socks'
  version: '5'
  username: string
  password: string
}

export interface HttpProfile extends ProfileCommon, RemoteFields {
  type: 'http'
  username: string
  password: string
}

export interface ShadowsocksProfile extends ProfileCommon, RemoteFields {
  type: 'shadowsocks'
  method: string
  password: string
}

export interface VmessProfile extends ProfileCommon, RemoteFields {
  type: 'vmess'
  uuid: string
  alterId: number
  security: 'auto' | 'none' | 'aes-128-gcm' | 'chacha20-poly1305'
  tls: boolean
}

export interface VlessProfile extends ProfileCommon, RemoteFields {
  type: 'vless'
  uuid: string
  flow: '' | 'xtls-rprx-vision'
  tls: boolean
}

export interface TrojanProfile extends ProfileCommon, RemoteFields {
  type: 'trojan'
  password: string
}

export interface Hysteria2Profile extends ProfileCommon, RemoteFields {
  type: 'hysteria2'
  password: string
  /** salamander 混淆密码，空字符串代表不启用 */
  obfsPassword: string
}

export type Profile =
  | DirectProfile
  | SocksProfile
  | HttpProfile
  | ShadowsocksProfile
  | VmessProfile
  | VlessProfile
  | TrojanProfile
  | Hysteria2Profile

export type RemoteProfile = Exclude<Profile, DirectProfile>

export function isRemoteProfile(profile: Profile): profile is RemoteProfile {
  return profile.type !== 'direct'
}

/** 凭据字段：永不出主进程，只以「是否已设置」形式下发 */
export const SECRET_FIELDS = ['uuid', 'password', 'obfsPassword'] as const
export type SecretField = (typeof SECRET_FIELDS)[number]

/**
 * 渲染进程可见的扁平视图。凭据类字段一律剥离，
 * 仅暴露 secretSet，编辑时留空即代表「保持原值」。
 */
export interface ProfileView {
  id: string
  name: string
  remark: string
  enabled: boolean
  type: OutboundType
  createdAt: number
  updatedAt: number
  server: string
  serverPort: number
  sni: string
  skipCertVerify: boolean
  username: string
  method: string
  version: string
  alterId: number
  security: string
  tls: boolean
  flow: string
  secretSet: boolean
}

export function secretOf(profile: Profile): string {
  switch (profile.type) {
    case 'direct':
      return ''
    case 'vmess':
    case 'vless':
      return profile.uuid
    case 'hysteria2':
      return profile.password
    default:
      return profile.password
  }
}

/** 应用级设置，仅允许修改白名单字段 */
export interface AppSettings {
  /** mixed inbound 监听地址 */
  listenAddress: string
  /** mixed inbound 监听端口（HTTP + SOCKS 混合） */
  listenPort: number
  /** Clash API / 控制面板端口 */
  controlPort: number
  allowLan: boolean
  logLevel: LogLevel
  /** 启动应用后自动拉起 sidecar */
  autoStart: boolean
  /** 启动时默认激活的配置文件 id */
  activeProfileId: string | null
  /** Phase 4：BitBrowser 本地 API 端口 */
  bitbrowserPort: number
}

export const DEFAULT_SETTINGS: AppSettings = {
  listenAddress: '127.0.0.1',
  listenPort: 2080,
  // 9090 常被其它客户端占用；新库默认改到 19090，占用时再探测 19091-19099
  controlPort: 19090,
  allowLan: false,
  logLevel: 'info',
  autoStart: false,
  activeProfileId: null,
  bitbrowserPort: BITBROWSER_DEFAULT_PORT,
}

export type SidecarPhase = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'unavailable'

export interface SidecarStatus {
  phase: SidecarPhase
  /** 进程 pid，未运行时为 null */
  pid: number | null
  startedAt: number | null
  /** sidecar 二进制路径（解析后） */
  binaryPath: string
  binaryFound: boolean
  /** sidecar 版本号，未探测时为 null */
  version: string | null
  lastError: string | null
  /** 已连续崩溃次数 */
  crashCount: number
}

export interface RuntimePaths {
  root: string
  dbDir: string
  dbFile: string
  configDir: string
  activeConfigFile: string
  logDir: string
  appLogFile: string
  sidecarLogFile: string
  binDir: string
  sidecarBinary: string
  /** Electron userData 重定向目标（Chromium 缓存等），仍在 runtime 内 */
  userDataDir: string
}

export interface LogLine {
  ts: number
  level: LogLevel | 'stream'
  scope: string
  message: string
}

export interface HealthSnapshot {
  paths: RuntimePaths
  settings: AppSettings
  sidecar: SidecarStatus
  profileCount: number
  enabledProfileCount: number
  dbSizeBytes: number
  configValid: boolean
  configUpdatedAt: number | null
  appVersion: string
}

/** 端口占用探测结果 */
export interface PortProbe {
  port: number
  host: string
  protocol: 'tcp' | 'udp'
  available: boolean
  reason: string | null
  /**
   * 控制端口被当前 NetAnchor 拉起的 sing-box 监听。
   * 只用于总览展示，不改变 available：配置生成仍要把该端口视为不可再绑定。
   */
  heldBySelf: boolean
}

/* ============================================================
 * Phase 4：账号运营台账 + BitBrowser 集成
 * ============================================================ */

/** 运营平台标签 */
export const SLOT_PLATFORMS = ['x', 'facebook', 'tiktok', 'ecommerce', 'other'] as const
export type SlotPlatform = (typeof SLOT_PLATFORMS)[number]

export const SLOT_PLATFORM_LABELS: Record<SlotPlatform, string> = {
  x: 'X',
  facebook: 'Facebook',
  tiktok: 'TikTok',
  ecommerce: '跨境电商',
  other: '其他',
}

/** 槽位本地端口自动分配起点 */
export const SLOT_PORT_RANGE_START = 21001

export interface BitBrowserProfile {
  /** 比特环境唯一 id */
  id: string
  /** 环境名称（用户可读） */
  name: string
  /** 环境备注 */
  remark: string
  /** 该环境的当前代理配置（用于展示） */
  proxyHost: string | null
  proxyPort: number | null
  proxyType: string | null
}

export interface BitBrowserStatus {
  /** 客户端是否在线 */
  online: boolean
  /** 实际请求的接口地址 */
  endpoint: string
  /** 环境数量，离线时为 null */
  profileCount: number | null
  /** 失败原因 */
  lastError: string | null
  checkedAt: number
}

/** 启动窗口的硬互锁拦截原因 */
export interface LaunchBlockReason {
  code: 'sidecar_down' | 'health_missing' | 'health_block' | 'health_warn' | 'not_bound' | 'bitbrowser_down'
  message: string
  /** WARN 时可带 forceWarn 二次确认放行 */
  retryableWithForce?: boolean
}

export interface LaunchResult {
  launched: boolean
  /** 比特返回的调试地址或 pid 信息 */
  detail: string
  forced: boolean
}

export interface ProxySyncResult {
  synced: boolean
  appliedHost: string | null
  appliedPort: number | null
  detail: string
}

/* ============================================================
 * Phase 4：配置备份快照
 * ============================================================ */

/** 2 起快照包含 settings。1 仍可还原节点与槽位，设置沿用当前值。 */
export const BACKUP_SCHEMA_VERSION = 2

export interface BackupSnapshot {
  schemaVersion: number
  createdAt: number
  appVersion: string
  residential: ResidentialNode[]
  transit: TransitNode[]
  slots: AccountSlot[]
  /** schema 2 起写入，便于把监听端口和比特端口一起迁走 */
  settings?: AppSettings
}

export interface BackupFileInfo {
  fileName: string
  fullPath: string
  sizeBytes: number
  createdAt: number
}

export interface BackupImportResult {
  residential: number
  transit: number
  slots: number
  /** 因主键冲突被跳过的数量 */
  skipped: number
}

export interface ConfigPreview {
  /** 结构化 JSON 文本，用于控制台展示 */
  json: string
  outboundTags: string[]
  inboundTags: string[]
  warnings: string[]
  generatedAt: number
}

/* ============================================================
 * Phase 2：静态住宅节点池
 * ============================================================ */

/** 代理商来源，决定批量导入时的格式推断 */
export const RESIDENTIAL_SOURCES = ['iproyal', 'decodo', 'webshare', 'manual'] as const
export type ResidentialSource = (typeof RESIDENTIAL_SOURCES)[number]

export const RESIDENTIAL_SOURCE_LABELS: Record<ResidentialSource, string> = {
  iproyal: 'IPRoyal',
  decodo: 'Decodo',
  webshare: 'Webshare',
  manual: '手动录入',
}

export interface ResidentialNode {
  id: string
  label: string
  host: string
  port: number
  username: string
  /** 凭据永不出主进程 */
  password: string
  source: ResidentialSource
  enabled: boolean
  createdAt: number
  updatedAt: number
}

export interface ResidentialNodeView {
  id: string
  label: string
  host: string
  port: number
  username: string
  source: ResidentialSource
  enabled: boolean
  /** 是否已保存密码；批量导入的节点恒为 true */
  secretSet: boolean
  createdAt: number
  updatedAt: number
}

/* ============================================================
 * Phase 2：跨境中转节点
 * ============================================================ */

export const TRANSIT_PROTOCOLS = ['socks5', 'shadowsocks', 'vless'] as const
export type TransitProtocol = (typeof TRANSIT_PROTOCOLS)[number]

export const TRANSIT_PROTOCOL_LABELS: Record<TransitProtocol, string> = {
  socks5: 'SOCKS5',
  shadowsocks: 'Shadowsocks',
  vless: 'VLESS',
}

export interface TransitNode {
  id: string
  label: string
  protocol: TransitProtocol
  host: string
  port: number
  username: string
  password: string
  /** shadowsocks 加密方法 */
  method: string
  /** vless uuid */
  uuid: string
  sni: string
  tls: boolean
  enabled: boolean
  createdAt: number
  updatedAt: number
}

export interface TransitNodeView {
  id: string
  label: string
  protocol: TransitProtocol
  host: string
  port: number
  username: string
  method: string
  sni: string
  tls: boolean
  enabled: boolean
  secretSet: boolean
  createdAt: number
  updatedAt: number
}

/** 单点连通性与握手延迟测试结果 */
export interface HandshakeResult {
  target: string
  reachable: boolean
  /** TCP 建连耗时 */
  tcpMs: number | null
  /** 通过该节点发起 SOCKS 握手的耗时，非 socks 协议或失败时为 null */
  handshakeMs: number | null
  detail: string
  testedAt: number
}

/* ============================================================
 * Phase 2：账号槽位（隔离矩阵的一行）
 * ============================================================ */

export interface AccountSlot {
  id: string
  name: string
  /** 绑定的静态住宅节点 */
  residentialId: string | null
  /** 绑定的中转节点 */
  transitId: string | null
  /** 是否开启中转（true 时生成双跳 detour） */
  useTransit: boolean
  /** 目标国家 ISO 3166-1 alpha-2，如 US */
  targetCountry: string
  /** 本地隔离端口，合规探测经由此端口出网 */
  localPort: number
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** Phase 4：绑定的比特浏览器环境 id */
  bitbrowserId: string | null
  /** Phase 4：比特环境名称（快照，便于矩阵页直接展示） */
  bitbrowserName: string | null
  /** Phase 4：账号标识，如 @username 或店铺名 */
  accountHandle: string
  /** Phase 4：运营备注 */
  notes: string
  /** Phase 4：最近一次体检状态缓存（风控硬互锁读取此字段） */
  healthStatus: ComplianceStatus | ''
  healthCheckedAt: number | null
  /** Phase 4：运营平台标签 */
  platform: SlotPlatform
}

export interface AccountSlotView {
  id: string
  name: string
  residentialId: string | null
  /** 关联节点的展示信息，便于矩阵页直接渲染 */
  residentialLabel: string | null
  residentialEndpoint: string | null
  residentalSource: ResidentialSource | null
  transitId: string | null
  transitLabel: string | null
  transitEndpoint: string | null
  transitProtocol: TransitProtocol | null
  useTransit: boolean
  targetCountry: string
  localPort: number
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** Phase 4：运营台账字段 */
  bitbrowserId: string | null
  bitbrowserName: string | null
  accountHandle: string
  notes: string
  healthStatus: ComplianceStatus | ''
  healthCheckedAt: number | null
  platform: SlotPlatform
}

/* ============================================================
 * Phase 3：四维风控合规体检
 * ============================================================ */

export const COMPLIANCE_STATUSES = ['PASS', 'WARN', 'BLOCK'] as const
export type ComplianceStatus = (typeof COMPLIANCE_STATUSES)[number]

/** ASN 归属类型：住宅/运营商 ISP 与机房 hosting 是核心区分 */
export const ASN_KINDS = ['isp', 'hosting', 'unknown'] as const
export type AsnKind = (typeof ASN_KINDS)[number]

export const ASN_KIND_LABELS: Record<AsnKind, string> = {
  isp: 'ISP 住宅',
  hosting: '机房 Hosting',
  unknown: '未知',
}

/** 判定阈值：超过即降级为 WARN */
export const COMPLIANCE_THRESHOLDS = {
  /** 平均延迟上限（ms） */
  maxLatencyMs: 220,
  /** 丢包率上限（0~1） */
  maxPacketLoss: 0.01,
  /** 延迟探针次数 */
  probeSamples: 3,
} as const

export interface ComplianceCheck {
  id: string
  slotId: string
  status: ComplianceStatus
  checkedAt: number
  /** 探测时所经的本地端口（socks5h 隧道入口） */
  localPort: number
  /** 出口 IP 情报 */
  egressIp: string | null
  countryCode: string | null
  countryName: string | null
  asn: string | null
  asnName: string | null
  asnKind: AsnKind
  isp: string | null
  /** 地域一致性 */
  expectedCountry: string | null
  countryMatched: boolean
  /** 延迟探针 */
  probeTarget: string
  latencyMs: number | null
  /** 丢包率 0~1 */
  packetLoss: number
  /** 通过代理隧道是否可达 */
  tunnelReachable: boolean
  /** 阻断/告警原因，便于 UI 直接展示 */
  reasons: string[]
  /** 失败发生在哪一维度，正常时为 null */
  failedStage: 'tunnel' | 'ip-intel' | 'geo' | 'latency' | null
}

export interface ComplianceSummary {
  slotId: string
  status: ComplianceStatus | null
  checkedAt: number | null
  latencyMs: number | null
  countryCode: string | null
  asnKind: AsnKind | null
}
