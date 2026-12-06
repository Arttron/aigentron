import { parseRerankResponse } from '../knowledge/rerank-core';
import { ConflictException, Injectable, Logger, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { compareModelCost, describeModel, type ModelInfo, type Provider } from '@lds/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../config/app-config.service';
import { probeClaudeToken } from '../provider-login/claude-probe';
import { CLAUDE_SUBSCRIPTION_MODELS, parseModelPage } from './model-list';
import { LitellmService, defaultKind, kindOf, stripSelfPrefix } from '../litellm/litellm.service';
import { CodexService } from '../codex/codex.service';
import { isKeylessAudioHost } from './audio-endpoint';

type ProviderRow = NonNullable<Awaited<ReturnType<PrismaService['provider']['findUnique']>>>;

export interface ProviderPatch {
  kind?: string;
  /** "chat" (default) | "embeddings" | "rerank" — see the Provider model. */
  type?: string;
  baseUrl?: string | null;
  model?: string;
  authMode?: 'api-key' | 'auth-token' | 'oauth-token' | 'codex-login';
  secret?: string | null;
  rpm?: number | null;
  tpm?: number | null;
}

/**
 * Registry of AI model endpoints (providers). Seeded from environment on first
 * use; agents reference a provider by name and the executor resolves it to the
 * Anthropic env at spawn time. OpenAI-native providers are mirrored into the
 * LiteLLM proxy so agents (Anthropic-only) can use them.
 */
@Injectable()
export class ProvidersService implements OnModuleInit {
  private readonly logger = new Logger(ProvidersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    private readonly litellm: LitellmService,
    private readonly codex: CodexService,
  ) {}


  /**
   * Re-sync LiteLLM routes on boot (idempotent; covers a litellm DB reset).
   * Deliberately NOT awaited by the caller (NestJS awaits `onModuleInit`'s
   * own returned promise, which blocks `app.listen()`) — each `syncRoute`
   * below can trigger a full litellm restart (the managed/single-container
   * profile's child process: kill, respawn, poll-for-ready up to 30s; or an
   * HTTP round-trip to a separately-run litellm in the full profile), and
   * those aren't parallel in practice (LitellmManagedService serializes every
   * restart behind one queue) — N providers could mean N sequential restarts
   * before the API became reachable at all. This is best-effort
   * reconciliation, not something a request depends on: `list()`/`get()`
   * already call `ensureSeeded()` themselves, so provider DATA is correct
   * immediately even if the litellm ROUTE sync is still catching up in the
   * background.
   */
  async onModuleInit(): Promise<void> {
    if (!this.litellm.enabled) return;
    void this.resyncRoutes();
  }

  private async resyncRoutes(): Promise<void> {
    try {
      await this.ensureSeeded();
      const rows = await this.prisma.provider.findMany();
      // One regenerate for the whole resync (managed profile): the routes are
      // rewritten row by row, litellm restarts once at the end — or not at all
      // when the table already matched the running config (E-25 / X-MEM-1).
      await this.litellm.batch(() => Promise.all(rows.map((r) => this.syncRoute(r))));
    } catch (e) {
      this.logger.warn(`LiteLLM route resync failed: ${(e as Error).message}`);
    }
  }

  /**
   * Keep a provider's LiteLLM route in step with its record. EVERY provider is
   * proxied through litellm now, so each gets a `<name>/<model>` route for its
   * default model (the executor lazily adds routes for other models an agent
   * picks). Never throws — a litellm hiccup must not fail provider CRUD.
   */
  private async syncRoute(row: ProviderRow): Promise<void> {
    if (!this.litellm.enabled) return;
    if (row.type === 'embeddings' || row.type === 'rerank') return; // not a chat model: no chat route
    if (row.kind === 'codex') return; // Codex runs on its own runtime — no LiteLLM route
    try {
      await this.litellm.deleteRoutesFor(row.name);
      // Gateway-verbatim provider: nothing to register (see servesVerbatim).
      if (this.litellm.servesVerbatim(row)) return;
      // Cloud kinds need a key; ollama/local may not. Skip if no model yet.
      if (row.model && (row.secret || row.kind === 'ollama')) {
        await this.litellm.registerRoute(row.name, row.model, {
          kind: row.kind,
          apiBase: row.baseUrl,
          apiKey: row.secret ?? '',
          rpm: row.rpm,
          tpm: row.tpm,
        });
      }
    } catch (e) {
      this.logger.warn(`LiteLLM route sync for "${row.name}" failed: ${(e as Error).message}`);
    }
  }

  /**
   * Create the default providers from env if the table is empty. The
   * preceding count check is what makes this safe without `skipDuplicates` —
   * unsupported on SQLite (Prisma error: "Unknown argument `skipDuplicates`"),
   * so it's dropped here rather than only for one storage driver.
   */
  private async ensureSeeded(): Promise<void> {
    if ((await this.prisma.provider.count()) > 0) return;
    const key = cleanKey(process.env.ANTHROPIC_API_KEY);
    await this.prisma.provider.createMany({
      data: [
        {
          name: 'ollama-local',
          kind: 'ollama',
          // OLLAMA_BASE_URL (full profile's .env.example) and
          // OLLAMA_NATIVE_URL (minimal/bare-metal's .env.minimal.example,
          // also read by AppConfigService for the model picker) are two
          // names for the same thing across profiles — this shared,
          // profile-agnostic seed path needs to check both, or minimal/
          // bare-metal installs always silently got the Docker-only
          // fallback regardless of what they'd actually configured.
          baseUrl: process.env.OLLAMA_BASE_URL || process.env.OLLAMA_NATIVE_URL || 'http://host.docker.internal:11434',
          // A real Ollama tag (kind=ollama wraps it to `ollama_chat/<tag>`); a
          // litellm alias like `local-coder` would 404 (no such Ollama tag).
          model: process.env.ROUTINE_MODEL || 'qwen3-coder:30b',
          authMode: 'auth-token',
          secret: process.env.OLLAMA_AUTH_TOKEN || 'ollama',
        },
        {
          name: 'claude-cloud',
          kind: 'anthropic',
          baseUrl: null,
          model: process.env.COMPLEX_MODEL || 'claude-sonnet-4-6',
          authMode: 'api-key',
          secret: key,
        },
      ],
    });
    this.logger.log('Seeded default providers (ollama-local, claude-cloud)');
  }

  async list(): Promise<ProviderRow[]> {
    await this.ensureSeeded();
    return this.prisma.provider.findMany({ orderBy: { name: 'asc' } });
  }

  async getRow(name: string): Promise<ProviderRow> {
    const row = await this.prisma.provider.findUnique({ where: { name } });
    if (!row) throw new NotFoundException(`Provider not found: ${name}`);
    return row;
  }

  /**
   * Where to send OpenAI-style AUDIO requests (transcriptions / speech) for a provider. Only providers of kind "openai" qualify —
   * that covers OpenAI itself and any OpenAI-compatible endpoint (Groq, a local Whisper/TTS server…) via its Base URL.
   */
  async audioEndpoint(name: string): Promise<{ base: string; headers: Record<string, string> }> {
    const p = await this.getRow(name);
    const kind = kindOf(p);
    if (kind !== 'openai') throw new Error(`Provider "${name}" is of kind "${kind}". Voice needs a provider of kind "openai" (OpenAI or any OpenAI-compatible server — set its Base URL).`);
    const base = oaiBase(kind, p.baseUrl);
    if (!base) throw new Error(`Provider "${name}" has no Base URL.`);
    const headers: Record<string, string> = {};
    if (p.secret) headers.authorization = `Bearer ${p.secret}`;
    else if (!isKeylessAudioHost(base)) throw new Error(`Provider "${name}" has no API key.`);
    return { base, headers };
  }

  /**
   * Where to send a chat request (with images) for a provider: Anthropic's messages API, or an OpenAI-style chat-completions endpoint
   * (OpenAI, DeepSeek, Ollama's /v1, any compatible server). Subscription logins (oauth-token / Codex) cannot be used for a direct call.
   */
  async chatEndpoint(name: string, model?: string): Promise<{ style: 'anthropic' | 'openai'; url: string; headers: Record<string, string>; kind: string; model: string }> {
    const p = await this.getRow(name);
    const kind = kindOf(p);
    if (kind === 'codex' || p.authMode === 'oauth-token' || p.authMode === 'codex-login') {
      throw new Error(`Provider "${name}" is a subscription login — it cannot be called directly. Use a provider with an API key (or a local one).`);
    }
    const authMode = p.authMode === 'api-key' ? 'api-key' : 'auth-token';
    const { headers, error } = authHeaders(kind, { authMode, secret: p.secret });
    if (error) throw new Error(`Provider "${name}": ${error}.`);
    const chosen = (model ?? '').trim() || p.model;
    if (kind === 'anthropic') {
      const base = (p.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '').replace(/\/v1$/, '');
      return { style: 'anthropic', url: `${base}/v1/messages`, headers, kind, model: chosen };
    }
    const base = oaiBase(kind, p.baseUrl);
    if (!base) throw new Error(`Provider "${name}" has no Base URL.`);
    // A provider that points at the LiteLLM gateway is addressed by its route name: `<provider>/<model>`.
    let id = chosen;
    try {
      if (chosen && new URL(base).origin === new URL(this.config.litellmBaseUrl).origin && !chosen.startsWith(`${name}/`)) id = `${name}/${chosen}`;
    } catch {
      /* not a URL */
    }
    return { style: 'openai', url: `${base}/chat/completions`, headers, kind, model: id };
  }

  /**
   * Where to send an EMBEDDINGS request: an OpenAI-style `/embeddings` endpoint (OpenAI, a local Ollama's /v1, any compatible server).
   * Anthropic has none, and subscription logins cannot be called directly.
   */
  async embeddingEndpoint(name: string, model?: string): Promise<{ url: string; headers: Record<string, string>; model: string }> {
    const e = await this.chatEndpoint(name, model);
    if (e.style !== 'openai') throw new Error(`Provider "${name}" (${e.kind}) has no embeddings API. Use an OpenAI-compatible or Ollama provider.`);
    return { url: e.url.replace(/\/chat\/completions$/, '/embeddings'), headers: e.headers, model: e.model };
  }

  /**
   * Where to send a RERANK request: `<base>/rerank` of an OpenAI-style server (Cohere, Jina, Voyage, a local text-embeddings-inference / Infinity
   * running bge-reranker-v2-m3 …). The body carries both `documents` (Cohere / Jina / Infinity) and `texts` (text-embeddings-inference).
   */
  async rerankEndpoint(name: string, model?: string): Promise<{ url: string; headers: Record<string, string>; model: string }> {
    const e = await this.chatEndpoint(name, model);
    if (e.style !== 'openai') throw new Error(`Provider "${name}" (${e.kind}) has no rerank API. Use an OpenAI-compatible provider whose base URL serves /rerank.`);
    return { url: e.url.replace(/\/chat\/completions$/, '/rerank'), headers: e.headers, model: e.model };
  }

  /** Shared Provider shape for resolveProvider. */
  async get(name: string): Promise<Provider> {
    return toProvider(await this.getRow(name));
  }

  async create(input: { name: string } & ProviderPatch): Promise<ProviderRow> {
    if (await this.prisma.provider.findUnique({ where: { name: input.name }, select: { name: true } })) {
      throw new ConflictException(`A provider named "${input.name}" already exists — edit it instead.`);
    }
    const row = await this.prisma.provider.create({
      data: {
        name: input.name,
        kind: input.kind ?? defaultKind(input.baseUrl),
        type: input.type ?? 'chat',
        baseUrl: input.baseUrl ?? null,
        model: input.model ? stripSelfPrefix(input.name, input.model) : '',
        authMode: input.authMode ?? 'auth-token',
        secret: input.secret ?? null,
        rpm: input.rpm ?? null,
        tpm: input.tpm ?? null,
      },
    });
    await this.syncRoute(row);
    return row;
  }

  async update(name: string, patch: ProviderPatch): Promise<ProviderRow> {
    await this.getRow(name);
    const data = patch.model ? { ...patch, model: stripSelfPrefix(name, patch.model) } : patch;
    const row = await this.prisma.provider.update({ where: { name }, data });
    await this.syncRoute(row);
    return row;
  }

  async remove(name: string): Promise<void> {
    await this.getRow(name);
    await this.prisma.provider.delete({ where: { name } });
    await this.litellm.deleteRoutesFor(name).catch(() => undefined);
  }

  /**
   * Connectivity check ("whoami"): send a tiny generation request in the
   * provider's native protocol and report whether it succeeded, the model the
   * endpoint reports, and what it replied. Never throws — returns the failure
   * in the result.
   *
   * Anthropic and OpenAI use incompatible request/response shapes, so we
   * dispatch by API kind (inferred from the base URL): OpenAI/DeepSeek speak
   * `/chat/completions` with a Bearer key; Anthropic (and local/proxy endpoints
   * the agent SDK talks to) speak `/v1/messages` with x-api-key/anthropic-version.
   */
  /** A provider of type embeddings / rerank is tried on its own endpoint (`/embeddings`, `/rerank`) — never as a chat. */
  private async testService(name: string, type: 'embeddings' | 'rerank', model: string): Promise<ProviderTestResult> {
    const started = Date.now();
    try {
      const ep = type === 'embeddings' ? await this.embeddingEndpoint(name, model) : await this.rerankEndpoint(name, model);
      const body = type === 'embeddings' ? { model: ep.model, input: ['test'] } : { model: ep.model, query: 'test', documents: ['alpha', 'beta'], texts: ['alpha', 'beta'], top_n: 2 };
      const res = await fetch(ep.url, { method: 'POST', headers: { ...ep.headers, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      const latencyMs = Date.now() - started;
      if (!res.ok) return { ok: false, status: res.status, latencyMs, error: `${ep.url}: HTTP ${res.status} ${text.slice(0, 200)}` };
      const json = JSON.parse(text) as unknown;
      if (type === 'embeddings') {
        const dim = ((json as { data?: { embedding?: unknown[] }[] }).data?.[0]?.embedding ?? (json as { embeddings?: unknown[][] }).embeddings?.[0] ?? []).length;
        return dim ? { ok: true, model: ep.model, latencyMs, reply: `a vector of ${dim} numbers` } : { ok: false, latencyMs, error: 'the endpoint answered, but returned no vector' };
      }
      return parseRerankResponse(json, 2).length ? { ok: true, model: ep.model, latencyMs, reply: 'scores returned' } : { ok: false, latencyMs, error: 'the endpoint answered, but returned no scores' };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - started, error: (e as Error).message };
    }
  }

  async test(name: string): Promise<ProviderTestResult> {
    const p = toProvider(await this.getRow(name));
    if (!p.model) return { ok: false, error: `provider "${name}" has no model` };
    if (p.type === 'embeddings' || p.type === 'rerank') return this.testService(p.name, p.type, p.model);
    if (p.kind === 'codex') {
      if (p.authMode === 'api-key') {
        return p.secret
          ? { ok: true, model: p.model }
          : { ok: false, error: 'no API key set for this Codex provider' };
      }
      const st = await this.codex.status();
      if (st.loggedIn) return { ok: true, model: p.model };
      return {
        ok: false,
        error: st.installed
          ? `Not signed in to ChatGPT yet (${st.message}). Sign in: \`aigentron providers\` → Edit this provider → sign in again (device code), or in the dashboard's provider settings.`
          : st.message,
      };
    }
    if (p.authMode === 'oauth-token') {
      // No HTTP probe (the token's request shape is the CLI's business): run the official Claude CLI once with this token — one tiny request.
      if (!p.secret) return { ok: false, error: 'This provider is not signed in yet: open it and press “Sign in”.' };
      const r = await probeClaudeToken(p.secret, p.model);
      return r.ok ? { ok: true, model: p.model, reply: r.reply, latencyMs: r.latencyMs } : { ok: false, model: p.model, error: r.error ?? 'the sign-in did not work', latencyMs: r.latencyMs };
    }

    const kind = kindOf(p);
    const anthropic = kind === 'anthropic';
    const auth = authHeaders(kind, p);
    if (auth.error) return { ok: false, error: auth.error };
    const url = anthropic ? `${anthropicBase(p.baseUrl)}/v1/messages` : `${oaiBase(kind, p.baseUrl)}/chat/completions`;

    const baseBody: Record<string, unknown> = {
      model: p.model,
      messages: [{ role: 'user', content: 'Reply with ONLY your exact model name/identifier — no other text.' }],
    };
    const send = async (tokenParam: 'max_tokens' | 'max_completion_tokens') => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      const startedAt = Date.now();
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: auth.headers,
          body: JSON.stringify({ ...baseBody, [tokenParam]: 64 }),
          signal: controller.signal,
        });
        return { res, text: await res.text(), latencyMs: Date.now() - startedAt };
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let { res, text, latencyMs } = await send('max_tokens');
      // Newer OpenAI (reasoning) models reject max_tokens — retry the param they want.
      if (!res.ok && !anthropic && res.status === 400 && /max_completion_tokens/i.test(text)) {
        ({ res, text, latencyMs } = await send('max_completion_tokens'));
      }
      if (!res.ok) {
        return { ok: false, status: res.status, latencyMs, error: extractError(text) || `HTTP ${res.status}` };
      }
      let reply = '';
      let model = p.model;
      try {
        const json = JSON.parse(text);
        model = json.model || model;
        reply = (anthropic ? anthropicText(json) : openAiText(json)).trim();
      } catch {
        /* a 200 that isn't JSON — connectivity is fine, leave reply empty */
      }
      // Connectivity is fine — now probe structured tool-use (agents need it).
      const probe = await this.probeToolUse(anthropic, url, auth.headers, p.model);
      return { ok: true, latencyMs, model, reply: reply.slice(0, 200), ...probe };
    } catch (e) {
      const err = e as Error;
      return { ok: false, error: err.name === 'AbortError' ? 'timed out after 30s' : err.message };
    }
  }

  /**
   * Ask the endpoint to call a trivial tool (forcing the choice). A tool-capable
   * model returns a structured tool call; a weak/local one returns plain text
   * (which breaks the agent SDK). Best-effort: never throws — inconclusive → undefined.
   */
  private async probeToolUse(
    anthropic: boolean,
    url: string,
    headers: Record<string, string>,
    model: string,
  ): Promise<{ toolUse?: boolean; toolUseNote?: string }> {
    const params = { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] };
    const messages = [{ role: 'user', content: 'Use the echo tool with word "ping".' }];
    const tools = anthropic
      ? [{ name: 'echo', description: 'Echo the given word back.', input_schema: params }]
      : [{ type: 'function', function: { name: 'echo', description: 'Echo the given word back.', parameters: params } }];
    const forced = anthropic
      ? { type: 'tool', name: 'echo' }
      : { type: 'function', function: { name: 'echo' } };
    const auto = anthropic ? { type: 'auto' } : 'auto';
    const body: Record<string, unknown> = { model, max_tokens: 256, tools, messages };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const post = (extra?: Record<string, unknown>) =>
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...body, tool_choice: forced, ...extra }),
        signal: controller.signal,
      });
    try {
      let res = await post();
      let text = await res.text();
      // Reasoning OpenAI models want max_completion_tokens instead of max_tokens.
      if (!res.ok && !anthropic && res.status === 400 && /max_completion_tokens/i.test(text)) {
        res = await post({ max_tokens: undefined, max_completion_tokens: 256 });
        text = await res.text();
      }
      // Some models reject a FORCED tool_choice (e.g. thinking mode) — a capable
      // model will still call the tool when merely offered it.
      if (!res.ok && /tool_choice/i.test(text)) {
        res = await post({ tool_choice: auto });
        text = await res.text();
      }
      if (!res.ok) {
        return { toolUseNote: `tool-use probe: ${extractError(text) || `HTTP ${res.status}`}` };
      }
      const json = JSON.parse(text);
      const called = anthropic
        ? Array.isArray(json?.content) && json.content.some((b: { type?: string }) => b?.type === 'tool_use')
        : Array.isArray(json?.choices?.[0]?.message?.tool_calls) &&
          json.choices[0].message.tool_calls.length > 0;
      return called
        ? { toolUse: true }
        : { toolUse: false, toolUseNote: 'model replied with text instead of a tool call' };
    } catch (e) {
      const err = e as Error;
      return { toolUseNote: `tool-use probe: ${err.name === 'AbortError' ? 'timed out' : err.message}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** For the CLI wizard: where to sign in to Codex (`CODEX_HOME`), and whether someone already has. */
  async codexLoginInfo() {
    return { home: this.codex.loginHome, bin: this.codex.bin, ...(await this.codex.status()) };
  }

  /** Models the provider's endpoint advertises (for the agent's model picker). */
  async listModels(name: string): Promise<ProviderModelsResult> {
    const p = toProvider(await this.getRow(name));
    if (p.kind === 'codex') return this.withInfo({ ok: true, models: await this.codex.models() }, { subscription: true });
    if (p.authMode === 'oauth-token') {
      // Same reasoning as test(): don't guess at the OAuth token's request shape — offer the known Claude models (any name can still be typed).
      return this.withInfo({ ok: true, models: [...CLAUDE_SUBSCRIPTION_MODELS] }, { subscription: true });
    }
    return this.withInfo(await this.fetchModels({ kind: kindOf(p), baseUrl: p.baseUrl, authMode: p.authMode === 'api-key' ? 'api-key' : 'auth-token', secret: p.secret }), { local: kindOf(p) === 'ollama' });
  }

  /** Same as listModels but for unsaved params — lets the form preview models. */
  async previewModels(input: {
    kind?: string;
    baseUrl?: string | null;
    authMode?: 'api-key' | 'auth-token' | 'oauth-token' | 'codex-login';
    secret?: string | null;
  }): Promise<ProviderModelsResult> {
    if (input.kind === 'codex') return this.withInfo({ ok: true, models: await this.codex.models() }, { subscription: true });
    if (input.authMode === 'oauth-token') return this.withInfo({ ok: true, models: [...CLAUDE_SUBSCRIPTION_MODELS] }, { subscription: true });
    return this.withInfo(
      await this.fetchModels({
        kind: kindOf(input),
        baseUrl: input.baseUrl || null,
        authMode: input.authMode === 'api-key' ? 'api-key' : 'auth-token',
        secret: input.secret || null,
      }),
      { local: kindOf(input) === 'ollama' },
    );
  }

  /**
   * The model list with what is known about each model's cost, cheapest first (an agent's escalation ladder is chosen from it): a price from the
   * gateway's price map, `local` for a model on this machine, a tier guessed from the name otherwise. A subscription has no price per token — only the tier.
   */
  private async withInfo(r: ProviderModelsResult, opts: { local?: boolean; subscription?: boolean }): Promise<ProviderModelsResult> {
    if (!r.ok || !r.models.length) return r;
    const prices = opts.local || opts.subscription ? undefined : await this.litellm.priceMap().catch(() => ({}));
    const info = r.models.map((id) => describeModel(id, { prices, local: opts.local })).sort(compareModelCost);
    return { ...r, info };
  }

  private async fetchModels(p: {
    kind: string;
    baseUrl: string | null;
    authMode: 'api-key' | 'auth-token';
    secret: string | null;
  }): Promise<ProviderModelsResult> {
    // Ollama models come from the real Ollama host (its `ollama list`) — never
    // litellm (which only knows configured routes) nor the litellm-gateway
    // baseUrl. ollamaEndpoint resolves the native host.
    const baseUrl = p.kind === 'ollama' ? this.litellm.ollamaEndpoint(p.baseUrl) : p.baseUrl;
    // A gateway-verbatim provider serves litellm model_names — list those
    // (needs the master key), not an upstream /models.
    if (this.litellm.servesVerbatim(p)) {
      return { ok: true, models: await this.litellm.listModelNames() };
    }
    const anthropic = p.kind === 'anthropic';
    const auth = authHeaders(p.kind, p);
    if (auth.error) return { ok: false, models: [], error: auth.error };
    const listUrl = anthropic ? `${anthropicBase(baseUrl)}/v1/models` : `${oaiBase(p.kind, baseUrl)}/models`;
    // Anthropic pages its list (20 by default): ask for the most per page and follow the cursor.
    const url = anthropic ? `${listUrl}?limit=1000` : listUrl;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(url, { headers: auth.headers, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        // A 404 on a model-LISTING route (unlike other statuses) usually means
        // the upstream just doesn't implement this endpoint at all, rather than
        // anything wrong with the request — common for third-party
        // Anthropic-protocol-compatible layers (e.g. DeepSeek's /anthropic),
        // which often only implement the messages endpoint. Confirmed live:
        // the same secret/URL that works fine for actual chat/tool-use calls
        // still 404s here.
        //
        // Some of these vendors (DeepSeek confirmed) DO support listing on
        // their own native OpenAI-compatible root — same base with the
        // compat suffix stripped, same secret, just Bearer auth instead of
        // x-api-key. Try that before giving up; only if it also fails do we
        // show the "doesn't support listing" message instead of a raw status.
        if (res.status === 404 && anthropic && baseUrl) {
          const nativeBase = baseUrl.replace(/\/anthropic\/?$/, '');
          if (nativeBase !== baseUrl) {
            const fallback = await this.tryFetchModelNames(
              `${nativeBase}/v1/models`,
              { 'content-type': 'application/json', authorization: `Bearer ${p.secret ?? ''}` },
              controller.signal,
            );
            if (fallback) return { ok: true, models: fallback };
          }
        }
        const error =
          res.status === 404
            ? 'this endpoint doesn’t support listing models — type the model name manually'
            : extractError(text) || `HTTP ${res.status}`;
        return { ok: false, models: [], error };
      }
      let page = parseModelPage(JSON.parse(text));
      const models = [...page.ids];
      // Follow the cursor (bounded: a misbehaving endpoint must not loop us forever).
      for (let n = 0; anthropic && page.next && n < 10; n++) {
        const more = await fetch(`${listUrl}?limit=1000&after_id=${encodeURIComponent(page.next)}`, { headers: auth.headers, signal: controller.signal });
        if (!more.ok) break;
        page = parseModelPage(JSON.parse(await more.text()));
        models.push(...page.ids);
      }
      return { ok: true, models: Array.from(new Set(models)).sort() };
    } catch (e) {
      const err = e as Error;
      return { ok: false, models: [], error: err.name === 'AbortError' ? 'timed out after 15s' : err.message };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Best-effort model-name fetch for the anthropic-compat 404 fallback above
   *  — null on any failure (network error, non-2xx, empty list), never throws. */
  private async tryFetchModelNames(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<string[] | null> {
    try {
      const res = await fetch(url, { headers, signal });
      const text = await res.text();
      if (!res.ok) return null;
      const json = JSON.parse(text);
      const rows: unknown[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
      const models = rows
        .map((m) => (typeof m === 'string' ? m : (m as { id?: unknown })?.id))
        .filter((x): x is string => typeof x === 'string' && x.length > 0);
      return models.length ? Array.from(new Set(models)).sort() : null;
    } catch {
      return null;
    }
  }
}

/** Base URL for an Anthropic-protocol upstream. */
function anthropicBase(baseUrl: string | null): string {
  return (baseUrl || 'https://api.anthropic.com').replace(/\/$/, '');
}

/** Native endpoints of the OpenAI-style families, used when a provider leaves "Base URL" blank (the form promises that). */
const DEFAULT_OAI_BASE: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
};

/** Base for an OpenAI-style upstream (Ollama exposes it under /v1). */
function oaiBase(kind: string, baseUrl: string | null): string {
  const base = (baseUrl || DEFAULT_OAI_BASE[kind] || '').replace(/\/$/, '');
  return kind === 'ollama' ? `${base}/v1` : base;
}

/** Build auth headers for a direct upstream test/model-list, by kind. */
function authHeaders(
  kind: string,
  p: { authMode: 'api-key' | 'auth-token' | 'oauth-token' | 'codex-login'; secret: string | null },
): {
  headers: Record<string, string>;
  error?: string;
} {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (kind === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (p.authMode === 'api-key') {
      if (!p.secret) return { headers, error: 'an API key is required' };
      headers['x-api-key'] = p.secret;
    } else {
      headers['authorization'] = `Bearer ${p.secret || 'local'}`;
    }
    return { headers };
  }
  // openai / deepseek / ollama — Bearer; only local (ollama) may omit the key.
  if (kind !== 'ollama' && !p.secret) return { headers, error: 'an API key is required' };
  if (p.secret) headers['authorization'] = `Bearer ${p.secret}`;
  return { headers };
}

/** Extract assistant text from an Anthropic messages response. */
function anthropicText(json: { content?: Array<{ type: string; text?: string }> }): string {
  return (json.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

/** Extract assistant text from an OpenAI chat-completions response. */
function openAiText(json: { choices?: Array<{ message?: { content?: string } }> }): string {
  return json.choices?.[0]?.message?.content ?? '';
}

/** Pull a human-readable message out of an error body (JSON {error:{message}} or raw). */
function extractError(text: string): string {
  try {
    const json = JSON.parse(text);
    const msg = json?.error?.message ?? json?.error ?? json?.message;
    if (typeof msg === 'string') return msg.slice(0, 300);
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300);
}

/** Result of a provider connectivity test. */
export interface ProviderTestResult {
  ok: boolean;
  /** Model the endpoint reported (often echoes the request, but not always). */
  model?: string;
  /** The model's reply text (truncated). */
  reply?: string;
  latencyMs?: number;
  status?: number;
  error?: string;
  /**
   * Structured tool-use support: true if the model emitted a real tool call when
   * asked, false if it replied with text instead (won't drive the agent SDK),
   * undefined if the probe couldn't run. Agents need `true` to be usable.
   */
  toolUse?: boolean;
  toolUseNote?: string;
}

/** Result of listing a provider's advertised models. */
export interface ProviderModelsResult {
  ok: boolean;
  models: string[];
  /** The same models with their cost tier and, when known, price — cheapest first. */
  info?: ModelInfo[];
  error?: string;
}

const KNOWN_AUTH_MODES = ['api-key', 'auth-token', 'oauth-token', 'codex-login'] as const;

function toProvider(row: ProviderRow): Provider {
  return {
    name: row.name,
    kind: row.kind,
    type: row.type === 'embeddings' || row.type === 'rerank' ? row.type : 'chat',
    baseUrl: row.baseUrl,
    model: row.model,
    authMode: (KNOWN_AUTH_MODES as readonly string[]).includes(row.authMode)
      ? (row.authMode as Provider['authMode'])
      : 'auth-token',
    secret: row.secret,
    rpm: row.rpm,
    tpm: row.tpm,
  };
}

function cleanKey(key?: string): string | null {
  if (!key || key.startsWith('sk-ant-xxx')) return null;
  return key;
}
