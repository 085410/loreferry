import { serviceMessage } from "./community/server-messages.ts";
import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Camera,
  ChevronDown,
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Database,
  Download,
  ExternalLink,
  FileText,
  Folder,
  FolderPlus,
  FolderTree,
  Layers,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  UploadCloud,
  Waypoints,
  X,
} from "lucide-react";
import type {
  Category,
  KnowledgeBase,
  KnowledgeDocument,
  Provider,
  Settings,
} from "../../src/shared/types";
import { api, messageOf, post, put, remove } from "./api";
import { authSignal, getAuthEpoch, isAuthEpoch, resolveUnauthorized, staleAuthError } from "./session";
import { modelOptions } from "./Providers";
import KnowledgeAvatar from "./KnowledgeAvatar";
import BulkDeleteDocuments, { type BulkDeleteResult } from "./BulkDeleteDocuments";
import { prepareKnowledgeAvatar } from "./avatarImage";
import { fileUploadError, MAX_UPLOAD_FILES, UPLOAD_CONCURRENCY, uploadDocument, type UploadItem } from "./documentUpload";
import { createClientId } from "./clientId";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  HelpHint,
  SearchInput,
  Select,
  Spinner,
  formatBytes,
  formatDate,
  modelKey,
  parseModelKey,
} from "./ui";

const DOCUMENT_PAGE_SIZE = 40;
const EMPTY_SUMMARY = { total: 0, ready: 0, processing: 0, reprocessing: 0, failed: 0, unclassified: 0, categoryCounts: {} as Record<string, number> };
type DocumentPage = { items: KnowledgeDocument[]; total: number; page: number; pageSize: number; summary: typeof EMPTY_SUMMARY };

const statusLabels: Record<KnowledgeDocument["status"], string> = {
  get pending() { return uiCopy("等待处理"); },
  get parsing() { return uiCopy("解析中"); },
  get embedding() { return uiCopy("向量化中"); },
  get indexing() { return uiCopy("建立索引"); },
  get ready() { return uiCopy("已就绪"); },
  get error() { return uiCopy("处理失败"); },
  get deleting() { return uiCopy("删除中"); },
};

