import { ExportAgentModal, ImportAgentModal } from '@/components/AgentBundle';
import { PacksCard } from '@/components/PacksCard';
import { EscalationEditor, modelCostLabel } from '@/components/agents/EscalationEditor';
import { parseEscalationStep, type ModelInfo } from '@lds/shared';
import { useCallback, useEffect, useState } from 'react';
import { api, type AgentInfo, type McpServerInfo, type ProviderInfo } from '@/lib/api';
import {
  AppHeader,
  BackLink,
  Card,
  SectionTitle,
  Row,
  Button,
  Field,
  Badge,
  CheckboxGroup,
  Muted,
  ErrorText,
  Modal,
  Tabs,
} from '@/components/ui';
import styles from './AgentsPage.module.css';

type Form = {
  name: string;
  description: string;
  provider: string;
  fallbackProviders: string[];
  /** `provider/model` steps, cheaper first */
  escalation: string[];
  /** model strength override ('' = guessed) */
  tier: '' | 'cheap' | 'mid' | 'top';
  model: string;
  skills: string[];
  allowedTools: string;
  disallowedTools: string;
  mcp: string[];
  /** as typed; blank = the server default */
  maxTurns: string;
  instructions: string;
};

const emptyForm: Form = {
  name: '',
  description: '',
  provider: '',
  fallbackProviders: [],
  escalation: [],
  tier: '',
  model: '',
  skills: [],
  allowedTools: '',
  disallowedTools: '',
  mcp: [],
  maxTurns: '',
  instructions: '',
};

