import { serviceMessage } from "./community/server-messages.ts";
import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronRight,
  CircleAlert,
  Clock3,
  Database,
  ExternalLink,
  FileSearch,
  FileText,
  Layers3,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  Waypoints,
  X,
} from "lucide-react";
import type {
  ChatMessage,
  Conversation,
  Evidence,
  KnowledgeBase,
  SearchResponse,
  SearchScope,
  Settings,
  User,
} from "../../src/shared/types";
import { api, messageOf, post, remove, streamChat } from "./api";
import { KnowledgeBasePicker } from "./ScopePicker";
import { EvidencePreviewPane } from "./EvidencePreview";
import { createClientId } from "./clientId";
import MarkdownTable from "./MarkdownTable";
import UserAvatar from "./UserAvatar";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  Dialog,
  EmptyState,
  IconButton,
  Logo,
  Spinner,
  formatDate,
} from "./ui";

export default function Chat({
  user,
  bases,
  settings,
  onSetup,
  onKnowledge,
}: {
  user: User;
  bases: KnowledgeBase[];
  settings: Settings;
  onSetup: () => void;
  onKnowledge: () => void;
}) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [scope, setScope] = useState<SearchScope>({ knowledgeBaseIds: [] });
  const [scopeOpen, setScopeOpen] = useState(false);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState("");
  const [retrieval, setRetrieval] = useState<SearchResponse | null>(null);
  const [activeEvidence, setActiveEvidence] = useState<Evidence | null>(null);
  const [showSources, setShowSources] = useState(true);
  const [mode, setMode] = useState<"chat" | "search">("chat");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(() => {
    try { return window.localStorage.getItem("loreferry:history-collapsed") === "true"; }
    catch { return false; }
  });
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const controller = useRef<AbortController>();
  const textArea = useRef<HTMLTextAreaElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const historyPanel = useRef<HTMLElement>(null);
  const atBottom = useRef(true);
  useEffect(() => {
    try { window.localStorage.setItem("loreferry:history-collapsed", String(historyCollapsed)); }
    catch { /* Layout preferences are optional when browser storage is unavailable. */ }
  }, [historyCollapsed]);
  useEffect(() => {
    if (!historyOpen || !historyPanel.current) return;
    const panel = historyPanel.current;
    const opener = document.activeElement as HTMLElement | null;
    const focusable = () => Array.from(panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")).filter(button => button.getClientRects().length > 0 && getComputedStyle(button).visibility !== "hidden");
    focusable()[0]?.focus();
    const keydown = (event: KeyboardEvent) => {
      // Shared dialogs opened from a history item manage their own focus.
      if ((event.target as HTMLElement | null)?.closest(".dialog-content")) return;
      if (event.key === "Escape") { event.preventDefault(); setHistoryOpen(false); }
      if (event.key !== "Tab") return;
      const buttons = focusable();
      const first = buttons[0], last = buttons.at(-1);
      if (!first || !last) return;
      if (!panel.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      }
    };
    const mobile = window.matchMedia("(max-width: 760px)");
    const resized = () => { if (!mobile.matches) setHistoryOpen(false); };
    document.addEventListener("keydown", keydown);
    mobile.addEventListener("change", resized);
    return () => {
      document.removeEventListener("keydown", keydown);
      mobile.removeEventListener("change", resized);
      if (opener?.isConnected && (document.activeElement === document.body || panel.contains(document.activeElement))) opener.focus();
    };
  }, [historyOpen]);
  const loadHistory = () =>
    api<Conversation[]>("/conversations")
      .then(setConversations)
      .catch((error) => setError(messageOf(error)))
      .finally(() => setHistoryLoading(false));
  useEffect(() => {
    void loadHistory();
    return () => controller.current?.abort();
  }, []);
  useEffect(() => {
    if (atBottom.current && scrollArea.current)
      scrollArea.current.scrollTo({
        top: scrollArea.current.scrollHeight,
        behavior: streaming ? "instant" : "smooth",
      });
  }, [messages, streaming, retrieval]);
  const newChat = () => {
    controller.current?.abort();
    setConversationId(undefined);
    setMessages([]);
    setInput("");
    setRetrieval(null);
    setError("");
    setStreaming(false);
    setHistoryOpen(false);
    textArea.current?.focus();
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "k" &&
        !streaming
      ) {
        event.preventDefault();
        newChat();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [streaming]);
  const openConversation = async (conversation: Conversation) => {
    if (streaming) return;
    setLoading(true);
    setError("");
    try {
      const data = await api<Conversation>(`/conversations/${conversation.id}`);
      setConversationId(data.id);
      setMessages(data.messages || []);
      setScope({ knowledgeBaseIds: data.scope.knowledgeBaseIds });
      setMode("chat");
      setRetrieval(null);
      setHistoryOpen(false);
      atBottom.current = true;
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setLoading(false);
    }
  };
  const send = async (event?: React.FormEvent) => {
    event?.preventDefault();
    const query = input.trim();
    if (!query || streaming || loading) return;
    if (!scope.knowledgeBaseIds.length) {
      setScopeOpen(true);
      return;
    }
    if (scope.documentIds && !scope.documentIds.length) {
      setError(uiCopy("当前没有勾选文件，请重新选择检索范围。"));
      setScopeOpen(true);
      return;
    }
    if (mode === "chat" && !settings.ready) {
      onSetup();
      return;
    }
    let userId: string;
    let assistantId: string;
    try { userId = createClientId(); assistantId = createClientId(); }
    catch (error) { setError(messageOf(error)); return; }
    setError("");
    setInput("");
    setStreaming(true);
    setRetrieval(null);
    atBottom.current = true;
    const current = new AbortController();
    controller.current = current;
    const user: ChatMessage = {
      id: userId,
      role: "user",
      content: query,
      createdAt: new Date().toISOString(),
    };
    const assistant: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      createdAt: new Date().toISOString(),
    };
    setMessages((previous) =>
      mode === "search" ? [user] : [...previous, user, assistant],
    );
    try {
      if (mode === "search") {
        const result = await api<SearchResponse>("/search", {
          method: "POST",
          body: JSON.stringify({ ...scope, query, topK: 8, maxTokens: 8000 }),
          signal: current.signal,
        });
        setRetrieval(result);
        setShowSources(true);
      } else {
        let finished = false;
        await streamChat(
          { conversationId, message: query, scope },
          current.signal,
          (type, data) => {
            if (type === "meta" && data.conversationId)
              setConversationId(data.conversationId);
            if (type === "sources") {
              setRetrieval(data as SearchResponse);
              setMessages((previous) =>
                previous.map((message) =>
                  message.id === assistantId
                    ? { ...message, sources: data.results }
                    : message,
                ),
              );
              setShowSources(true);
            }
            if (type === "delta")
              setMessages((previous) =>
                previous.map((message) =>
                  message.id === assistantId
                    ? { ...message, content: message.content + data.text }
                    : message,
                ),
              );
            if (type === "done") {
              finished = true;
              if (data.message)
                setMessages((previous) =>
                  previous.map((message) =>
                    message.id === assistantId ? data.message : message,
                  ),
                );
            }
            if (type === "error")
              throw new Error(serviceMessage(data.error || uiCopy("回答未能完成。"), "The response could not be completed.", data.code));
          },
        );
        if (!finished)
          setError(
            uiCopy("连接已结束，回答可能不完整。你可以查看召回证据或重新提问。"),
          );
        await loadHistory();
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        setMessages((previous) =>
          previous.filter(
            (message) => message.id !== assistantId || message.content,
          ),
        );
      } else {
        setError(messageOf(error));
        setMessages((previous) =>
          previous.filter(
            (message) => message.id !== assistantId || message.content,
          ),
        );
      }
    } finally {
      if (controller.current === current) {
        setStreaming(false);
        controller.current = undefined;
      }
    }
  };
  const scopeCount = uiCopy("模型自动选择相关分类");
  return (
    <div className={`chat-layout ${historyCollapsed ? "history-collapsed" : ""}`}>
      {historyOpen && (
        <div className="mobile-scrim" onClick={() => setHistoryOpen(false)} />
      )}
      <aside id="chat-history-panel" ref={historyPanel} className={`chat-history ${historyOpen ? "mobile-open" : ""}`}
        role={historyOpen ? "dialog" : undefined} aria-modal={historyOpen ? true : undefined} aria-labelledby="chat-history-title">
        <header>
          <span id="chat-history-title">{uiCopy("对话记录")}</span>
          <IconButton
            label={historyCollapsed ? uiCopy("展开对话记录") : uiCopy("收起对话记录")}
            aria-controls="chat-history-panel"
            aria-expanded={!historyCollapsed}
            onClick={() => setHistoryCollapsed(value => !value)}
            className="history-desktop-toggle"
          >
            {historyCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </IconButton>
          <IconButton
            label={uiCopy("收起对话记录")}
            onClick={() => setHistoryOpen(false)}
            className="mobile-only"
          >
            <PanelLeftClose size={17} />
          </IconButton>
        </header>
        <Button
          variant="secondary"
          onClick={newChat}
          disabled={streaming}
          className="new-chat"
          data-testid="new-chat"
          aria-label={uiCopy("开始新对话")}
          data-tooltip={historyCollapsed ? uiCopy("开始新对话") : undefined}
        >
          <Plus size={17} className="new-chat-expanded-icon" aria-hidden="true" />
          <SquarePen size={17} className="new-chat-collapsed-icon" aria-hidden="true" />
          <span className="new-chat-label">{uiCopy("开始新对话")}</span>
        </Button>
        <div className="history-list">
          {historyLoading ? (
            <Spinner label={uiCopy("加载记录")} />
          ) : !conversations.length ? (
            <div className="history-empty">
              <MessageSquare size={23} />
              <span>{uiCopy("你的思考，从这里开始")}</span>
              <small>{uiCopy("完成的对话会保存在此处")}</small>
            </div>
          ) : (
            <>
              <span className="history-section-label">{uiCopy("最近对话")}</span>
              {conversations.map((conversation) => (
                <div
                  className={`history-item ${conversationId === conversation.id ? "active" : ""}`}
                  key={conversation.id}
                >
                  <button
                    onClick={() => openConversation(conversation)}
                    disabled={streaming}
                  >
                    <MessageSquare size={14} />
                    <span>
                      {conversation.title}
                      <small>{formatDate(conversation.updatedAt)}</small>
                    </span>
                  </button>
                  <IconButton
                    label={uiCopy("删除对话{0}", conversation.title)}
                    disabled={streaming}
                    onClick={() => setDeleting(conversation)}
                  >
                    <Trash2 size={13} />
                  </IconButton>
                </div>
              ))}
            </>
          )}
        </div>
        <div className="history-bottom">
          <div className="history-bottom-title">
            <BookOpen size={15} aria-hidden="true" />
            <strong>{uiCopy("每次回答，有据可查")}</strong>
          </div>
          <p>{uiCopy("检索原文，定位出处")}</p>
        </div>
      </aside>
      <section className="chat-main">
        <header className="chat-header">
          <div className="chat-header-title">
            <IconButton
              label={uiCopy("打开对话记录")}
              aria-controls="chat-history-panel"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen(true)}
              className="mobile-only"
            >
              <PanelLeftOpen size={19} />
            </IconButton>
            <div>
              <h1>{mode === "chat" ? uiCopy("知识对话") : uiCopy("检索自测")}</h1>
              <p>
                {mode === "chat"
                  ? uiCopy("基于你的知识，回答每一个问题")
                  : uiCopy("直接查看召回证据，独立验证检索效果")}
              </p>
            </div>
          </div>
          <div className="chat-mode-control" role="group" aria-label={uiCopy("测试模式")}>
            <span className="chat-mode-indicator" aria-hidden="true" style={{ transform: `translateX(${mode === "chat" ? 0 : 100}%)` }} />
            <button
              type="button"
              aria-pressed={mode === "chat"}
              className={mode === "chat" ? "active" : ""}
              onClick={() => {
                if (mode !== "chat") {
                  newChat();
                  setMode("chat");
                }
              }}
              disabled={streaming}
            >
              <MessageSquare size={14} />
              {uiCopy("对话")}
            </button>
            <button
              type="button"
              aria-pressed={mode === "search"}
              className={mode === "search" ? "active" : ""}
              onClick={() => {
                if (mode !== "search") {
                  newChat();
                  setMode("search");
                }
              }}
              disabled={streaming}
            >
              <Search size={14} />
              {uiCopy("检索")}
            </button>
          </div>
        </header>
        <div className="chat-content-row">
          <div className="chat-conversation">
            <div
              className="messages-scroll"
              ref={scrollArea}
              onScroll={() => {
                const area = scrollArea.current;
                if (area)
                  atBottom.current =
                    area.scrollHeight - area.scrollTop - area.clientHeight <
                    100;
              }}
            >
              {loading ? (
                <Spinner label={uiCopy("打开对话")} />
              ) : !messages.length ? (
                <div className="chat-welcome">
                  <div className="welcome-emblem">
                    <Logo compact />
                    <span className="welcome-emblem-frame" aria-hidden="true" />
                    <i className="welcome-emblem-orbit" aria-hidden="true" />
                  </div>
                  <span className="welcome-eyebrow">
                    {uiCopy("个人知识空间")}
                  </span>
                  <h2>
                    {mode === "chat" ? (
                      <>
                        {uiCopy("让知识，")} <span>{uiCopy("成为答案。")}</span>
                      </>
                    ) : (
                      <>
                        {uiCopy("先看证据，")} <span>{uiCopy("再看答案。")}</span>
                      </>
                    )}
                  </h2>
                  <p>
                    {mode === "chat"
                      ? uiCopy("连接文档中的线索，找回值得信赖的依据。")
                      : uiCopy("跳过生成，直接检查混合检索返回的原文与出处。")}
                    <br />
                    {bases.length
                      ? uiCopy("选择知识库，模型会自动查找相关分类和资料。")
                      : uiCopy("从创建第一个知识库开始，构建你的专属知识空间。")}
                  </p>
                  {!bases.length && (
                    <Button variant="secondary" onClick={onKnowledge}>
                      <BookOpen size={16} />
                      {uiCopy("创建知识库")}
                      <ChevronRight size={15} />
                    </Button>
                  )}
                  <div className="welcome-features">
                    <div>
                      <span>
                        <Layers3 size={18} />
                      </span>
                      <strong>{uiCopy("混合检索")}</strong>
                      <small>{uiCopy("关键词与语义协同召回")}</small>
                    </div>
                    <div>
                      <span>
                        <FileSearch size={18} />
                      </span>
                      <strong>{uiCopy("结构化证据")}</strong>
                      <small>{uiCopy("定位章节、表格与原文")}</small>
                    </div>
                    <div>
                      <span>
                        <Waypoints size={18} />
                      </span>
                      <strong>{uiCopy("开放连接")}</strong>
                      <small>{uiCopy("让知识服务更多系统")}</small>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="messages-list">
                  {messages.map((message, index) => (
                    <article
                      key={message.id}
                      className={`message message-${message.role}`}
                    >
                      <div className="message-avatar">
                        {message.role === "user" ? <UserAvatar user={user} /> : <Logo compact />}
                      </div>
                      <div className="message-body">
                        <div className="message-role">
                          {message.role === "user" ? user.name : "LoreFerry"}
                          {message.role === "assistant" && (
                            <span>{uiCopy("基于知识库证据")}</span>
                          )}
                        </div>
                        {message.role === "assistant" ? (
                          <div className="markdown-body">
                            {message.content ? (
                              <ReactMarkdown
                                remarkPlugins={[remarkGfm]}
                                components={{
                                  table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
                                  img: ({ alt }) => <span>{alt ? uiCopy("[图片：{0}]", alt) : uiCopy("[文档图片]")}</span>,
                                  a: ({ children, ...props }) => (
                                    <a
                                      {...props}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      {children}
                                    </a>
                                  ),
                                }}
                              >
                                {message.content}
                              </ReactMarkdown>
                            ) : streaming ? (
                              <div className="thinking-state">
                                <span />
                                <span />
                                <span />
                                <small>
                                  {retrieval
                                    ? uiCopy("正在根据证据组织回答")
                                    : uiCopy("正在检索相关证据")}
                                </small>
                              </div>
                            ) : (
                              <span className="muted">
                                {uiCopy("本次回答未生成内容。")}
                              </span>
                            )}
                          </div>
                        ) : (
                          <p className="user-message-text">{message.content}</p>
                        )}
                        {message.sources?.length ? (
                          <div className="inline-sources">
                            {message.sources
                              .slice(0, 4)
                              .map((evidence, sourceIndex) => (
                                <button
                                  key={`${evidence.id}:${sourceIndex}`}
                                  onClick={() => setActiveEvidence(evidence)}
                                >
                                  <span>{sourceIndex + 1}</span>
                                  <FileText size={12} />
                                  {evidence.filename}
                                </button>
                              ))}
                            {message.sources.length > 4 && (
                              <button
                                onClick={() => {
                                  setRetrieval({
                                    query: "",
                                    results: message.sources || [],
                                    retrievalMode: "hybrid",
                                    degraded: false,
                                    warnings: [],
                                    elapsedMs: 0,
                                    scope: { documents: 0, knowledgeBases: 0 },
                                    truncated: false,
                                  });
                                  setShowSources(true);
                                }}
                              >
                                +{message.sources.length - 4} {uiCopy("条证据")}
                              </button>
                            )}
                          </div>
                        ) : null}
                        {message.role === "assistant" &&
                          message.content &&
                          !(streaming && index === messages.length - 1) && (
                            <div className="message-tools">
                              <CopyButton
                                value={message.content}
                                label={uiCopy("复制回答")}
                              />
                            </div>
                          )}
                      </div>
                    </article>
                  ))}
                  {mode === "search" && retrieval && (
                    <div className="retrieval-result-summary">
                      <span>
                        <Search size={19} />
                      </span>
                      <div>
                        <strong>
                          {retrieval.results.length
                            ? uiCopy("找到 {0} 条相关证据", retrieval.results.length)
                            : uiCopy("未找到匹配的证据")}
                        </strong>
                        <p>
                          {uiCopy("检索耗时")} {retrieval.elapsedMs} {uiCopy("ms · 搜索范围")}{" "}
                          {retrieval.scope.documents} {uiCopy("份文件")}
                          {retrieval.truncated ? uiCopy(" · 结果已按预算截断") : ""}
                        </p>
                        <button
                          className="text-button"
                          onClick={() => setShowSources(true)}
                        >
                          {uiCopy("查看原文与出处")}
                          <ChevronRight size={14} />
                        </button>
                      </div>
                    </div>
                  )}
                  {mode === "search" && streaming && (
                    <div className="search-running">
                      <LoaderCircle className="spin" size={19} />
                      {uiCopy("正在召回原文证据…")}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="composer-area">
              {error && <Alert>{error}</Alert>}
              {retrieval?.warnings.length ? (
                <Alert tone="warning">{retrieval.warnings.map(warning => serviceMessage(warning, "Some retrieval results are unavailable.")).join(" · ")}</Alert>
              ) : null}
              {!settings.ready && mode === "chat" && (
                <div className="chat-setup-note">
                  <CircleAlert size={15} />
                  <span>
                    {uiCopy("配置聊天模型与向量模型后开始对话，或切换到检索自测。")}
                  </span>
                  <button onClick={onSetup}>{uiCopy("去配置")}</button>
                </div>
              )}
              <form className="composer" onSubmit={send}>
                <div className="composer-scope-row">
                  <button
                    type="button"
                    className={`scope-chip ${scope.knowledgeBaseIds.length ? "has-scope" : ""}`}
                    disabled={streaming}
                    onClick={() => setScopeOpen(true)}
                    data-testid="open-scope"
                  >
                    <Database size={14} />
                    <span>{scope.knowledgeBaseIds.length === 1 ? bases.find(base => base.id === scope.knowledgeBaseIds[0])?.name || uiCopy("已选知识库") : scope.knowledgeBaseIds.length ? uiCopy("{0} 个知识库", scope.knowledgeBaseIds.length) : uiCopy("选择知识库")}</span>
                    <ChevronRight size={13} />
                  </button>
                  {retrieval && (
                    <button
                      type="button"
                      className="sources-toggle"
                      onClick={() => setShowSources(!showSources)}
                    >
                      <FileSearch size={14} />
                      {retrieval.results.length} {uiCopy("条证据")}
                    </button>
                  )}
                </div>
                <textarea
                  ref={textArea}
                  aria-label={mode === "chat" ? uiCopy("向知识库提问") : uiCopy("输入检索问题")}
                  value={input}
                  onChange={(event) => {
                    setInput(event.target.value);
                    event.target.style.height = "auto";
                    event.target.style.height = `${Math.min(event.target.scrollHeight, 150)}px`;
                  }}
                  placeholder={
                    mode === "chat"
                      ? uiCopy("向你的知识库提问…")
                      : uiCopy("输入问题，查看实际召回的证据…")
                  }
                  rows={2}
                  disabled={loading}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                />
                <div className="composer-bottom">
                  <span className="composer-model">
                    {mode === "chat" ? (
                      <>
                        <Sparkles size={14} />
                        <span className="composer-model-name" data-tooltip={settings.chatModel?.modelId || uiCopy("尚未选择聊天模型")} data-tooltip-when="overflow">{uiCopy("聊天模型：")}{settings.chatModel?.modelId || uiCopy("尚未选择")}</span>
                      </>
                    ) : (
                      <>
                        <Search size={14} />
                        <span className="composer-model-name">{uiCopy("检索模式 · 返回原文证据")}</span>
                      </>
                    )}
                  </span>
                  {streaming ? (
                    <button
                      type="button"
                      className="send-button stop-button"
                      onClick={() => controller.current?.abort()}
                      aria-label={uiCopy("停止生成")}
                    >
                      <Square size={15} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="send-button"
                      aria-label={mode === "chat" ? uiCopy("发送问题") : uiCopy("开始检索")}
                      disabled={!input.trim() || loading}
                      data-testid="send-message"
                    >
                      <ArrowUp size={20} />
                    </button>
                  )}
                </div>
              </form>
              <p className="composer-caption">
                {uiCopy("根据问题查找相关分类与原文 · Enter 发送，Shift + Enter 换行")}
              </p>
            </div>
          </div>
          {retrieval && showSources && (
            <aside className="evidence-rail">
              <header>
                <div>
                  <FileSearch size={17} />
                  <strong>{uiCopy("召回证据")}</strong>
                  <Badge>{retrieval.results.length}</Badge>
                </div>
                <IconButton
                  label={uiCopy("收起证据面板")}
                  onClick={() => setShowSources(false)}
                >
                  <X size={17} />
                </IconButton>
              </header>
              {retrieval.routing && (
                <div className="category-routing-summary selectable-text">
                  <strong>{uiCopy("智能路由{0}", retrieval.routing.selectedCategories.length ? uiCopy(" · 已选 {0} 类", retrieval.routing.selectedCategories.length) : "")}</strong>
                  {retrieval.routing.selectedCategories.length > 0 && <p>{retrieval.routing.selectedCategories.map(category => category.name).join("、")}</p>}
                  {!!retrieval.routing.includedUnclassifiedDocuments && <p>{uiCopy("未分类文件参与检索 ·")} {retrieval.routing.includedUnclassifiedDocuments} {uiCopy("份")}</p>}
                  {!retrieval.routing.selectedCategories.length && !retrieval.routing.includedUnclassifiedDocuments && <p>{uiCopy("本次没有选中分类")}</p>}
                </div>
              )}
              <div className="retrieval-meta">
                <Badge tone={retrieval.degraded ? "warning" : "accent"}>
                  {retrieval.retrievalMode === "hybrid"
                    ? uiCopy("混合检索")
                    : retrieval.retrievalMode === "vector"
                      ? uiCopy("向量检索")
                      : uiCopy("关键词检索")}
                  {retrieval.degraded ? uiCopy(" · 已降级") : ""}
                </Badge>
                <span>
                  <Clock3 size={12} />
                  {retrieval.elapsedMs} ms
                </span>
              </div>
              <div className="evidence-list">
                {!retrieval.results.length ? (
                  <EmptyState
                    icon={FileSearch}
                    title={uiCopy("暂无相关证据")}
                    description={uiCopy("尝试调整问题描述、扩大分类或文件范围。")}
                  />
                ) : (
                  retrieval.results.map((evidence, index) => (
                    <button
                      className="evidence-card"
                      key={`${evidence.id}:${index}`}
                      onClick={() => setActiveEvidence(evidence)}
                    >
                      <div className="evidence-card-head">
                        <span className="citation-number">{index + 1}</span>
                        <Badge>
                          {evidence.mode === "TABLE"
                            ? uiCopy("表格")
                            : evidence.mode === "SECTION"
                              ? uiCopy("章节")
                              : evidence.mode === "FULL_DOCUMENT"
                                ? uiCopy("文档")
                                : uiCopy("片段")}
                        </Badge>
                        {evidence.pageStart && (
                          <small>
                            P.{evidence.pageStart}
                            {evidence.pageEnd &&
                            evidence.pageEnd !== evidence.pageStart
                              ? `–${evidence.pageEnd}`
                              : ""}
                          </small>
                        )}
                      </div>
                      <h3>
                        <FileText size={14} />
                        {evidence.filename}
                      </h3>
                      {evidence.sectionPath.length > 0 && (
                        <div className="evidence-path">
                          {evidence.sectionPath.join(" / ")}
                        </div>
                      )}
                      <p>{evidenceSummary(evidence)}</p>
                      <footer>
                        <span>{methodLabel(evidence.methods)}</span>
                        <span>
                          {uiCopy("查看证据")}
                          <ChevronRight size={12} />
                        </span>
                      </footer>
                    </button>
                  ))
                )}
              </div>
              <footer className="evidence-rail-footer">
                {retrieval.scope.documents} {uiCopy("份文件参与检索 ·")}{" "}
                {retrieval.scope.knowledgeBases} {uiCopy("个知识库")}
                {retrieval.truncated && <span>{uiCopy("证据已按返回预算截断")}</span>}
              </footer>
            </aside>
          )}
        </div>
      </section>
      <KnowledgeBasePicker
        open={scopeOpen}
        onOpenChange={setScopeOpen}
        value={scope}
        onChange={setScope}
        bases={bases}
      />
      <EvidenceDialog
        evidence={activeEvidence}
        onClose={() => setActiveEvidence(null)}
      />
      <ConfirmDialog
        open={!!deleting}
        compact
        onOpenChange={(open) => !open && setDeleting(null)}
        title={uiCopy("删除对话")}
        description={uiCopy("删除「{0}」及其聊天记录。知识库文件和索引不会被删除。", deleting?.title || "")}
        loading={deleteBusy}
        onConfirm={async () => {
          if (!deleting) return;
          setDeleteBusy(true);
          try {
            await remove(`/conversations/${deleting.id}`);
            if (deleting.id === conversationId) newChat();
            setConversations((previous) =>
              previous.filter(
                (conversation) => conversation.id !== deleting.id,
              ),
            );
            setDeleting(null);
          } catch (error) {
            setError(messageOf(error));
            setDeleting(null);
          } finally {
            setDeleteBusy(false);
          }
        }}
      />
    </div>
  );
}

function EvidenceDialog({
  evidence,
  onClose,
}: {
  evidence: Evidence | null;
  onClose: () => void;
}) {
  const [unavailableEvidenceId, setUnavailableEvidenceId] = useState<string | null>(null);
  useEffect(() => { setUnavailableEvidenceId(null); }, [evidence?.id]);
  const sourceUnavailable = !!evidence && unavailableEvidenceId === evidence.id;
  return (
    <Dialog
      open={!!evidence}
      onOpenChange={(open) => !open && onClose()}
      title={uiCopy("检索证据")}
      description={
        evidence
          ? `${evidence.filename} · ${evidence.sectionPath.join(" / ") || uiCopy("正文片段")}${evidence.pageStart ? uiCopy(" · 第 {0}{1} 页", evidence.pageStart, evidence.pageEnd && evidence.pageEnd !== evidence.pageStart ? `–${evidence.pageEnd}` : "") : ""}`
          : undefined
      }
      wide
      footer={
        evidence && (
          <>
            <span className="footer-summary">
              {evidence.mode === "TABLE" ? uiCopy("表格行列摘录") : uiCopy("文档内容摘录")}
            </span>
            <CopyButton value={evidence.text} label={uiCopy("复制证据")} />
            {sourceUnavailable ? <Button variant="secondary" disabled title={uiCopy("此证据的原文件已移除或版本已更新")}>
              <ExternalLink size={15} />
              {uiCopy("原文件不可用")}
            </Button> : <a
              className="button button-secondary"
              href={`/api/documents/${evidence.documentId}/file${evidence.pageStart ? `#page=${evidence.pageStart}` : ""}`}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLink size={15} />
              {uiCopy("打开原文件")}
            </a>}
          </>
        )
      }
    >
      {evidence && (
        <>
          <div className="evidence-dialog-meta">
            <Badge tone="accent">{methodLabel(evidence.methods)}</Badge>
            {evidence.tableCaption && <Badge>{evidence.tableCaption}</Badge>}
          </div>
          <EvidencePreviewPane
            key={`${evidence.id}:${evidence.revision}`}
            evidence={evidence}
            onSourceUnavailable={(unavailable) => setUnavailableEvidenceId(unavailable ? evidence.id : null)}
            excerpt={<div className="markdown-body evidence-full-text">
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
                table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
                img: ({ alt }) => <span>{alt ? uiCopy("[图片：{0}]", alt) : uiCopy("[文档图片]")}</span>,
                a: ({ children }) => <span>{children}</span>,
              }}>{evidence.text}</ReactMarkdown>
            </div>}
          />
          <details className="evidence-details">
            <summary>{uiCopy("检索详情")}</summary>
            <div className="evidence-identifiers">
              <span>
                {uiCopy("证据类型：")}{evidence.mode} {uiCopy("· 排序：")}{evidence.scoreType} {uiCopy("· 分数：")}
                {evidence.score.toFixed(5)}
              </span>
              <span>{uiCopy("证据 ID：")}{evidence.id}</span>
              <span>{uiCopy("文档版本：")}{evidence.revision}</span>
            </div>
          </details>
        </>
      )}
    </Dialog>
  );
}

function methodLabel(methods: string[]) {
  const names: Record<string, string> = {
    KEYWORD: uiCopy("关键词"),
    LEXICAL: uiCopy("关键词"),
    SEMANTIC: uiCopy("语义"),
    VECTOR: uiCopy("语义"),
    NAVIGATION: uiCopy("文档导航"),
  };
  return methods
    .map((method) => names[method.toUpperCase()] || method)
    .join(" + ");
}

function evidenceSummary(evidence: Evidence) {
  if (evidence.mode !== "TABLE") return evidence.text;
  const lines = evidence.text
    .split("\n")
    .map((line) => line.replace(/^【检索注解】(?=原表第)/, ""));
  const firstRow = lines.findIndex((line) =>
    /^(?:原表第\s*\d+\s*行|Source row\s+\d+)/i.test(line.trim()),
  );
  return (
    (firstRow >= 0 ? lines.slice(firstRow) : lines)
      .filter(
        (line) =>
          !line.trim().startsWith("【检索注解】") &&
          !/^(?:Selected source rows|Requested cell coverage|Source column mapping)/i.test(
            line.trim(),
          ),
      )
      .join("\n")
      .trim() || evidence.text
  );
}