export default function Knowledge({
  bases,
  refreshBases,
  settings,
  onSetup,
  registerGuard,
}: {
  bases: KnowledgeBase[];
  refreshBases: () => Promise<void>;
  settings: Settings;
  onSetup: () => void;
  registerGuard: (guard: (() => Promise<boolean>) | null) => void;
}) {
  const [activeId, setActiveId] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([]);
  const [documentSummary, setDocumentSummary] = useState(EMPTY_SUMMARY);
  const [summaryBaseId, setSummaryBaseId] = useState("");
  const [documentTotal, setDocumentTotal] = useState(0);
  const [documentPage, setDocumentPage] = useState(1);
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const loadRequest = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [noticePaused, setNoticePaused] = useState(false);
  const [librarySearch, setLibrarySearch] = useState("");
  const [editing, setEditing] = useState<KnowledgeBase | "new" | null>(null);
  const [deleteBase, setDeleteBase] = useState<KnowledgeBase | null>(null);
  const [deleteDoc, setDeleteDoc] = useState<KnowledgeDocument | null>(null);
  const [deleteCategory, setDeleteCategory] = useState<Category | null>(null);
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [editingCategory, setEditingCategory] = useState<Category | null>(null);
  const [newCategory, setNewCategory] = useState("");
  const [categoryUseCase, setCategoryUseCase] = useState("");
  const [categoryQuestions, setCategoryQuestions] = useState<string[]>(["", "", ""]);
  const [parentCategory, setParentCategory] = useState("root");
  const [movingDoc, setMovingDoc] = useState<KnowledgeDocument | null>(null);
  const [moveCategory, setMoveCategory] = useState("uncategorized");
  const [activeCategory, setActiveCategory] = useState("all");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState("");
  const selectionKey = JSON.stringify([activeId, activeCategory, search]);
  const [selection, setSelection] = useState<{ key: string; items: Map<string, KnowledgeDocument> }>({ key: "", items: new Map() });
  const selectedDocuments = selection.key === selectionKey ? selection.items : new Map<string, KnowledgeDocument>();
  const [batchDeleteDocs, setBatchDeleteDocs] = useState<KnowledgeDocument[] | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const fileHeading = useRef<HTMLHeadingElement>(null);
  const updateSelection = (change: (items: Map<string, KnowledgeDocument>) => void) => {
    setSelection(current => {
      const items = new Map(current.key === selectionKey ? current.items : []);
      change(items); return { key: selectionKey, items };
    });
  };
  useEffect(() => { setSelection({ key: selectionKey, items: new Map() }); }, [selectionKey]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadDialog, setUploadDialog] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<UploadItem[]>([]);
  const [uploadPage, setUploadPage] = useState(1);
  const [uploadStarted, setUploadStarted] = useState(false);
  const [uploadFilter, setUploadFilter] = useState<"all" | "error">("all");
  const uploadingRef = useRef(false);
  const [uploadCategory, setUploadCategory] = useState("uncategorized");
  const [preview, setPreview] = useState<KnowledgeDocument | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragCount = useRef(0);
  const active = bases.find((base) => base.id === activeId);
  const unclassifiedCount = documentSummary.unclassified;
  const validCategoryQuestions = categoryQuestions.map(value => value.trim());
  const categoryTagsValid = Boolean(categoryUseCase.trim()) && validCategoryQuestions.length >= 3 &&
    validCategoryQuestions.every(Boolean) && new Set(validCategoryQuestions.map(value => value.toLocaleLowerCase())).size === validCategoryQuestions.length;
  useEffect(() => {
    if (!categoryOpen) return;
    setCategoryUseCase(editingCategory?.routingTags?.useCase ?? "");
    const questions = editingCategory?.routingTags?.exampleQuestions ?? [];
    setCategoryQuestions([...questions, ...Array.from({ length: Math.max(0, 3 - questions.length) }, () => "")]);
  }, [categoryOpen, editingCategory]);
  const matchingBases = useMemo(() => {
    const query = librarySearch.trim().toLocaleLowerCase();
    return query
      ? bases.filter((base) => base.name.toLocaleLowerCase().includes(query))
      : bases;
  }, [bases, librarySearch]);
  useEffect(() => {
    if (!notice || noticePaused) return;
    const timer = window.setTimeout(() => setNotice(""), 8000);
    return () => window.clearTimeout(timer);
  }, [notice, noticePaused]);
  useEffect(() => {
    if (!bases.some((base) => base.id === activeId))
      setActiveId("");
  }, [bases, activeId]);
  useEffect(() => {
    setActiveCategory("all");
    setSearch("");
    setPendingFiles(current => current.every(item => item.status === "uploaded") ? [] : current);
  }, [activeId]);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => { setDocumentPage(1); }, [activeId, activeCategory, debouncedSearch]);
  const documentPath = (baseId: string, page = documentPage, category = activeCategory, query = debouncedSearch) => {
    const params = new URLSearchParams({ paginated: "1", page: String(page), pageSize: String(DOCUMENT_PAGE_SIZE) });
    if (category !== "all") params.set("categoryId", category);
    if (query) params.set("search", query);
    return `/knowledge-bases/${baseId}/documents?${params}`;
  };
  const applyDocumentPage = (result: DocumentPage) => {
    setDocuments(result.items); setDocumentTotal(result.total); setDocumentSummary(result.summary); setSummaryBaseId(activeId);
    const last = Math.max(1, Math.ceil(result.total / DOCUMENT_PAGE_SIZE));
    if (documentPage > last) setDocumentPage(last);
  };
  const load = async (quiet = false) => {
    const request = ++loadRequest.current;
    if (!activeId) { setCategories([]); setDocuments([]); setDocumentSummary(EMPTY_SUMMARY); setDocumentTotal(0); setLoading(false); return; }
    if (!quiet) setLoading(true);
    try {
      const [cats, result] = await Promise.all([
        api<Category[]>(`/knowledge-bases/${activeId}/categories`),
        api<DocumentPage>(documentPath(activeId)),
      ]);
      if (request !== loadRequest.current) return;
      setCategories(cats); applyDocumentPage(result);
    } catch (error) {
      if (request === loadRequest.current) setError(messageOf(error));
    } finally {
      if (request === loadRequest.current) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    return () => { loadRequest.current += 1; };
  }, [activeId, documentPage, activeCategory, debouncedSearch]);
  const guardLeave = async (): Promise<boolean> => {
    if (bulkDeleting) return false;
    if (uploadingRef.current || pendingFiles.some(item => item.status !== "uploaded")) {
      setUploadDialog(true); setError(uiCopy("还有未上传完成的文件，请等待、重试或移除后再离开。")); return false;
    }
    return true;
  };
  const guardRef = useRef(guardLeave);
  guardRef.current = guardLeave;
  useEffect(() => {
    registerGuard(() => guardRef.current());
    const home = () => setActiveId("");
    window.addEventListener("loreferry:knowledge-home", home);
    return () => { registerGuard(null); window.removeEventListener("loreferry:knowledge-home", home); };
  }, [registerGuard]);
  useEffect(() => {
    if (!bulkDeleting && !pendingFiles.some(item => item.status !== "uploaded")) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pendingFiles, bulkDeleting]);
  const processing = (summaryBaseId === activeId && documentSummary.processing > 0) || (active?.processingDocumentCount ?? 0) > 0;
  useEffect(() => {
    if (!processing && !uploading) return;
    const timer = setInterval(() => { void load(true); }, 3000);
    return () => clearInterval(timer);
  }, [processing, uploading, activeId, documentPage, activeCategory, debouncedSearch]);
  const filtered = documents;
  const selectableDocuments = filtered.filter(document => document.status !== "deleting");
  const selectedOnPage = selectableDocuments.filter(document => selectedDocuments.has(document.id)).length;
  const allPageSelected = selectableDocuments.length > 0 && selectedOnPage === selectableDocuments.length;
  const headerSummary = active && summaryBaseId === active.id ? documentSummary : {
    total: active?.documentCount ?? 0, ready: active?.readyDocumentCount ?? 0,
    processing: active?.processingDocumentCount ?? 0, reprocessing: active?.reprocessingDocumentCount ?? 0, failed: active?.failedDocumentCount ?? 0,
  };
  const documentPages = Math.max(1, Math.ceil(documentTotal / DOCUMENT_PAGE_SIZE));
  const uploadCounts = pendingFiles.reduce((counts, item) => { counts[item.status] += 1; return counts; }, { waiting: 0, uploading: 0, uploaded: 0, error: 0 });
  useEffect(() => {
    if (uploadFilter === "error" && uploadCounts.error === 0) {
      setUploadFilter("all"); setUploadPage(1);
    }
  }, [uploadFilter, uploadCounts.error]);
  const shownUploads = uploadFilter === "error" ? pendingFiles.filter(item => item.status === "error") : pendingFiles;
  const uploadPages = Math.max(1, Math.ceil(shownUploads.length / DOCUMENT_PAGE_SIZE));
  useEffect(() => { if (uploadPage > uploadPages) setUploadPage(uploadPages); }, [uploadPage, uploadPages]);
  const visibleUploads = shownUploads.slice((Math.min(uploadPage, uploadPages) - 1) * DOCUMENT_PAGE_SIZE, Math.min(uploadPage, uploadPages) * DOCUMENT_PAGE_SIZE);
  const selectFiles = (files: File[]) => {
    if (uploadingRef.current || pendingFiles.some(item => item.status !== "uploaded")) {
      setError(uiCopy("请先完成或移除当前批次中尚未上传的文件。")); setUploadDialog(true); return;
    }
    if (!files.length) return;
    if (files.length > MAX_UPLOAD_FILES) { setError(uiCopy("一次最多选择 {0} 份文件，请分批选择。", MAX_UPLOAD_FILES)); return; }
    try {
      const items = files.map(file => {
        const error = fileUploadError(file);
        return { id: createClientId(), file, status: error ? "error" as const : "waiting" as const, progress: 0, error };
      });
      setPendingFiles(items);
    } catch (error) {
      setError(messageOf(error));
      if (fileInput.current) fileInput.current.value = "";
      return;
    }
    setError("");
    setUploadPage(1); setUploadFilter("all"); setUploadStarted(false);
    setUploadCategory(categories.some(category => category.id === activeCategory) ? activeCategory : "uncategorized");
    setUploadDialog(true);
    if (fileInput.current) fileInput.current.value = "";
  };
  const upload = async (retryIds?: string[]) => {
    if (!active || uploadingRef.current) return;
    const epoch = getAuthEpoch();
    const items = pendingFiles.filter(item => !fileUploadError(item.file) && (retryIds ? retryIds.includes(item.id) : item.status === "waiting"));
    if (!items.length) return;
    uploadingRef.current = true; setUploading(true); setUploadStarted(true); setError("");
    const baseId = active.id, categoryId = uploadCategory === "uncategorized" ? null : uploadCategory;
    const patch = (id: string, update: Partial<UploadItem>) => setPendingFiles(current => current.map(item => item.id === id ? { ...item, ...update } : item));
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, items.length) }, async () => {
      while (isAuthEpoch(epoch) && cursor < items.length) {
        const item = items[cursor++];
        patch(item.id, { status: "uploading", progress: 0, error: undefined });
        try {
          await uploadDocument(baseId, categoryId, item, progress => patch(item.id, { progress }));
          if (!isAuthEpoch(epoch)) break;
          patch(item.id, { status: "uploaded", progress: 100, error: undefined });
        } catch (error) { if (isAuthEpoch(epoch)) patch(item.id, { status: "error", error: messageOf(error) }); }
      }
    }));
    uploadingRef.current = false;
    if (!isAuthEpoch(epoch)) return;
    setUploading(false);
    setNotice(uiCopy("本批上传已结束。已接收的文件将在后台继续处理，可在文件列表查看状态。"));
    await load(true); await refreshBases();
  };
  const runAction = async (
    key: string,
    fn: () => Promise<unknown>,
    message: string,
  ) => {
    setBusy(key);
    setError("");
    try {
      await fn();
      setNotice(message);
      await load(true);
      await refreshBases();
    } catch (error) {
      setError(messageOf(error));
    } finally {
      setBusy("");
    }
  };
  const settleBulkDelete = async ({ deletedIds, failedIds }: BulkDeleteResult) => {
    updateSelection(items => { for (const id of deletedIds) items.delete(id); });
    if (!failedIds.length) setNotice(uiCopy("已删除 {0} 份文件。", deletedIds.length));
    try { await Promise.all([load(true), refreshBases()]); }
    catch (error) { setError(messageOf(error)); }
  };
  const renderCategories = (
    parentId: string | null = null,
    depth = 0,
  ): React.ReactNode =>
    categories
      .filter((category) => category.parentId === parentId)
      .map((category) => (
        <div key={category.id}>
          <div
            className={`category-row ${activeCategory === category.id ? "active" : ""}`}
            style={{ paddingLeft: 9 + depth * 14 }}
          >
            <button
              className="category-name"
              onClick={() => setActiveCategory(category.id)}
            >
              <Folder size={15} />
              <span data-tooltip={category.name} data-tooltip-when="overflow">{category.name}</span>
              {(!category.routingTags?.useCase || (category.routingTags.exampleQuestions?.length ?? 0) < 3) &&
                <CircleAlert size={12} className="category-tags-missing" aria-label={uiCopy("待完善分类说明")} />}
              <small>
{documentSummary.categoryCounts[category.id] || 0}
              </small>
            </button>
            <IconButton
              label={uiCopy("编辑分类{0}", category.name)}
              onClick={() => {
                setEditingCategory(category);
                setNewCategory(category.name);
                setParentCategory(category.parentId || "root");
                setCategoryOpen(true);
              }}
            >
              <Pencil size={12} />
            </IconButton>
            <IconButton
              label={uiCopy("删除分类{0}", category.name)}
              onClick={() => setDeleteCategory(category)}
            >
              <Trash2 size={13} />
            </IconButton>
          </div>
          {depth < 12 && renderCategories(category.id, depth + 1)}
        </div>
      ));
  return (
    <div className="page-scroll">
      <div className={`page-container knowledge-page ${active ? "knowledge-detail-page" : ""}`}>
        {active ? (
          <header className="knowledge-detail-topbar">
            <Button className="knowledge-return" variant="ghost" size="small" onClick={async () => { if (await guardLeave()) setActiveId(""); }}><ArrowLeft size={16} />{uiCopy("返回知识库")}</Button>
            <div className="knowledge-identity">
              <button type="button" className="knowledge-detail-avatar-button" aria-label={uiCopy("设置知识库头像")} data-tooltip={uiCopy("设置知识库头像")} onClick={() => setEditing(active)}>
                <KnowledgeAvatar src={active.avatarUrl} size={42} />
                <span className="knowledge-avatar-camera"><Camera size={11} /></span>
              </button>
              <div className="knowledge-identity-text">
                <h1 className="selectable-text" data-tooltip={active.name} data-tooltip-when="overflow">{active.name}</h1>
                {active.description && <p className="selectable-text" data-tooltip={active.description} data-tooltip-when="overflow">{active.description}</p>}
              </div>
            </div>
            <div className="knowledge-processing-summary" role="status" aria-label={uiCopy("正在处理 {0} 份文件，已就绪 {1} 份{2}，共 {3} 份{4}", headerSummary.processing, headerSummary.ready, headerSummary.reprocessing ? uiCopy("，其中 {0} 份正在重新处理", headerSummary.reprocessing) : "", headerSummary.total, headerSummary.failed ? uiCopy("，处理失败 {0} 份", headerSummary.failed) : "")}>
              <span className={headerSummary.processing ? "knowledge-summary-processing active" : "knowledge-summary-processing"}>
                {headerSummary.processing > 0 ? <LoaderCircle className="spin" size={15} aria-hidden="true" /> : <CircleCheck size={15} aria-hidden="true" />}
                {uiCopy("正在处理")} <strong>{headerSummary.processing}</strong> {uiCopy("份")}
              </span>
              <span>{uiCopy("已就绪")} <strong>{headerSummary.ready}</strong> {uiCopy("份")}{headerSummary.reprocessing > 0 && <small>{uiCopy("（含重处理")} {headerSummary.reprocessing} {uiCopy("份）")}</small>}</span>
              <span>{uiCopy("共计")} <strong>{headerSummary.total}</strong> {uiCopy("份")}</span>
              {headerSummary.failed > 0 && <span className="knowledge-summary-failed">{uiCopy("处理失败")} <strong>{headerSummary.failed}</strong> {uiCopy("份")}</span>}
            </div>
            <div className="knowledge-settings-actions">
              <IconButton label={uiCopy("编辑知识库")} onClick={() => setEditing(active)}><Settings2 size={18} /></IconButton>
              <IconButton label={uiCopy("删除知识库")} disabled={uploading || pendingFiles.some(item => item.status !== "uploaded")} onClick={() => setDeleteBase(active)}><Trash2 size={17} /></IconButton>
            </div>
          </header>
        ) : (
          <header className="page-header knowledge-catalog-heading">
            <div>
              <span className="eyebrow">{uiCopy("知识空间")}</span>
              <div className="knowledge-catalog-title"><h1>{uiCopy("我的知识库")}</h1><span>{bases.length} {uiCopy("个")}</span></div>
            </div>
            {!!bases.length && <SearchInput value={librarySearch} onChange={setLibrarySearch} placeholder={uiCopy("搜索知识库名称")} />}
            <Button
              onClick={() => setEditing("new")}
              disabled={uploading || pendingFiles.some(item => item.status !== "uploaded")}
              data-testid="create-knowledge-base"
            >
              <Plus size={17} />
              {uiCopy("新建知识库")}
            </Button>
          </header>
        )}
        {error && <Alert>{error}</Alert>}
        {notice && (
          <div
            className="knowledge-toast dismissible-notice"
            onPointerEnter={() => setNoticePaused(true)}
            onPointerLeave={() => setNoticePaused(false)}
            onFocus={() => setNoticePaused(true)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setNoticePaused(false);
            }}
          >
            <Alert tone="success">{notice}</Alert>
            <IconButton label={uiCopy("关闭提示")} onClick={() => setNotice("")}>
              <X size={15} />
            </IconButton>
          </div>
        )}
        {!settings.ready && (
          <div className="setup-banner">
            <Waypoints size={22} />
            <div>
              <strong>{uiCopy("先连接模型，让知识开始流动")}</strong>
              <p>{uiCopy("选择默认聊天模型和向量模型，即可创建知识库并开始检索。")}</p>
            </div>
            <Button variant="secondary" onClick={onSetup}>
              {uiCopy("配置模型")}
              <ChevronRight size={15} />
            </Button>
          </div>
        )}
        {!bases.length ? (
          <div className="panel first-library">
            <EmptyState
              icon={BookOpen}
              title={uiCopy("把散落的文档，变成可检索的知识")}
              description={uiCopy("创建知识库、整理分类并上传文件。系统将自动解析、分块并建立混合检索索引。")}
              action={
                <Button
                  onClick={() => setEditing("new")}
                  disabled={!settings.ready}
                >
                  <Plus size={17} />
                  {uiCopy("创建第一个知识库")}
                </Button>
              }
            />
            <div className="library-benefits">
              <span>
                <FolderTree size={17} />
                {uiCopy("层级分类管理")}
              </span>
              <span>
                <Layers size={17} />
                {uiCopy("关键词 + 语义检索")}
              </span>
              <span>
                <FileText size={17} />
                {uiCopy("原文证据与出处")}
              </span>
            </div>
          </div>
        ) : !active ? (
          <div className="knowledge-catalog">
            <div className="knowledge-card-grid">
              {matchingBases.map(base => <button key={base.id} className="knowledge-card panel" onClick={() => setActiveId(base.id)} aria-label={uiCopy("打开知识库{0}", base.name)} aria-describedby={(base.processingDocumentCount ?? 0) > 0 ? `knowledge-card-status-${base.id}` : undefined}>
                <div className="knowledge-card-heading">
                  <KnowledgeAvatar src={base.avatarUrl} />
                  <h2>{base.name}</h2>
                  {(base.processingDocumentCount ?? 0) > 0 && <span id={`knowledge-card-status-${base.id}`} className="knowledge-card-processing" aria-label={uiCopy("正在处理 {0} 份文件", base.processingDocumentCount)}>
                    <LoaderCircle className="spin" size={13} aria-hidden="true" />{uiCopy("处理中")}
                  </span>}
                  <ChevronRight className="knowledge-card-arrow" size={16} />
                </div>
                <p>{base.description || uiCopy("暂无描述")}</p>
                <div className="knowledge-card-meta">
                  <span className="knowledge-card-count">{base.documentCount} {uiCopy("份文件")}</span>
                  <span className="knowledge-card-model" data-tooltip={uiCopy("向量模型：{0}", base.embeddingModel.modelId)} data-tooltip-when="overflow">
                    {uiCopy("向量模型：")}{base.embeddingModel.modelId}
                  </span>
                </div>
              </button>)}
            </div>
            {!matchingBases.length && <EmptyState icon={Search} title={uiCopy("没有匹配的知识库")} description={uiCopy("尝试其他知识库名称。")} />}
          </div>
        ) : (
          <>
            {!!pendingFiles.length && (uploading || uploadCounts.waiting > 0 || uploadCounts.error > 0 || processing || uploadDialog) && <button type="button" className="upload-session-bar" onClick={() => setUploadDialog(true)}>
              {uploading ? <LoaderCircle className="spin" size={16} /> : uploadCounts.error ? <CircleAlert size={16} /> : <CircleCheck size={16} />}
              <span>{uiCopy("本批文件：已接收")} {uploadCounts.uploaded} / {pendingFiles.length}{uploadCounts.error ? uiCopy(" · {0} 份未上传", uploadCounts.error) : ""}</span>
              <span>{uiCopy("查看上传进度")}<ChevronRight size={14} /></span>
            </button>}
            {active && (
              <div className="knowledge-workspace panel">
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    accept=".pdf,.docx,.md,.markdown,.txt"
                    hidden
                    onChange={(event) =>
                      selectFiles(Array.from(event.target.files || []))
                    }
                  />
                <div className="knowledge-body">
                  <aside className="category-sidebar">
                    <div className="category-head">
                      <span>{uiCopy("文件分类")}</span>
                      <IconButton
                        label={uiCopy("新建分类")}
                        onClick={() => {
                          setEditingCategory(null);
                          setNewCategory("");
                          setParentCategory(
                            categories.some(
                              (category) => category.id === activeCategory,
                            )
                              ? activeCategory
                              : "root",
                          );
                          setCategoryOpen(true);
                        }}
                      >
                        <FolderPlus size={17} />
                      </IconButton>
                    </div>
                    <button
                      className={`category-main ${activeCategory === "all" ? "active" : ""}`}
                      onClick={() => setActiveCategory("all")}
                    >
                      <Layers size={16} />
                      <span>{uiCopy("全部文件")}</span>
                      <small>{documentSummary.total}</small>
                    </button>
                      <button
                        className={`category-main ${activeCategory === "uncategorized" ? "active" : ""}`}
                        onClick={() => setActiveCategory("uncategorized")}
                      >
                        <Folder size={16} className="uncategorized-folder" />
                        <span>{uiCopy("未分类")}</span>
                        <small>{unclassifiedCount}</small>
                      </button>
                    <div className="category-tree">{renderCategories()}</div>
                    <button
                      className="add-category"
                      onClick={() => {
                        setEditingCategory(null);
                        setNewCategory("");
                        setParentCategory("root");
                        setCategoryOpen(true);
                      }}
                    >
                      <Plus size={14} />
                      {uiCopy("新建分类")}
                    </button>
                  </aside>
                  <section
                    className={`documents-area ${dragging ? "dragging" : ""}`}
                    onDragEnter={(event) => {
                      event.preventDefault();
                      dragCount.current += 1;
                      setDragging(true);
                    }}
                    onDragOver={(event) => event.preventDefault()}
                    onDragLeave={(event) => {
                      event.preventDefault();
                      dragCount.current -= 1;
                      if (dragCount.current <= 0) setDragging(false);
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      dragCount.current = 0;
                      setDragging(false);
                      selectFiles(Array.from(event.dataTransfer.files));
                    }}
                  >
                    {dragging && (
                      <div className="drop-overlay">
                        <UploadCloud size={35} />
                        <strong>{uiCopy("释放文件，上传到知识库")}</strong>
                      </div>
                    )}
                    <div className="documents-toolbar">
                      <div>
                        <h2 ref={fileHeading} tabIndex={-1}>
                          {activeCategory === "all"
                            ? uiCopy("全部文件")
                            : activeCategory === "uncategorized"
                              ? uiCopy("未分类")
                              : categories.find(
                                  (category) => category.id === activeCategory,
                                )?.name || uiCopy("文件")}
                          <span>{documentTotal}</span>
                        </h2>
                      </div>
                      <SearchInput
                        value={search}
                        onChange={setSearch}
                        placeholder={uiCopy("搜索文件名称")}
                      />
                      <IconButton
                        label={uiCopy("刷新文件状态")}
                        onClick={() => {
                          void load();
                          void refreshBases();
                        }}
                      >
                        <RefreshCw size={16} />
                      </IconButton>
                      <Button size="small" onClick={() => fileInput.current?.click()} data-testid="upload-documents"><UploadCloud size={16} />{uiCopy("上传文件")}</Button>
                    </div>
                    {!!selectedDocuments.size && <div className="document-selection-bar" aria-label={uiCopy("文件选择状态")}>
                      <span>{uiCopy("已选")} <strong>{selectedDocuments.size}</strong> {uiCopy("份文件")}<small>{uiCopy("可跨页勾选")}</small></span>
                      <div className="document-selection-actions">
                        <Button variant="ghost" size="small" disabled={bulkDeleting} onClick={() => { updateSelection(items => items.clear()); fileHeading.current?.focus(); }}>{uiCopy("取消选择")}</Button>
                        <Button variant="ghost" size="small" className="document-bulk-delete" aria-label={uiCopy("批量删除（{0}）", selectedDocuments.size)} disabled={!!busy || bulkDeleting || loading}
                          onClick={() => { setNotice(""); setBatchDeleteDocs([...selectedDocuments.values()]); }}>
                          <Trash2 size={14} />{uiCopy("删除所选")}
                        </Button>
                      </div>
                    </div>}
                    {loading ? (
                      <Spinner />
                    ) : !filtered.length ? (
                      <EmptyState
                        icon={search ? Search : UploadCloud}
                        title={search ? uiCopy("没有匹配的文件") : uiCopy("这里还没有文件")}
                        description={
                          search
                            ? uiCopy("尝试其他文件名，或切换分类查看。")
                            : uiCopy("点击上传或将文件拖放到此处。支持 PDF、DOCX、Markdown、TXT。")
                        }
                        action={
                          !search && (
                            <Button
                              variant="secondary"
                              onClick={() => fileInput.current?.click()}
                            >
                              <Plus size={16} />
                              {uiCopy("选择文件")}
                            </Button>
                          )
                        }
                      />
                    ) : (
                      <div className="document-table-wrap">
                        <table className="document-table" aria-label={uiCopy("知识库文件列表")}>
                          <colgroup><col className="document-select-col" /><col /><col className="document-status-col" /><col className="document-chunks-col" /><col className="document-date-col" /><col className="document-actions-col" /></colgroup>
                          <thead>
                            <tr>
                              <th className="document-selection-cell"><label><input type="checkbox" aria-label={uiCopy("全选当前页文件")} checked={allPageSelected}
                                ref={element => { if (element) element.indeterminate = selectedOnPage > 0 && !allPageSelected; }}
                                disabled={!selectableDocuments.length || bulkDeleting}
                                onChange={event => { const checked = event.currentTarget.checked; updateSelection(items => { for (const document of selectableDocuments) { if (checked) items.set(document.id, document); else items.delete(document.id); } }); }} /></label></th>
                              <th>{uiCopy("文件名称")}</th>
                              <th>{uiCopy("状态")}</th>
                              <th>{uiCopy("片段")}</th>
                              <th>{uiCopy("上传时间")}</th>
                              <th>{uiCopy("操作")}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filtered.map((doc) => (
                              <tr key={doc.id} className={selectedDocuments.has(doc.id) ? "is-selected" : undefined}>
                                <td className="document-selection-cell"><label><input type="checkbox" aria-label={uiCopy("选择文件{0}", doc.filename)} checked={selectedDocuments.has(doc.id)} disabled={doc.status === "deleting" || bulkDeleting}
                                  onChange={event => { const checked = event.currentTarget.checked; updateSelection(items => { if (checked) items.set(doc.id, doc); else items.delete(doc.id); }); }} /></label></td>
                                <td>
                                  <button
                                    className="document-title"
                                    onClick={() => setPreview(doc)}
                                  >
                                    <span
                                      className={`file-icon file-${doc.filename.split(".").pop()?.toLowerCase()}`}
                                    >
                                      <FileText size={20} />
                                    </span>
                                    <span>
                                      <strong data-tooltip={doc.filename} data-tooltip-when="overflow">
                                        {doc.filename}
                                      </strong>
                                      <small>
                                        {formatBytes(doc.bytes)}
                                        {` · ${categories.find(category => category.id === doc.categoryId)?.name || uiCopy("未分类")}`}
                                      </small>
                                    </span>
                                  </button>
                                  {doc.error && (
                                    <p
                                      className="document-error"
                                      data-tooltip={serviceMessage(doc.error, "Check the document and the parser or model connection.")} data-tooltip-when="overflow"
                                    >
                                      {serviceMessage(doc.error, "Check the document and the parser or model connection.")}
                                    </p>
                                  )}
                                  {doc.limitations?.length ? (
                                    <p
                                      className="document-limitation"
                                      data-tooltip={doc.limitations.join("；")} data-tooltip-when={doc.limitations.length > 1 ? undefined : "overflow"}
                                    >
                                      <CircleAlert size={11} />
                                      {doc.limitations[0]}
                                    </p>
                                  ) : null}
                                </td>
                                <td>
                                  <Badge
                                    tone={
                                      doc.status === "ready"
                                        ? "accent"
                                        : doc.status === "error"
                                          ? "danger"
                                          : "neutral"
                                    }
                                  >
                                    {doc.status === "ready" ? (
                                      <CircleCheck size={11} />
                                    ) : doc.status === "error" ? (
                                      <CircleAlert size={11} />
                                    ) : (
                                      <LoaderCircle
                                        className="spin"
                                        size={11}
                                      />
                                    )}{" "}
                                    {statusLabels[doc.status]}
                                  </Badge>
                                </td>
                                <td className="numeric-cell document-chunks-cell">
                                  {doc.status === "ready"
                                    ? doc.chunkCount
                                    : "—"}
                                </td>
                                <td className="date-cell">
                                  {formatDate(doc.createdAt)}
                                </td>
                                <td>
                                  <div className="table-actions">
                                    <IconButton
                                      label={uiCopy("调整文件分类{0}", doc.filename)}
                                      disabled={
                                        doc.status === "deleting"
                                      }
                                      onClick={() => {
                                        setMovingDoc(doc);
                                        setMoveCategory(
                                          categories.some(category => category.id === doc.categoryId) ? doc.categoryId! : "uncategorized",
                                        );
                                      }}
                                    >
                                      <FolderTree size={15} />
                                    </IconButton>
                                    <IconButton
                                      label={uiCopy("预览{0}", doc.filename)}
                                      onClick={() => setPreview(doc)}
                                    >
                                      <ExternalLink size={15} />
                                    </IconButton>
                                    {["ready", "error"].includes(
                                      doc.status,
                                    ) && (
                                      <IconButton
                                        label={uiCopy("重新索引{0}", doc.filename)}
                                        disabled={!!busy}
                                        onClick={() =>
                                          runAction(
                                            `retry:${doc.id}`,
                                            () =>
                                              post(
                                                `/documents/${doc.id}/reindex`,
                                              ),
                                            uiCopy("已提交重新索引任务。"),
                                          )
                                        }
                                      >
                                        {busy === `retry:${doc.id}` ? (
                                          <LoaderCircle
                                            size={15}
                                            className="spin"
                                          />
                                        ) : (
                                          <RefreshCw size={15} />
                                        )}
                                      </IconButton>
                                    )}
                                    <IconButton
                                      label={uiCopy("删除文件{0}", doc.filename)}
                                      disabled={doc.status === "deleting"}
                                      onClick={() => setDeleteDoc(doc)}
                                    >
                                      <Trash2 size={15} />
                                    </IconButton>
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <footer className="documents-footer">
                      <span className="document-pagination">
                        <Button variant="ghost" size="small" disabled={documentPage <= 1 || loading} onClick={() => setDocumentPage(page => page - 1)} aria-label={uiCopy("上一页文件")}><ArrowLeft size={13} /></Button>
                        {uiCopy("第")} {documentPage} / {documentPages} {uiCopy("页")}
                        <Button variant="ghost" size="small" disabled={documentPage >= documentPages || loading} onClick={() => setDocumentPage(page => page + 1)} aria-label={uiCopy("下一页文件")}><ChevronRight size={13} /></Button>
                      </span>
                    </footer>
                  </section>
                </div>
              </div>
            )}
          </>
        )}
        <KnowledgeEditor
          open={!!editing}
          base={editing === "new" ? undefined : editing || undefined}
          settings={settings}
          onOpenChange={(open) => !open && setEditing(null)}
          onSaved={async (base) => {
            await refreshBases();
            setActiveId(base.id);
            setEditing(null);
            setNotice(uiCopy("知识库已保存。"));
          }}
        />
        <Dialog
          open={categoryOpen}
          onOpenChange={setCategoryOpen}
          title={editingCategory ? uiCopy("编辑文件分类") : uiCopy("新建文件分类")}
          description={uiCopy("完善分类用途和典型问题，帮助模型查找相关资料。")}
          footer={
            <>
              <Button
                variant="secondary"
                onClick={() => setCategoryOpen(false)}
              >
                {uiCopy("取消")}
              </Button>
              <Button
                loading={busy === "category"}
                disabled={!newCategory.trim() || !categoryTagsValid}
                form="category-form"
                type="submit"
              >
                {editingCategory ? uiCopy("保存分类") : uiCopy("创建分类")}
              </Button>
            </>
          }
        >
          <form
            id="category-form"
            className="form-stack"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!active) return;
              if (!categoryTagsValid) return;
              setBusy("category");
              setError("");
              try {
                if (editingCategory)
                  await put(`/categories/${editingCategory.id}`, {
                    name: newCategory.trim(),
                    routingTags: { useCase: categoryUseCase.trim(), exampleQuestions: validCategoryQuestions },
                  });
                else
                  await post(`/knowledge-bases/${active.id}/categories`, {
                    name: newCategory.trim(),
                    routingTags: { useCase: categoryUseCase.trim(), exampleQuestions: validCategoryQuestions },
                    ...(parentCategory !== "root"
                      ? { parentId: parentCategory }
                      : {}),
                  });
                await load(true);
                setCategoryOpen(false);
              } catch (error) {
                setError(messageOf(error));
              } finally {
                setBusy("");
              }
            }}
          >
            {error && <Alert>{error}</Alert>}
            <Field label={uiCopy("分类名称")} required>
              <input
                autoFocus
                className="field"
                value={newCategory}
                onChange={(event) => setNewCategory(event.target.value)}
                maxLength={80}
                placeholder={uiCopy("例如：大气 / 企业资料")}
                required
              />
            </Field>
            <Field label={uiCopy("所属上级")}>
              <Select
                disabled={!!editingCategory}
                value={parentCategory}
                onChange={setParentCategory}
                options={[
                  { value: "root", label: uiCopy("顶层分类") },
                  ...categories.map((category) => ({
                    value: category.id,
                    label: category.name,
                  })),
                ]}
              />
            </Field>
            <Field label={uiCopy("适用场景")} required help={
              <HelpHint label={uiCopy("了解适用场景")}>
                {uiCopy("说明这类资料适合解决什么问题，以及与其他分类的区别，帮助模型准确选择检索范围。")}
              </HelpHint>
            }>
              <textarea className="field" value={categoryUseCase} rows={3} required maxLength={1200}
                placeholder={uiCopy("例如：查询企业排污许可、排口信息及监测记录；通用标准归入国标资料。")}
                onChange={event => setCategoryUseCase(event.target.value)} />
            </Field>
            <section className="category-example-field" aria-labelledby="category-examples-label">
              <div className="category-field-heading">
                <h3 className="field-label" id="category-examples-label">{uiCopy("类别示例问题")} <span className="required">*</span></h3>
                <HelpHint label={uiCopy("了解类别示例问题")}>
                  {uiCopy("填写用户可能提出的典型问题，帮助模型理解本分类能回答哪些问题。请提供至少 3 个不同的问题。")}
                </HelpHint>
              </div>
              <div className="category-question-list" role="group" aria-labelledby="category-examples-label">
                  <p className="field-hint">{uiCopy("示例问题至少 3 个，不可重复；最多可填写 10 个。")}</p>
                  {categoryQuestions.map((question, index) => (
                    <div className="category-question-row" key={index}>
                      <Field label={uiCopy("示例问题 {0}", index + 1)} required>
                        <input className="field" value={question} required maxLength={240}
                          placeholder={[uiCopy("这家企业有哪些废气排放口？"), uiCopy("该企业的排污许可证何时到期？"), uiCopy("这家企业最近一次废气监测结果如何？")][index] ?? uiCopy("填写一个典型检索问题")}
                          onChange={event => setCategoryQuestions(values => values.map((value, item) => item === index ? event.target.value : value))} />
                      </Field>
                      {index >= 3 && <IconButton type="button" label={uiCopy("移除示例问题 {0}", index + 1)} onClick={() => setCategoryQuestions(values => values.filter((_, item) => item !== index))}><X size={15} /></IconButton>}
                    </div>
                  ))}
                  <Button type="button" variant="ghost" size="small" disabled={categoryQuestions.length >= 10}
                    onClick={() => setCategoryQuestions(values => [...values, ""])}><Plus size={14} />{uiCopy("添加示例问题")}</Button>
                  {new Set(validCategoryQuestions.filter(Boolean).map(value => value.toLocaleLowerCase())).size < validCategoryQuestions.filter(Boolean).length &&
                    <p className="field-hint category-question-error">{uiCopy("示例问题不能重复，请填写不同的典型问题。")}</p>}
              </div>
            </section>
          </form>
        </Dialog>
        <Dialog
          open={!!movingDoc}
          onOpenChange={(open) => !busy && !open && setMovingDoc(null)}
          title={uiCopy("调整文件分类")}
          description={uiCopy("修改文件的主分类，原文件与向量无需重新处理。")}
          footer={
            <>
              <Button
                variant="secondary"
                disabled={!!busy}
                onClick={() => setMovingDoc(null)}
              >
                {uiCopy("取消")}
              </Button>
              <Button
                loading={busy === "move-doc"}
                form="move-document-form"
                type="submit"
              >
                {uiCopy("保存分类")}
              </Button>
            </>
          }
        >
          <form
            className="form-stack"
            id="move-document-form"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!movingDoc) return;
              setBusy("move-doc");
              setError("");
              try {
                await put(`/documents/${movingDoc.id}`, {
                  categoryId: moveCategory === "uncategorized" ? null : moveCategory,
                });
                await load(true);
                await refreshBases();
                setMovingDoc(null);
                setNotice(uiCopy("文件分类已更新。"));
              } catch (error) {
                setError(messageOf(error));
              } finally {
                setBusy("");
              }
            }}
          >
            {error && <Alert>{error}</Alert>}
            <div className="note-inline">
              <FileText size={17} />
              <span>{movingDoc?.filename}</span>
            </div>
            <Field label={uiCopy("所属分类")}>
              <Select
                placeholder={uiCopy("请选择所属分类")}
                value={moveCategory}
                onChange={setMoveCategory}
                options={[
                  { value: "uncategorized", label: uiCopy("未分类") },
                  ...categories.map(category => ({ value: category.id, label: category.name })),
                ]}
              />
            </Field>
          </form>
        </Dialog>
        <Dialog
          open={uploadDialog}
          onOpenChange={setUploadDialog}
          title={uiCopy("上传文件")}
          description={uiCopy("支持 PDF、DOCX、Markdown、TXT，最多 2000 份，单份不超过 15 MiB。")}
          footer={<>
            <Button variant="secondary" onClick={() => setUploadDialog(false)}>{uploading ? uiCopy("后台上传") : uiCopy("关闭")}</Button>
            {uploadCounts.error > 0 && <Button variant={uploadCounts.waiting > 0 ? "secondary" : "primary"} disabled={uploading || !pendingFiles.some(item => item.status === "error" && !fileUploadError(item.file))} onClick={() => void upload(pendingFiles.filter(item => item.status === "error").map(item => item.id))}>{uiCopy("重试失败文件")}</Button>}
            {uploadCounts.waiting > 0 && <Button loading={uploading} onClick={() => void upload()}><UploadCloud size={16} />{uiCopy("开始上传")}</Button>}
          </>}
        >
          <div className="upload-dialog-layout">
            {error && <Alert>{error}</Alert>}
            <div className="upload-destination">
              <Field label={uiCopy("文件分类")}>
                <Select placeholder={uiCopy("请选择所属分类")} value={uploadCategory} onChange={setUploadCategory} disabled={uploadStarted}
                  options={[{ value: "uncategorized", label: uiCopy("未分类") }, ...categories.map(category => ({ value: category.id, label: category.name }))]} />
              </Field>
              <div className="upload-selection-summary">
                <span>{uiCopy("已选择")} <strong>{pendingFiles.length}</strong> {uiCopy("份文件")}</span>
                <small>{uiCopy("共")} {formatBytes(pendingFiles.reduce((sum, item) => sum + item.file.size, 0))}</small>
              </div>
            </div>
            {uploadStarted && <div className="upload-batch-summary" aria-live="polite">
              <span>{uiCopy("已接收")} <strong>{uploadCounts.uploaded}</strong> / {pendingFiles.length}</span>
              <span>{uploading ? uiCopy("{0} 份等待 · {1} 份上传中", uploadCounts.waiting, uploadCounts.uploading) : uploadCounts.error > 0 ? uiCopy("{0} 份未上传", uploadCounts.error) : uploadCounts.waiting > 0 ? uiCopy("{0} 份等待", uploadCounts.waiting) : uiCopy("本批上传完成")}</span>
              <progress aria-label={uiCopy("本批文件上传进度")} max={Math.max(1, pendingFiles.length)} value={uploadCounts.uploaded} />
            </div>}
            <section className="upload-queue" aria-label={uiCopy("上传队列")}>
              <div className="upload-queue-header">
                <h3>{uploadStarted ? uiCopy("上传列表") : uiCopy("待上传文件")}</h3>
                {!uploading && uploadCounts.waiting + uploadCounts.error > 1 && <Button variant="ghost" size="small" onClick={() => setPendingFiles(current => current.filter(item => item.status === "uploaded"))}><Trash2 size={13} />{uiCopy("移除未上传文件")}</Button>}
              </div>
              {uploadCounts.error > 0 && <div className="upload-list-toolbar" role="group" aria-label={uiCopy("筛选上传文件")}>
                <Button size="small" variant="ghost" aria-pressed={uploadFilter === "all"} onClick={() => { setUploadFilter("all"); setUploadPage(1); }}>{uiCopy("全部文件")}</Button>
                <Button size="small" variant="ghost" aria-pressed={uploadFilter === "error"} onClick={() => { setUploadFilter("error"); setUploadPage(1); }}>{uiCopy("仅看失败（")}{uploadCounts.error}）</Button>
              </div>}
            <div className="upload-file-list">
              {visibleUploads.map(item => <div key={item.id} data-upload-status={item.status}>
                <FileText size={17} />
                <span className="selectable-text upload-file-info">{item.file.name}<small>{formatBytes(item.file.size)}</small>
                  {item.error && <p className="upload-file-error selectable-text">{item.error}</p>}
                  {item.status === "uploading" && <progress aria-label={uiCopy("上传进度{0}", item.file.name)} max={100} value={item.progress} />}
                </span>
                <span className={`upload-file-status ${item.status}`}>
                  {item.status === "uploaded" ? <><CircleCheck size={13} />{uiCopy("已接收")}</> : item.status === "uploading" ? <><LoaderCircle className="spin" size={13} />{item.progress === 100 ? uiCopy("确认中") : `${item.progress}%`}</> : item.status === "error" ? <><CircleAlert size={13} />{uiCopy("未上传")}</> : uiCopy("等待上传")}
                </span>
                {item.status === "error" && !fileUploadError(item.file) && <IconButton label={uiCopy("重试上传{0}", item.file.name)} disabled={uploading} onClick={() => void upload([item.id])}><RefreshCw size={14} /></IconButton>}
                {item.status !== "uploaded" && <IconButton label={uiCopy("移除{0}", item.file.name)} disabled={uploading} onClick={() => setPendingFiles(current => current.filter(value => value.id !== item.id))}><X size={15} /></IconButton>}
              </div>)}
              {!shownUploads.length && <p className="field-hint">{uploadFilter === "error" ? uiCopy("没有上传失败的文件。") : uiCopy("本批没有待上传文件。")}</p>}
            </div>
            {uploadPages > 1 && <div className="upload-pagination"><Button variant="ghost" size="small" disabled={uploadPage <= 1} onClick={() => setUploadPage(page => page - 1)} aria-label={uiCopy("上一页上传文件")}><ArrowLeft size={14} /></Button><span>{uiCopy("第")} {Math.min(uploadPage, uploadPages)} / {uploadPages} {uiCopy("页")}</span><Button variant="ghost" size="small" disabled={uploadPage >= uploadPages} onClick={() => setUploadPage(page => page + 1)} aria-label={uiCopy("下一页上传文件")}><ChevronRight size={14} /></Button></div>}
            </section>
            <p className="upload-dialog-hint selectable-text">{uploading ? uiCopy("可关闭弹窗继续上传，请保持当前页面打开。") : uiCopy("文件接收后自动解析，处理进度可在文件列表查看。")}</p>
          </div>
        </Dialog>
        <ConfirmDialog
          open={!!deleteBase}
          onOpenChange={(open) => !open && setDeleteBase(null)}
          title={uiCopy("删除知识库")}
          description={uiCopy("将删除「{0}」中的全部文件、分类与检索索引。", deleteBase?.name || "")}
          loading={busy === "delete-base"}
          onConfirm={async () => {
            if (!deleteBase) return;
            setBusy("delete-base");
            setError("");
            try {
              await remove(`/knowledge-bases/${deleteBase.id}`);
              await refreshBases();
              setNotice(uiCopy("知识库已删除。"));
              setDeleteBase(null);
            } catch (error) {
              setError(messageOf(error));
              setDeleteBase(null);
            } finally {
              setBusy("");
            }
          }}
        />
        <ConfirmDialog
          open={!!deleteDoc}
          onOpenChange={(open) => !open && setDeleteDoc(null)}
          title={uiCopy("删除文件")}
          description={uiCopy("将删除「{0}」的原文件、解析产物与检索索引。", deleteDoc?.filename || "")}
          loading={busy === "delete-doc"}
          onConfirm={async () => {
            if (!deleteDoc) return;
            await runAction(
              "delete-doc",
              async () => { await remove(`/documents/${deleteDoc.id}`); updateSelection(items => items.delete(deleteDoc.id)); },
              uiCopy("文件已删除。"),
            );
            setDeleteDoc(null);
          }}
        />
        {batchDeleteDocs && <BulkDeleteDocuments documents={batchDeleteDocs} returnFocusTo={fileHeading.current} onClose={() => { setBatchDeleteDocs(null); setBulkDeleting(false); }} onBusyChange={setBulkDeleting} onSettled={settleBulkDelete} />}
        <ConfirmDialog
          open={!!deleteCategory}
          onOpenChange={(open) => !open && setDeleteCategory(null)}
          title={uiCopy("删除文件分类")}
          description={uiCopy("将删除「{0}」及其子分类；其中的文件须先移出此分类。", deleteCategory?.name || "")}
          loading={busy === "delete-category"}
          onConfirm={async () => {
            if (!deleteCategory) return;
            await runAction(
              "delete-category",
              () => remove(`/categories/${deleteCategory.id}`),
              uiCopy("分类已删除。"),
            );
            setActiveCategory("all");
            setDeleteCategory(null);
          }}
        />
        <DocumentPreview document={preview} onClose={() => setPreview(null)} />
      </div>
    </div>
  );
}

