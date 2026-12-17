import { expect, it } from 'vitest'
import { messageSummary } from '../src/app/message-summary.ts'

it('renders bounded readable labels instead of sliced protocol JSON', () => {
  expect(messageSummary(JSON.stringify({ kind: 'candidate', text: 'hi' }))).toBe('待处理请求：hi')
  expect(messageSummary(JSON.stringify({ kind: 'worker_report', summary: 'PDF 已完成。\n可打开。' }))).toBe('执行器报告：PDF 已完成。 可打开。')
  expect(messageSummary(JSON.stringify({ kind: 'follow_up', text: '  放大字体  ' }))).toBe('工单跟进：放大字体')
  expect(messageSummary(JSON.stringify({ kind: 'worker_attention' }))).toBe('执行器需要人工确认')
  expect(messageSummary(JSON.stringify({ kind: 'candidate', text: '字'.repeat(200) })).length).toBeLessThan(120)
})

it.each(['plain text', '{}', '[]', 'null', '{bad', '{"kind":"candidate","text":{}}'])('keeps unknown or malformed payload %s opaque without exposing protocol prefixes', text => {
  expect(messageSummary(text)).not.toContain('{')
  expect(messageSummary(text)).not.toContain('undefined')
})
