import { serviceMessage } from "./community/server-messages.ts";
import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Braces,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Cloud,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Network,
  Plus,
  Radio,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  Waypoints,
  X,
  Zap,
} from "lucide-react";
import type {
  ModelEntry,
  Provider,
  ProviderKind,
  Settings,
} from "../../src/shared/types";
import { api, messageOf, post, put, remove } from "./api";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  PageHeader,
  Select,
  Spinner,
  modelKey,
  parseModelKey,
} from "./ui";

const presets: Record<
  ProviderKind,
  { name: string; baseUrl: string; hint: string; badge: string }
> = {
  openai: {
    get name() { return uiCopy("OpenAI 兼容"); },
    baseUrl: "https://api.openai.com/v1",
    get hint() { return uiCopy("支持 OpenAI 及兼容的模型服务，包括自建网关。"); },
    badge: "O",
  },
  qwen: {
    get name() { return uiCopy("通义千问"); },
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    get hint() { return uiCopy("使用阿里云百炼 API Key；具体模型权限以账号开通范围为准。"); },
    badge: "Q",
  },
  zhipu: {
    get name() { return uiCopy("智谱 AI"); },
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    get hint() { return uiCopy("使用智谱开放平台 API Key；聊天与向量模型可使用同一服务连接。"); },
    badge: "Z",
  },
  ollama: {
    name: "Ollama",
    baseUrl: "http://127.0.0.1:11434",
    get hint() { return uiCopy("填写 LoreFerry 服务端可以访问的 Ollama 地址，通常无需 API Key。私网地址需管理员启用。"); },
    badge: "L",
  },
};

export function modelOptions(
  providers: Provider[],
  kind: "chat" | "embedding",
) {
  return providers.flatMap((provider) =>
    provider.models
      .filter((model) => model.kind === kind)
      .map((model) => ({
        value: modelKey({ providerId: provider.id, modelId: model.id }),
        label: model.id,
        group: provider.name,
        description: `${model.source === "manual" ? uiCopy("手动添加") : model.source === "official" ? uiCopy("服务商目录 · 待验证") : uiCopy("服务商发现")}${model.dimensions ? uiCopy(" · {0} 维", model.dimensions) : ""}`,
      })),
  );
}

