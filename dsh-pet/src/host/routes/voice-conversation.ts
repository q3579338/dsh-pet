/** 连续自定义语音的本地路由，沿用宿主访问鉴权与请求体上限。 */
import { isCodexVoiceSpeed } from '../../shared/voice-conversation.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import type { RouteResult } from '../http.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from './result.ts';

/** 不认识的路径交回原生语音路由。 */
export async function handleConversationRoutes(
  deps: PetRouteDeps,
  input: RouteInput,
): Promise<RouteResult | undefined> {
  if (!input.rest.startsWith('voice/conversation/')) return undefined;
  const service = deps.voiceConversation,
    action = input.rest.slice('voice/conversation/'.length);
  if (!service) return failResult('unsupported', '当前模式没有启用自定义语音。');
  if (action === 'options') return input.method === 'GET' ? okResult(service.options()) : methodNotAllowed();
  if (action === 'events') {
    if (input.method !== 'GET') return methodNotAllowed();
    const id = input.url.searchParams.get('sessionId');
    if (!id || !/^[\w-]{1,80}$/u.test(id) || !service.touch(id)) return failResult('bad-request', '语音会话已结束。');
    return {
      kind: 'stream',
      contentType: 'application/x-ndjson',
      stream: service.events(id, input.signal),
      dispose: () => service.stop(id),
    };
  }
  if (!['start', 'audio', 'end', 'interrupt', 'touch', 'stop'].includes(action))
    return failResult('bad-request', '未知的语音操作。');
  if (input.method !== 'POST') return methodNotAllowed();
  let value: Record<string, unknown>;
  try {
    const parsed = JSON.parse(input.body ?? 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return failResult('bad-request', '语音参数无效。');
    value = parsed;
  } catch {
    return invalidJson();
  }
  if (action === 'start') {
    if (typeof value.petId !== 'string' || value.petId.length > 200 || typeof value.styleId !== 'string')
      return failResult('bad-request', '缺少桌宠或音色。');
    if (value.speed !== undefined && (value.source !== 'codex' || !isCodexVoiceSpeed(value.speed)))
      return failResult('bad-request', '请为 Codex 自定义语音选择 Fast 或标准档。');
    if (value.source !== undefined || value.model !== undefined) {
      const selected = service.options();
      if (
        (value.source !== undefined && value.source !== selected.source) ||
        (value.model !== undefined && value.model !== selected.model)
      )
        return failResult('bad-request', '连接来源或语音模型已切换，请重新开始语音。');
    }
    return okResult(await service.start(value.petId, value.styleId, input.signal, value.speed));
  }
  if (typeof value.sessionId !== 'string' || !/^[\w-]{1,80}$/u.test(value.sessionId))
    return failResult('bad-request', '语音会话编号无效。');
  try {
    const id = value.sessionId;
    if (action === 'stop') service.stop(id);
    if (action === 'touch') return okResult({ ok: service.touch(id) });
    if (action === 'interrupt') service.interrupt(id);
    if (action === 'audio' || (action === 'end' && value.audio !== undefined)) {
      if (typeof value.audio !== 'string') return failResult('bad-request', '语音片段无效。');
      await service.audio(id, value.utterance as number, value.sequence as number, value.audio);
    }
    if (action === 'end') service.end(id, value.utterance as number);
    return okResult({ ok: true });
  } catch {
    return failResult('bad-request', '语音片段未能送达，请结束后重新开始。');
  }
}