const TABS = [
  { id: 'agents', label: 'Agents' },
  { id: 'packs', label: 'Starter packs' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export function AgentsPage() {
  const [tab, setTab] = useState<TabId>(() =>
    new URLSearchParams(window.location.search).get('tab') === 'packs' ? 'packs' : 'agents',
  );
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [templates, setTemplates] = useState<AgentInfo[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [skillOptions, setSkillOptions] = useState<string[]>([]);
  const [mcpOptions, setMcpOptions] = useState<McpServerInfo[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Models advertised by the currently-selected provider (for the model picker).
  const [models, setModels] = useState<string[]>([]);
  const [modelInfo, setModelInfo] = useState<Map<string, ModelInfo>>(new Map());
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);

  const [defaultLead, setDefaultLead] = useState('');
  const [leadBusy, setLeadBusy] = useState(false);
  useEffect(() => {
    api
      .getSettings()
      .then((s) => setDefaultLead(s.defaultAgent ?? ''))
      .catch(() => undefined);
  }, []);
  const changeLead = async (name: string) => {
    setLeadBusy(true);
    setError(null);
    try {
      await api.updateSettings({ defaultAgent: name });
      setDefaultLead(name);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLeadBusy(false);
    }
  };

  const refresh = useCallback(async () => {
    try {
      const [a, p, sk, mcp] = await Promise.all([
        api.listAgents(),
        api.listProviders(),
        api.listSkills(),
        api.listMcp(),
      ]);
      setAgents(a);
      setProviders(p.filter((x) => x.type !== 'embeddings' && x.type !== 'rerank')); // embeddings providers serve knowledge bases, not agents
      setSkillOptions(sk);
      setMcpOptions(mcp);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Reload the model list whenever the form's provider changes.
  const selectedProvider = form?.provider ?? '';
  useEffect(() => {
    if (!selectedProvider) {
      setModels([]);
      setModelInfo(new Map());
      setModelsError(null);
      return;
    }
    let active = true;
    setModelsLoading(true);
    setModelsError(null);
    api
      .listProviderModels(selectedProvider)
      .then((r) => {
        if (!active) return;
        // cheapest first when the server knows the costs
        setModels(r.info?.length ? r.info.map((m) => m.id) : r.models);
        setModelInfo(new Map((r.info ?? []).map((m) => [m.id, m])));
        if (!r.ok) setModelsError(r.error ?? 'failed to load models');
      })
      .catch((e) => active && setModelsError((e as Error).message))
      .finally(() => active && setModelsLoading(false));
    return () => {
      active = false;
    };
  }, [selectedProvider]);

  const edit = async (name: string) => {
    setError(null);
    try {
      const a = await api.getAgent(name);
      setIsNew(false);
      setForm({
        name: a.name,
        description: a.description ?? '',
        provider: a.provider ?? '',
        fallbackProviders: a.fallbackProviders ?? [],
        escalation: a.escalation ?? [],
        tier: a.tier ?? '',
        model: a.model ?? '',
        maxTurns: a.maxTurns ? String(a.maxTurns) : '',
        skills: a.skills ?? [],
        allowedTools: (a.allowedTools ?? []).join(', '),
        disallowedTools: (a.disallowedTools ?? []).join(', '),
        mcp: a.mcp ?? [],
        instructions: a.instructions ?? '',
      });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Templates are only needed by the "+ New agent" form; failing to load them just hides the picker.
  useEffect(() => {
    api
      .listAgentTemplates()
      .then(setTemplates)
      .catch(() => setTemplates([]));
  }, []);

  /** Pre-fill the new-agent form from a shipped template. The name and provider stay the user's choice. */
  const applyTemplate = async (templateName: string) => {
    if (!templateName) return;
    setError(null);
    try {
      const t = await api.getAgentTemplate(templateName);
      setForm((f) =>
        f
          ? {
              ...f,
              name: f.name.trim() ? f.name : agents.some((a) => a.name === t.name) ? '' : t.name,
              description: t.description ?? '',
              fallbackProviders: t.fallbackProviders ?? [],
              escalation: t.escalation ?? [],
              tier: t.tier ?? '',
              model: t.model ?? '',
              skills: t.skills ?? [],
              allowedTools: (t.allowedTools ?? []).join(', '),
              disallowedTools: (t.disallowedTools ?? []).join(', '),
              mcp: t.mcp ?? [],
              instructions: t.instructions ?? '',
              // keep the user's provider unless the template pins one that exists here
              provider:
                t.provider && providers.some((p) => p.name === t.provider)
                  ? t.provider
                  : f.provider,
            }
          : f,
      );
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const startNew = () => {
    setError(null);
    setIsNew(true);
    setForm({ ...emptyForm, provider: providers[0]?.name ?? '' });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    if (form.escalation.some((e) => !parseEscalationStep(e))) {
      setError('Finish or remove the incomplete escalation step (choose a model for it).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = {
        description: form.description,
        provider: form.provider || undefined,
        fallbackProviders: form.fallbackProviders.join(', '),
        escalation: form.escalation.filter((e) => parseEscalationStep(e)).join(', '),
        tier: form.tier || undefined,
        model: form.model || undefined,
        skills: form.skills.join(', '),
        allowedTools: form.allowedTools,
        disallowedTools: form.disallowedTools,
        mcp: form.mcp.join(', '),
        maxTurns: form.maxTurns.trim() ? Number(form.maxTurns) : undefined,
        instructions: form.instructions,
      };
      if (isNew) await api.createAgent({ name: form.name, ...body });
      else await api.updateAgent(form.name, body);
      await refresh();
      setForm(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (name: string) => {
    if (!window.confirm(`Delete agent "${name}"?`)) return;
    try {
      await api.deleteAgent(name);
      if (form?.name === name) setForm(null);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const upd = (k: keyof Form, v: string) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const setList = (k: 'skills' | 'mcp' | 'fallbackProviders', v: string[]) =>
    setForm((f) => (f ? { ...f, [k]: v } : f));

  const selectedProviderInfo = providers.find((p) => p.name === selectedProvider);
  const providerDefaultModel = selectedProviderInfo?.model;
  // Keep the agent's saved model in the list even if the endpoint didn't report it.
  const modelOptions =
    form?.model && !models.includes(form.model) ? [form.model, ...models] : models;

  return (
    <>
      <BackLink href="/">← all tasks</BackLink>
      <AppHeader title="🧑‍💻 Agents" />

      {error && (
        <Card>
          <ErrorText>{error}</ErrorText>
        </Card>
      )}

      <Tabs tabs={TABS} active={tab} onChange={setTab} />

      {tab === 'packs' && <PacksCard />}

      {tab === 'agents' && (
        <>
          <Card>
            <SectionTitle>Default lead agent</SectionTitle>
            <Field label="Agent used as the lead for tasks that don't pick one (it delegates to the rest)">
              <select
                value={defaultLead}
                disabled={leadBusy}
                onChange={(e) => void changeLead(e.target.value)}
              >
                <option value="">(none — generic lead)</option>
                {agents.map((a) => (
                  <option key={a.name} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </select>
            </Field>
            <Muted>
              The lead orchestrates the run; e.g. <code>pm</code> plans and delegates to the team.
              Saved as soon as you pick.
            </Muted>
          </Card>
          <Card>
            <Row spaceBetween>
              <SectionTitle className={styles.flush}>Agents ({agents.length})</SectionTitle>
              <Row>
                <Button onClick={() => setImporting(true)}>Import</Button>
                <Button variant="primary" onClick={startNew}>
                  + New agent
                </Button>
              </Row>
            </Row>
            <ul className={styles.list}>
              {agents.map((a) => (
                <li key={a.name} className={styles.item}>
                  <strong className={styles.name}>{a.name}</strong>
                  <Muted className={styles.desc}>{a.description}</Muted>
                  {a.provider && <Badge tone="neutral">{a.provider}</Badge>}
                  <Button size="sm" onClick={() => edit(a.name)}>
                    Edit
                  </Button>
                  <Button size="sm" onClick={() => setExporting(a.name)} title="Download the agent with its skills as a file">
                    Export
                  </Button>
                  {a.name.toLowerCase() === 'admin' && <Badge tone="neutral">built-in</Badge>}
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}

      {exporting && <ExportAgentModal name={exporting} onClose={() => setExporting(null)} />}
      {importing && <ImportAgentModal onClose={() => setImporting(false)} onDone={() => void refresh()} />}
      {form && (
        <Modal
          title={isNew ? 'New agent' : `Edit agent: ${form.name}`}
          onClose={() => setForm(null)}
          wide
        >
          <form onSubmit={save}>
            {isNew && templates.length > 0 && (
              <Field label="Start from a template (optional — fills the fields below, you can edit everything)">
                <select value="" onChange={(e) => void applyTemplate(e.target.value)}>
                  <option value="">— choose a template —</option>
                  {templates.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name} — {(t.description ?? '').slice(0, 70)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {isNew && (
              <Field label="Name (filename)">
                <input
                  value={form.name}
                  onChange={(e) => upd('name', e.target.value)}
                  placeholder="e.g. backend"
                />
              </Field>
            )}
            <Field label="Description">
              <input
                value={form.description}
                onChange={(e) => upd('description', e.target.value)}
              />
            </Field>
            <Field label="Provider (model endpoint)">
              <select
                className={styles.providerSelect}
                value={form.provider}
                onChange={(e) => upd('provider', e.target.value)}
              >
                <option value="">(default provider)</option>
                {providers.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Model (default uses the provider's default model)">
              <select
                className={styles.providerSelect}
                value={form.model}
                onChange={(e) => upd('model', e.target.value)}
                disabled={!form.provider}
              >
                <option value="">default ({providerDefaultModel || 'provider default'})</option>
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                    {modelInfo.get(m) ? ` — ${modelCostLabel(modelInfo.get(m))}` : ''}
                  </option>
                ))}
              </select>
              {!form.provider ? (
                <Muted className={styles.modelHint}>pick a provider to list its models</Muted>
              ) : modelsLoading ? (
                <Muted className={styles.modelHint}>loading models…</Muted>
              ) : modelsError ? (
                <Muted className={styles.modelHint}>could not load models: {modelsError}</Muted>
              ) : null}
            </Field>
            <Field label="Max steps per run (5–500; blank = the server default, 40)">
              <input
                type="number"
                min={5}
                max={500}
                inputMode="numeric"
                value={form.maxTurns}
                onChange={(e) => setForm((f) => (f ? { ...f, maxTurns: e.target.value } : f))}
                placeholder="40"
              />
              <Muted className={styles.modelHint}>When a run uses them all without finishing, you are asked whether to continue. Give a lead that plans big work more (e.g. 80).</Muted>
            </Field>
            <Field label="Model strength (how much care the platform takes with this agent)">
              <select value={form.tier} onChange={(e) => setForm((f) => (f ? { ...f, tier: e.target.value as Form['tier'] } : f))}>
                <option value="">Automatic (from the model's price / name)</option>
                <option value="cheap">Small / cheap — more care</option>
                <option value="mid">Medium</option>
                <option value="top">Strong</option>
              </select>
              <Muted className={styles.modelHint}>A small model gets a short «work carefully» note in its instructions and is asked before it starts tasks even when approvals are off. Writing into the project&apos;s memory, library and brief by hand is refused for every model.</Muted>
            </Field>
            <Field label="Escalation: stronger models for work the agent could not finish (cheaper → stronger)">
              <EscalationEditor steps={form.escalation} providers={providers.map((p) => p.name)} onChange={(v) => setForm((f) => (f ? { ...f, escalation: v } : f))} />
            </Field>
            <Field label="Fallback providers (tried in order if the primary run errors; with an escalation ladder, only when no step is available)">
              <CheckboxGroup
                options={providers.map((p) => p.name).filter((n) => n !== form.provider)}
                selected={form.fallbackProviders}
                onChange={(v) => setList('fallbackProviders', v)}
                empty="no other providers to fall back to"
              />
            </Field>
            <Field label="Skills (none selected = all skills apply)">
              <CheckboxGroup
                options={skillOptions}
                selected={form.skills}
                onChange={(v) => setList('skills', v)}
                empty="no skills found in ./agent/skills"
              />
            </Field>
            <Field label="Disallowed tools (comma-separated; e.g. read-only reviewer)">
              <input
                value={form.disallowedTools}
                onChange={(e) => upd('disallowedTools', e.target.value)}
                placeholder="Write, Edit, NotebookEdit"
              />
            </Field>
            <Field label="Allowed tools (comma-separated; blank = all available)">
              <input
                value={form.allowedTools}
                onChange={(e) => upd('allowedTools', e.target.value)}
                placeholder="leave blank unless restricting to a whitelist"
              />
            </Field>
            <Field label="MCP servers (tool servers this agent may connect to)">
              <CheckboxGroup
                options={mcpOptions.map((m) => m.name)}
                selected={form.mcp}
                onChange={(v) => setList('mcp', v)}
                empty="no MCP servers — add them under Settings → MCP servers"
              />
            </Field>
            <Field label="Instructions (system prompt)">
              <textarea
                value={form.instructions}
                onChange={(e) => upd('instructions', e.target.value)}
                rows={8}
              />
            </Field>
            <Row>
              <Button
                variant="primary"
                type="submit"
                disabled={busy || !form.instructions.trim() || (isNew && !form.name.trim())}
              >
                {busy ? 'Saving…' : 'Save'}
              </Button>
              <Button onClick={() => setForm(null)}>Cancel</Button>
              {!isNew && form.name.toLowerCase() !== 'admin' && (
                <>
                  <span style={{ flex: 1 }} />
                  <Button variant="red" onClick={() => void remove(form.name)} disabled={busy} title="Delete this agent">
                    Delete agent
                  </Button>
                </>
              )}
            </Row>
            {error && <ErrorText>{error}</ErrorText>}
          </form>
        </Modal>
      )}
    </>
  );
}
