import { useEffect, useState } from 'react';
import {
  Cable,
  Check,
  Copy,
  Cpu,
  KeyRound,
  Plus,
  Trash2,
  Plug,
  Search,
  FileText,
  LibraryBig,
} from 'lucide-react';
import type {
  AccessToken,
  KnowledgeBase,
  Provider,
  Settings,
} from '../../../src/shared/types';
import type { SystemInfo } from '../Access';
import { api, post, put, remove } from '../api';
import { Dialog, Select } from '../ui';
import { formatError, useLanguage } from './locale';
export function Models({
  settings,
  onSettings,
}: {
  settings: Settings;
  onSettings: (s: Settings) => void;
}) {
  const t = useLanguage();
  const [providers, setProviders] = useState<Provider[]>([]),
    [editing, setEditing] = useState(false),
    [kind, setKind] = useState('openai'),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<Provider | null>(null);
  useEffect(() => {
    api<Provider[]>('/providers')
      .then(setProviders)
      .catch((e) => setError(formatError(e, t)));
  }, []);
  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const chat = String(f.get('chat')).trim(),
        embed = String(f.get('embedding')).trim();
      const models = [
        ...(current?.models || []).filter(
          (m) => m.id !== chat && m.id !== embed,
        ),
        { id: chat, kind: 'chat', source: 'manual' },
        { id: embed, kind: 'embedding', source: 'manual' },
      ];
      const body = {
        kind,
        name: f.get('name'),
        baseUrl: f.get('baseUrl'),
        ...(f.get('apiKey') ? { apiKey: f.get('apiKey') } : {}),
        models,
      };
      const provider = current
        ? await put<Provider>('/providers/' + current.id, body)
        : await post<Provider>('/providers', body);
      setCurrent(provider);
      setProviders((old) => [
        ...old.filter((p) => p.id !== provider.id),
        provider,
      ]);
      const updated = await put<Settings>('/settings', {
        chatModel: { providerId: provider.id, modelId: chat },
        embeddingModel: { providerId: provider.id, modelId: embed },
      });
      onSettings(updated);
      setEditing(false);
      setNotice(t('Default models saved.', '已保存默认模型。'));
    } catch (e) {
      setError(formatError(e, t));
    } finally {
      setBusy(false);
    }
  }
  async function test(provider: Provider, model: Provider['models'][number]) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await post<{ dimensions?: number }>(
        '/providers/' + provider.id + '/test',
        { modelId: model.id, kind: model.kind },
      );
      setNotice(
        model.id +
          ' · ' +
          t('Connection verified', '连接测试通过') +
          (r.dimensions
            ? ' · ' + r.dimensions + ' ' + t('dimensions', '维')
            : ''),
      );
    } catch (e) {
      setError(formatError(e, t));
    } finally {
      setBusy(false);
    }
  }
  function editor(provider: Provider | null) {
    setCurrent(provider);
    setKind(provider?.kind || 'openai');
    setError('');
    setEditing(true);
  }
  return (
    <>
      <div className="lf-title">
        <div>
          <h1>{t('Model connections', '模型连接')}</h1>
          <p>
            {t(
              'Bring your own chat and embedding models.',
              '连接你自己的对话模型和向量模型。',
            )}
          </p>
        </div>
        <button className="lf-primary" onClick={() => editor(null)}>
          <Plus size={16} />
          {t('Add connection', '添加连接')}
        </button>
      </div>
      <div className="lf-note">
        <KeyRound size={20} />
        <p>
          {t(
            'Queries and document passages can be sent to your model provider. Usage is billed by that provider.',
            '查询和文档片段可能会发送给所选模型服务商，相关费用由服务商收取。',
          )}
        </p>
      </div>
      {notice && (
        <p className="lf-success" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="lf-alert">
          {error}
        </p>
      )}
      {providers.map((p) => (
        <section className="lf-section lf-provider" key={p.id}>
          <div className="lf-section-heading">
            <h2>
              <Cpu size={19} />
              {p.name}
            </h2>
            <button onClick={() => editor(p)}>
              {t('Edit connection', '编辑连接')}
            </button>
          </div>
          <p>{p.baseUrl}</p>
          {p.models.map((m) => (
            <div className="lf-docrow" key={m.kind + m.id}>
              <span className="lf-file-icon">
                <Cpu size={17} />
              </span>
              <div className="lf-docname">
                <strong>{m.id}</strong>
                <small>
                  {m.kind === 'embedding'
                    ? t('Embedding model', '向量模型')
                    : t('Chat model', '对话模型')}{' '}
                  ·{' '}
                  {m.source === 'manual'
                    ? t('Manually entered', '手动输入')
                    : m.source === 'provider'
                      ? t('Provider catalog', '服务商目录')
                      : t('Provider defaults', '官方默认目录')}
                </small>
              </div>
              {settings[m.kind === 'chat' ? 'chatModel' : 'embeddingModel']
                ?.providerId === p.id &&
                settings[m.kind === 'chat' ? 'chatModel' : 'embeddingModel']
                  ?.modelId === m.id && (
                  <span className="lf-status ready">
                    {t('Default', '默认')}
                  </span>
                )}
              <button
                className="lf-quiet"
                disabled={busy}
                onClick={() => test(p, m)}
              >
                <Plug size={15} />
                {t('Test', '测试')}
              </button>
            </div>
          ))}
        </section>
      ))}
      {!providers.length && (
        <div className="lf-empty-panel">
          <Cpu size={30} />
          <h2>{t('Connect your first model service', '连接第一个模型服务')}</h2>
          <p>
            {t(
              'You will need a base URL, model IDs and an API key for hosted models.',
              '请备好服务地址、模型名称和托管服务的 API Key。',
            )}
          </p>
        </div>
      )}
      <Dialog
        open={editing}
        onOpenChange={setEditing}
        title={t('Model connection', '模型连接')}
      >
        <form key={current?.id || 'new'} className="lf-form" onSubmit={save}>
          <label>
            {t('Connection name', '连接名称')}
            <input name="name" required defaultValue={current?.name} />
          </label>
          <Select
            label={t('Protocol', '协议')}
            value={kind}
            onChange={setKind}
            options={[
              { value: 'openai', label: 'OpenAI-compatible API' },
              { value: 'qwen', label: 'Qwen' },
              { value: 'zhipu', label: 'Zhipu AI' },
              { value: 'ollama', label: 'Ollama' },
            ]}
          />
          <label>
            API Base URL
            <input
              type="url"
              name="baseUrl"
              required
              placeholder="https://api.example.com/v1"
              defaultValue={current?.baseUrl}
            />
          </label>
          <label>
            API Key
            <input
              type="password"
              name="apiKey"
              required={!current?.hasKey && kind !== 'ollama'}
              autoComplete="new-password"
              placeholder={current?.hasKey ? '••••••••' : ''}
            />
          </label>
          <label>
            {t('Chat model ID', '对话模型名称')}
            <input
              required
              name="chat"
              defaultValue={current?.models.find((m) => m.kind === 'chat')?.id}
            />
          </label>
          <label>
            {t('Embedding model ID', '向量模型名称')}
            <input
              required
              name="embedding"
              defaultValue={
                current?.models.find((m) => m.kind === 'embedding')?.id
              }
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="lf-primary" disabled={busy}>
            {t('Save as default models', '保存为默认模型')}
          </button>
        </form>
      </Dialog>
    </>
  );
}
export function Connections({
  bases,
  tokens,
  setTokens,
  system,
}: {
  bases: KnowledgeBase[];
  tokens: AccessToken[];
  setTokens: (v: AccessToken[]) => void;
  system: SystemInfo | null;
}) {
  const t = useLanguage(),
    endpoint = system?.mcpUrl || location.origin + '/mcp';
  const [editing, setEditing] = useState(false),
    [scope, setScope] = useState(''),
    [secret, setSecret] = useState(''),
    [error, setError] = useState(''),
    [copied, setCopied] = useState(false),
    [revoke, setRevoke] = useState<AccessToken | null>(null),
    [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false),
    [testResult, setTestResult] = useState('');
  async function verify(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const credential = String(
      new FormData(e.currentTarget).get('credential') || '',
    );
    e.currentTarget.reset();
    setBusy(true);
    setTestResult('');
    setError('');
    const { Client } = await import(
      '@modelcontextprotocol/sdk/client/index.js'
    );
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    const client = new Client({
      name: 'loreferry-workspace',
      version: '0.1.0-beta.1',
    });
    try {
      const transport = new StreamableHTTPClientTransport(
        new URL('/mcp', location.origin),
        {
          requestInit: {
            redirect: 'error',
            headers: { Authorization: 'Bearer ' + credential },
          },
        },
      );
      await client.connect(transport);
      const tools = await client.listTools();
      const response = await client.callTool({
        name: 'list_sources',
        arguments: {},
      });
      if (response.isError) throw new Error('CALL_FAILED');
      setTestResult(
        t(
          'Connected. Authorized source listing succeeded.',
          '已连接，已读取授权文件目录。',
        ) +
          ' ' +
          tools.tools.map((tool) => tool.name).join(' · '),
      );
      setTesting(false);
    } catch {
      setError(
        t(
          'Connection test failed. Check the token and its scope.',
          '连接测试失败，请核对令牌和授权范围。',
        ),
      );
    } finally {
      await client.close().catch(() => {});
      setBusy(false);
    }
  }
  const [clientFormat, setClientFormat] = useState('codex');
  const snippet =
    clientFormat === 'codex'
      ? '[mcp_servers.loreferry]\nurl = ' +
        JSON.stringify(endpoint) +
        '\nbearer_token_env_var = "LOREFERRY_MCP_TOKEN"'
      : JSON.stringify(
          {
            mcpServers: {
              loreferry: {
                type: 'streamableHttp',
                url: endpoint,
                headers: { Authorization: 'Bearer <TOKEN>' },
              },
            },
          },
          null,
          2,
        );
  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    const name = new FormData(e.currentTarget).get('name');
    try {
      const r = await post<AccessToken>('/tokens', {
        name,
        scope: { knowledgeBaseIds: [scope] },
      });
      setSecret(r.token || '');
      setTokens([{ ...r, token: undefined }, ...tokens]);
      setEditing(false);
      setError('');
    } catch (e) {
      setError(formatError(e, t));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="lf-title">
        <div>
          <h1>{t('MCP access', 'MCP 接入')}</h1>
          <p>
            {t(
              'Give an AI client read-only access to selected knowledge.',
              '让 AI 客户端只读检索指定知识库。',
            )}
          </p>
        </div>
        <button
          className="lf-primary"
          disabled={!bases.length}
          onClick={() => {
            setScope(bases[0]?.id || '');
            setEditing(true);
          }}
        >
          <Plus size={16} />
          {t('Create token', '创建令牌')}
        </button>
      </div>
      <section className="lf-section lf-endpoint">
        <div className="lf-section-heading">
          <h2>
            <Cable size={20} /> {t('Server endpoint', '服务地址')}
          </h2>
          <small>Streamable HTTP</small>
        </div>
        <code>{endpoint}</code>
        <div className="lf-client-config">
          <Select
            label={t('Client configuration', '客户端配置')}
            value={clientFormat}
            onChange={(v) => {
              setClientFormat(v);
              setCopied(false);
            }}
            options={[
              { value: 'codex', label: 'Codex' },
              { value: 'cherry', label: 'Cherry Studio' },
            ]}
          />
          <details>
            <summary>{t('Show configuration', '查看配置')}</summary>
            <pre>{snippet}</pre>
          </details>
        </div>
        <button
          className="lf-quiet"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(snippet);
              setCopied(true);
            } catch (e) {
              setError(
                t(
                  'Clipboard unavailable. Copy the endpoint manually.',
                  '剪贴板不可用，请手动复制地址。',
                ),
              );
            }
          }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}{' '}
          {t('Copy client configuration', '复制客户端配置')}
        </button>
      </section>
      <button
        className="lf-quiet"
        onClick={() => {
          setTesting(true);
          setError('');
        }}
      >
        <Plug size={16} />
        {t('Test MCP connection', '测试 MCP 连接')}
      </button>
      {testResult && <p className="lf-success">{testResult}</p>}
      <Dialog
        open={testing}
        onOpenChange={setTesting}
        title={t('Test MCP connection', '测试 MCP 连接')}
      >
        <form className="lf-form" onSubmit={verify}>
          <label>
            {t('Access token', '访问令牌')}
            <input
              name="credential"
              type="password"
              autoComplete="off"
              required
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="lf-primary" disabled={busy}>
            {t('Discover tools and list sources', '发现工具并列出文件')}
          </button>
        </form>
      </Dialog>
      <h2>{t('Available tools', '可用工具')}</h2>
      <div className="lf-tools">
        {[
          [Search, 'search', t('Find matching passages', '检索原文片段')],
          [
            LibraryBig,
            'list_sources',
            t('List authorized files', '列出授权文件'),
          ],
          [
            FileText,
            'fetch_evidence',
            t('Read cited evidence', '读取引用证据'),
          ],
        ].map(([Icon, name, label]: any) => (
          <div key={name}>
            <Icon size={19} />
            <code>{name}</code>
            <small>{label}</small>
          </div>
        ))}
      </div>
      <div className="lf-section-heading">
        <h2>{t('Access tokens', '访问令牌')}</h2>
        <small>{tokens.length}</small>
      </div>
      <section className="lf-section">
        {tokens.map((k) => (
          <div className="lf-docrow" key={k.id}>
            <span className="lf-file-icon">
              <KeyRound size={18} />
            </span>
            <div className="lf-docname">
              <strong>{k.name}</strong>
              <small>
                {k.scope.knowledgeBaseIds
                  .map((i) => bases.find((b) => b.id === i)?.name)
                  .join(', ')}
              </small>
            </div>
            <span className="lf-status ready">{t('Read only', '只读')}</span>
            <button
              className="lf-quiet"
              onClick={() => setRevoke(k)}
              aria-label={t('Revoke token', '撤销令牌')}
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}
        {!tokens.length && (
          <p className="lf-empty">
            {t(
              'Create a scoped token to connect your first client.',
              '创建限定范围的令牌，连接第一个客户端。',
            )}
          </p>
        )}
      </section>
      {error && (
        <p className="lf-alert" role="alert">
          {error}
        </p>
      )}
      <Dialog
        open={editing}
        onOpenChange={setEditing}
        title={t('Create access token', '创建访问令牌')}
      >
        <form className="lf-form" onSubmit={create}>
          <label>
            {t('Client name', '客户端名称')}
            <input name="name" required maxLength={100} />
          </label>
          <label>
            {t('Knowledge base', '知识库')}
            <Select
              value={scope}
              onChange={setScope}
              options={bases.map((b) => ({ value: b.id, label: b.name }))}
            />
          </label>
          <button className="lf-primary" disabled={busy}>
            {t('Create token', '创建令牌')}
          </button>
        </form>
      </Dialog>
      <Dialog
        open={!!secret}
        onOpenChange={(v) => {
          if (!v) setSecret('');
        }}
        title={t('Save your token', '保存令牌')}
      >
        <p>
          {t(
            'Copy this value into your client now. It is shown once.',
            '请立即复制到客户端，此令牌仅显示一次。',
          )}
        </p>
        <input aria-label="Token" type="password" readOnly value={secret} />
        <button
          className="lf-quiet"
          onClick={() =>
            navigator.clipboard
              .writeText(secret)
              .catch(() =>
                setError(t('Copy the field manually.', '请手动复制此字段。')),
              )
          }
        >
          <Copy size={16} />
          {t('Copy token', '复制令牌')}
        </button>
      </Dialog>
      <Dialog
        open={!!revoke}
        onOpenChange={(v) => {
          if (!v) setRevoke(null);
        }}
        title={t('Revoke token?', '撤销令牌？')}
      >
        <p>{revoke?.name}</p>
        <button
          className="lf-primary"
          onClick={async () => {
            if (!revoke) return;
            try {
              await remove('/tokens/' + revoke.id);
              setTokens(tokens.filter((k) => k.id !== revoke.id));
              setRevoke(null);
            } catch (e) {
              setError(formatError(e, t));
            }
          }}
        >
          {t('Revoke access', '撤销访问')}
        </button>
      </Dialog>
    </>
  );
}
