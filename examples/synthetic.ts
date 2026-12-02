import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import { MockLanguageModelV4 } from 'ai/test';

export function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO cases VALUES ('case-a','範例客戶甲・文件案','fake-folder-a'),
                            ('case-b','範例客戶甲・契約案','fake-folder-b'),
                            ('case-private','合成機密案','fake-folder-private');
    INSERT INTO case_access VALUES ('lawyer-a','case-a'),('lawyer-a','case-b'),('lawyer-b','case-a');
    INSERT INTO sources VALUES ('source-a','case-a',1,'合成補件提及文件案的收據。',1),
                               ('source-extra','case-a',1,'另一份合成文件。',1),
                               ('source-private','case-private',1,'合成限制資料。',1);
    INSERT INTO source_access VALUES ('lawyer-a','source-a'),('lawyer-b','source-a'),
                                     ('lawyer-a','source-private');
  `);
}

export const archiveArgs = { reason: '合成補件註明文件案。' };

export function call(toolName: string, input: unknown) {
  return { type: 'tool-call', toolName, toolCallId: randomUUID(), input: JSON.stringify(input) } as const;
}

export function step(...content: LanguageModelV4GenerateResult['content']): LanguageModelV4GenerateResult {
  return {
    content, warnings: [],
    finishReason: { unified: content.some(c => c.type === 'tool-call') ? 'tool-calls' : 'stop', raw: undefined },
    usage: {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    },
  };
}

export const find = () => step(call('findCases', { query: '範例客戶甲' }));
export const read = () => step(call('readSource', { sourceId: 'source-a' }));
export const check = (targetCaseId = 'case-a') => step(call('checkArchiveTarget', { sourceId: 'source-a', targetCaseId }));
export const suggest = () => step(call('proposeArchive', archiveArgs));
export const finishReply = (reply: unknown) => step(call('finishReply', { reply }));
export const askStep = () => finishReply({ kind: 'ask' });
export const textStep = (text: string) => step({ type: 'text', text });
export const script = (...steps: LanguageModelV4GenerateResult[]) => new MockLanguageModelV4({ doGenerate: steps });