function KnowledgeEditor({
  open,
  onOpenChange,
  base,
  settings,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base?: KnowledgeBase;
  settings: Settings;
  onSaved: (base: KnowledgeBase) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const avatarInput = useRef<HTMLInputElement>(null);
  const avatarRequest = useRef(0);
  const [chunkSize, setChunkSize] = useState(1000);
  const [overlap, setOverlap] = useState(100);
  const [model, setModel] = useState("");
  const [providers, setProviders] = useState<Provider[]>([]);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmedRebuild, setConfirmedRebuild] = useState(false);
  useEffect(() => {
    if (!open) return;
    setName(base?.name || "");
    setDescription(base?.description || "");
    setAvatar(base?.avatarUrl || null);
    setAvatarBusy(false);
    avatarRequest.current += 1;
    setChunkSize(base?.chunkSize || 1000);
    setOverlap(base?.chunkOverlap || 100);
    setModel(modelKey(base?.embeddingModel || settings.embeddingModel));
    setError("");
    setAdvanced(false);
    setConfirmedRebuild(false);
    api<Provider[]>("/providers")
      .then(setProviders)
      .catch((error) => setError(messageOf(error)));
    return () => { avatarRequest.current += 1; };
  }, [open, base]);
  const changingModel = !!base && model !== modelKey(base.embeddingModel);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (avatarBusy || (changingModel && !confirmedRebuild)) return;
    setBusy(true);
    setError("");
    try {
      const body = base
        ? { name: name.trim(), description: description.trim(), ...(avatar !== (base.avatarUrl || null) && { avatar }) }
        : {
            name: name.trim(),
            description: description.trim(),
            avatar,
            chunkSize,
            chunkOverlap: overlap,
            embeddingModel: parseModelKey(model),
          };
      let result = base
        ? await put<KnowledgeBase>(`/knowledge-bases/${base.id}`, body)
        : await post<KnowledgeBase>("/knowledge-bases", body);
      if (changingModel)
        result = await post<KnowledgeBase>(
          `/knowledge-bases/${base!.id}/embedding-model`,
          { embeddingModel: parseModelKey(model), reindex: true },
        );
      await onSaved(result);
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
      title={base ? uiCopy("知识库设置") : uiCopy("新建知识库")}
      description={
        base
          ? uiCopy("编辑头像、名称、描述和向量模型。更换向量模型将重新建立全部文件的索引。")
          : uiCopy("为一组相关资料创建独立的知识空间。")
      }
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
            loading={busy}
            form="knowledge-form"
            type="submit"
            disabled={
              avatarBusy || !name.trim() || !model || (changingModel && !confirmedRebuild)
            }
          >
            {changingModel ? uiCopy("保存并重建索引") : uiCopy("保存知识库")}
          </Button>
        </>
      }
    >
      <form className="form-stack" id="knowledge-form" onSubmit={save}>
        {error && <Alert>{error}</Alert>}
        <div className="knowledge-avatar-editor">
          <button type="button" className="knowledge-avatar-trigger" disabled={busy || avatarBusy}
            aria-label={avatar ? uiCopy("更换知识库头像") : uiCopy("上传知识库头像")} onClick={() => avatarInput.current?.click()}>
            <KnowledgeAvatar src={avatar} size={72} />
            <span className="knowledge-avatar-camera"><Camera size={13} /></span>
          </button>
          <div className="knowledge-avatar-editor-info">
            <span className="field-label">{uiCopy("知识库头像")}</span>
            <p className="field-hint">{uiCopy("PNG、JPG 或 WebP，最大 5 MiB，自动居中裁剪。")}</p>
            <div className="knowledge-avatar-actions">
              <Button type="button" variant="secondary" size="small" loading={avatarBusy} disabled={busy} onClick={() => avatarInput.current?.click()}>{avatar ? uiCopy("更换图片") : uiCopy("选择图片")}</Button>
              {avatar && <Button type="button" variant="ghost" size="small" disabled={busy || avatarBusy} onClick={() => { avatarRequest.current += 1; setAvatar(null); setError(""); }}>{uiCopy("移除头像")}</Button>}
            </div>
          </div>
          <input ref={avatarInput} type="file" accept="image/png,image/jpeg,image/webp" hidden data-testid="knowledge-avatar-file" aria-label={uiCopy("知识库头像图片")}
            onChange={async event => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              const request = ++avatarRequest.current;
              setAvatarBusy(true); setError("");
              try { const image = await prepareKnowledgeAvatar(file); if (avatarRequest.current === request) setAvatar(image); }
              catch (error) { if (avatarRequest.current === request) setError(messageOf(error)); }
              finally { if (avatarRequest.current === request) setAvatarBusy(false); }
            }} />
        </div>
        <Field label={uiCopy("知识库名称")} required>
          <input
            className="field"
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={80}
            placeholder={uiCopy("例如：大气企业资料库")}
            required
          />
        </Field>
        <Field label={uiCopy("描述")}>
          <textarea
            className="field"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={1000}
            rows={3}
            placeholder={uiCopy("记录这份知识库的用途与资料范围…")}
          />
        </Field>
        <Field
          label={uiCopy("向量模型")}
          required
          hint={
            base
              ? uiCopy("更换模型会重新解析并向量化所有文件，重建期间部分证据可能暂不可用。")
              : uiCopy("文档与检索问题必须使用同一个向量空间。")
          }
        >
          <Select
            label={uiCopy("知识库向量模型")}
            value={model}
            onChange={(value) => {
              setModel(value);
              setConfirmedRebuild(false);
            }}
            options={modelOptions(providers, "embedding")}
            placeholder={uiCopy("请选择向量模型")}
          />
        </Field>
        {base && <div className="knowledge-index-settings selectable-text"><Layers size={14} /><span>{uiCopy("分块大小：")}{base.chunkSize} {uiCopy("· 重叠：")}{base.chunkOverlap}</span></div>}
        {changingModel && (
          <>
            <Alert tone="warning">
              {uiCopy("将对「")}{base!.name}{uiCopy("」中的")} {base!.documentCount}{" "}
              {uiCopy("份文件重新建立索引，并调用新向量模型。请确认该模型可用，且服务连接有足够额度。")}
            </Alert>
            <label className="checkbox-inline rebuild-confirm">
              <input
                type="checkbox"
                checked={confirmedRebuild}
                onChange={(event) => setConfirmedRebuild(event.target.checked)}
              />
              {uiCopy("我理解并确认重建全部文件索引")}
            </label>
          </>
        )}
        {!base && (
          <>
            <button
              type="button"
              className="advanced-toggle"
              onClick={() => setAdvanced(!advanced)}
            >
              <Settings2 size={15} />
              {uiCopy("分块设置")}
              <ChevronDown
                size={15}
                style={{ transform: advanced ? "rotate(180deg)" : undefined }}
              />
            </button>
            {advanced && (
              <div className="advanced-fields">
                <div className="two-fields">
                  <Field label={uiCopy("分块长度（字符）")}>
                    <input
                      type="number"
                      className="field"
                      min={100}
                      max={10000}
                      step={100}
                      value={chunkSize}
                      onChange={(event) =>
                        setChunkSize(Number(event.target.value))
                      }
                    />
                  </Field>
                  <Field label={uiCopy("重叠长度（字符）")}>
                    <input
                      type="number"
                      className="field"
                      min={0}
                      max={Math.max(0, chunkSize - 1)}
                      step={10}
                      value={overlap}
                      onChange={(event) =>
                        setOverlap(Number(event.target.value))
                      }
                    />
                  </Field>
                </div>

              </div>
            )}
          </>
        )}
      </form>
    </Dialog>
  );
}

