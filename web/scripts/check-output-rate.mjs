import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createI18n } from 'vue-i18n'
import { TooltipProvider } from 'reka-ui'

const server = await createServer({
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
})

try {
  const { outputTokensPerSecond, outputTokensPerSecondFromTotals } = await server.ssrLoadModule(
    '/src/shared/output-rate.ts',
  )
  const log = {
    protocol: 'openai-completions',
    status_code: 200,
    usage_state: 'complete',
    output_tokens: '300',
    duration_ms: 4000,
    stream: true,
    first_response_ms: 1000,
  }
  for (const protocol of ['openai-completions', 'openai-responses', 'anthropic', 'gemini']) {
    assert.equal(outputTokensPerSecond({ ...log, protocol }), 100)
  }
  assert.equal(outputTokensPerSecond({ ...log, usage_state: 'partial' }), 100)
  assert.equal(outputTokensPerSecond({ ...log, first_response_ms: null }), 75)
  assert.equal(outputTokensPerSecond({ ...log, first_response_ms: 0 }), 75)
  assert.equal(outputTokensPerSecond({ ...log, stream: false }), 75)
  for (const timing of [4000, 5000, -1, NaN]) {
    assert.equal(outputTokensPerSecond({ ...log, first_response_ms: timing }), null)
  }
  assert.equal(outputTokensPerSecond({ ...log, duration_ms: 0 }), null)
  assert.equal(outputTokensPerSecond({ ...log, status_code: 500 }), null)
  assert.equal(outputTokensPerSecond({ ...log, protocol: 'openai-images' }), null)
  assert.equal(outputTokensPerSecond({ ...log, output_tokens: '0' }), null)
  assert.equal(outputTokensPerSecond({ ...log, usage_state: 'missing' }), null)

  const { formatLogOutputRate } = await server.ssrLoadModule(
    '/src/frontends/classic/features/monitor/log-format.ts',
  )
  const { logOutputRate } = await server.ssrLoadModule(
    '/src/frontends/modern/features/logs/log-display.ts',
  )
  assert.equal(formatLogOutputRate(log, 'en-US'), '100 t/s')
  assert.equal(logOutputRate(log, 'en-US'), '100t/s')

  const point = (start, tokens, duration, firstResponse) => ({
    bucket_start_ms: start,
    bucket_end_ms: start + 300000,
    request_count: 1,
    output_tokens: tokens,
    duration_ms: duration,
    first_response_count: 1,
    first_response_total_ms: firstResponse,
  })
  const series = [
    {
      model: 'speed-model',
      points: [point(0, 100, 2000, 1000), point(300000, 300, 7000, 1000)],
    },
  ]
  assert.equal(outputTokensPerSecondFromTotals(400, 9000, 2000), 400 / 7)
  const { getUsage } = await server.ssrLoadModule('/src/frontends/modern/api/usage.ts')
  const summary = Object.fromEntries(
    [
      'request_count',
      'success_count',
      'failure_count',
      'uncached_input_tokens',
      'cache_read_tokens',
      'cache_write_5m_tokens',
      'cache_write_1h_tokens',
      'cache_write_unknown_tokens',
      'output_tokens',
      'total_tokens',
      'usage_missing_count',
      'partial_count',
      'unpriced_request_count',
      'pricing_partial_count',
    ].map((key) => [key, 0]),
  )
  const source = {
    from_ms: 0,
    to_ms: 900000,
    observed_at_ms: 900000,
    bucket_width_ms: 300000,
    summary: { ...summary, estimated_cost_nano_usd: '0' },
    series: [],
    model_speed: series,
    distributions: {
      model: Object.fromEntries(
        ['requests', 'tokens', 'cost'].map((metric) => [
          metric,
          { dimension: 'model', metric, items: [], other: null },
        ]),
      ),
    },
    collection_health: { dropped_total: 0, write_failure_total: 0 },
  }
  const report = await getUsage(
    { request: async () => source },
    { from_ms: '0', to_ms: '900000' },
    new AbortController().signal,
    true,
  )
  assert.deepEqual(report.model_speed, series)
  // An unmeasurable bucket must not enter the curve or its weighted average.
  series[0].points.push(point(600000, 9000, 4000, 4000))
  const { default: classicChart } = await server.ssrLoadModule(
    '/src/frontends/classic/features/monitor/ModelSpeedChart.vue',
  )
  const { default: modernChart } = await server.ssrLoadModule(
    '/src/frontends/modern/features/usage/UsageSpeedTrend.vue',
  )
  const { default: classicMessages } = await server.ssrLoadModule(
    '/src/frontends/classic/i18n/locales/en-US/monitor.ts',
  )
  const { enUS: usageMessages } = await server.ssrLoadModule(
    '/src/frontends/modern/i18n/locales/usage.ts',
  )
  const render = (component, props) => {
    const app = createSSRApp({
      render: () => h(TooltipProvider, null, { default: () => h(component, props) }),
    })
    app.use(
      createI18n({
        legacy: false,
        locale: 'en-US',
        messages: { 'en-US': { ...classicMessages, usage: usageMessages } },
      }),
    )
    return renderToString(app)
  }
  for (const [component, props, dotClass] of [
    [
      classicChart,
      { metric: 'speed', series, rangeStart: 0, rangeEnd: 900000, locale: 'en-US' },
      'model-speed-chart__dot',
    ],
    [modernChart, { report: { ...report, model_speed: series } }, 'modern-speed-chart-dot'],
  ]) {
    const html = await render(component, props)
    assert.match(html, /<strong\b[^>]*>57 TPS<\/strong>/u)
    assert.equal(html.split(`class="${dotClass}"`).length - 1, 2)
    assert.doesNotMatch(html, /NaN|Infinity/u)
  }
  console.log('日志与模型趋势 TPS 扣除首响、加权平均及无效耗时检查通过')
} finally {
  await server.close()
}
