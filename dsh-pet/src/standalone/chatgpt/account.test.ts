import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatGPTAccount, SIWC_RESOURCE } from './account.ts';
import { chatGPTModels, chatGPTTextStream } from './inference.ts';

test('OAuth verifies the callback, resumes an encrypted local grant, and streams only through ChatGPT plan access', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pet-chatgpt-test-'));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' };
  const clientId = 'oaiapp_test';
  const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
  let opened: URL | undefined;
  let redirects = 0;
  let tokens = 0;
  let revoked = false;
  let missingScope = false;
  let failResponse = false;
  let flow!: ReturnType<typeof createChatGPTAccount>;
  let resumed: typeof flow | undefined;
  const transport: typeof fetch = async (target, init) => {
    const url = String(target);
    assert.equal(init?.redirect, 'error');
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    if (url.endsWith('/token')) {
      const form = init?.body as URLSearchParams;
      assert.equal(form.get('client_id'), clientId);
      assert.equal(form.get('resource'), SIWC_RESOURCE);
      assert.equal(form.has('client_secret'), false);
      tokens++;
      if (form.get('grant_type') === 'refresh_token') {
        assert.equal(form.get('refresh_token'), 'refresh-one');
        return Response.json({
          access_token: 'oauth-renewed',
          refresh_token: 'refresh-two',
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }
      assert.equal(form.get('code'), 'test-code');
      assert.equal(form.get('redirect_uri'), opened!.searchParams.get('redirect_uri'));
      assert.equal(
        createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),
        opened!.searchParams.get('code_challenge'),
      );
      const unsigned =
        encode({ alg: 'RS256', kid: jwk.kid }) +
        '.' +
        encode({
          iss: 'https://auth.openai.com',
          sub: 'test-sub',
          aud: clientId,
          exp: Math.floor(Date.now() / 1000) + 3600,
          nonce: opened!.searchParams.get('nonce'),
          email: 'demo@example.test',
        });
      const id_token = unsigned + '.' + sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
      return Response.json({
        access_token: 'oauth-first',
        refresh_token: 'refresh-one',
        id_token,
        token_type: 'Bearer',
        expires_in: 20,
        scope: missingScope ? 'openid resource.invoke' : scope,
      });
    }
    if (url.endsWith('/jwks.json')) return Response.json({ keys: [jwk] });
    if (url.endsWith('/revoke')) {
      assert.equal((init?.body as URLSearchParams).get('token'), 'refresh-two');
      revoked = true;
      return new Response('', { status: 200 });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer oauth-renewed');
    if (url === SIWC_RESOURCE + '/models')
      return Response.json({
        models: [
          {
            visibility: 'list',
            slug: 'model-chat',
            display_name: 'Example ChatGPT',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
          },
          { visibility: 'hide', slug: 'hidden-model' },
        ],
      });
    assert.equal(url, SIWC_RESOURCE + '/responses');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.equal(body.stream, true);
    assert.equal(body.store, false);
    assert.equal(body.instructions, 'Reply briefly.');
    assert.equal(body.max_output_tokens, undefined);
    const events = [
      { type: 'response.output_text.delta', delta: '你好' },
      failResponse
        ? { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }
        : { type: 'response.completed', response: {} },
    ];
    return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const create = () =>
    createChatGPTAccount({
      home,
      storageAvailable: () => true,
      encrypt: (text) => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 247)),
      decrypt: (bytes) => Buffer.from([...bytes].map((byte) => byte ^ 247)).toString(),
      openBrowser: async (url) => {
        opened = new URL(url);
        redirects++;
      },
      fetcher: transport,
    });
  const callback = (state?: string) => {
    const url = new URL(opened!.searchParams.get('redirect_uri')!);
    url.search = new URLSearchParams({
      state: state ?? opened!.searchParams.get('state')!,
      client_id: clientId,
      code: 'test-code',
    }).toString();
    return fetch(url);
  };
  try {
    flow = create();
    assert.equal(flow.connected(), false);
    await flow.connect();
    assert.equal(opened?.origin, 'https://auth.openai.com');
    assert.equal(opened?.searchParams.get('client_id'), 'dynamic_agent_client');
    const host = opened?.searchParams.get('ext_agent_host_id');
    assert.equal((await callback('wrong-state')).status, 400);
    assert.equal(tokens, 0);
    missingScope = true;
    assert.equal((await callback()).status, 400);
    assert.equal(flow.connected(), false);
    missingScope = false;
    await flow.connect();
    assert.equal(opened?.searchParams.get('ext_agent_host_id'), host);
    assert.equal((await callback()).status, 200);
    assert.equal(flow.connected(), true);
    const persisted = readFileSync(join(home, 'dsh-pet', 'chatgpt-oauth.json'), 'utf8');
    assert.doesNotMatch(persisted, /oauth-first|refresh-one|demo@example/u);
    flow.dispose();
    resumed = create();
    assert.equal(resumed.connected(), true);
    assert.doesNotMatch(JSON.stringify(resumed.status()), /oauth-first|refresh-one/u);
    const catalog = await Promise.all([chatGPTModels(resumed, transport), chatGPTModels(resumed, transport)]);
    assert.deepEqual(catalog[0], [{ id: 'model-chat', name: 'Example ChatGPT', efforts: ['low', 'high'] }]);
    assert.deepEqual(catalog[0], catalog[1]);
    assert.equal(tokens, 3, 'one refresh for concurrent catalog calls');
    const stream = () =>
      chatGPTTextStream(
        resumed!,
        'model-chat',
        'low',
        {
          system: 'Reply briefly.',
          messages: [{ role: 'user', content: 'Hi' }],
        },
        new AbortController().signal,
        transport,
      );
    let reply = '';
    for await (const event of stream()) reply += event.text;
    assert.equal(reply, '你好');
    failResponse = true;
    await assert.rejects(async () => {
      for await (const _ of stream()) void _;
    }, /额度已达上限/u);
    await resumed.disconnect();
    assert.equal(resumed.connected(), false);
    assert.equal(revoked, true);
    assert.equal(redirects, 2);
    await resumed.connect(clientId);
    assert.equal(opened?.searchParams.get('client_id'), clientId);
    assert.equal(opened?.searchParams.get('ext_agent_host_id'), host);
  } finally {
    flow?.dispose();
    resumed?.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
