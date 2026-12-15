import type { SlotReconcileReport } from '@shared/ipc'

/** 把自动重载的结果收成一条提示，失败时点明可以手动重试。 */
export function reconcileMessage(
  verb: string,
  report: SlotReconcileReport,
): { kind: 'ok' | 'warn'; message: string } {
  if (!report.configApplied) {
    return {
      kind: 'warn',
      message: `${verb}，配置重载失败：${report.configError ?? '未知原因'}。可手动点击「应用配置」重试`,
    }
  }

  const restarted = report.sidecarRestarted ? '内核已重载' : '配置已落盘（内核未在运行）'
  const failed = report.proxy.filter((item) => !item.synced)
  const first = failed[0]
  if (first) {
    const extra = failed.length > 1 ? ` 等 ${failed.length} 个` : ''
    return {
      kind: 'warn',
      message: `${verb}，${restarted}，代理下发失败${extra}：${first.detail}。可手动点击「代理」重试`,
    }
  }

  const proxyNote = report.proxy.length > 0 ? '，代理已下发' : ''
  return { kind: 'ok', message: `${verb}，${restarted}${proxyNote}` }
}
