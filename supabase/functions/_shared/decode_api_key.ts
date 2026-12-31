export interface Credentials {
  email: string;
  password: string;
}

function decodeApiKey(apiKey: string): Credentials | null {
  if (!apiKey) return null;

  try {
    const parsed: unknown = JSON.parse(atob(apiKey));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const { email, password } = parsed as Record<string, unknown>;
    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
      return null;
    }

    return { email, password };
  } catch (_error) {
    return null;
  }
}

export default decodeApiKey;
