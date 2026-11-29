type OutputTiming = {
  protocol: string
  status_code: number
  duration_ms: number
  stream: boolean
  first_response_ms: number | null
  output_tokens: string
  usage_state: string
}

// 日志与趋势共用输出速度口径：从总耗时中扣除已记录的流式首响耗时。
export function outputTokensPerSecondFromTotals(
  tokens: number,
  durationMS: number,
  firstResponseMS: number,
): number | null {
  if (
    !Number.isSafeInteger(tokens) ||
    tokens <= 0 ||
    !Number.isSafeInteger(durationMS) ||
    !Number.isSafeInteger(firstResponseMS) ||
    firstResponseMS < 0 ||
    durationMS <= firstResponseMS
  ) {
    return null
  }
  return tokens / ((durationMS - firstResponseMS) / 1000)
}

export function outputTokensPerSecond(row: OutputTiming): number | null {
  const tokens = Number(row.output_tokens)
  if (
    row.status_code < 200 ||
    row.status_code >= 300 ||
    !['openai-completions', 'openai-responses', 'anthropic', 'gemini'].includes(row.protocol) ||
    (row.usage_state !== 'complete' && row.usage_state !== 'partial')
  ) {
    return null
  }
  return outputTokensPerSecondFromTotals(
    tokens,
    row.duration_ms,
    row.stream ? (row.first_response_ms ?? 0) : 0,
  )
}
