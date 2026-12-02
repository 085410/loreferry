import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useMemo, useState } from "react";
import {
  Database,
  ChevronRight,
  FileText,
  Folder,
  FolderTree,
  Check,
  Layers,
  SlidersHorizontal,
} from "lucide-react";
import type {
  Category,
  KnowledgeBase,
  KnowledgeDocument,
  SearchScope,
} from "../../src/shared/types";
import { api, messageOf } from "./api";
import KnowledgeAvatar from "./KnowledgeAvatar";
import { Alert, Badge, Button, Dialog, EmptyState, Spinner, SearchInput } from "./ui";

export const emptyScope: SearchScope = {
  knowledgeBaseIds: [],
  includeDescendants: true,
};

export function categoryDescendants(
  categories: Category[],
  ids: string[],
  includeDescendants = true,
) {
  const result = new Set(ids);
  if (includeDescendants) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const category of categories) {
        if (
          category.parentId &&
          result.has(category.parentId) &&
          !result.has(category.id)
        ) {
          result.add(category.id);
          changed = true;
        }
      }
    }
  }
  return result;
}
export function eligibleDocuments(
  scope: SearchScope,
  documents: KnowledgeDocument[],
  categories: Category[],
) {
  const categoryIds = categoryDescendants(
    categories,
    scope.categoryIds || [],
    scope.includeDescendants !== false,
  );
  return documents.filter(
    (doc) =>
      scope.knowledgeBaseIds.includes(doc.knowledgeBaseId) &&
      (scope.categoryIds === undefined ||
        (doc.categoryId && categoryIds.has(doc.categoryId))),
  );
}
export function scopeLabel(scope: SearchScope, bases: KnowledgeBase[]) {
  if (!scope.knowledgeBaseIds.length) return uiCopy("选择知识库");
  const name =
    scope.knowledgeBaseIds.length === 1
      ? bases.find((base) => base.id === scope.knowledgeBaseIds[0])?.name ||
        uiCopy("已选知识库")
      : uiCopy("{0} 个知识库", scope.knowledgeBaseIds.length);
  return `${name}${scope.categoryIds !== undefined ? uiCopy(" · {0} 个分类", scope.categoryIds.length) : uiCopy(" · 所有分类")}${scope.documentIds ? uiCopy(" · {0} 份文件", scope.documentIds.length) : ""}`;
}

