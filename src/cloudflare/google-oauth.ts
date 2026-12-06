import { z } from 'zod';

export interface GoogleDriveBindings {
  GOOGLE_DRIVE_ACCESS_TOKEN?: string;
  GOOGLE_DRIVE_REFRESH_TOKEN?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
}

const credential = z.string().regex(/^[!-~]+$/);
const driveScope = 'https://www.googleapis.com/auth/drive.file';
const refreshCredentials = z.object({
  client_id: credential,
  client_secret: credential,
  refresh_token: credential,
});
const tokenResponse = z.object({
  access_token: credential,
  expires_in: z.int().positive(),
  token_type: z.string().regex(/^bearer$/i),
  scope: z.literal(driveScope).optional(),
});

export interface DriveAccess {
  get(): Promise<string | undefined>;
  invalidate(token: string): boolean;
}

export function createDriveAccess(env: GoogleDriveBindings, now = Date.now): DriveAccess | undefined {
  if (!env.GOOGLE_DRIVE_REFRESH_TOKEN) {
    const token = credential.safeParse(env.GOOGLE_DRIVE_ACCESS_TOKEN);
    if (token.success) return { get: async () => token.data, invalidate: () => false };
    return;
  }

  const config = refreshCredentials.safeParse({
    client_id: env.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh_token: env.GOOGLE_DRIVE_REFRESH_TOKEN,
  });
  if (!config.success) return;
  const body = new URLSearchParams({ ...config.data, grant_type: 'refresh_token' });
  let cached: { token: string; refreshAfter: number } | undefined;
  let pending: Promise<string | undefined> | undefined;

  async function refresh() {
    try {
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      const result = tokenResponse.safeParse(await response.json());
      if (!result.success) return;
      const { access_token: token, expires_in: expiresIn } = result.data;
      const ttl = expiresIn * 1_000;
      cached = { token, refreshAfter: now() + ttl - Math.min(ttl / 10, 60_000) };
      return token;
    } catch {
      return;
    }
  }

  return {
    async get() {
      if (cached && now() < cached.refreshAfter) return cached.token;
      pending ??= refresh().finally(() => { pending = undefined; });
      return pending;
    },
    invalidate(token) {
      if (cached?.token === token) cached = undefined;
      return true;
    },
  };
}