export default function Providers({
  settings,
  onSettings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<Provider | "new" | null>(null);
  const [deleting, setDeleting] = useState<Provider | null>(null);
  const [busy, setBusy] = useState("");
  const [chat, setChat] = useState(modelKey(settings.chatModel));
  const [embedding, setEmbedding] = useState(modelKey(settings.embeddingModel));
  const [saveBusy, setSaveBusy] = useState(false);
  const testTrigger = useRef<HTMLButtonElement | null>(null);
  const [testResult, setTestResult] = useState<{
    kind: "chat" | "embedding";
    success: boolean;
    providerName: string;
    modelId: string;
    message: string;
    dimensions?: number;
  } | null>(null);
  const [providerWarnings, setProviderWarnings] = useState<
    Record<string, string>
  >({});
  const load = async () => {
    try {
      const data = await api<Provider[]>("/providers");
      setProviders(data);
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    setChat(modelKey(settings.chatModel));
    setEmbedding(modelKey(settings.embeddingModel));
  }, [settings]);
  const chats = useMemo(() => modelOptions(providers, "chat"), [providers]);
  const embeddings = useMemo(
    () => modelOptions(providers, "embedding"),
    [providers],
  );
  const validChat = chats.some((option) => option.value === chat);
  const validEmbedding = embeddings.some(
    (option) => option.value === embedding,
  );
  const discover = async (provider: Provider) => {
    setBusy(`discover:${provider.id}`);
    setError("");
    setNotice("");
    try {
      const result = await post<{ provider: Provider; warning?: string; notice?: string }>(
        `/providers/${provider.id}/discover`,
      );
      setProviders((current) =>
        current.map((value) =>
          value.id === provider.id ? result.provider : value,
        ),
      );
      setProviderWarnings((current) => ({
        ...current,
        [provider.id]: result.warning ? serviceMessage(result.warning, "Discovery was incomplete. Existing model candidates remain available for individual connection tests.") : "",
      }));
      if (!result.warning || result.notice)
        setNotice((result.notice && serviceMessage(result.notice, "Model catalog updated. Test each model to confirm access.")) || uiCopy("已更新「{0}」的模型目录，模型实际可调用性请通过测试确认。", provider.name));
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy("");
    }
  };
  const test = async (kind: "chat" | "embedding", trigger: HTMLButtonElement) => {
    const selected = kind === "chat" ? chat : embedding;
    if (!selected) return;
    const { providerId, modelId } = parseModelKey(selected);
    testTrigger.current = trigger;
    const context = { kind, modelId, providerName: providers.find(provider => provider.id === providerId)?.name || uiCopy("模型服务商") };
    setBusy(`test:${kind}`);
    setError("");
    setNotice("");
    try {
      const result = await post<{
        ok: boolean;
        dimensions?: number;
        message?: string;
      }>(`/providers/${providerId}/test`, { modelId, kind });
      setTestResult({
        ...context,
        success: result.ok,
        message: (result.message && serviceMessage(result.message, result.ok ? "The model responded to the connection test." : "The model connection test failed.")) || uiCopy("{0}模型连接{1}。", kind === "chat" ? uiCopy("聊天") : uiCopy("向量"), result.ok ? uiCopy("成功") : uiCopy("失败")),
        ...(result.dimensions && { dimensions: result.dimensions }),
      });
    } catch (error) {
      setTestResult({ ...context, success: false, message: messageOf(error) });
    } finally {
      setBusy("");
    }
  };
  const saveSettings = async () => {
    setSaveBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await put<Settings>("/settings", {
        chatModel: parseModelKey(chat),
        embeddingModel: parseModelKey(embedding),
      });
      onSettings(result);
      setNotice(uiCopy("默认模型已保存。新建知识库将使用当前向量模型。"));
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setSaveBusy(false);
    }
  };
  return (
    <div className="page-scroll">
      <div className="page-container providers-page">
        <PageHeader
          eyebrow={uiCopy("模型连接")}
          title={uiCopy("模型服务")}
          description={uiCopy("统一管理服务连接，再分别选择聊天模型和向量模型。")}
          action={
            <Button
              onClick={() => setEditing("new")}
              data-testid="add-provider"
            >
              <Plus size={17} />
              {uiCopy("添加服务商")}
            </Button>
          }
        />
        {error && <Alert>{error}</Alert>}
        {notice && <Alert tone="success">{notice}</Alert>}
        <section className="model-defaults panel">
          <header className="panel-header">
            <div className="panel-heading">
              <div className="tiny-icon">
                <Settings2 size={19} />
              </div>
              <div>
                <h2>{uiCopy("我的默认模型")}</h2>
                <p>{uiCopy("两个模型承担不同职责，可以来自不同服务商。")}</p>
              </div>
            </div>
            {settings.ready ? (
              <Badge tone="accent">
                <CircleCheck size={12} />
                {uiCopy("已配置")}
              </Badge>
            ) : (
              <Badge tone="warning">{uiCopy("待完成配置")}</Badge>
            )}
          </header>
          <div className="model-default-grid">
            <div className="model-default-card">
              <div className="model-type-heading">
                <Bot size={21} />
                <div>
                  <h3>
                    {uiCopy("聊天模型")} <span className="required">*</span>
                  </h3>
                  <p>{uiCopy("根据分类标签路由检索，并生成自测对话回答")}</p>
                </div>
              </div>
              <Select
                label={uiCopy("默认聊天模型")}
                placeholder={uiCopy("请选择聊天模型")}
                value={validChat ? chat : ""}
                onChange={setChat}
                options={chats}
              />
              <button
                className="text-button model-test"
                disabled={!validChat || !!busy}
                onClick={(event) => test("chat", event.currentTarget)}
              >
                {busy === "test:chat" ? (
                  <LoaderCircle size={14} className="spin" />
                ) : (
                  <Zap size={14} />
                )}
                {uiCopy("测试聊天连接")}
              </button>
            </div>
            <div className="model-default-card">
              <div className="model-type-heading">
                <Waypoints size={21} />
                <div>
                  <h3>
                    {uiCopy("向量模型")} <span className="required">*</span>
                  </h3>
                  <p>{uiCopy("将文档和检索问题转换为同一空间的向量")}</p>
                </div>
              </div>
              <Select
                label={uiCopy("默认向量模型")}
                placeholder={uiCopy("请选择向量模型")}
                value={validEmbedding ? embedding : ""}
                onChange={setEmbedding}
                options={embeddings}
              />
              <button
                className="text-button model-test"
                disabled={!validEmbedding || !!busy}
                onClick={(event) => test("embedding", event.currentTarget)}
              >
                {busy === "test:embedding" ? (
                  <LoaderCircle size={14} className="spin" />
                ) : (
                  <Zap size={14} />
                )}
                {uiCopy("测试向量连接")}
              </button>
            </div>
          </div>
          <footer className="panel-footer">
            <p>
              <ShieldCheck size={15} />
              {uiCopy("密钥仅保存在服务端，不会返回浏览器。")}
            </p>
            <Button
              loading={saveBusy}
              disabled={!validChat || !validEmbedding}
              onClick={saveSettings}
              data-testid="save-model-settings"
            >
              {uiCopy("保存默认模型")}
              <ChevronRight size={16} />
            </Button>
          </footer>
        </section>
        <div className="section-title">
          <div>
            <h2>
              {uiCopy("已连接的服务商")} <span>{providers.length}</span>
            </h2>
            <p>{uiCopy("聊天与向量模型共用服务连接，具体能力由模型类型明确区分。")}</p>
          </div>
        </div>
        {loading ? (
          <Spinner />
        ) : !providers.length ? (
          <div className="panel">
            <EmptyState
              icon={Cloud}
              title={uiCopy("连接你的第一个模型服务")}
              description={uiCopy("支持通义千问、智谱 AI、OpenAI 兼容服务和本地 Ollama。添加后发现模型，或手动填写模型 ID。")}
              action={
                <Button onClick={() => setEditing("new")}>
                  <Plus size={16} />
                  {uiCopy("添加服务商")}
                </Button>
              }
            />
          </div>
        ) : (
          <div className="provider-grid">
            {providers.map((provider) => (
              <article className="provider-card panel" key={provider.id}>
                <header>
                  <div className={`provider-avatar provider-${provider.kind}`}>
                    {presets[provider.kind]?.badge || "O"}
                  </div>
                  <div className="provider-title">
                    <h3 className="selectable-text">{provider.name}</h3>
                    <span>{presets[provider.kind]?.name || provider.kind}</span>
                  </div>
                  <IconButton
                    label={uiCopy("编辑{0}", provider.name)}
                    onClick={() => setEditing(provider)}
                  >
                    <Settings2 size={17} />
                  </IconButton>
                  <IconButton
                    label={uiCopy("删除{0}", provider.name)}
                    onClick={() => setDeleting(provider)}
                  >
                    <Trash2 size={16} />
                  </IconButton>
                </header>
                <div className="provider-url selectable-text" data-tooltip={provider.baseUrl} data-tooltip-when="overflow">
                  <Network size={13} />
                  {provider.baseUrl}
                </div>
                <div className="provider-key">
                  <KeyRound size={13} />
                  {provider.hasKey
                    ? uiCopy("API Key 已安全保存")
                    : provider.kind === "ollama"
                      ? uiCopy("本地服务 · 无 API Key")
                      : uiCopy("未配置 API Key")}
                </div>
                <div className="provider-models">
                  {provider.models.slice(0, 9).map((model) => (
                    <span
                      key={`${model.kind}:${model.id}`}
                      className="model-pill selectable-text"
                      data-tooltip={uiCopy("{0} 来源：{1}", model.id, ({ provider: uiCopy("服务商接口发现"), official: uiCopy("官方候选，尚未验证可用性"), manual: uiCopy("手动配置") })[model.source])}
                    >
                      {model.kind === "chat" ? (
                        <Bot size={12} />
                      ) : (
                        <Waypoints size={12} />
                      )}
                      <span>{model.id}</span>
                      {model.source === "official" && (
                        <i data-tooltip={uiCopy("官方候选，需通过连接测试确认当前账户是否可用")} />
                      )}
                    </span>
                  ))}
                  {provider.models.length > 9 && (
                    <span className="model-overflow">
                      +{provider.models.length - 9}
                    </span>
                  )}
                  {!provider.models.length && (
                    <p>{uiCopy("尚无模型，请发现模型或编辑添加。")}</p>
                  )}
                </div>
                {providerWarnings[provider.id] && (
                  <Alert tone="warning">{providerWarnings[provider.id]}</Alert>
                )}
                <footer>
                  <span>
                    {provider.models.filter((m) => m.kind === "chat").length}{" "}
                    {uiCopy("聊天 ·")}{" "}
                    {
                      provider.models.filter((m) => m.kind === "embedding")
                        .length
                    }{" "}
                    {uiCopy("向量")}
                  </span>
                  <Button
                    variant="ghost"
                    size="small"
                    loading={busy === `discover:${provider.id}`}
                    disabled={!!busy}
                    onClick={() => discover(provider)}
                  >
                    <RefreshCw size={14} />
                    {uiCopy("发现模型")}
                  </Button>
                </footer>
              </article>
            ))}
          </div>
        )}
        <Dialog
          open={!!testResult}
          onOpenChange={(open) => !open && setTestResult(null)}
          title={uiCopy("{0}模型连接{1}", testResult?.kind === "embedding" ? uiCopy("向量") : uiCopy("聊天"), testResult?.success ? uiCopy("成功") : uiCopy("失败"))}
          description={testResult?.success ? uiCopy("所选模型已响应本次连接测试。") : uiCopy("请根据错误信息检查服务连接或模型配置后重试。")}
          returnFocusTo={testTrigger.current}
          footer={<Button onClick={() => setTestResult(null)}>{uiCopy("确定")}</Button>}
        >
          {testResult && <>
            <div className={`connection-test-result ${testResult.success ? "success" : "failure"}`}>
              <span className="connection-test-icon" aria-hidden="true">{testResult.success ? <CircleCheck size={28}/> : <CircleAlert size={28}/>}</span>
              <p role={testResult.success ? "status" : "alert"}>{testResult.message}</p>
            </div>
            <dl className="connection-test-details">
              <div><dt>{uiCopy("服务商")}</dt><dd>{testResult.providerName}</dd></div>
              <div><dt>{uiCopy("模型")}</dt><dd className="mono">{testResult.modelId}</dd></div>
              {testResult.dimensions && <div><dt>{uiCopy("向量维度")}</dt><dd>{testResult.dimensions} {uiCopy("维")}</dd></div>}
            </dl>
          </>}
        </Dialog>
        <ProviderEditor
          open={!!editing}
          provider={editing === "new" ? undefined : editing || undefined}
          onOpenChange={(open) => !open && setEditing(null)}
          onSaved={(provider) => {
            setProviders((current) =>
              current.some((value) => value.id === provider.id)
                ? current.map((value) =>
                    value.id === provider.id ? provider : value,
                  )
                : [...current, provider],
            );
            setEditing(null);
            setNotice(uiCopy("服务连接已保存。可发现模型，再配置两个默认模型。"));
          }}
        />
        <ConfirmDialog
          open={!!deleting}
          onOpenChange={(open) => !open && setDeleting(null)}
          title={uiCopy("删除模型服务商")}
          description={uiCopy("确认删除「{0}」及其保存的密钥吗？正在被知识库使用的服务无法删除。", deleting?.name || "")}
          loading={busy === "delete"}
          onConfirm={async () => {
            if (!deleting) return;
            setBusy("delete");
            setError("");
            try {
              await remove(`/providers/${deleting.id}`);
              setProviders((current) =>
                current.filter((p) => p.id !== deleting.id),
              );
              setDeleting(null);
              const next = await api<Settings>("/settings");
              onSettings(next);
            } catch (error) {
              setError(messageOf(error));
              setDeleting(null);
            } finally {
              setBusy("");
            }
          }}
        />
      </div>
    </div>
  );
}

