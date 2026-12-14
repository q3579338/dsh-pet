/** Local Sign in with ChatGPT client for ChatGPT plan usage. */
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { writePrivateJson } from '../ai-storage.ts';

const ISSUER = 'https://auth.openai.com';
export const SIWC_RESOURCE = 'https://api.openai.com/v1';
const DIRECT = 'chatgpt.tokens.use.direct';
const SCOPES = 'openid profile email offline_access resource.invoke ' + DIRECT;
const CALLBACK = '/auth/callback';
const SECRET = z
  .string()
  .min(1)
  .max(32768)
  .regex(/^[!-~]+$/u);
const CLIENT = z
  .string()
  .max(256)
  .regex(/^oaiapp_[A-Za-z0-9_-]+$/u);
const credential = z.object({
  access: SECRET,
  refresh: SECRET,
  identity: SECRET,
  expires: z.number().finite(),
  scopes: z.string().max(2048),
});
const account = z.object({
  client: CLIENT,
  subject: z.string().min(1).max(512),
  email: z.string().max(320),
  tokens: credential.optional(),
});
const stateSchema = z.object({
  host: z.string().regex(/^urn:uuid:[a-f0-9-]{36}$/u),
  active: CLIENT.optional(),
  accounts: z.array(account),
});
type Account = z.infer<typeof account>;
type State = z.infer<typeof stateSchema>;
type Tokens = z.infer<typeof credential>;
type Attempt = {
  callback: Server;
  timeout?: ReturnType<typeof setTimeout>;
  cancel: AbortController;
  used: boolean;
};
export class ChatGPTFailure extends Error {}

interface Options {
  home: string;
  storageAvailable(): boolean;
  encrypt(text: string): Buffer;
  decrypt(bytes: Buffer): string;
  openBrowser(url: string): Promise<void>;
  fetcher?: typeof fetch;
}

function randomValue() {
  return randomBytes(32).toString('base64url');
}

export function hasPlanScope(scope: string): boolean {
  const scopes = scope.split(/\s+/u);
  return scopes.includes(DIRECT) && scopes.includes('resource.invoke');
}

async function loadIdentity(transport: typeof fetch, jwt: string, client: string, nonce: string, signal: AbortSignal) {
  const parts = jwt.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))) throw new Error();
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  const header = decode(parts[0]);
  const identity = decode(parts[1]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error();
  const response = await transport(ISSUER + '/.well-known/jwks.json', { redirect: 'error', signal });
  if (!response.ok) throw new Error();
  const jwks = (await response.json()) as { keys?: (JsonWebKey & { kid?: string; use?: string; alg?: string })[] };
  const keys = jwks.keys?.filter(
    (key) =>
      key.kid === header.kid &&
      key.kty === 'RSA' &&
      (!key.use || key.use === 'sig') &&
      (!key.alg || key.alg === 'RS256'),
  );
  if (
    keys?.length !== 1 ||
    !verify(
      'RSA-SHA256',
      Buffer.from(parts[0] + '.' + parts[1]),
      createPublicKey({ key: keys[0], format: 'jwk' }),
      Buffer.from(parts[2], 'base64url'),
    )
  )
    throw new Error();
  const audience = Array.isArray(identity.aud) ? identity.aud : [identity.aud];
  const now = Date.now() / 1000;
  if (
    identity.iss !== ISSUER ||
    !audience.includes(client) ||
    (audience.length > 1 && identity.azp !== client) ||
    (identity.azp !== undefined && identity.azp !== client) ||
    !Number.isFinite(identity.exp) ||
    identity.exp <= now ||
    (identity.nbf !== undefined && (!Number.isFinite(identity.nbf) || identity.nbf > now + 60)) ||
    identity.nonce !== nonce ||
    typeof identity.sub !== 'string' ||
    !identity.sub
  )
    throw new Error();
  return { subject: identity.sub as string, email: typeof identity.email === 'string' ? identity.email : '' };
}

