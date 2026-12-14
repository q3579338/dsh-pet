import type { AiRequest, AiTransportEvent } from '../ai-transport.ts';
import type { DiscoveredModel } from '../ai-provider/types.ts';
import { ChatGPTFailure, SIWC_RESOURCE, type ChatGPTAccount } from './account.ts';
import { CHATGPT_EFFORTS, type ChatGPTEffort } from './effort.ts';

export async function chatGPTModels(account: ChatGPTAccount, fetcher: typeof fetch): Promise<DiscoveredModel[]> {
  const signal = AbortSignal.any([account.signal(), AbortSignal.timeout(12000)]);
  const access = await account.access(signal);
  const response = await fetcher(SIWC_RESOURCE + '/models', {
    redirect: 'error',
    signal,
    headers: { Authorization: 'Bearer ' + access },
  });
  if (response.status === 401 || response.status === 403)
    throw new ChatGPTFailure('ChatGPT 授权无法使用，请在设置中重新连接并检查套餐权限。');
  if (!response.ok) throw new ChatGPTFailure('暂时无法读取 ChatGPT 账号的模型。');
  const data = (await response.json()) as { models?: Array<Record<string, unknown>> };
  signal.throwIfAborted();
  const models: DiscoveredModel[] = [];
  for (const row of Array.isArray(data.models) ? data.models.slice(0, 500) : []) {
    if (!row || row.visibility !== 'list' || typeof row.slug !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/u.test(row.slug))
      continue;
    const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : [];
    const efforts = new Set<ChatGPTEffort>();
    for (const level of levels) {
      const effort: unknown = typeof level === 'object' && level ? level.effort : level;
      if (CHATGPT_EFFORTS.includes(effort as ChatGPTEffort)) efforts.add(effort as ChatGPTEffort);
    }
    models.push({
      id: row.slug,
      name: typeof row.display_name === 'string' ? row.display_name.slice(0, 150) : row.slug,
      ...(levels.length ? { efforts: [...efforts] } : {}),
    });
  }
  return models;
}

function failure(code?: string | null, status?: number): ChatGPTFailure {
  if (code === 'subscription_sharing_usage_limit_exceeded' || status === 429)
    return new ChatGPTFailure('ChatGPT 账号本次可用额度已达上限，请在 ChatGPT 用量中查看。');
  if (code === 'subscription_sharing_usage_unavailable' || status === 401 || status === 403)
    return new ChatGPTFailure('ChatGPT 套餐授权暂不可用，请查看账号权限或重新连接。');
  if (status === 400 || status === 404)
    return new ChatGPTFailure('请从账号目录重新选择模型，或把思考档位改为「跟随模型默认」。');
  return new ChatGPTFailure('ChatGPT 回复未完成，请重试。');
}

export async function* chatGPTTextStream(
  account: ChatGPTAccount,
  model: string,
  effort: ChatGPTEffort | undefined,
  request: AiRequest,
  signal: AbortSignal,
  fetcher: typeof fetch,
): AsyncIterable<AiTransportEvent> {
  signal = AbortSignal.any([signal, account.signal()]);
  const access = await account.access(signal);
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({
    apiKey: access,
    baseURL: SIWC_RESOURCE,
    organization: null,
    project: null,
    webhookSecret: null,
    maxRetries: 0,
    logLevel: 'off',
    fetch: (url, init) => {
      if (String(url) !== SIWC_RESOURCE + '/responses') throw new Error('Unexpected ChatGPT endpoint.');
      return fetcher(url, {
        method: 'POST',
        body: init?.body,
        signal: init?.signal,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      });
    },
  });
  let completed = false;
  try {
    const stream = await client.responses.create(
      {
        model,
        input: request.messages,
        ...(request.system ? { instructions: request.system } : {}),
        ...(effort && effort !== 'default' ? { reasoning: { effort } } : {}),
        stream: true,
        store: false,
      },
      { signal },
    );
    for await (const event of stream) {
      signal.throwIfAborted();
      if (event.type === 'response.output_text.delta') yield { text: event.delta };
      if (event.type === 'response.refusal.delta') yield { refusal: true };
      if (event.type === 'response.failed') throw failure(event.response.error?.code);
      if (event.type === 'response.incomplete' || event.type === 'error')
        throw failure(event.type === 'error' ? event.code : undefined);
      if (event.type === 'response.completed') completed = true;
    }
    if (!completed) throw failure();
  } catch (error) {
    if (error instanceof ChatGPTFailure) throw error;
    if (error instanceof OpenAI.APIError) throw failure(error.code, error.status);
    throw failure();
  }
}