function ProviderEditor({
  open,
  onOpenChange,
  provider,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider?: Provider;
  onSaved: (provider: Provider) => void;
}) {
  const [kind, setKind] = useState<ProviderKind>("openai");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<ModelEntry[]>([]);
  const [manualId, setManualId] = useState("");
  const [manualKind, setManualKind] = useState<"chat" | "embedding">("chat");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    setKind(provider?.kind || "openai");
    setName(provider?.name || "");
    setBaseUrl(provider?.baseUrl || presets.openai.baseUrl);
    setKey("");
    setModels(provider?.models || []);
    setManualId("");
    setManualKind("chat");
    setError("");
    setShowKey(false);
  }, [open, provider]);
  const addModel = () => {
    const id = manualId.trim();
    if (!id) return;
    if (!models.some((model) => model.id === id && model.kind === manualKind))
      setModels((current) => [
        ...current,
        { id, kind: manualKind, source: "manual" },
      ]);
    setManualId("");
  };
  const save = async (event?: React.FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    setError("");
    const modelList =
      manualId.trim() &&
      !models.some(
        (model) => model.id === manualId.trim() && model.kind === manualKind,
      )
        ? [
            ...models,
            {
              id: manualId.trim(),
              kind: manualKind,
              source: "manual" as const,
            },
          ]
        : models;
    const body = {
      name: name.trim(),
      kind,
      baseUrl: baseUrl.trim(),
      ...(key.trim() ? { apiKey: key.trim() } : {}),
      ...(provider || modelList.length ? { models: modelList } : {}),
    };
    try {
      const result = provider
        ? await put<Provider>(`/providers/${provider.id}`, body)
        : await post<Provider>("/providers", body);
      onSaved(result);
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => !busy && onOpenChange(value)}
      title={provider ? uiCopy("编辑模型服务商") : uiCopy("添加模型服务商")}
      description={uiCopy("一个服务连接可同时提供聊天与向量能力；密钥不会在浏览器中回显。")}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {uiCopy("取消")}
          </Button>
          <Button
            type="submit"
            form="provider-form"
            disabled={!name.trim() || !baseUrl.trim()}
            loading={busy}
          >
            {uiCopy("保存服务商")}
          </Button>
        </>
      }
    >
      <form id="provider-form" onSubmit={save} className="form-stack">
        {error && <Alert>{error}</Alert>}
        <Field label={uiCopy("服务类型")} required>
          <Select
            value={kind}
            onChange={(value) => {
              const next = value as ProviderKind;
              setKind(next);
              if (!provider) {
                setBaseUrl(presets[next].baseUrl);
                if (
                  !name ||
                  Object.values(presets).some((preset) => preset.name === name)
                )
                  setName(presets[next].name);
              }
            }}
            options={Object.entries(presets).map(([value, preset]) => ({
              value,
              label: preset.name,
            }))}
          />
        </Field>
        <Field label={uiCopy("连接名称")} required>
          <input
            className="field"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            placeholder={uiCopy("例如：我的百炼服务")}
            required
          />
        </Field>
        <Field label={uiCopy("服务地址")} hint={presets[kind].hint} required>
          <input
            className="field mono"
            type="url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            required
            placeholder="https://…/v1"
          />
        </Field>
        <Field
          label="API Key"
          hint={
            provider?.hasKey
              ? uiCopy("留空保留原密钥；填写内容将替换现有密钥。")
              : uiCopy("密钥会加密保存在服务端。Ollama 通常可留空。")
          }
        >
          <div className="secret-field">
            <input
              className="field mono"
              type={showKey ? "text" : "password"}
              value={key}
              autoComplete="off"
              onChange={(event) => setKey(event.target.value)}
              placeholder={
                provider?.hasKey
                  ? uiCopy("已保存 · 留空保留")
                  : uiCopy("输入服务商提供的 API Key")
              }
            />
            <IconButton
              type="button"
              label={showKey ? uiCopy("隐藏密钥") : uiCopy("显示密钥")}
              onClick={() => setShowKey(!showKey)}
            >
              {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </IconButton>
          </div>
        </Field>
        <div className="form-divider" />
        <div className="manual-model-heading">
          <h3>{uiCopy("模型目录")}</h3>
          <Badge>{models.length}</Badge>
        </div>
        <p className="field-hint">
          {uiCopy("可在保存后发现模型，也可手动添加准确的模型 ID。目录中可见不代表当前密钥一定具备调用权限。")}
        </p>
        <div className="manual-model-row">
          <Select
            label={uiCopy("模型类型")}
            value={manualKind}
            onChange={(value) => setManualKind(value as "chat" | "embedding")}
            options={[
              { value: "chat", label: uiCopy("聊天模型") },
              { value: "embedding", label: uiCopy("向量模型") },
            ]}
          />
          <input
            className="field mono"
            aria-label={uiCopy("模型 ID")}
            value={manualId}
            onChange={(event) => setManualId(event.target.value)}
            placeholder={uiCopy("填写模型 ID")}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addModel();
              }
            }}
          />
          <IconButton
            type="button"
            label={uiCopy("添加模型")}
            disabled={!manualId.trim()}
            onClick={addModel}
          >
            <Plus size={18} />
          </IconButton>
        </div>
        <div className="editor-model-list">
          {models.map((model) => (
            <div key={`${model.kind}:${model.id}`}>
              <span>
                {model.kind === "chat" ? (
                  <Bot size={14} />
                ) : (
                  <Waypoints size={14} />
                )}
                <span className="mono selectable-text">{model.id}</span>
              </span>
              <span className="model-source">
                {model.source === "manual"
                  ? uiCopy("手动")
                  : model.source === "official"
                    ? uiCopy("官方目录")
                    : uiCopy("发现")}
              </span>
              <IconButton
                type="button"
                label={uiCopy("移除{0}", model.id)}
                onClick={() =>
                  setModels((current) =>
                    current.filter(
                      (item) =>
                        item.id !== model.id || item.kind !== model.kind,
                    ),
                  )
                }
              >
                <X size={14} />
              </IconButton>
            </div>
          ))}
        </div>
      </form>
    </Dialog>
  );
}
