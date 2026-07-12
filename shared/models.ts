export const CHAT_MODELS = [
  { id: 'google-ai-studio/gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
  { id: 'google-ai-studio/gemini-3-flash-preview', name: 'Gemini 3 Flash' },
] as const

export type ChatModel = (typeof CHAT_MODELS)[number]
export type ChatModelId = ChatModel['id']

const MODEL_IDS = Object.freeze(CHAT_MODELS.map((model) => model.id)) as readonly ChatModelId[]
const MODEL_ID_SET: ReadonlySet<string> = new Set(MODEL_IDS)

export const DEFAULT_CHAT_MODEL: ChatModelId = CHAT_MODELS[0].id
export const FIT_ANALYSIS_MODELS = MODEL_IDS

export function isSupportedModel(model: string): model is ChatModelId {
  return MODEL_ID_SET.has(model)
}

export function normalizeChatModel(model?: string | null): ChatModelId {
  if (!model) return DEFAULT_CHAT_MODEL
  return isSupportedModel(model) ? model : DEFAULT_CHAT_MODEL
}

export function getChatModelFallbackChain(preferredModel?: string | null): ChatModelId[] {
  const primary = normalizeChatModel(preferredModel)
  return [primary, ...MODEL_IDS.filter((model) => model !== primary)]
}
