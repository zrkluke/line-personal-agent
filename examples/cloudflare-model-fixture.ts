import { z } from 'zod';
import { lineActionData } from '../src/line-events.js';

const requestBody = z.object({
  model: z.literal('gpt-6-luna'),
  reasoning_effort: z.literal('none'),
  max_completion_tokens: z.literal(600),
  max_tokens: z.undefined().optional(),
  store: z.literal(false),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});

const postbackAction = z.strictObject({ type: z.literal('postback'), label: z.string().max(20), data: lineActionData });
const textMessage = z.strictObject({
  type: z.literal('text'), text: z.string().min(1).max(5000),
  quickReply: z.strictObject({ items: z.array(z.strictObject({
    type: z.literal('action'), action: postbackAction,
  })).min(1).max(13) }).optional(),
});
const cardText = z.strictObject({
  type: z.literal('text'), text: z.string().min(1), wrap: z.literal(true),
  weight: z.literal('bold').optional(), size: z.literal('sm').optional(),
});
const flexBubble = z.strictObject({
  type: z.literal('bubble'), size: z.literal('kilo'),
  body: z.strictObject({
    type: z.literal('box'), layout: z.literal('vertical'), spacing: z.literal('sm'),
    contents: z.array(cardText).min(1).max(2),
  }),
  footer: z.strictObject({
    type: z.literal('box'), layout: z.literal('vertical'),
    contents: z.tuple([z.strictObject({
      type: z.literal('button'), style: z.literal('secondary'), height: z.literal('sm'),
      action: postbackAction,
    })]),
  }),
});
const flexMessage = z.strictObject({
  type: z.literal('flex'), altText: z.string().min(1).max(400),
  contents: z.union([flexBubble, z.strictObject({ type: z.literal('carousel'),
    contents: z.array(flexBubble).min(2).max(12) })]),
});
const lineReplyRequest = z.strictObject({
  replyToken: z.string().regex(/^fixture-reply-[a-z-]+$/),
  messages: z.union([z.tuple([textMessage]), z.tuple([textMessage, flexMessage])]),
});

async function lineReply(request: Request) {
  if (request.method !== 'POST' || request.headers.get('authorization') !== 'Bearer fixture-line-access'
    || request.headers.get('content-type') !== 'application/json' || request.headers.has('x-line-retry-key')) {
    return new Response(null, { status: 403 });
  }
  const body = lineReplyRequest.parse(await request.json());
  console.log('TEST_LINE_REPLY ' + JSON.stringify(body));
  if (body.replyToken === 'fixture-reply-limited') return Response.json({ message: 'fixture LINE error' }, { status: 429 });
  if (body.replyToken === 'fixture-reply-ambiguous') return new Response(null, { status: 503 });
  return Response.json({}, { headers: { 'x-line-request-id': 'receipt-' + body.replyToken } });
}

const sampleLineFile = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0d, 0x0a]);

function lineFileContent(request: Request, url: URL) {
  if (request.method !== 'GET' || request.headers.get('authorization') !== 'Bearer fixture-line-access') {
    return new Response(null, { status: 403 });
  }
  const id = z.string().regex(/^\/v2\/bot\/message\/message-([a-z-]+)\/content$/).parse(url.pathname).split('/')[4];
  console.log('TEST_LINE_FILE ' + id);
  if (id === 'message-replacement-new') return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xfe, 0x81, 0x0d, 0x0a]));
  return ['message-archive-file', 'message-withdrawn-file', 'message-rejected-file',
    'message-paged-file', 'message-replacement-original', 'message-replacement-foreign',
    'message-replacement-extra', 'message-replacement-delayed', 'message-close-original',
    'message-close-next', 'message-close-after-replacement', 'message-registration-file',
    'message-registration-foreign-file', 'message-group-original', 'message-group-withdrawn'].includes(id ?? '')
    ? new Response(sampleLineFile) : new Response(null, { status: 404 });
}

