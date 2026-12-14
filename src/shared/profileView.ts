import type { Profile, ProfileView } from './domain'

/**
 * 凭据剥离：渲染进程只拿到 secretSet 布尔位。
 * 这是「密码不出主进程」红线的唯一实现点。
 */
export function toProfileView(profile: Profile): ProfileView {
  const base = {
    id: profile.id,
    name: profile.name,
    remark: profile.remark,
    enabled: profile.enabled,
    type: profile.type,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    server: '',
    serverPort: 0,
    sni: '',
    skipCertVerify: false,
    username: '',
    method: '',
    version: '',
    alterId: 0,
    security: '',
    tls: false,
    flow: '',
    secretSet: false,
  } satisfies ProfileView

  switch (profile.type) {
    case 'direct':
      return base
    case 'socks':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        username: profile.username,
        version: profile.version,
        secretSet: profile.password.length > 0,
      }
    case 'http':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        username: profile.username,
        secretSet: profile.password.length > 0,
      }
    case 'shadowsocks':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        method: profile.method,
        secretSet: profile.password.length > 0,
      }
    case 'vmess':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        alterId: profile.alterId,
        security: profile.security,
        tls: profile.tls,
        secretSet: profile.uuid.length > 0,
      }
    case 'vless':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        flow: profile.flow,
        tls: profile.tls,
        secretSet: profile.uuid.length > 0,
      }
    case 'trojan':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        tls: true,
        secretSet: profile.password.length > 0,
      }
    case 'hysteria2':
      return {
        ...base,
        server: profile.server,
        serverPort: profile.serverPort,
        sni: profile.sni,
        skipCertVerify: profile.skipCertVerify,
        tls: true,
        secretSet: profile.password.length > 0,
      }
    default: {
      const exhaustive: never = profile
      return exhaustive
    }
  }
}
