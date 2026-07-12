# AI Model Strategy

The current model policy for the repo. The single runtime source of truth for model order is
[`../shared/models.ts`](../shared/models.ts).

## Model order

Chat and fit analysis share one ordered fallback chain:

| Role     | Model ID                                  | Notes                                |
| -------- | ----------------------------------------- | ------------------------------------ |
| Primary  | `google-ai-studio/gemini-3.1-flash-lite`  | Default across chat and fit analysis |
| Fallback | `google-ai-studio/gemini-3-flash-preview` | Shared backup                        |

`FIT_ANALYSIS_MODELS` intentionally reuses the same ids as chat. To change the order or ids within
the current provider, edit `shared/models.ts`. Switching to a non-Google provider also needs adapter
work in [`../worker/model-utils.ts`](../worker/model-utils.ts).

## Two transport paths, one SDK

Both paths go through the Cloudflare AI Gateway (`CF_AI_BASE_URL` locator) using the AI SDK, but they
deliberately differ:

- **Chat** ([`../worker/routes/chat-routes.ts`](../worker/routes/chat-routes.ts)) uses the AI Gateway
  text path on the **native Google provider wire**. The unified/compat adapter drops Gemini thought
  signatures on tool continuations, which made multi-step tool calls fail, so chat avoids it.
- **Fit** ([`../worker/routes/ai-routes.ts`](../worker/routes/ai-routes.ts)) uses the AI Gateway
  `gateway-chat` **structured path** on the compat wire, sending provider-side `json_schema` and
  staying strict against [`../shared/fit-analysis.ts`](../shared/fit-analysis.ts). Single-shot
  generation is unaffected by the thought-signature issue, and native Google's
  JSON-Schema-to-OpenAPI conversion would regress the strict fit schema. The one-shot route keeps
  app-side fallback and `maxRetries: 0`.

`CF_AI_API_KEY` is the live auth surface for both.

## Related docs

- AI transport in the whole-system map: [architecture.md](./architecture.md)
- Fit-analysis structured-output contract: [structured-output-prompt-guidelines.md](./structured-output-prompt-guidelines.md)