let driveTokenCount = 0;
async function refreshDriveToken(request: Request) {
  if (request.method !== 'POST' || !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
    return new Response(null, { status: 403 });
  }
  const form = new URLSearchParams(await request.text());
  const settings = z.strictObject({
    client_id: z.literal('fixture-drive-client'),
    client_secret: z.literal('fixture-drive-client-secret'),
    grant_type: z.literal('refresh_token'),
    refresh_token: z.enum(['fixture-drive-refresh', 'fixture-revoked-refresh']),
  }).parse(Object.fromEntries(form));
  if (settings.refresh_token === 'fixture-revoked-refresh') {
    console.log('TEST_DRIVE_REFRESH_REJECTED');
    return Response.json({ error: 'invalid_grant', error_description: 'provider-private-drive-fixture' }, { status: 400 });
  }
  const generation = ++driveTokenCount;
  console.log('TEST_DRIVE_REFRESH ' + generation);
  return Response.json({ access_token: 'fixture-drive-access-' + generation, token_type: 'Bearer',
    expires_in: generation === 1 ? 1 : 3600, scope: 'https://www.googleapis.com/auth/drive.file' });
}

async function drive(request: Request, url: URL) {
  const generation = request.headers.get('authorization')?.match(/^Bearer fixture-drive-access-(\d+)$/)?.[1];
  if (!generation || Number(generation) !== driveTokenCount) return new Response(null, { status: 403 });
  console.log('TEST_DRIVE_AUTH ' + request.method + ' ' + generation);
  if (request.method === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
    const id = url.pathname.split('/').at(-1);
    z.string().regex(/^fixture-folder-[a-z]+$/).parse(id);
    z.literal('id,mimeType,shared,ownedByMe,trashed,driveId,capabilities(canAddChildren)').parse(url.searchParams.get('fields'));
    if (id === 'fixture-folder-slow' && generation === '2') return new Response(null, { status: 401 });
    console.log('TEST_DRIVE_FOLDER ' + id);
    if (id === 'fixture-folder-slow') await new Promise(resolve => setTimeout(resolve, 1500));
    return Response.json({ id, mimeType: 'application/vnd.google-apps.folder', trashed: false, ownedByMe: true,
      shared: id === 'fixture-folder-shared', capabilities: { canAddChildren: true } });
  }
  if (request.method !== 'POST' || url.pathname !== '/upload/drive/v3/files') return new Response(null, { status: 403 });
  z.literal('multipart').parse(url.searchParams.get('uploadType'));
  z.literal('true').parse(url.searchParams.get('ignoreDefaultVisibility'));
  z.literal('id,parents').parse(url.searchParams.get('fields'));
  const boundary = z.string().regex(/^[a-f0-9-]{36}$/).parse(
    request.headers.get('content-type')?.match(/^multipart\/related; boundary=(.+)$/)?.[1]);
  const wire = new Uint8Array(await request.arrayBuffer());
  const framed = new TextDecoder('latin1').decode(wire);
  const prefix = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`;
  const divider = `\r\n--${boundary}\r\n`;
  const suffix = `\r\n--${boundary}--\r\n`;
  if (!framed.startsWith(prefix) || !framed.endsWith(suffix)) throw new Error('Invalid multipart framing');
  const divideAt = framed.indexOf(divider, prefix.length);
  if (divideAt < 0) throw new Error('Missing multipart media');
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const metadata = z.strictObject({ name: z.string(), description: z.string(), mimeType: z.enum(['text/plain', 'application/octet-stream']),
    parents: z.tuple([z.string().regex(/^fixture-folder-[a-z]+$/)]),
    appProperties: z.strictObject({ operationKey: z.string().regex(/^[a-f0-9]{64}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  }).parse(JSON.parse(utf8.decode(wire.slice(prefix.length, divideAt))));
  const headerOffset = divideAt + divider.length;
  const mediaHeader = `Content-Type: ${metadata.mimeType}${metadata.mimeType === 'text/plain' ? '; charset=UTF-8' : ''}\r\n\r\n`;
  if (!framed.startsWith(mediaHeader, headerOffset)) throw new Error('Invalid multipart media header');
  const content = wire.slice(headerOffset + mediaHeader.length, wire.length - suffix.length);
  const [folder] = metadata.parents;
  if (metadata.mimeType === 'application/octet-stream') {
    console.log('TEST_DRIVE_BINARY ' + JSON.stringify({ metadata, bytes: Array.from(content) }));
  } else {
    console.log('TEST_DRIVE_UPLOAD ' + JSON.stringify({ metadata, excerpt: utf8.decode(content) }));
  }
  if (folder === 'fixture-folder-ambiguous') return new Response(null, { status: 503 });
  return Response.json({ id: 'receipt-' + folder, parents: metadata.parents });
}

function toolReply(name: string, args: unknown) {
  return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [
    { id: `fixture-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] }, finish_reason: 'tool_calls' }] });
}

