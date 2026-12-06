import { z } from 'zod';
import type { archiveResult, OperationKey, Source } from '../domain.js';
import type { DriveAccess } from './google-oauth.js';

const fileId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const folderMetadata = z.object({
  id: fileId,
  mimeType: z.literal('application/vnd.google-apps.folder'),
  shared: z.literal(false),
  ownedByMe: z.literal(true),
  trashed: z.literal(false),
  driveId: z.undefined().optional(),
  capabilities: z.object({ canAddChildren: z.literal(true) }),
});
const createdFile = z.object({ id: fileId, parents: z.tuple([fileId]) });
const files = 'https://www.googleapis.com/drive/v3/files';
const upload = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ignoreDefaultVisibility=true&fields=id%2Cparents';
const rejectedStatuses = new Set([400, 401, 403, 404, 429]);
const invalidFolder = { state: 'blocked', detail: 'Google Drive 目的地須為可寫入的私人資料夾' } as const;
const unavailableFolder = { state: 'blocked', detail: '無法確認 Google Drive 目的地或憑證' } as const;
const unavailableCredential = { state: 'blocked', detail: '無法更新 Google OAuth 權杖，請檢查 Google 授權' } as const;
const unknown = { state: 'unknown', detail: '未取得可確認的 Google Drive 歸檔回執' } as const;

export type DriveArchiveOutcome = z.infer<typeof archiveResult> | { state: 'blocked'; detail: string };
export type DriveUpload =
  | { kind: 'excerpt'; source: Source }
  | { kind: 'file'; source: Source; name: string; digest: string; bytes: Uint8Array };

type DriveArchive = (
  key: OperationKey, destination: string, revalidate: () => DriveUpload | undefined,
) => Promise<DriveArchiveOutcome>;

export function createDriveArchive(access: DriveAccess | undefined): DriveArchive | undefined {
  if (!access) return;

  return async (key, destination, revalidate) => {
    if (!fileId.safeParse(destination).success) return invalidFolder;
    let token = await access.get();
    if (!token) return unavailableCredential;
    const signal = AbortSignal.timeout(10_000);
    const fields = 'id,mimeType,shared,ownedByMe,trashed,driveId,capabilities(canAddChildren)';
    const folderUrl = `${files}/${destination}?fields=${encodeURIComponent(fields)}`;
    const readFolder = (credential: string) => fetch(folderUrl, {
      signal, redirect: 'manual', headers: { authorization: `Bearer ${credential}` },
    });
    try {
      let response = await readFolder(token);
      if (response.status === 401 && access.invalidate(token)) {
        void response.body?.cancel().catch(() => {});
        const renewed = await access.get();
        if (!renewed) return unavailableCredential;
        token = renewed;
        response = await readFolder(token);
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 401) access.invalidate(token);
        return unavailableFolder;
      }
      const folder = folderMetadata.safeParse(await response.json());
      if (!folder.success || folder.data.id !== destination) return invalidFolder;
    } catch {
      return unavailableFolder;
    }

    const payload = revalidate();
    if (!payload) return { state: 'blocked', detail: '歸檔送出前的批准、權限或來源版本已失效' };
    const { source } = payload;
    const mimeType = payload.kind === 'file' ? 'application/octet-stream' : 'text/plain';
    const metadata = {
      name: payload.kind === 'file' ? payload.name : `來源摘錄-${source.sourceId}-v${source.version}.txt`,
      description: `案件 ${source.caseId}，來源 ${source.sourceId} 第 ${source.version} 版${payload.kind === 'file' ? '原檔' : '摘錄'}`,
      mimeType,
      parents: [destination],
      appProperties: payload.kind === 'file' ? { operationKey: key, sha256: payload.digest } : { operationKey: key },
    };
    const boundary = crypto.randomUUID();
    const beginning = [
      '--' + boundary, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata),
      '--' + boundary, `Content-Type: ${mimeType}${payload.kind === 'excerpt' ? '; charset=UTF-8' : ''}`, '', '',
    ].join('\r\n');
    const ending = `\r\n--${boundary}--\r\n`;
    const body = payload.kind === 'file' ? new Blob([beginning, Uint8Array.from(payload.bytes), ending])
      : beginning + source.excerpt + ending;

    try {
      const response = await fetch(upload, {
        method: 'POST', signal, redirect: 'manual',
        headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` },
        body,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 401) access.invalidate(token);
        return rejectedStatuses.has(response.status) ? { state: 'blocked', detail: 'Google Drive 拒絕建立檔案' } : unknown;
      }
      const receipt = createdFile.safeParse(await response.json());
      if (receipt.success && receipt.data.parents[0] === destination) {
        return { state: 'succeeded', receipt: receipt.data.id };
      }
    } catch {
      return unknown;
    }
    return unknown;
  };
}
