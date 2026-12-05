import BackupSettings from "../components/BackupSettings";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Cpu,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import PageHeader from "../components/PageHeader";
import EmptyState from "../components/EmptyState";
import Spinner from "../components/Spinner";
import AccountSettings from "../components/AccountSettings";
import { useToast } from "../components/Toast";
import { api } from "../lib/api";
import type { ModelMapping, Provider, ProviderKey, RouteLog } from "../lib/types";
import { describeApiError } from "../components/sources/sourceUtils";
import { formatDate, relativeTime } from "../lib/format";

const blank = () => ({
  name: "",
  protocol: "openai" as Provider["protocol"],
  baseUrl: "",
  apiKey: "",
  model: "",
  temperature: 0.7,
  maxTokens: 4096,
});

const blankKey = () => ({ name: "", apiKey: "", baseUrl: "" });

function providerStatus(provider: Provider): { label: string; tone: string } {
  if (!provider.enabled) return { label: "已停用", tone: "chip-outline" };
  if (provider.status === "cooldown" && provider.cooldownUntil && provider.cooldownUntil > new Date().toISOString()) {
    return { label: "冷却中", tone: "chip-danger" };
  }
  return { label: "可用", tone: "chip-success" };
}

function keyStatus(key: ProviderKey): { label: string; tone: string } {
  if (key.status === "disabled") return { label: "已停用", tone: "chip-outline" };
  if (key.status === "active") return { label: "可用", tone: "chip-success" };
  const cooling = key.cooldownUntil && key.cooldownUntil > new Date().toISOString();
  if (key.status === "invalid") return { label: cooling ? "失效（冷却）" : "失效（待探活）", tone: "chip-danger" };
  return { label: cooling ? "冷却中" : "冷却（待探活）", tone: "chip-outline" };
}