function DocumentPreview({
  document: doc,
  onClose,
}: {
  document: KnowledgeDocument | null;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const isText = !!doc && /\.(md|markdown|txt)$/i.test(doc.filename);
  const isPdf = !!doc && /\.pdf$/i.test(doc.filename);
  useEffect(() => {
    setText("");
    setError("");
    if (!doc || !isText) return;
    const controller = new AbortController();
    const epoch = getAuthEpoch();
    setLoading(true);
    fetch(`/api/documents/${doc.id}/file`, { signal: AbortSignal.any([controller.signal, authSignal()]) })
      .then(async (response) => {
        if (!isAuthEpoch(epoch)) throw staleAuthError();
        if (response.status === 401) {
          const data = await response.json().catch(() => ({}));
          await resolveUnauthorized(data.code, data.error, epoch);
        }
        if (!response.ok) throw new Error(uiCopy("无法读取原文件。"));
        return response.text();
      })
      .then(value => { if (isAuthEpoch(epoch)) setText(value); })
      .catch((error) => {
        if (isAuthEpoch(epoch) && error.name !== "AbortError") setError(messageOf(error));
      })
      .finally(() => { if (isAuthEpoch(epoch)) setLoading(false); });
    return () => controller.abort();
  }, [doc?.id]);
  return (
    <Dialog
      open={!!doc}
      onOpenChange={(open) => !open && onClose()}
      title={doc?.filename || uiCopy("文件预览")}
      description={
        doc
          ? `${formatBytes(doc.bytes)} · ${statusLabels[doc.status]}${doc.parser ? ` · ${doc.parser}` : ""}`
          : undefined
      }
      wide
      footer={
        doc && (
          <>
            <span className="footer-summary">{uiCopy("原文件预览")}</span>
            <a
              className="button button-secondary"
              href={`/api/documents/${doc.id}/file`}
              target="_blank"
              rel="noreferrer"
            >
              <Download size={16} />
              {uiCopy("打开原文件")}
            </a>
          </>
        )
      }
    >
      {error && <Alert>{error}</Alert>}
      {loading ? (
        <Spinner />
      ) : isPdf && doc ? (
        <iframe
          className="pdf-preview"
          title={doc.filename}
          src={`/api/documents/${doc.id}/file`}
        />
      ) : isText ? (
        <pre className="text-preview">{text}</pre>
      ) : (
        <EmptyState
          icon={FileText}
          title={uiCopy("此文件需要在文档应用中查看")}
          description={uiCopy("你可以打开原文件；知识库的检索与证据引用不受影响。")}
        />
      )}
    </Dialog>
  );
}