export function ScopePicker({
  open,
  onOpenChange,
  value,
  onChange,
  bases,
  title = uiCopy("选择检索范围"),
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: SearchScope;
  onChange: (scope: SearchScope) => void;
  bases: KnowledgeBase[];
  title?: string;
}) {
  const [scope, setScope] = useState<SearchScope>(value);
  const [activeBase, setActiveBase] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [documents, setDocuments] = useState<KnowledgeDocument[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (open) {
      setScope({ ...value, knowledgeBaseIds: [...value.knowledgeBaseIds] });
      setActiveBase(value.knowledgeBaseIds[0] || bases[0]?.id || "");
    }
  }, [open]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError("");
    Promise.all(
      bases.map(async (base) => {
        const [categories, documents] = await Promise.all([
          api<Category[]>(`/knowledge-bases/${base.id}/categories`),
          api<KnowledgeDocument[]>(`/knowledge-bases/${base.id}/documents`),
        ]);
        return { categories, documents };
      }),
    )
      .then((results) => {
        if (active) {
          setCategories(results.flatMap((result) => result.categories));
          setDocuments(results.flatMap((result) => result.documents));
        }
      })
      .catch((error) => active && setError(messageOf(error)))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [open, bases]);
  const eligible = useMemo(
    () => eligibleDocuments(scope, documents, categories),
    [scope, documents, categories],
  );
  const visibleDocuments = eligible.filter(
    (doc) => doc.knowledgeBaseId === activeBase,
  );
  const selectedDocuments = scope.documentIds
    ? eligible.filter((doc) => scope.documentIds!.includes(doc.id))
    : eligible;
  const toggleBase = (id: string) => {
    const knowledgeBaseIds = scope.knowledgeBaseIds.includes(id)
      ? scope.knowledgeBaseIds.filter((base) => base !== id)
      : [...scope.knowledgeBaseIds, id];
    const categoryIds = scope.categoryIds?.filter((categoryId) =>
      categories.some(
        (category) =>
          category.id === categoryId &&
          knowledgeBaseIds.includes(category.knowledgeBaseId),
      ),
    );
    setScope({
      ...scope,
      knowledgeBaseIds,
      categoryIds,
      documentIds: undefined,
    });
    setActiveBase(id);
  };
  const toggleCategory = (id: string) => {
    const ids = scope.categoryIds || [];
    const categoryIds = ids.includes(id)
      ? ids.filter((value) => value !== id)
      : [...ids, id];
    const category = categories.find((value) => value.id === id);
    setScope({
      ...scope,
      knowledgeBaseIds:
        category && !scope.knowledgeBaseIds.includes(category.knowledgeBaseId)
          ? [...scope.knowledgeBaseIds, category.knowledgeBaseId]
          : scope.knowledgeBaseIds,
      categoryIds,
      documentIds: undefined,
    });
  };
  const toggleDocument = (id: string) => {
    const ids = scope.documentIds || eligible.map((doc) => doc.id);
    setScope({
      ...scope,
      documentIds: ids.includes(id)
        ? ids.filter((value) => value !== id)
        : [...ids, id],
    });
  };
  const categoryTree = (
    parentId: string | null = null,
    depth = 0,
  ): React.ReactNode =>
    categories
      .filter(
        (category) =>
          category.knowledgeBaseId === activeBase &&
          category.parentId === parentId,
      )
      .map((category) => (
        <div key={category.id}>
          <label
            className={`scope-check category-check ${scope.categoryIds?.includes(category.id) ? "selected" : ""}`}
            style={{ paddingLeft: 12 + depth * 17 }}
          >
            <input
              type="checkbox"
              checked={scope.categoryIds?.includes(category.id) || false}
              onChange={() => toggleCategory(category.id)}
            />
            <Folder size={15} />
            <span>{category.name}</span>
          </label>
          {depth < 12 && categoryTree(category.id, depth + 1)}
        </div>
      ));
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={uiCopy("选择可检索的知识库、分类和文件，模型会在此范围内查找相关资料。")}
      wide
      footer={
        <>
          <span className="footer-summary">
            {uiCopy("已选")} {scope.knowledgeBaseIds.length} {uiCopy("个知识库 ·")}{" "}
            {selectedDocuments.length} {uiCopy("份文件")}
          </span>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {uiCopy("取消")}
          </Button>
          <Button
            onClick={() => {
              onChange(scope);
              onOpenChange(false);
            }}
            disabled={loading}
          >
            {uiCopy("应用范围")}
          </Button>
        </>
      }
    >
      {error && <Alert>{error}</Alert>}
      {!bases.length ? (
        <EmptyState
          icon={Database}
          title={uiCopy("还没有知识库")}
          description={uiCopy("先创建知识库并上传文件，再选择检索范围。")}
        />
      ) : loading ? (
        <Spinner label={uiCopy("加载知识库与文件目录")} />
      ) : (
        <>
          <div className="scope-toolbar">
            <span>
              <SlidersHorizontal size={15} /> {uiCopy("精确控制检索的数据范围")}
            </span>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={scope.includeDescendants !== false}
                onChange={(event) =>
                  setScope({
                    ...scope,
                    includeDescendants: event.target.checked,
                    documentIds: undefined,
                  })
                }
              />
              {uiCopy("包含子分类")}
            </label>
          </div>
          <div className="scope-columns">
            <section>
              <div className="scope-column-head">
                <Database size={15} /> {uiCopy("知识库")} <Badge>{bases.length}</Badge>
              </div>
              <div className="scope-list">
                {bases.map((base) => (
                  <div
                    key={base.id}
                    className={`scope-base-row ${activeBase === base.id ? "active" : ""}`}
                  >
                    <label className="scope-check">
                      <input
                        type="checkbox"
                        checked={scope.knowledgeBaseIds.includes(base.id)}
                        onChange={() => toggleBase(base.id)}
                      />
                      <KnowledgeAvatar src={base.avatarUrl} size={28} />
                      <span onClick={() => setActiveBase(base.id)}>
                        {base.name}
                        <small>{base.documentCount} {uiCopy("份文档")}</small>
                      </span>
                    </label>
                    <button
                      className="scope-next"
                      aria-label={uiCopy("查看{0}分类", base.name)}
                      onClick={() => setActiveBase(base.id)}
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
            <section>
              <div className="scope-column-head">
                <FolderTree size={15} /> {uiCopy("文件分类")}
              </div>
              <div className="scope-list">
                <label
                  className={`scope-check ${scope.categoryIds === undefined ? "selected" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={scope.categoryIds === undefined}
                    onChange={(event) =>
                      setScope({
                        ...scope,
                        categoryIds: event.target.checked ? undefined : [],
                        documentIds: undefined,
                      })
                    }
                  />
                  <Layers size={15} />
                  <span>
                    {uiCopy("所有分类")}<small>{uiCopy("由模型自动选择相关分类")}</small>
                  </span>
                </label>
                {categoryTree()}
                {!categories.some(
                  (category) => category.knowledgeBaseId === activeBase,
                ) && <p className="scope-note">{uiCopy("此知识库还没有分类。")}</p>}
              </div>
            </section>
            <section>
              <div className="scope-column-head">
                <FileText size={15} /> {uiCopy("文件")}{" "}
                <Badge>{visibleDocuments.length}</Badge>
              </div>
              <div className="scope-list">
                {visibleDocuments.length > 0 && (
                  <label className="scope-check select-all">
                    <input
                      type="checkbox"
                      checked={!scope.documentIds}
                      onChange={(event) =>
                        setScope({
                          ...scope,
                          documentIds: event.target.checked ? undefined : [],
                        })
                      }
                    />
                    <span>
                      {uiCopy("范围内全部文件")}<small>{uiCopy("新文件入库后自动参与检索")}</small>
                    </span>
                  </label>
                )}
                {visibleDocuments.map((doc) => (
                  <label key={doc.id} className="scope-check document-check">
                    <input
                      type="checkbox"
                      checked={
                        !scope.documentIds || scope.documentIds.includes(doc.id)
                      }
                      onChange={() => toggleDocument(doc.id)}
                    />
                    <FileText size={15} />
                    <span data-tooltip={doc.filename} data-tooltip-when="overflow">
                      {doc.filename}
                      <small>
                        {doc.status === "ready"
                          ? uiCopy("{0} 个片段", doc.chunkCount)
                          : uiCopy("尚未就绪")}
                      </small>
                    </span>
                  </label>
                ))}
                {!visibleDocuments.length && (
                  <p className="scope-note">{uiCopy("选中的知识库或分类内暂无文件。")}</p>
                )}
              </div>
            </section>
          </div>
          <p className="scope-help">
            {uiCopy("模型会在已选知识库、分类和文件范围内检索相关资料。")}
          </p>
        </>
      )}
    </Dialog>
  );
}


/** Chat and retrieval choose knowledge bases; the LLM chooses categories. */
export function KnowledgeBasePicker({ open, onOpenChange, value, onChange, bases }: {
  open: boolean; onOpenChange: (open: boolean) => void; value: SearchScope;
  onChange: (scope: SearchScope) => void; bases: KnowledgeBase[];
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  useEffect(() => { if (open) { setIds(value.knowledgeBaseIds.filter(id => bases.some(base => base.id === id))); setQuery(""); } }, [open]);
  const visible = bases.filter(base => base.name.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim()));
  return <Dialog open={open} onOpenChange={onOpenChange} title={uiCopy("选择知识库")}
    description={uiCopy("检索所选知识库中的相关资料。")}
    footer={<><span className="footer-summary">{uiCopy("已选")} {ids.length} {uiCopy("个知识库")}</span><Button variant="secondary" onClick={() => onOpenChange(false)}>{uiCopy("取消")}</Button>
      <Button disabled={!ids.length} onClick={() => { onChange({ knowledgeBaseIds: ids }); onOpenChange(false); }}>{uiCopy("应用选择")}</Button></>}>
    <div className="knowledge-picker-content">
      <SearchInput value={query} onChange={setQuery} placeholder={uiCopy("搜索知识库名称")} />
      <div className="knowledge-picker-list">
        {visible.map(base => <label className={`knowledge-picker-option ${ids.includes(base.id) ? "active" : ""}`} key={base.id}>
          <input type="checkbox" checked={ids.includes(base.id)} onChange={() => setIds(current => current.includes(base.id) ? current.filter(id => id !== base.id) : [...current, base.id])} />
          <KnowledgeAvatar src={base.avatarUrl} size={32} /><span className="knowledge-picker-text"><strong data-tooltip={base.name} data-tooltip-when="overflow">{base.name}</strong><small>{base.documentCount} {uiCopy("份文件")}</small></span>
        </label>)}
        {!visible.length && <p className="scope-note">{uiCopy("没有找到知识库。")}</p>}
      </div>
    </div>
  </Dialog>;
}
