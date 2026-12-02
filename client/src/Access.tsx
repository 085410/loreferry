import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useState } from "react";
import {
  Check,
  ChevronRight,
  Database,
  FileText,
  KeyRound,
  LockKeyhole,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Waypoints,
} from "lucide-react";
import type {
  AccessToken,
  KnowledgeBase,
  SearchScope,
} from "../../src/shared/types";
import { api, messageOf, post, remove } from "./api";
import { ScopePicker, emptyScope, scopeLabel } from "./ScopePicker";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  Dialog,
  Field,
  IconButton,
  PageHeader,
  Spinner,
  formatDate,
} from "./ui";

export type SystemInfo = {
  name: string;
  version: string;
  baseUrl: string;
  apiUrl: string;
  mcpUrl: string;
  infrastructure: { parser: boolean; search: boolean; database: boolean };
  registrationEnabled: boolean;
  demo?: boolean;
};

export default function Access({
  bases,
  system,
}: {
  bases: KnowledgeBase[];
  system: SystemInfo | null;
}) {
  const [tokens, setTokens] = useState<AccessToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<SearchScope>(emptyScope);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<AccessToken | null>(null);
  const [revoking, setRevoking] = useState<AccessToken | null>(null);
  useEffect(() => {
    api<AccessToken[]>("/tokens")
      .then(setTokens)
      .catch((error) => setError(messageOf(error)))
      .finally(() => setLoading(false));
  }, []);
  const baseUrl = system?.baseUrl || window.location.origin;
  const mcpUrl = system?.mcpUrl || `${baseUrl}/mcp`;
  const authHeader = uiCopy("Authorization: Bearer <你的访问密钥>");
  const startCreate = () => {
    setName("");
    setScope(emptyScope);
    setError("");
    setCreating(true);
  };
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await post<AccessToken>("/tokens", {
        name: name.trim(),
        scope,
      });
      if (!result.token) throw new Error(uiCopy("服务未返回访问密钥，请重新创建。"));
      setTokens((current) => [{ ...result, token: undefined }, ...current]);
      setCreating(false);
      setSecret(result);
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page-scroll">
      <div className="page-container access-page">
        <PageHeader
          eyebrow={uiCopy("知识服务")}
          title={uiCopy("开放接入")}
          description={uiCopy("先创建访问密钥，再配置外部应用的 MCP 连接。")}
        />
        {error && <Alert>{error}</Alert>}
        {notice && <Alert tone="success">{notice}</Alert>}
        <section className="access-intro access-poster panel" aria-label={uiCopy("知识开放连接")}>
          <div className="access-visual" aria-hidden="true">
            <div className="connection-node"><Database size={20} /></div>
            <span className="connection-link"><svg viewBox="0 0 24 18" focusable="false"><path d="M0 9 C6 9 18 9 24 9" /><path className="connection-link-flow" d="M0 9 C6 9 18 9 24 9" /></svg></span>
            <div className="connection-core"><Waypoints size={31} /><small>LoreFerry</small></div>
            <span className="connection-link"><svg viewBox="0 0 24 18" focusable="false"><path d="M0 9 C6 9 18 9 24 9" /><path className="connection-link-flow" d="M0 9 C6 9 18 9 24 9" /></svg></span>
            <div className="connection-node"><Terminal size={20} /></div>
          </div>
          <div className="access-poster-copy">
            <span className="eyebrow">{uiCopy("知识接入")}</span>
            <h2>{uiCopy("把原文证据，交给每一个模型")}</h2>
            <p>{uiCopy("连接知识与应用，让每一次回答都有据可查。")}</p>
            <div className="access-feature-pills">
              <span><ShieldCheck size={13} />{uiCopy("账户独立")}</span>
              <span><SlidersHorizontal size={13} />{uiCopy("范围可控")}</span>
              <span><FileText size={13} />{uiCopy("原文可溯")}</span>
            </div>
          </div>
        </section>
        <section className="access-key-panel panel" aria-label={uiCopy("访问密钥")}>
          <header className="access-key-heading">
            <span className="access-step-number" aria-hidden="true">1</span>
            <div><h2>{uiCopy("访问密钥")} <span>{tokens.length}</span></h2><p>{uiCopy("按应用授权，可分别限定范围和撤销。")}</p></div>
            <Button size="small" onClick={startCreate} disabled={!bases.length} data-testid="create-access-token"><Plus size={15} />{uiCopy("创建访问密钥")}</Button>
          </header>
          {loading ? (
            <Spinner />
          ) : !tokens.length ? (
            <div className="access-key-empty">
              <span><KeyRound size={19} /></span>
              <div><strong>{uiCopy("还没有访问密钥")}</strong><p>{bases.length ? uiCopy("创建密钥并选择可检索的知识库，再配置下方的 MCP 连接。") : uiCopy("请先创建知识库，再生成访问密钥。")}</p></div>
            </div>
          ) : (
            <div className="token-list">
              {tokens.map((token) => (
                <article key={token.id}>
                  <div className="token-icon">
                    <KeyRound size={19} />
                  </div>
                  <div className="token-info selectable-text">
                    <h3>
                      {token.name}
                      <code>{token.prefix}…</code>
                    </h3>
                    <p>{scopeLabel(token.scope, bases)}</p>
                    <small>
                      {uiCopy("创建于")} {formatDate(token.createdAt)}
                      <span>
                        {uiCopy("最近调用：")}
                        {token.lastUsedAt
                          ? formatDate(token.lastUsedAt)
                          : uiCopy("尚未使用")}
                      </span>
                    </small>
                  </div>
                  <Badge tone="accent">{uiCopy("有效")}</Badge>
                  <IconButton
                    label={uiCopy("撤销密钥{0}", token.name)}
                    onClick={() => setRevoking(token)}
                  >
                    <Trash2 size={17} />
                  </IconButton>
                </article>
              ))}
            </div>
          )}
        </section>
        <section className="access-connection panel" aria-label={uiCopy("MCP 远程接入")}>
          <header className="access-connection-heading">
            <span className="access-step-number" aria-hidden="true">2</span>
            <div><h2>{uiCopy("MCP 远程接入")}</h2><p>{uiCopy("在支持 Streamable HTTP 和自定义认证请求头的 MCP 客户端中填写以下信息。")}</p></div>
            <Badge tone="accent">Streamable HTTP</Badge>
          </header>
          <div className="access-connection-fields">
            <div className="access-connection-field">
              <span>{uiCopy("服务地址")}</span>
              <div className="access-connection-value selectable-text"><code>{mcpUrl}</code><CopyButton value={mcpUrl} compact label={uiCopy("复制 MCP 服务地址")} /></div>
            </div>
            <div className="access-connection-field">
              <span><LockKeyhole size={14} />{uiCopy("认证请求头")} <Badge>{uiCopy("必填")}</Badge></span>
              <div className="access-connection-value selectable-text"><code>{authHeader}</code><CopyButton value={authHeader} compact label={uiCopy("复制认证请求头模板")} /></div>
            </div>
          </div>
          <div className="access-connection-footer">
            <p><KeyRound size={15} /><span>{uiCopy("服务地址共用，密钥决定账户及授权范围。将上方创建的密钥填入调用端，替换认证头中的占位内容。")}</span></p>
            <small>{uiCopy("调用端需能访问此地址；公网部署请配置 HTTPS。")}</small>
          </div>
        </section>
        <Dialog
          open={creating}
          onOpenChange={(open) => !busy && setCreating(open)}
          title={uiCopy("创建访问密钥")}
          description={uiCopy("密钥仅能访问你选择的知识范围，完整密钥仅显示一次。")}
          footer={
            <>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => setCreating(false)}
              >
                {uiCopy("取消")}
              </Button>
              <Button
                loading={busy}
                type="submit"
                form="token-form"
                disabled={
                  !name.trim() ||
                  !scope.knowledgeBaseIds.length ||
                  (scope.documentIds !== undefined && !scope.documentIds.length)
                }
              >
                {uiCopy("创建密钥")}
              </Button>
            </>
          }
        >
          <form id="token-form" className="form-stack" onSubmit={create}>
            {error && <Alert>{error}</Alert>}
            <Field label={uiCopy("连接名称")} required>
              <input
                autoFocus
                className="field"
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
                required
                placeholder={uiCopy("例如：企业知识检索")}
              />
            </Field>
            <Field label={uiCopy("可检索范围")} required>
              <button
                type="button"
                className="scope-field-button"
                onClick={() => setScopeOpen(true)}
              >
                <Database size={17} />
                <span>{scopeLabel(scope, bases)}</span>
                <ChevronRight size={16} />
              </button>
            </Field>
            <div className="note-inline">
              <LockKeyhole size={17} />
              <span>
                {uiCopy("密钥仅能检索所选范围内的资料，不提供上传、删除或模型配置权限。")}
              </span>
            </div>
          </form>
        </Dialog>
        <ScopePicker
          open={scopeOpen}
          onOpenChange={setScopeOpen}
          value={scope}
          onChange={setScope}
          bases={bases}
          title={uiCopy("限定密钥的检索范围")}
        />
        <Dialog
          open={!!secret}
          onOpenChange={(open) => !open && setSecret(null)}
          title={uiCopy("访问密钥已创建")}
          description={uiCopy("完整密钥只在此处显示一次，关闭后无法再次查看。")}
          footer={
            <Button onClick={() => setSecret(null)}>
              <Check size={16} />
              {uiCopy("我已保存")}
            </Button>
          }
        >
          {secret && (
            <div className="form-stack">
              <Alert tone="success">
                「{secret.name}
                {uiCopy("」已创建。Bearer Token 字段仅填写密钥；使用 Authorization 请求头时，填写 Bearer 加空格再加密钥。")}
              </Alert>
              <div className="token-secret">
                <code>{secret.token}</code>
                <CopyButton value={secret.token || ""} label={uiCopy("复制密钥")} />
              </div>
              <div className="token-scope-summary selectable-text">
                <Database size={16} />
                {scopeLabel(secret.scope, bases)}
              </div>
              <p className="field-hint">
                {uiCopy("请将密钥保存在调用端的安全凭据配置中；需要更换时，可撤销后重新创建。")}
              </p>
            </div>
          )}
        </Dialog>
        <ConfirmDialog
          open={!!revoking}
          onOpenChange={(open) => !open && setRevoking(null)}
          title={uiCopy("撤销访问密钥")}
          description={uiCopy("「{0}」撤销后，新的调用将被拒绝。使用方需要更换密钥。", revoking?.name || "")}
          confirmLabel={uiCopy("确认撤销")}
          loading={busy}
          onConfirm={async () => {
            if (!revoking) return;
            setBusy(true);
            setError("");
            try {
              await remove(`/tokens/${revoking.id}`);
              setTokens((current) =>
                current.filter((token) => token.id !== revoking.id),
              );
              setNotice(uiCopy("访问密钥已撤销。"));
              setRevoking(null);
            } catch (error) {
              setError(messageOf(error));
              setRevoking(null);
            } finally {
              setBusy(false);
            }
          }}
        />
      </div>
    </div>
  );
}
