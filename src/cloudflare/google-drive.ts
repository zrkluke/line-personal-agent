import { z } from 'zod';
import type { archiveResult, OperationKey, Source } from '../domain.js';

const accessToken = z.string().regex(/^[!-~]+$/);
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
const unknown = { state: 'unknown', detail: '未取得可確認的 Google Drive 歸檔回執' } as const;

export type DriveArchiveOutcome = z.infer<typeof archiveResult> | { state: 'blocked'; detail: string };

type DriveArchive = (
  key: OperationKey, destination: string, revalidate: () => Source | undefined,
) => Promise<DriveArchiveOutcome>;

export function createDriveArchive(secret: string | undefined): DriveArchive | undefined {
  const token = accessToken.safeParse(secret);
  if (!token.success) return;
  const authorization = `Bearer ${token.data}`;

  return async (key, destination, revalidate) => {
    if (!fileId.safeParse(destination).success) return invalidFolder;
    const signal = AbortSignal.timeout(10_000);
    try {
      const fields = 'id,mimeType,shared,ownedByMe,trashed,driveId,capabilities(canAddChildren)';
      const response = await fetch(`${files}/${destination}?fields=${encodeURIComponent(fields)}`, {
        signal, redirect: 'manual', headers: { authorization },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return unavailableFolder;
      }
      const folder = folderMetadata.safeParse(await response.json());
      if (!folder.success || folder.data.id !== destination) return invalidFolder;
    } catch {
      return unavailableFolder;
    }

    const source = revalidate();
    if (!source) return { state: 'blocked', detail: '歸檔送出前的批准、權限或來源版本已失效' };
    const metadata = {
      name: `來源摘錄-${source.sourceId}-v${source.version}.txt`,
      description: `案件 ${source.caseId}，來源 ${source.sourceId} 第 ${source.version} 版摘錄`,
      mimeType: 'text/plain',
      parents: [destination],
      appProperties: { operationKey: key },
    };
    const boundary = crypto.randomUUID();
    const body = [
      '--' + boundary, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata),
      '--' + boundary, 'Content-Type: text/plain; charset=UTF-8', '', source.excerpt,
      '--' + boundary + '--', '',
    ].join('\r\n');

    try {
      const response = await fetch(upload, {
        method: 'POST', signal, redirect: 'manual',
        headers: { authorization, 'content-type': `multipart/related; boundary=${boundary}` },
        body,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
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
