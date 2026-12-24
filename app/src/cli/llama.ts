/** Loaded only when a search needs the native embedding engine. */
const llama = await import('node-llama-cpp')
export const { Gemma4ChatWrapper, InsufficientMemoryError, LlamaChat, LlamaChatSession, LlamaText, SpecialTokensText } = llama
export const getLlama = (_options?: unknown) => llama.getLlama({ gpu: false, build: 'never', skipDownload: true, progressLogs: false, logger: () => {}, logLevel: llama.LlamaLogLevel.disabled, debug: false })
