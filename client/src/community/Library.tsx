import { serviceMessage } from './server-messages';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  FileText,
  FolderPlus,
  Search,
  Upload,
  ExternalLink,
  Trash2,
  BookOpen,
  Clock,
  ChevronRight,
  Layers,
} from 'lucide-react';
import type {
  Category,
  Evidence,
  KnowledgeBase,
  KnowledgeDocument,
  SearchResponse,
} from '../../../src/shared/types';
import type {
  EvidencePdfPreview,
  EvidencePreview,
} from '../../../src/shared/preview';
import { api, post, remove } from '../api';
import { Dialog, Select } from '../ui';
import { createClientId } from '../clientId';
import { fileUploadError, uploadDocument } from '../documentUpload';
import { formatError, useLanguage } from './locale';
type Parsed = {
  filename: string;
  parser: string;
  ocrUsed?: boolean;
  pages?: number;
  text: string;
  truncated: boolean;
};
const stages = {
  pending: ['Queued', '排队中'],
  parsing: ['Parsing', '正在解析'],
  embedding: ['Embedding', '生成向量'],
  indexing: ['Indexing', '正在索引'],
  ready: ['Indexed', '已索引'],
  error: ['Failed', '处理失败'],
  deleting: ['Deleting', '正在删除'],
} as const;
export function Documents({
  base,
  back,
  refresh,
}: {
  base: KnowledgeBase;
  back: () => void;
  refresh: () => Promise<void>;
}) {
  const t = useLanguage(),
    prefix = '/knowledge-bases/' + base.id;
  const [docs, setDocs] = useState<KnowledgeDocument[]>([]),
    [categories, setCategories] = useState<Category[]>([]);
  const [category, setCategory] = useState('all'),
    [editing, setEditing] = useState(false),
    [error, setError] = useState(''),
    [upload, setUpload] = useState(''),
    [parsed, setParsed] = useState<Parsed | null>(null),
    [deleting, setDeleting] = useState<KnowledgeDocument | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const reload = () =>
    api<KnowledgeDocument[]>(prefix + '/documents').then(setDocs);
  useEffect(() => {
    let active = true;
    const load = () =>
      api<KnowledgeDocument[]>(prefix + '/documents')
        .then((v) => {
          if (active) setDocs(v);
        })
        .catch((e) => {
          if (active) setError(formatError(e, t));
        });
    void load();
    api<Category[]>(prefix + '/categories')
      .then((v) => {
        if (active) setCategories(v);
      })
      .catch((e) => {
        if (active) setError(formatError(e, t));
      });
    const id = setInterval(load, 1600);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [prefix]);
  async function send(files: File[]) {
    if (!files.length || upload) return;
    setError('');
    try {
      for (const file of files) {
        if (fileUploadError(file)) {
          setError(
            t(
              'Choose a non-empty PDF, DOCX, Markdown or TXT of up to 15 MiB.',
              fileUploadError(file)!,
            ),
          );
          break;
        }
        setUpload(file.name + ' · 0%');
        await uploadDocument(
          base.id,
          category === 'all' ? null : category,
          { id: createClientId(), file, status: 'waiting', progress: 0 },
          (p) => setUpload(file.name + ' · ' + p + '%'),
        );
        await reload();
      }
      await refresh();
    } catch (e) {
      setError(formatError(e, t));
    } finally {
      setUpload('');
      if (input.current) input.current.value = '';
    }
  }
  async function addCategory(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    try {
      const c = await post<Category>(prefix + '/categories', {
        name: form.get('name'),
        routingTags: {
          useCase: form.get('useCase'),
          exampleQuestions: String(form.get('questions'))
            .split('\n')
            .map((q) => q.trim())
            .filter(Boolean),
        },
      });
      setCategories([...categories, c]);
      setEditing(false);
      setCategory(c.id);
      setError('');
    } catch (e) {
      setError(formatError(e, t));
    }
  }
  return (
    <>
      <button className="lf-back" onClick={back}>
        <ArrowLeft size={15} />
        {t('Knowledge bases', '知识库')}
      </button>
      <div className="lf-title">
        <div>
          <h1>{base.name}</h1>
          <p>{base.description}</p>
        </div>
        <button
          className="lf-primary"
          disabled={!!upload}
          onClick={() => input.current?.click()}
        >
          <Upload size={16} />
          {t('Upload files', '上传文档')}
        </button>
      </div>
      <input
        hidden
        ref={input}
        multiple
        type="file"
        accept=".pdf,.docx,.md,.markdown,.txt"
        onChange={(e) => send(Array.from(e.target.files || []))}
      />
      <div
        className="lf-upload"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          void send(Array.from(e.dataTransfer.files));
        }}
      >
        <Upload size={22} />
        <strong>{upload || t('Drop documents here', '拖放文档到这里')}</strong>
        <small>PDF · DOCX · Markdown · TXT · 15 MiB</small>
      </div>
      <div className="lf-section-heading">
        <h2>{t('Documents', '文档')}</h2>
        <div className="lf-controls">
          <Select
            value={category}
            onChange={setCategory}
            label={t('Category', '分类')}
            options={[
              { value: 'all', label: t('All categories', '全部分类') },
              ...categories.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
          <button onClick={() => setEditing(true)}>
            <FolderPlus size={16} />
            {t('Add category', '添加分类')}
          </button>
        </div>
      </div>
      {error && (
        <p className="lf-alert" role="alert">
          {error}
        </p>
      )}
      <div className="lf-section">
        {docs
          .filter((d) => category === 'all' || d.categoryId === category)
          .map((d) => (
            <div key={d.id} className="lf-docrow">
              <span className="lf-file-icon">
                <FileText size={21} />
              </span>
              <button
                className="lf-docname"
                disabled={!d.revision}
                onClick={() =>
                  api<Parsed>('/documents/' + d.id + '/parsed')
                    .then(setParsed)
                    .catch((e) => setError(formatError(e, t)))
                }
              >
                <strong>{d.filename}</strong>
                <small>
                  {categories.find((c) => c.id === d.categoryId)?.name ||
                    t('Uncategorized', '未分类')}{' '}
                  · {Math.max(1, Math.round(d.bytes / 1024))} KB
                </small>
              </button>
              <span className={'lf-status ' + d.status}>
                {t(...(stages[d.status] as [string, string]))}
              </span>
              {d.error && (
                <small>
                  {serviceMessage(d.error, 'Processing failed. Check the parser and model connection.')}
                </small>
              )}
              <button
                className="lf-quiet"
                aria-label={t('Delete', '删除') + ' ' + d.filename}
                onClick={() => setDeleting(d)}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        {!docs.some((d) => category === 'all' || d.categoryId === category) && (
          <p className="lf-empty">
            {t(
              'Upload a document to begin indexing.',
              '上传文档即可开始索引。',
            )}
          </p>
        )}
      </div>
      <Dialog
        open={editing}
        onOpenChange={setEditing}
        title={t('New category', '新建分类')}
      >
        <form className="lf-form" onSubmit={addCategory}>
          <label>
            {t('Name', '名称')}
            <input name="name" required />
          </label>
          <label>
            {t(
              'When should this category be searched?',
              '什么情况下应检索这一分类？',
            )}
            <input name="useCase" required />
          </label>
          <label>
            {t(
              'Example questions (3–10, one per line)',
              '示例问题（3 至 10 个，每行一个）',
            )}
            <textarea required name="questions" rows={4} />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="lf-primary">
            {t('Save category', '保存分类')}
          </button>
        </form>
      </Dialog>
      <Dialog
        open={!!parsed}
        onOpenChange={(v) => {
          if (!v) setParsed(null);
        }}
        wide
        title={parsed?.filename || t('Parsed text', '解析文本')}
      >
        {parsed && (
          <div className="lf-preview">
            <div className="lf-tags">
              <span>{parsed.parser}</span>
              {parsed.pages && (
                <span>
                  {parsed.pages} {t('pages', '页')}
                </span>
              )}
              {parsed.ocrUsed && <span>OCR</span>}
            </div>
            <h3>{t('Extracted text', '识别文本')}</h3>
            <pre>{parsed.text}</pre>
            {parsed.truncated && (
              <small>
                {t(
                  'Showing the first 24,000 characters.',
                  '显示前 24,000 个字符。',
                )}
              </small>
            )}
          </div>
        )}
      </Dialog>
      <Dialog
        open={!!deleting}
        onOpenChange={(v) => {
          if (!v) setDeleting(null);
        }}
        title={t('Delete document?', '删除文档？')}
      >
        <p>{deleting?.filename}</p>
        <button
          className="lf-primary"
          onClick={async () => {
            if (!deleting) return;
            try {
              await remove('/documents/' + deleting.id);
              setDeleting(null);
              await reload();
              await refresh();
            } catch (e) {
              setError(formatError(e, t));
            }
          }}
        >
          {t('Delete document and index', '删除文档和索引')}
        </button>
      </Dialog>
    </>
  );
}
export function Retrieval({ bases }: { bases: KnowledgeBase[] }) {
  const t = useLanguage(),
    [base, setBase] = useState('all'),
    [query, setQuery] = useState(''),
    [result, setResult] = useState<SearchResponse | null>(null);
  const [active, setActive] = useState<Evidence | null>(null),
    [preview, setPreview] = useState<EvidencePreview | null>(null),
    [pdf, setPdf] = useState<EvidencePdfPreview | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setPdf(null);
    setPreview(null);
    if (active) {
      const path = '/evidence/' + encodeURIComponent(active.id) + '/preview';
      api<EvidencePreview>(path)
        .then(async (data) => {
          if (!live) return;
          setPreview(data);
          if (data.format === 'pdf' && data.pageStart) {
            const image = await api<EvidencePdfPreview>(
              path + '/pdf?page=' + data.pageStart + '&locate=false',
            );
            if (live) setPdf(image);
          }
        })
        .catch((e) => {
          if (live) setError(formatError(e, t));
        });
    }
    return () => {
      live = false;
    };
  }, [active]);
  async function search(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setResult(null);
    setActive(null);
    try {
      setResult(
        await post<SearchResponse>('/search', {
          query,
          knowledgeBaseIds: base === 'all' ? bases.map((b) => b.id) : [base],
        }),
      );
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
          <h1>{t('Search & evidence', '检索与证据')}</h1>
          <p>
            {t(
              'Search your documents and inspect the passages that match.',
              '检索文档，并核对命中片段的原始出处。',
            )}
          </p>
        </div>
      </div>
      <form className="lf-query" onSubmit={search}>
        <label className="lf-searchbox">
          <Search size={19} />
          <input
            required
            maxLength={4000}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('What do you want to find?', '你想查找什么？')}
          />
        </label>
        <Select
          label={t('Search scope', '检索范围')}
          value={base}
          onChange={setBase}
          options={[
            { value: 'all', label: t('All knowledge bases', '全部知识库') },
            ...bases.map((b) => ({ value: b.id, label: b.name })),
          ]}
        />
        <button disabled={busy || !bases.length} className="lf-primary">
          {busy ? t('Searching…', '正在检索…') : t('Search', '检索')}
        </button>
      </form>
      {error && (
        <p role="alert" className="lf-alert">
          {error}
        </p>
      )}
      {result ? (
        <>
          <div className="lf-section-heading">
            <h2>
              {result.results.length
                ? `${result.results.length} ${t('matching passages', '条相关证据')}`
                : result.evidenceStatus === 'unverified'
                  ? t('Could not verify evidence', '暂时无法核验相关证据')
                  : t('No sufficiently relevant evidence', '未找到足够相关的证据')}
            </h2>
            <span>
              <Clock size={14} /> {result.elapsedMs} ms
            </span>
          </div>
          {result.degraded && result.evidenceStatus !== 'unverified' && (
            <p className="lf-alert">
              {t(
                'Some retrieval channels were unavailable.',
                '部分检索渠道暂不可用。',
              )}
            </p>
          )}
          <div className={active ? 'lf-results split' : 'lf-results'}>
            <div>
              {result.results.map((e) => (
                <button
                  key={e.id}
                  className={
                    'lf-hit ' + (active?.id === e.id ? 'selected' : '')
                  }
                  onClick={() => setActive(e)}
                >
                  <small>
                    <FileText size={15} />
                    {e.filename}
                    {e.pageStart ? ' · ' + t('Page ', '第 ') + e.pageStart : ''}
                  </small>
                  <strong>
                    {e.tableCaption || e.sectionPath.at(-1) || e.filename}
                  </strong>
                  <p>{e.text.slice(0, 380)}</p>
                  <span>
                    {t('View source', '查看原文')}
                    <ChevronRight size={15} />
                  </span>
                </button>
              ))}
            </div>
            {active && (
              <article className="lf-source">
                <h2>
                  <BookOpen size={18} />
                  {t('Source evidence', '原文证据')}
                </h2>
                <strong>{active.filename}</strong>
                <div className="lf-tags">
                  <span>
                    {active.scoreType.toUpperCase()} {active.score.toFixed(4)}
                  </span>
                  {active.pageStart && (
                    <span>
                      {t('Page', '页')} {active.pageStart}
                    </span>
                  )}
                </div>
                {pdf && (
                  <div className="lf-pageframe">
                    <figure>
                      <img
                        alt={t('Original PDF page', 'PDF 原页')}
                        src={'data:image/png;base64,' + pdf.imageBase64}
                      />
                      {preview?.blocks
                        .filter((block) => block.highlight)
                        .flatMap((block) =>
                          (block.sourceLocations || [])
                            .filter((loc) => loc.page === pdf.page)
                            .map((loc, index) => (
                              <i
                                aria-hidden="true"
                                key={block.id + index}
                                style={{
                                  left: loc.box[0] * 100 + '%',
                                  top: loc.box[1] * 100 + '%',
                                  width: loc.box[2] * 100 + '%',
                                  height: loc.box[3] * 100 + '%',
                                }}
                              />
                            )),
                        )}
                    </figure>
                  </div>
                )}
                <pre>{preview?.sourceText || active.text}</pre>
                <a
                  href={'/api/documents/' + active.documentId + '/file'}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('Open original file', '打开原始文件')}
                  <ExternalLink size={14} />
                </a>
              </article>
            )}
          </div>
        </>
      ) : (
        <div className="lf-empty-panel">
          <Layers size={30} />
          <h2>{t('Search across your sources', '跨文档检索')}</h2>
          <p>
            {t(
              'Enter a question to see matching passages, filenames and available page references.',
              '输入问题即可查看匹配片段、文件名和可用页码。',
            )}
          </p>
        </div>
      )}
    </>
  );
}