export function createChatGPTAccount(options: Options) {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const file = join(options.home, 'dsh-pet', 'chatgpt-oauth.json');
  let current: State = { host: 'urn:uuid:' + randomUUID(), accounts: [] };
  let storageBlocked = false;
  let loaded = false;
  const load = () => {
    if (loaded || !options.storageAvailable()) return;
    loaded = true;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
      const encrypted = JSON.parse(readFileSync(file, 'utf8')) as string;
      current = stateSchema.parse(JSON.parse(options.decrypt(Buffer.from(encrypted, 'base64'))));
    } catch (error) {
      storageBlocked = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  };
  let attempt: Attempt | undefined;
  const refreshing = new Map<string, Promise<string>>();
  let disconnecting = false;
  let disposed = false;
  let session = new AbortController();
  const stopSession = () => {
    session.abort();
    session = new AbortController();
  };
  let message = '';
  const active = () => {
    load();
    return current.accounts.find((record) => record.client === current.active);
  };
  const available = () => {
    load();
    return !disposed && !storageBlocked && options.storageAvailable();
  };
  const status = () => ({
    available: available(),
    pending: Boolean(attempt) || disconnecting,
    connected: Boolean(active()?.tokens) && !disconnecting && !disposed && !storageBlocked,
    active: active()?.client ?? '',
    accounts: current.accounts.map(({ client, email }, index) => ({
      id: client,
      label: email || 'ChatGPT ' + (index + 1),
    })),
    message: storageBlocked ? '无法读取本机 ChatGPT 授权存储。' : message,
  });
  const persist = (next: State) => {
    if (!available()) throw new ChatGPTFailure('本机无法加密保存 ChatGPT 授权。');
    const normal = stateSchema.parse(next);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writePrivateJson(file, options.encrypt(JSON.stringify(normal)).toString('base64'));
    current = normal;
  };
  const replace = (entry: Account, activate: boolean) => {
    const exists = current.accounts.some(({ client }) => client === entry.client);
    persist({
      ...current,
      active: activate ? entry.client : current.active,
      accounts: exists
        ? current.accounts.map((row) => (row.client === entry.client ? entry : row))
        : [...current.accounts, entry],
    });
  };
  const close = (pending: Attempt) => {
    if (attempt !== pending) return;
    attempt = undefined;
    clearTimeout(pending.timeout);
    pending.cancel.abort();
    pending.callback.close();
    pending.callback.closeIdleConnections();
  };
  const exchange = async (params: Record<string, string>, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(12000);
    const response = await fetcher(ISSUER + '/api/accounts/oauth/token', {
      method: 'POST',
      redirect: 'error',
      body: new URLSearchParams({ ...params, resource: SIWC_RESOURCE }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      if (body.error === 'invalid_grant') throw new ChatGPTFailure('ChatGPT 授权已失效，请重新登录。');
      throw new ChatGPTFailure('ChatGPT 暂时无法完成授权，请稍后重试。');
    }
    return body;
  };
  const tokens = (raw: Record<string, unknown>, old?: Tokens): Tokens => {
    if (
      typeof raw.token_type !== 'string' ||
      raw.token_type.toLowerCase() !== 'bearer' ||
      typeof raw.expires_in !== 'number' ||
      !Number.isFinite(raw.expires_in) ||
      raw.expires_in <= 0
    )
      throw new ChatGPTFailure('ChatGPT 返回的授权未能验证。');
    const result = credential.safeParse({
      access: raw.access_token,
      refresh: raw.refresh_token,
      identity: raw.id_token ?? old?.identity,
      expires: Date.now() + 1000 * raw.expires_in,
      scopes: raw.scope ?? old?.scopes,
    });
    if (!result.success || !hasPlanScope(result.data.scopes))
      throw new ChatGPTFailure('请在 ChatGPT 授权页允许使用套餐额度。');
    return result.data;
  };
  return {
    status,
    connected: () => available() && Boolean(active()?.tokens) && !disconnecting,
    signal: () => session.signal,
    async connect(clientId?: string) {
      if (attempt || disconnecting) return status();
      if (!available()) throw new ChatGPTFailure('本机无法加密保存 ChatGPT 授权。');
      const registration = current.accounts.find(({ client }) => client === clientId);
      if (clientId && !registration) throw new ChatGPTFailure('无法读取选中的 ChatGPT 账号。');
      persist(current); // Persist this installation's stable host ID before opening authorization.
      const state = randomValue(),
        nonce = randomValue(),
        verifier = randomValue();
      const cancel = new AbortController();
      let redirect = '';
      const callback = createServer((req, res) => {
        const respond = (code: number, text: string) => {
          res.writeHead(code, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
            connection: 'close',
          });
          res.end(text);
        };
        let url: URL;
        try {
          url = new URL(req.url ?? '/', redirect);
        } catch {
          return respond(400, '授权地址无效。');
        }
        if (
          req.method !== 'GET' ||
          !redirect ||
          req.headers.host !== new URL(redirect).host ||
          url.pathname !== CALLBACK ||
          url.searchParams.get('state') !== state ||
          cancel.signal.aborted ||
          pending.used
        )
          return respond(400, '没有匹配的 ChatGPT 授权请求。');
        pending.used = true;
        void (async () => {
          try {
            const client = CLIENT.parse(url.searchParams.get('client_id') ?? registration?.client);
            const code = SECRET.parse(url.searchParams.get('code'));
            if (url.searchParams.has('error') || (registration && registration.client !== client)) throw new Error();
            const raw = await exchange(
              {
                grant_type: 'authorization_code',
                code,
                client_id: client,
                redirect_uri: redirect,
                code_verifier: verifier,
              },
              cancel.signal,
            );
            const grant = tokens(raw);
            const identity = await loadIdentity(
              fetcher,
              grant.identity,
              client,
              nonce,
              AbortSignal.any([cancel.signal, AbortSignal.timeout(12000)]),
            );
            if (cancel.signal.aborted || (registration && identity.subject !== registration.subject)) throw new Error();
            replace({ client, ...identity, tokens: grant }, true);
            stopSession();
            message = 'ChatGPT 套餐授权已连接。';
            respond(200, 'ChatGPT 已连接。可以关闭此页，回到桌宠设置选择模型。');
          } catch (error) {
            message = error instanceof ChatGPTFailure ? error.message : 'ChatGPT 授权未完成。可返回桌宠设置重试。';
            respond(400, message);
          } finally {
            close(pending);
          }
        })();
      });
      callback.headersTimeout = 5000;
      callback.requestTimeout = 5000;
      const pending: Attempt = { callback, cancel, used: false };
      attempt = pending;
      message = '请在浏览器完成 ChatGPT 授权。';
      try {
        await new Promise<void>((resolve, reject) => {
          callback.once('error', reject);
          callback.listen(0, '127.0.0.1', resolve);
        });
        if (cancel.signal.aborted) throw new Error();
        redirect = 'http://127.0.0.1:' + (callback.address() as AddressInfo).port + CALLBACK;
        pending.timeout = setTimeout(
          () => {
            message = 'ChatGPT 授权已超时，请重试。';
            close(pending);
          },
          5 * 60 * 1000,
        );
        const url = new URL(ISSUER + '/api/accounts/authorize');
        url.search = new URLSearchParams({
          client_id: registration?.client ?? 'dynamic_agent_client',
          ...(registration
            ? registration.email
              ? { login_hint: registration.email }
              : {}
            : { agent_name_hint: '大肥鱼 Codex' }),
          response_type: 'code',
          redirect_uri: redirect,
          resource: SIWC_RESOURCE,
          state,
          nonce,
          scope: SCOPES,
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          ext_agent_host_id: current.host,
        }).toString();
        await options.openBrowser(url.href);
      } catch {
        close(pending);
        message = '无法打开 ChatGPT 授权页，请稍后重试。';
      }
      return status();
    },
    async disconnect() {
      if (disconnecting) return status();
      if (attempt) close(attempt);
      const record = active();
      if (!record?.tokens) return status();
      disconnecting = true;
      stopSession();
      try {
        // Let in-flight renewal finish so the revocation uses the latest rotating token.
        await refreshing.get(record.client)?.catch(() => {});
        const latest = active()?.tokens ?? record.tokens;
        replace({ ...record, tokens: undefined }, false);
        let revoked = false;
        try {
          revoked = (
            await fetcher(ISSUER + '/api/accounts/oauth/revoke', {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(8000),
              body: new URLSearchParams({
                token: latest.refresh,
                token_type_hint: 'refresh_token',
                client_id: record.client,
              }),
            })
          ).ok;
        } catch {
          /* Local sign-out is already complete. */
        }
        message = revoked ? '已断开 ChatGPT 授权。' : '本机已断开。远程撤销未确认，可在 ChatGPT 设置中管理授权。';
      } finally {
        disconnecting = false;
      }
      return status();
    },
    async access(signal?: AbortSignal): Promise<string> {
      const record = active(),
        old = record?.tokens;
      if (!record || !old || !hasPlanScope(old.scopes) || !available() || disconnecting)
        throw new ChatGPTFailure('请在设置中连接 ChatGPT 账号。');
      signal?.throwIfAborted();
      if (old.expires > Date.now() + 30000) return old.access;
      let renewal = refreshing.get(record.client);
      if (!renewal) {
        renewal = (async () => {
          const raw = await exchange({
            grant_type: 'refresh_token',
            refresh_token: old.refresh,
            client_id: record.client,
          });
          const replacement = tokens(raw, old);
          if (
            disposed ||
            current.accounts.find(({ client }) => client === record.client)?.tokens?.refresh !== old.refresh
          )
            throw new ChatGPTFailure('ChatGPT 连接已切换，请重试。');
          replace({ ...record, tokens: replacement }, false);
          return replacement.access;
        })().finally(() => {
          refreshing.delete(record.client);
        });
        refreshing.set(record.client, renewal);
      }
      const token = await renewal;
      if (signal?.aborted || disconnecting || current.active !== record.client)
        throw new ChatGPTFailure('ChatGPT 连接已切换，请重试。');
      return token;
    },
    dispose() {
      disposed = true;
      stopSession();
      if (attempt) close(attempt);
    },
  };
}

export type ChatGPTAccount = ReturnType<typeof createChatGPTAccount>;
