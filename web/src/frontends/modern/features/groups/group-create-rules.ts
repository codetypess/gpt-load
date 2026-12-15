import { isValidPriceMultiplier } from '@shared/price-multiplier'
import type { GroupChannel, ModelDraft } from '@modern/api/group-create'

export interface GroupDraftModel {
  id: string
  aliases: string[]
  pendingAlias: string
  includeOriginal: boolean
  key: number
  priceMultiplier?: string
  aliasPriceMultipliers?: Record<string, string>
  origin: 'manual' | 'discovery' | 'configured'
}

interface GroupModelMapping extends ModelDraft {
  priceMultiplier?: string
}

export interface ModelClientDisplay {
  kind: 'alias' | 'original'
  name: string
  aliasIndex?: number
}

const modelNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function compareModelNames(left: string, right: string): number {
  return modelNameCollator.compare(left, right) || (left < right ? -1 : left > right ? 1 : 0)
}
export function groupConnectionParams(
  params: Readonly<Record<string, string>>,
  channel: GroupChannel | undefined,
): Record<string, string> {
  // 可选地址留空时省略字段，让后端使用渠道默认值。
  const optionalBaseURL = channel?.fields.some(
    (field) => field.key === 'base_url' && !field.required,
  )
  return Object.fromEntries(
    Object.entries(params)
      .map(([key, value]) => [key, value.trim()])
      .filter(([key, value]) => key !== 'base_url' || value || !optionalBaseURL),
  )
}
export function newModel(
  id: string,
  key: number,
  origin: GroupDraftModel['origin'],
): GroupDraftModel {
  return { id, key, origin, aliases: [], pendingAlias: '', includeOriginal: false }
}

export function groupModels(models: readonly GroupModelMapping[]): GroupDraftModel[] {
  const groups = new Map<string, GroupDraftModel>()
  for (const { id, alias, priceMultiplier } of models) {
    const row = groups.get(id) ?? newModel(id, groups.size, 'configured')
    if (alias && alias !== id) {
      row.aliases.push(alias)
      row.aliasPriceMultipliers = {
        ...row.aliasPriceMultipliers,
        [alias]: priceMultiplier ?? '1',
      }
    } else {
      row.includeOriginal = true
      row.priceMultiplier = priceMultiplier
    }
    groups.set(id, row)
  }
  return [...groups.values()]
}

export function modelAliases(model: GroupDraftModel): string[] {
  const pending = model.pendingAlias.trim()
  return pending ? [...model.aliases, pending] : model.aliases
}

export function clientModelIDs(model: GroupDraftModel): string[] {
  const aliases = modelAliases(model)
  return !aliases.length || model.includeOriginal ? [...aliases, model.id.trim()] : aliases
}

export function displayModelClients(model: GroupDraftModel): ModelClientDisplay[] {
  if (!modelAliases(model).length) return []
  const entries: ModelClientDisplay[] = model.aliases.map((name, aliasIndex) => ({
    kind: 'alias',
    name,
    aliasIndex,
  }))
  const id = model.id.trim()
  if (model.includeOriginal && id) entries.push({ kind: 'original', name: id })
  return entries.sort(
    (a, b) =>
      compareModelNames(a.name, b.name) ||
      (a.kind === b.kind ? (a.aliasIndex ?? 0) - (b.aliasIndex ?? 0) : a.kind === 'alias' ? -1 : 1),
  )
}

export function renameModelAlias(
  model: GroupDraftModel,
  index: number,
  value: string,
): string[] | undefined {
  const name = value.trim()
  if (!name || model.aliases[index] === undefined || name === model.id.trim()) return
  if (modelAliases(model).some((alias, i) => i !== index && alias === name)) return
  return model.aliases.map((alias, i) => (i === index ? name : alias))
}

export function removeModelAlias(model: GroupDraftModel, aliasIndex: number): string[] {
  return model.aliases.filter((_, index) => index !== aliasIndex)
}

export function sortModelsForDisplay(
  models: readonly GroupDraftModel[],
  anchors?: ReadonlyMap<number, string>,
): GroupDraftModel[] {
  return [...models].sort((a, b) => {
    const left = (anchors?.get(a.key) ?? a.id).trim()
    const right = (anchors?.get(b.key) ?? b.id).trim()
    if (!left || !right) return !left && !right ? a.key - b.key : left ? -1 : 1
    return compareModelNames(left, right) || a.key - b.key
  })
}

export function modelMappings(
  models: readonly GroupDraftModel[],
  previous?: readonly ModelDraft[],
): GroupModelMapping[] {
  const result = models.flatMap((model) => {
    const id = model.id.trim()
    return clientModelIDs(model).map((name) => {
      const alias = name === id ? '' : name
      return { id, alias, priceMultiplier: modelPriceMultiplier(model, alias) }
    })
  })
  if (!previous) return result

  // 聚合展示会打散原有的交错映射，保存时保留同名路由顺序。
  const key = ({ id, alias }: ModelDraft) => JSON.stringify([id, alias || id])
  const order = new Map(previous.map((mapping, index) => [key(mapping), index]))
  const position = (mapping: ModelDraft) => order.get(key(mapping)) ?? previous.length
  return result.sort((a, b) => position(a) - position(b))
}

export function modelRoutes(models: readonly GroupDraftModel[]): Map<string, string[]> {
  const routes = new Map<string, string[]>()
  for (const { id, alias } of modelMappings(models)) {
    if (!routes.has(id)) routes.set(id, [])
    const name = alias || id
    const targets = routes.get(name) ?? []
    if (id && !targets.includes(id)) targets.push(id)
    routes.set(name, targets)
  }
  return routes
}

export function modelPriceMultiplier(model: GroupDraftModel, alias = ''): string {
  if (!alias) return model.priceMultiplier ?? '1'
  const multipliers = model.aliasPriceMultipliers ?? {}
  return Object.hasOwn(multipliers, alias) ? multipliers[alias] : '1'
}

export function modelErrors(
  models: readonly GroupDraftModel[],
): Map<number, 'id' | 'duplicate' | 'multiplier'> {
  const errors = new Map<number, 'id' | 'duplicate' | 'multiplier'>()
  const keys = new Map<string, number>()
  for (const model of models) {
    const id = model.id.trim()
    const previous = keys.get(id)
    const aliases = modelAliases(model)
    if (!id) errors.set(model.key, 'id')
    else if (
      previous !== undefined ||
      aliases.includes(id) ||
      new Set(aliases).size !== aliases.length
    ) {
      errors.set(model.key, 'duplicate')
      if (previous !== undefined) errors.set(previous, 'duplicate')
    } else if (
      modelMappings([model]).some(
        ({ priceMultiplier }) => !isValidPriceMultiplier(priceMultiplier ?? '1'),
      )
    ) {
      errors.set(model.key, 'multiplier')
    }
    keys.set(id, model.key)
  }
  return errors
}

export function credentialCount(raw: string, channel: GroupChannel | undefined): number {
  const value = raw.trim()
  if (!value) return 0
  if (
    channel &&
    (channel.credentialFields.length !== 1 || channel.credentialFields[0]?.key !== 'api_key') &&
    value.startsWith('{')
  ) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return 1
    } catch {
      /* 多行 JSON 凭据继续按行统计，完整校验交给后端。 */
    }
  }
  return value.split(/\r?\n/u).filter((line) => line.trim()).length
}
export function validBaseURL(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !value.endsWith('?')
    )
  } catch {
    return false
  }
}
