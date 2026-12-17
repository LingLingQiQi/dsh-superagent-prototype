/** Human-readable disclosure labels; these never change delivery or model-visible content. */
export function messageSummary(text: string): string {
  let value: unknown
  try { value = JSON.parse(text) } catch { return '编排消息' }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '编排消息'
  const data = value as Record<string, unknown>
  const compact = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 100) : ''
  switch (data.kind) {
    case 'candidate': return `待处理请求：${compact(data.text) || '查看详情'}`
    case 'follow_up': return `工单跟进：${compact(data.text) || '查看详情'}`
    case 'worker_attention': return '执行器需要人工确认'
    case 'worker_report': return `执行器报告：${compact(data.summary) || compact(data.state) || '查看详情'}`
    default: return '编排消息'
  }
}
