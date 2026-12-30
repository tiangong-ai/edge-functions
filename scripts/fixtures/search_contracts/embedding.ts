import { observations } from './providers.ts';

export function generateEmbedding(_text: string, _options?: unknown): Promise<number[]> {
  observations.embeddingCalls += 1;
  return Promise.resolve([0.1, 0.2, 0.3]);
}