export default function SettingsPage() {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [mappings, setMappings] = useState<ModelMapping[]>([]);
  const [logs, setLogs] = useState<RouteLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Provider | null>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [keyFormFor, setKeyFormFor] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState(blankKey);
  const [mappingDraft, setMappingDraft] = useState({
    fromProviderId: "",
    fromModel: "",
    toProviderId: "",
    toModel: "",
  });
  const { toast } = useToast();

  const load = useCallback(async () => {
    try {
      const data = await api.providers.list();
      setProviders(data.providers);
      setMappings(data.mappings);
      setLogs(data.routeLogs);
      if (!mappingDraft.fromProviderId && data.providers[0]) {
        setMappingDraft((prev) => ({
          ...prev,
          fromProviderId: prev.fromProviderId || data.providers[0].id,
          fromModel: prev.fromModel || data.providers[0].model,
          toProviderId: prev.toProviderId || data.providers[1]?.id || "",
          toModel: prev.toModel || data.providers[1]?.model || "",
        }));
      }
    } catch (reason) {
      toast(describeApiError(reason), "error");
    } finally {
      setLoading(false);
    }
  }, [mappingDraft.fromProviderId, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const edit = (provider: Provider | null) => {
    setEditing(provider);
    setDraft(
      provider
        ? {
            name: provider.name,
            protocol: provider.protocol,
            baseUrl: provider.baseUrl,
            apiKey: "",
            model: provider.model,
            temperature: provider.temperature,
            maxTokens: provider.maxTokens,
          }
        : blank(),
    );
    setError("");
    setOpen(true);
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (editing) {
        await api.providers.update(editing.id, {
          name: draft.name,
          protocol: draft.protocol,
          baseUrl: draft.baseUrl,
          model: draft.model,
          temperature: draft.temperature,
          maxTokens: draft.maxTokens,
        });
      } else {
        await api.providers.create(draft);
      }
      setOpen(false);
      setDraft(blank());
      toast("模型配置已保存", "success");
      await load();
    } catch (reason) {
      setError(describeApiError(reason));
    } finally {
      setBusy(false);
    }
  };

  const testProvider = async (provider: Provider) => {
    setTesting(provider.id);
    try {
      const result = await api.providers.test(provider.id);
      setTestResults((previous) => ({ ...previous, [provider.id]: result.message }));
      toast(result.message, result.ok ? "success" : "error");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    } finally {
      setTesting(null);
    }
  };

  const testKey = async (provider: Provider, key: ProviderKey) => {
    const id = `key:${key.id}`;
    setTesting(id);
    try {
      const result = await api.providers.keys.test(provider.id, key.id);
      setTestResults((previous) => ({ ...previous, [id]: result.message }));
      toast(result.message, result.ok ? "success" : "error");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    } finally {
      setTesting(null);
    }
  };

  const moveProvider = async (index: number, delta: number) => {
    const next = [...providers];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    try {
      await api.providers.reorder(next.map((provider) => provider.id));
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const moveKey = async (provider: Provider, index: number, delta: number) => {
    const next = [...provider.keys];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    try {
      await api.providers.keys.reorder(provider.id, next.map((key) => key.id));
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const saveKey = async (event: React.FormEvent, provider: Provider) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.providers.keys.create(provider.id, {
        name: keyDraft.name || undefined,
        apiKey: keyDraft.apiKey,
        baseUrl: keyDraft.baseUrl || undefined,
      });
      setKeyFormFor(null);
      setKeyDraft(blankKey());
      toast("API Key 已添加", "success");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    } finally {
      setBusy(false);
    }
  };

  const toggleProvider = async (provider: Provider) => {
    try {
      await api.providers.update(provider.id, { enabled: !provider.enabled });
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const toggleKey = async (provider: Provider, key: ProviderKey) => {
    try {
      await api.providers.keys.update(provider.id, key.id, {
        status: key.status === "disabled" ? "active" : "disabled",
      });
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const resetKey = async (provider: Provider, key: ProviderKey) => {
    try {
      await api.providers.keys.reset(provider.id, key.id);
      toast("密钥状态已重置", "success");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const removeKey = async (provider: Provider, key: ProviderKey) => {
    if (!window.confirm(`删除密钥「${key.name || key.apiKeyMasked}」？`)) return;
    try {
      await api.providers.keys.remove(provider.id, key.id);
      toast("密钥已删除", "success");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const removeProvider = async (provider: Provider) => {
    if (!window.confirm(`删除模型「${provider.name}」？已有会话仍会保留，需要重新选择模型。`)) return;
    try {
      await api.providers.remove(provider.id);
      await load();
      toast("模型已删除", "success");
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const resetProviderStatus = async (provider: Provider) => {
    try {
      await api.providers.resetOne(provider.id);
      toast("冷却状态已重置", "success");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const addMapping = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.providers.mappings.create(mappingDraft);
      toast("模型映射已添加", "success");
      await load();
    } catch (reason) {
      toast(describeApiError(reason), "error");
    } finally {
      setBusy(false);
    }
  };

  const removeMapping = async (mapping: ModelMapping) => {
    try {
      await api.providers.mappings.remove(mapping.id);
      await load();
      toast("模型映射已删除", "success");
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  const refreshLogs = async () => {
    try {
      const result = await api.providers.routeLogs(30);
      setLogs(result.logs);
    } catch (reason) {
      toast(describeApiError(reason), "error");
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Settings"
        title="AI 模型"
        description="配置多个模型与 API Key，按优先级自动轮换和回退，会话不中断。"
        actions={
          <button className="btn btn-primary btn-sm" onClick={() => edit(null)}>
            <Plus size={14} />
            添加模型
          </button>
        }
      />
      <div className="px-6 py-7 lg:px-10">
        <div className="mb-6 flex flex-wrap gap-2">
          <span className="btn btn-accent btn-sm" aria-current="page">
            AI 模型
          </span>
          <Link className="btn btn-ghost btn-sm" to="/settings/ai-access">
            AI 接入
          </Link>
        </div>

        {open && (
          <form onSubmit={save} className="card mb-6 p-5" aria-label={editing ? "编辑模型" : "添加模型"}>
            <h2 className="mb-1 font-display text-lg font-semibold">
              {editing ? "编辑模型" : "添加模型"}
            </h2>
            <p className="mb-5 text-xs text-[var(--muted)]">
              {editing
                ? "API Key 在模型卡片中单独管理，可配置多个并按优先级轮换。"
                : "保存后可在模型卡片中继续添加多个 API Key。"}
            </p>
            <fieldset disabled={busy} className="grid gap-4 md:grid-cols-2">
              <label className="field">
                <span className="label">配置名称</span>
                <input
                  autoFocus
                  required
                  maxLength={100}
                  className="input"
                  value={draft.name}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  placeholder="例如：OpenCode Go"
                />
              </label>
              <label className="field">
                <span className="label">API 协议</span>
                <select
                  className="select"
                  value={draft.protocol}
                  onChange={(event) =>
                    setDraft({ ...draft, protocol: event.target.value as Provider["protocol"] })
                  }
                >
                  <option value="openai">OpenAI 兼容</option>
                  <option value="anthropic">Anthropic 兼容</option>
                </select>
              </label>
              <label className="field">
                <span className="label">Base URL</span>
                <input
                  required
                  type="url"
                  className="input"
                  value={draft.baseUrl}
                  onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                  placeholder={
                    draft.protocol === "openai" ? "https://api.example.com/v1" : "https://api.example.com"
                  }
                />
                <span className="text-xs text-[var(--muted)]">
                  单个 Key 可覆盖此地址，用于同提供商不同网关。
                </span>
              </label>
              <label className="field">
                <span className="label">模型 ID</span>
                <input
                  required
                  maxLength={200}
                  className="input"
                  value={draft.model}
                  onChange={(event) => setDraft({ ...draft, model: event.target.value })}
                  placeholder="服务商提供的模型名称"
                />
              </label>
              {!editing && (
                <label className="field md:col-span-2">
                  <span className="label">第一个 API Key</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    maxLength={2000}
                    className="input"
                    value={draft.apiKey}
                    onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                    placeholder="输入 API Key"
                  />
                </label>
              )}
              <label className="field">
                <span className="label">温度</span>
                <input
                  type="number"
                  required
                  min={0}
                  max={2}
                  step={0.1}
                  className="input"
                  value={draft.temperature}
                  onChange={(event) => setDraft({ ...draft, temperature: Number(event.target.value) })}
                />
              </label>
              <label className="field">
                <span className="label">最大输出 Tokens</span>
                <input
                  type="number"
                  required
                  min={1}
                  max={32768}
                  className="input"
                  value={draft.maxTokens}
                  onChange={(event) => setDraft({ ...draft, maxTokens: Number(event.target.value) })}
                />
              </label>
            </fieldset>
            {error && (
              <p role="alert" className="mt-4 text-sm text-[var(--danger)]">
                {error}
              </p>
            )}
            <div className="mt-5 flex gap-2">
              <button disabled={busy} className="btn btn-accent">
                {busy && <Loader2 size={14} className="spin" />}
                保存模型
              </button>
              <button
                disabled={busy}
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setOpen(false);
                  setDraft(blank());
                }}
              >
                取消
              </button>
            </div>
          </form>
        )}

        {loading ? (
          <Spinner />
        ) : providers.length === 0 ? (
          <EmptyState
            icon={Cpu}
            title="还没有配置模型"
            description="添加兼容 OpenAI 或 Anthropic 协议的模型服务，配置多个 Key 后可自动轮换与回退。"
            action={
              <button className="btn btn-accent" onClick={() => edit(null)}>
                添加第一个模型
              </button>
            }
          />
        ) : (
          <>
            <section aria-label="模型回退链">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-semibold">回退链</h2>
                  <p className="text-xs text-[var(--muted)]">
                    按从上到下的顺序回退。会话优先使用所选模型；不可用时依次尝试下一个模型，并按映射表切换模型。
                  </p>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={() => void api.providers.reset().then(load)}>
                  <RefreshCw size={13} /> 重置全部冷却
                </button>
              </div>
              <div className="space-y-4">
                {providers.map((provider, index) => {
                  const status = providerStatus(provider);
                  return (
                    <article key={provider.id} className="card p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[12px] font-semibold text-[var(--accent-strong)]">
                            {index + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="font-semibold">{provider.name}</h3>
                              <span className={`chip ${status.tone}`}>{status.label}</span>
                              <span className="chip chip-outline">
                                {provider.protocol === "openai" ? "OpenAI 兼容" : "Anthropic 兼容"}
                              </span>
                              {!provider.enabled && <span className="chip chip-outline">已停用</span>}
                            </div>
                            <p className="mt-1 break-all text-sm text-[var(--muted)]">{provider.model}</p>
                            <p className="mt-0.5 break-all text-xs text-[var(--muted-2)]">{provider.baseUrl}</p>
                            <p className="mt-1 text-[11px] text-[var(--muted-2)]">
                              请求 {provider.usage.requests} · 成功 {provider.usage.successes} · 失败{" "}
                              {provider.usage.failures} · 最近使用 {relativeTime(provider.lastUsedAt)}
                            </p>
                            {provider.lastError && (
                              <p className="mt-1 break-words text-[11px] text-[var(--danger)]">
                                最近错误：{provider.lastError}
                              </p>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            className="btn btn-ghost btn-sm"
                            disabled={index === 0}
                            onClick={() => void moveProvider(index, -1)}
                            title="上移"
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            className="btn btn-ghost btn-sm"
                            disabled={index === providers.length - 1}
                            onClick={() => void moveProvider(index, 1)}
                            title="下移"
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            className="btn btn-ghost btn-sm"
                            disabled={testing !== null}
                            onClick={() => void testProvider(provider)}
                          >
                            {testing === provider.id ? (
                              <Loader2 size={13} className="spin" />
                            ) : (
                              <CheckCircle2 size={13} />
                            )}
                            测试
                          </button>
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => void resetProviderStatus(provider)}
                          >
                            重置冷却
                          </button>
                          <button className="btn btn-ghost btn-sm" onClick={() => void toggleProvider(provider)}>
                            {provider.enabled ? "停用" : "启用"}
                          </button>
                          <button className="btn btn-ghost btn-sm" onClick={() => edit(provider)}>
                            <Pencil size={13} />
                            编辑
                          </button>
                          <button className="btn btn-ghost btn-sm" onClick={() => void removeProvider(provider)}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>

                      {testResults[provider.id] && (
                        <p
                          role="status"
                          className="mt-3 break-words rounded-lg bg-[var(--paper-2)] px-3 py-2 text-xs text-[var(--muted)]"
                        >
                          {testResults[provider.id]}
                        </p>
                      )}

                      <div className="mt-4 space-y-2">
                        {provider.keys.map((key, keyIndex) => {
                          const keyState = keyStatus(key);
                          return (
                            <div
                              key={key.id}
                              className="rounded-xl border border-[var(--line)] bg-[var(--paper-2)] px-3 py-2.5"
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <KeyRound size={13} className="text-[var(--muted)]" />
                                <span className="text-[12.5px] font-medium">{key.name || "API Key"}</span>
                                <span className={`chip ${keyState.tone}`}>{keyState.label}</span>
                                <code className="text-[11px] text-[var(--muted)]">{key.apiKeyMasked}</code>
                                {key.baseUrl && (
                                  <span className="break-all text-[10.5px] text-[var(--muted-2)]">
                                    {key.baseUrl}
                                  </span>
                                )}
                                <span className="text-[10.5px] text-[var(--muted-2)]">
                                  请求 {key.requestCount} · 成功 {key.successCount} · 失败 {key.failureCount}
                                  {key.lastUsedAt ? ` · ${relativeTime(key.lastUsedAt)}` : ""}
                                </span>
                                <span className="ml-auto flex flex-wrap gap-1">
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    disabled={keyIndex === 0}
                                    onClick={() => void moveKey(provider, keyIndex, -1)}
                                    title="提高优先级"
                                  >
                                    <ArrowUp size={12} />
                                  </button>
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    disabled={keyIndex === provider.keys.length - 1}
                                    onClick={() => void moveKey(provider, keyIndex, 1)}
                                    title="降低优先级"
                                  >
                                    <ArrowDown size={12} />
                                  </button>
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    disabled={testing === `key:${key.id}`}
                                    onClick={() => void testKey(provider, key)}
                                  >
                                    {testing === `key:${key.id}` ? (
                                      <Loader2 size={12} className="spin" />
                                    ) : (
                                      "测试"
                                    )}
                                  </button>
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => void resetKey(provider, key)}
                                  >
                                    重置
                                  </button>
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    onClick={() => void toggleKey(provider, key)}
                                  >
                                    {key.status === "disabled" ? "启用" : "停用"}
                                  </button>
                                  <button
                                    className="btn btn-ghost btn-sm"
                                    disabled={provider.keys.length <= 1}
                                    onClick={() => void removeKey(provider, key)}
                                    title={provider.keys.length <= 1 ? "至少保留一个密钥" : "删除"}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </span>
                              </div>
                              {key.lastError && (
                                <p className="mt-1 break-words text-[10.5px] text-[var(--danger)]">
                                  {key.lastError}
                                </p>
                              )}
                              {testResults[`key:${key.id}`] && (
                                <p className="mt-1 break-words text-[10.5px] text-[var(--muted)]">
                                  {testResults[`key:${key.id}`]}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {keyFormFor === provider.id ? (
                        <form
                          onSubmit={(event) => void saveKey(event, provider)}
                          className="mt-3 grid gap-2 rounded-xl border border-[var(--line)] p-3 md:grid-cols-3"
                        >
                          <input
                            className="input"
                            placeholder="密钥名称（可选）"
                            maxLength={100}
                            value={keyDraft.name}
                            onChange={(event) => setKeyDraft({ ...keyDraft, name: event.target.value })}
                          />
                          <input
                            className="input"
                            type="password"
                            autoComplete="new-password"
                            required
                            maxLength={2000}
                            placeholder="API Key"
                            value={keyDraft.apiKey}
                            onChange={(event) => setKeyDraft({ ...keyDraft, apiKey: event.target.value })}
                          />
                          <input
                            className="input"
                            type="url"
                            placeholder="单独 Base URL（可选）"
                            value={keyDraft.baseUrl}
                            onChange={(event) => setKeyDraft({ ...keyDraft, baseUrl: event.target.value })}
                          />
                          <div className="flex gap-2 md:col-span-3">
                            <button disabled={busy} className="btn btn-accent btn-sm">
                              保存 Key
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => {
                                setKeyFormFor(null);
                                setKeyDraft(blankKey());
                              }}
                            >
                              取消
                            </button>
                          </div>
                        </form>
                      ) : (
                        <button
                          className="btn btn-ghost btn-sm mt-3"
                          onClick={() => {
                            setKeyFormFor(provider.id);
                            setKeyDraft(blankKey());
                          }}
                        >
                          <Plus size={13} /> 添加 API Key
                        </button>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>

            <section className="mt-8" aria-label="模型等价映射">
              <h2 className="font-display text-lg font-semibold">模型等价映射</h2>
              <p className="text-xs text-[var(--muted)]">
                回退到其他提供商时优先使用这里的映射；没有映射时按同模型家族就近选择，仍不匹配则使用该提供商配置的模型。
              </p>
              <form onSubmit={addMapping} className="card mt-3 grid gap-3 p-4 md:grid-cols-5">
                <label className="field">
                  <span className="label">源提供商</span>
                  <select
                    className="select"
                    value={mappingDraft.fromProviderId}
                    onChange={(event) => {
                      const provider = providers.find((item) => item.id === event.target.value);
                      setMappingDraft({
                        ...mappingDraft,
                        fromProviderId: event.target.value,
                        fromModel: provider?.model ?? mappingDraft.fromModel,
                      });
                    }}
                  >
                    <option value="">选择…</option>
                    {providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="label">源模型</span>
                  <input
                    className="input"
                    value={mappingDraft.fromModel}
                    onChange={(event) => setMappingDraft({ ...mappingDraft, fromModel: event.target.value })}
                    placeholder="例如 deepseek-v4.1-flash"
                  />
                </label>
                <label className="field">
                  <span className="label">目标提供商</span>
                  <select
                    className="select"
                    value={mappingDraft.toProviderId}
                    onChange={(event) => {
                      const provider = providers.find((item) => item.id === event.target.value);
                      setMappingDraft({
                        ...mappingDraft,
                        toProviderId: event.target.value,
                        toModel: provider?.model ?? mappingDraft.toModel,
                      });
                    }}
                  >
                    <option value="">选择…</option>
                    {providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="label">目标模型</span>
                  <input
                    className="input"
                    value={mappingDraft.toModel}
                    onChange={(event) => setMappingDraft({ ...mappingDraft, toModel: event.target.value })}
                    placeholder="例如 deepseek-chat"
                  />
                </label>
                <div className="flex items-end">
                  <button disabled={busy || !mappingDraft.fromProviderId || !mappingDraft.toProviderId} className="btn btn-accent btn-sm">
                    添加映射
                  </button>
                </div>
              </form>
              {mappings.length > 0 && (
                <div className="mt-3 space-y-2">
                  {mappings.map((mapping) => (
                    <div
                      key={mapping.id}
                      className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--line)] bg-[var(--card)] px-3 py-2 text-[12px]"
                    >
                      <span className="font-medium">{mapping.fromProviderName}</span>
                      <code className="text-[11px] text-[var(--muted)]">{mapping.fromModel}</code>
                      <span className="text-[var(--muted-2)]">→</span>
                      <span className="font-medium">{mapping.toProviderName}</span>
                      <code className="text-[11px] text-[var(--muted)]">{mapping.toModel}</code>
                      <button className="btn btn-ghost btn-sm ml-auto" onClick={() => void removeMapping(mapping)}>
                        <Trash2 size={12} /> 删除
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="mt-8" aria-label="切换记录">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-semibold">切换记录</h2>
                  <p className="text-xs text-[var(--muted)]">密钥/提供商自动切换、限流重试与恢复探活都会记录在这里。</p>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={() => void refreshLogs()}>
                  <RefreshCw size={13} /> 刷新
                </button>
              </div>
              <div className="card mt-3 overflow-x-auto">
                {logs.length === 0 ? (
                  <p className="px-4 py-6 text-center text-xs text-[var(--muted)]">暂无切换记录</p>
                ) : (
                  <table className="w-full min-w-[680px] text-left text-[11.5px]">
                    <thead className="border-b border-[var(--line)] text-[10.5px] uppercase tracking-wide text-[var(--muted-2)]">
                      <tr>
                        <th className="px-3 py-2 font-medium">时间</th>
                        <th className="px-3 py-2 font-medium">类型</th>
                        <th className="px-3 py-2 font-medium">从</th>
                        <th className="px-3 py-2 font-medium">到</th>
                        <th className="px-3 py-2 font-medium">原因</th>
                        <th className="px-3 py-2 font-medium">状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {logs.map((log) => (
                        <tr key={log.id} className="border-b border-[var(--line)] last:border-0">
                          <td className="whitespace-nowrap px-3 py-2 text-[var(--muted-2)]">
                            {formatDate(log.createdAt, true)}
                          </td>
                          <td className="px-3 py-2">{log.scope}</td>
                          <td className="px-3 py-2">
                            {log.fromProviderName || "—"}
                            {log.fromKeyPrefix ? ` / ${log.fromKeyPrefix}***` : ""}
                            {log.fromModel ? ` / ${log.fromModel}` : ""}
                          </td>
                          <td className="px-3 py-2">
                            {log.toProviderName || "—"}
                            {log.toKeyPrefix ? ` / ${log.toKeyPrefix}***` : ""}
                            {log.toModel ? ` / ${log.toModel}` : ""}
                          </td>
                          <td className="max-w-[280px] break-words px-3 py-2 text-[var(--muted)]">
                            {log.reason}
                          </td>
                          <td className="px-3 py-2">{log.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          </>
        )}

        <BackupSettings />
        <AccountSettings />
      </div>
    </div>
  );
}
