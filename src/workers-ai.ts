import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';

export const workersAiModel = '@cf/google/gemma-4-26b-a4b-it';
export const workersAiModelSchema = z.enum([
  workersAiModel,
  '@cf/zai-org/glm-4.7-flash',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
]);
const configSchema = z.object({
  accountId: z.string().regex(/^[a-f\d]{32}$/i),
  token: z.string().regex(/^[!-~]+$/),
  model: workersAiModelSchema.default(workersAiModel),
});
const maxAttempts = 20;

type StopReason = 'invalid-request' | 'budget' | 'http' | 'network' | 'timeout';
type Transport = { state: 'active' } | { state: 'stopped'; reason: StopReason };

const wireFinish = z.enum(['stop', 'tool_calls', 'length', 'content_filter', 'content-filter']);
const wireChoice = z.object({
  choices: z.array(z.object({ finish_reason: z.unknown(), message: z.object({ content: z.unknown() }).optional() })),
});

function textFormat(content: unknown) {
  if (content === null) return 'empty';
  if (typeof content !== 'string') return 'unknown';
  if (!content.trim()) return 'empty';
  try {
    JSON.parse(content);
    return 'json';
  } catch {
    return 'text';
  }
}

function describeReply(body: ArrayBuffer) {
  try {
    const choice = wireChoice.parse(JSON.parse(new TextDecoder().decode(body))).choices[0];
    const reason = wireFinish.safeParse(choice?.finish_reason);
    const finishReason = reason.success ? reason.data : 'other';
    return { finishReason: finishReason === 'content_filter' ? 'content-filter' : finishReason,
      textFormat: textFormat(choice?.message?.content) };
  } catch {
    return { finishReason: 'other', textFormat: 'unknown' };
  }
}

export function createWorkersAiRun(config: unknown, transport: typeof fetch = fetch) {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) throw new Error('invalid-config');
  const { accountId, token, model } = parsed.data;
  const requestBody = z.looseObject({ model: z.literal(model) });
  const baseURL = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
  const endpoint = `${baseURL}/chat/completions`;
  let state: Transport = { state: 'active' };
  let attempts = 0;
  const httpStatuses: number[] = [];
  const responses: ReturnType<typeof describeReply>[] = [];

  function stop(reason: StopReason) {
    if (state.state === 'active') state = { state: 'stopped', reason };
    return new Error(state.reason);
  }

  const guardedFetch: typeof fetch = async (input, init) => {
    if (state.state === 'stopped') throw new Error(state.reason);
    if (String(input) !== endpoint || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw stop('invalid-request');
    }
    let requestPayload: z.infer<typeof requestBody>;
    try {
      requestPayload = requestBody.parse(JSON.parse(init.body));
    } catch {
      throw stop('invalid-request');
    }
    if (attempts >= maxAttempts) throw stop('budget');
    const signal = init.signal;
    if (signal?.aborted) throw stop('timeout');
    const onAbort = () => { stop('timeout'); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      attempts++;
      const response = await transport(endpoint, { ...init, headers, redirect: 'error',
        body: JSON.stringify({ ...requestPayload, chat_template_kwargs: { enable_thinking: false } }),
      });
      httpStatuses.push(response.status);
      if (!response.ok) {
        const error = stop('http');
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      const body = await response.arrayBuffer();
      if (signal?.aborted) throw stop('timeout');
      responses.push(describeReply(body));
      return new Response(response.body === null ? null : body, {
        status: response.status, headers: { 'content-type': 'application/json' },
      });
    } catch {
      throw stop(signal?.aborted ? 'timeout' : 'network');
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };

  const provider = createOpenAICompatible({ name: 'workers-ai', baseURL, fetch: guardedFetch });
  return {
    model: provider.chatModel(model),
    diagnostics: () => ({ ...state, attempts, httpStatuses: [...httpStatuses],
      responses: responses.map(reply => ({ ...reply })) }),
  };
}
