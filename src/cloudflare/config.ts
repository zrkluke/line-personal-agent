import { z } from 'zod';
import { webhookConfig } from '../line-events.js';
import type { OpenAiBindings } from './openai-model.js';

export interface WorkerEnv extends OpenAiBindings {
  LINE_DESTINATION: string;
  LINE_PROVIDER_ID: string;
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  LINE_ACTORS: string;
  GOOGLE_DRIVE_ACCESS_TOKEN?: string;
  LINE_INBOX: {
    idFromName(name: string): object;
    get(id: object): { fetch(request: Request): Promise<Response> };
  };
}

const mappings = z.record(z.string(), z.string());

export function readChannel(env: WorkerEnv) {
  return webhookConfig.parse({
    destination: env.LINE_DESTINATION, providerId: env.LINE_PROVIDER_ID, channelSecret: env.LINE_CHANNEL_SECRET,
    actorsByLineUserId: new Map(Object.entries(mappings.parse(JSON.parse(env.LINE_ACTORS)))),
  });
}
