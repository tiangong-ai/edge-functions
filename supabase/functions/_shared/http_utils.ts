import { corsHeaders } from './cors.ts';

export const MAX_TOP_K = 100;
export const MAX_EXT_K = 20;

export class RequestValidationError extends Error {}

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  headers.set('Content-Type', 'application/json');

  return new Response(JSON.stringify(body), {
    ...init,
    headers,
  });
}

export async function parseJsonObject(req: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    throw new RequestValidationError('Request body must be valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RequestValidationError('Request body must be a JSON object.');
  }

  return parsed as Record<string, unknown>;
}

export function normalizeRequiredString(rawValue: unknown, fieldName: string): string {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw new RequestValidationError(`\`${fieldName}\` must be a non-empty string.`);
  }

  return rawValue.trim();
}

export function normalizeBoundedInteger(
  rawValue: unknown,
  options: {
    defaultValue: number;
    min: number;
    max: number;
    fieldName: string;
  },
): number {
  const { defaultValue, min, max, fieldName } = options;
  if (rawValue === undefined || rawValue === null) {
    return defaultValue;
  }

  let value: number;
  if (typeof rawValue === 'number') {
    value = rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new RequestValidationError(
        `\`${fieldName}\` must be an integer between ${min} and ${max}.`,
      );
    }
    value = Number(trimmed);
  } else {
    throw new RequestValidationError(
      `\`${fieldName}\` must be an integer between ${min} and ${max}.`,
    );
  }

  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RequestValidationError(
      `\`${fieldName}\` must be an integer between ${min} and ${max}.`,
    );
  }

  return value;
}
