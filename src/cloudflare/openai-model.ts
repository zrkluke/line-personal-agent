import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';

const config = z.object({
  OPENAI_MODEL: z.string().trim().min(1),
  OPENAI_API_KEY: z.string().regex(/^[!-~]+$/),
});

export type OpenAiBindings = Partial<z.infer<typeof config>>;

const baseURL = 'https://api.openai.com/v1';

export function createOpenAiModel(bindings: OpenAiBindings) {
  const parsed = config.safeParse(bindings);
  if (!parsed.success) return;

  const { OPENAI_MODEL: model, OPENAI_API_KEY: apiKey } = parsed.data;
  return createOpenAICompatible({
    name: 'openai',
    baseURL,
    apiKey,
    transformRequestBody({ max_tokens, ...body }) {
      const request = { ...body, max_completion_tokens: max_tokens, store: false };
      return model === 'gpt-6-luna' ? { ...request, reasoning_effort: 'none' } : request;
    },
    async fetch(input, init) {
      const response = await fetch(input, { ...init, redirect: 'manual' });
      if (response.ok) return response;
      void response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status });
    },
  }).chatModel(model);
}