export default {
  async fetch(request: Request) {
    if (request.url === 'https://api.line.me/v2/bot/message/reply') return lineReply(request);
    if (request.url === 'https://oauth2.googleapis.com/token') return refreshDriveToken(request);
    const url = new URL(request.url);
    if (url.origin === 'https://api-data.line.me') return lineFileContent(request, url);
    if (url.origin === 'https://www.googleapis.com') return drive(request, url);
    if (request.url === 'https://redirect.invalid/fixture') console.log('TEST_OPENAI_REDIRECT_FOLLOWED');
    if (request.url !== 'https://api.openai.com/v1/chat/completions' || request.method !== 'POST'
      || request.headers.get('authorization') !== 'Bearer fixture-openai-key') {
      return new Response('egress blocked', { status: 403 });
    }
    const { messages, tools } = requestBody.parse(await request.json());
    const text = z.string().parse(messages.find(message => message.role === 'user')?.content);
    console.log('TEST_OPENAI_REQUEST');
    const toolResults = messages.filter(message => message.role === 'tool').map(message => message.content);
    const reply = (name: string, args: unknown) => {
      if (!tools.some(tool => tool.function.name === name)) throw new Error('Expected model tool missing');
      return toolReply(name, args);
    };
    if (tools.some(tool => tool.function.name === 'guideRejection')) {
      if (tools.length !== 1) throw new Error('Rejection guidance must only have the guidance tool');
      const { reasons } = z.strictObject({ reasons: z.array(z.string()).min(1).max(3) }).parse(JSON.parse(text));
      if (reasons.length === 1 && reasons[0] === '不對') return reply('guideRejection', { decision: 'clarify' });
      if (reasons[0] === '不對' && reasons[1] === '選錯案件了') return reply('guideRejection', { decision: 'reselect' });
      if (reasons[0] === '附件缺頁，我會補傳完整版') return reply('guideRejection', { decision: 'replace' });
      throw new Error('Unexpected synthetic rejection reasons');
    }
    if (text === '模擬模型供應商限流') {
      return Response.json({ error: { message: 'provider-private-fixture' } }, { status: 429 });
    }
    if (text === '模擬模型供應商重新導向') return Response.redirect('https://redirect.invalid/fixture', 307);
    if (text.startsWith('歸檔')) {
      if (toolResults.length === 0) return reply('findCases', { query: 'case-a' });
      if (toolResults.length === 1 && String(toolResults[0]).includes('合成案件甲')) {
        return reply('readSource', { sourceId: 'source-a' });
      }
      if (toolResults.length === 2 && String(toolResults[1]).includes('合成來源摘錄')) {
        return reply('checkArchiveTarget', { sourceId: 'source-a', targetCaseId: 'case-a' });
      }
      throw new Error('Unexpected archive tool results');
    }
    if (text.startsWith('讀取')) {
      if (toolResults.length === 0) return reply('readSource', { sourceId: 'source-a' });
      if (toolResults.length === 1 && String(toolResults[0]).includes('合成來源摘錄')) {
        return reply('finishReply', { reply: { kind: 'answer', sourceId: 'source-a', version: 1 } });
      }
      throw new Error('Unexpected source tool results');
    }
    return reply('finishReply', { reply: { kind: 'ask' } });
  },
};
