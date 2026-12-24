import Anthropic from '@anthropic-ai/sdk';
import { ThinkerUnavailable } from './core/dream';
import type { ModelRequest, Thinker } from './core/ports';
import { toBase64 } from './core/text';

const MODEL = 'claude-opus-5-6';
/** US dollars per million tokens: input, output. */
const PRICES: Record<string, [number, number]> = { 'claude-opus-5-6': [4, 20], 'claude-opus-5-5': [4, 20], 'claude-opus-4-8': [5, 25] };

/** Background thinking with Claude. Never used while answering a lookup. */
export function claudeThinker(apiKey: () => Promise<string>): Thinker {
  return {
    async think(request: ModelRequest) {
      const client = new Anthropic({ apiKey: await apiKey() });
      const content: Anthropic.Beta.BetaContentBlockParam[] = [
        ...(request.pdf ? [{ type: 'document' as const, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: toBase64(request.pdf) } }] : []),
        ...(request.images ?? []).map((image) => ({
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: image.mime as 'image/jpeg', data: toBase64(image.data) },
        })),
        { type: 'text', text: request.prompt },
      ];
      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await client.beta.messages
          .stream({
            model: MODEL,
            max_tokens: request.maxTokens,
            system: request.system,
            messages: [{ role: 'user', content }],
            output_config: { effort: 'medium', ...(request.schema ? { format: { type: 'json_schema' as const, schema: request.schema } } : {}) },
            // If a safety filter wrongly declines private notes, another Claude model answers instead.
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
          })
          .finalMessage();
      } catch (error) {
        if (error instanceof Anthropic.APIConnectionError) throw new ThinkerUnavailable(`Claude could not be reached: ${error.message}`);
        if (error instanceof Anthropic.APIError && (!error.status || [401, 402, 403, 408, 429].includes(error.status) || error.status >= 500 || /credit balance|usage limit/i.test(error.message))) {
          throw new ThinkerUnavailable(`Claude is unavailable (${error.status ?? 'stream error'}): ${error.message}`);
        }
        throw error;
      }
      if (message.stop_reason !== 'end_turn') throw new Error(`Claude stopped early: ${message.stop_reason}`);
      const { usage } = message;
      const inputTokens = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
      const [input, output] = PRICES[message.model] ?? [5, 25];
      return {
        text: message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
        usage: { model: message.model, inputTokens, outputTokens: usage.output_tokens, costUsd: (inputTokens * input + usage.output_tokens * output) / 1e6 },
      };
    },
  };
}
