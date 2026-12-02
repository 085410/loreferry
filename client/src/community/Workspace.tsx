import { useEffect, useState } from 'react';
import {
  LibraryBig,
  LayoutDashboard,
  Search,
  SlidersHorizontal,
  Cable,
  Moon,
  Sun,
  LogOut,
  Files,
  CheckCheck,
  ArrowUpRight,
  ArrowRight,
  FolderOpen,
  Plus,
  Upload,
  BookOpen,
  PanelLeftClose,
} from 'lucide-react';
import type {
  KnowledgeBase,
  Settings,
  User,
  AccessToken,
} from '../../../src/shared/types';
import type { SystemInfo } from '../Access';
import { api, post } from '../api';
import { Dialog } from '../ui';
import { useLanguage, LanguageButton, formatError } from './locale';
import { Documents, Retrieval } from './Library';
import { Models, Connections } from './Connections';

type Props = {
  user: User;
  bases: KnowledgeBase[];
  settings: Settings;
  setSettings: (s: Settings) => void;
  system: SystemInfo | null;
  refresh: () => Promise<void>;
  logout: () => void;
  toggleTheme: () => void;
  dark: boolean;
  appError: string;
};
const navigation = [
  ['home', 'Overview', '工作台', LayoutDashboard],
  ['library', 'Knowledge bases', '知识库', LibraryBig],
  ['search', 'Search & evidence', '检索与证据', Search],
  ['models', 'Model connections', '模型连接', SlidersHorizontal],
  ['mcp', 'MCP access', 'MCP 接入', Cable],
] as const;
type Page = (typeof navigation)[number][0];
function route(): [Page, string] {
  const [key, id] = location.hash.replace(/^#\/?/, '').split('/');
  return [navigation.find((item) => item[0] === key)?.[0] || 'home', id || ''];
}
export default function Workspace({
  user,
  bases,
  settings,
  setSettings,
  system,
  refresh,
  logout,
  toggleTheme,
  dark,
  appError,
}: Props) {
  const t = useLanguage();
  const [[page, id], setRoute] = useState(route);
  const [menu, setMenu] = useState(false),
    [creating, setCreating] = useState(false),
    [filter, setFilter] = useState('');
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [tokens, setTokens] = useState<AccessToken[]>([]);
  const [recent, setRecent] = useState<string[]>(() => {
    try {
      return JSON.parse(
        localStorage.getItem('loreferry.recent.' + user.id) || '[]',
      );
    } catch {
      return [];
    }
  });
  const base = bases.find((b) => b.id === id);
  const go = (next: Page, kb = '') => {
    location.hash = '/' + next + (kb ? '/' + kb : '');
    setMenu(false);
  };
  useEffect(() => {
    const listener = () => {
      setRoute(route());
      setMenu(false);
      setError('');
    };
    addEventListener('hashchange', listener);
    return () => removeEventListener('hashchange', listener);
  }, []);
  useEffect(() => {
    if (page === 'library' && base)
      setRecent((old) => {
        const next = [base.id, ...old.filter((i) => i !== base.id)].slice(0, 8);
        localStorage.setItem(
          'loreferry.recent.' + user.id,
          JSON.stringify(next),
        );
        return next;
      });
  }, [page, base?.id, user.id]);
  useEffect(() => {
    let active = true;
    api<AccessToken[]>('/tokens')
      .then((v) => {
        if (active) setTokens(v);
      })
      .catch((e) => {
        if (active) setError(formatError(e, t));
      });
    return () => {
      active = false;
    };
  }, [user.id]);
  const item = navigation.find((n) => n[0] === page)!;
  useEffect(() => {
    document.title = 'LoreFerry · ' + t(item[1], item[2]);
  }, [t, item]);
  const createBase = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const values = new FormData(e.currentTarget);
    try {
      const b = await post<KnowledgeBase>(
        '/knowledge-bases',
        Object.fromEntries(values),
      );
      await refresh();
      setCreating(false);
      go('library', b.id);
    } catch (e) {
      setError(formatError(e, t));
    } finally {
      setBusy(false);
    }
  };
  const startCreate = () => (settings.ready ? setCreating(true) : go('models'));
  const recentBases = recent.flatMap((id) => bases.filter((b) => b.id === id));
  function baseRows(items: KnowledgeBase[]) {
    return items.length ? (
      items.map((b) => (
        <button
          className="lf-base-row"
          key={b.id}
          onClick={() => go('library', b.id)}
        >
          <span className="lf-file-icon">
            <BookOpen size={21} />
          </span>
          <span>
            <strong>{b.name}</strong>
            <small>{b.description || t('Knowledge base', '知识库')}</small>
          </span>
          <span className="lf-count">
            {b.documentCount} {t('files', '份文件')}
          </span>
          <ArrowRight size={16} />
        </button>
      ))
    ) : (
      <p className="lf-empty">
        {t('No knowledge bases here yet.', '这里暂时没有知识库。')}
      </p>
    );
  }
  return (
    <div className="lf-shell">
      <aside className={'lf-sidebar ' + (menu ? 'shown' : '')}>
        <a className="lf-brand" href="#/home">
          <img src="/brand/mark.svg" alt="" />
          LoreFerry
        </a>
        <small className="lf-edition">
          Community Edition
          {system?.demo && (
            <span className="lf-demo">{t('Demo workspace', '演示工作台')}</span>
          )}
        </small>
        <nav aria-label={t('Workspace navigation', '工作台导航')}>
          {navigation.map(([key, en, zh, Icon]) => (
            <button
              key={key}
              aria-current={page === key ? 'page' : undefined}
              onClick={() => go(key)}
            >
              <Icon size={18} />
              {t(en, zh)}
            </button>
          ))}
        </nav>
        <a className="lf-extended-link" href="/advanced#/knowledge">
          <SlidersHorizontal size={16} /> {t('Advanced workspace', '扩展工作台')}
        </a>
        <div className="lf-account">
          <span className="lf-avatar">
            {user.name.slice(0, 1).toUpperCase()}
          </span>
          <span>
            {user.name}
            <small>{t('Personal workspace', '个人工作空间')}</small>
          </span>
          <button aria-label={t('Sign out', '退出登录')} onClick={logout}>
            <LogOut size={16} />
          </button>
        </div>
      </aside>
      <div className="lf-body">
        <header className="lf-bar">
          <button
            className="lf-mobile"
            aria-label={t('Navigation', '导航')}
            onClick={() => setMenu(!menu)}
          >
            <PanelLeftClose size={18} />
          </button>
          <span>
            {t('Workspace', '工作空间')} <i>/</i> <b>{t(item[1], item[2])}</b>
          </span>
          <div />
          <LanguageButton />
          <button
            className="lf-quiet"
            aria-label={t('Change theme', '切换主题')}
            onClick={toggleTheme}
          >
            {dark ? <Sun size={17} /> : <Moon size={17} />}
          </button>
        </header>
        <main className="lf-main">
          {(error || appError) && (
            <p role="alert" className="lf-alert">
              {error || t('Workspace refresh failed. Try again.', appError)}
            </p>
          )}
          {page === 'home' && (
            <>
              <section className="lf-hero">
                <div>
                  <small>{t('PERSONAL WORKSPACE', '个人知识空间')}</small>
                  <h1>{t('Knowledge overview', '知识工作台')}</h1>
                  <p>
                    {t(
                      'Find the source behind your next answer.',
                      '为下一个问题，找到可靠的原文。',
                    )}
                  </p>
                  <button
                    className="lf-primary"
                    onClick={() => go(settings.ready ? 'search' : 'models')}
                  >
                    {settings.ready
                      ? t('Search knowledge', '检索知识')
                      : t('Connect your models', '配置模型')}
                    <ArrowRight size={16} />
                  </button>
                </div>
                <div className="lf-hero-art" aria-hidden="true">
                  <img src="/brand/mark.svg" alt="" />
                </div>
              </section>
              <div className="lf-stats">
                {[
                  [LibraryBig, bases.length, t('Knowledge bases', '知识库')],
                  [
                    Files,
                    bases.reduce((s, b) => s + b.documentCount, 0),
                    t('Documents', '文档'),
                  ],
                  [
                    CheckCheck,
                    bases.reduce((s, b) => s + b.readyDocumentCount, 0),
                    t('Indexed documents', '已索引文档'),
                  ],
                  [
                    Cable,
                    tokens.length,
                    t('MCP access tokens', 'MCP 访问令牌'),
                  ],
                ].map(([Icon, count, label]: any) => (
                  <div key={label}>
                    <Icon size={19} />
                    <strong>{count}</strong>
                    <span>{label}</span>
                  </div>
                ))}
              </div>
              <section className="lf-section">
                <div className="lf-section-heading">
                  <h2>
                    {recentBases.length
                      ? t('Recently opened', '最近打开')
                      : t('Your knowledge bases', '我的知识库')}
                  </h2>
                  <button onClick={() => go('library')}>
                    {t('View all', '查看全部')}
                    <ArrowUpRight size={15} />
                  </button>
                </div>
                {baseRows(
                  (recentBases.length ? recentBases : bases).slice(0, 4),
                )}
              </section>
              <div className="lf-actions">
                <button onClick={startCreate}>
                  <Plus />
                  {t('Create a knowledge base', '创建知识库')}
                  <ArrowRight size={16} />
                </button>
                <button
                  onClick={() =>
                    bases.length
                      ? go('library', (recentBases[0] || bases[0]).id)
                      : startCreate()
                  }
                >
                  <Upload />
                  {t('Upload documents', '上传文档')}
                  <ArrowRight size={16} />
                </button>
                <button onClick={() => go('mcp')}>
                  <Cable />
                  {t('Connect an agent', '接入 Agent')}
                  <ArrowRight size={16} />
                </button>
              </div>
            </>
          )}
          {page === 'library' && !base && (
            <>
              <div className="lf-title">
                <div>
                  <h1>{t('Knowledge bases', '知识库')}</h1>
                  <p>
                    {t(
                      'Organize source material by project or subject.',
                      '按项目或主题整理你的原始资料。',
                    )}
                  </p>
                </div>
                <button className="lf-primary" onClick={startCreate}>
                  <Plus size={16} />
                  {t('Create knowledge base', '创建知识库')}
                </button>
              </div>
              <label className="lf-searchbox">
                <Search size={17} />
                <input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={t('Find a knowledge base…', '搜索知识库…')}
                />
              </label>
              <section className="lf-section">
                {baseRows(
                  bases.filter((b) =>
                    (b.name + ' ' + b.description)
                      .toLowerCase()
                      .includes(filter.toLowerCase()),
                  ),
                )}
              </section>
            </>
          )}
          {page === 'library' && base && (
            <Documents
              key={base.id}
              base={base}
              back={() => go('library')}
              refresh={refresh}
            />
          )}
          {page === 'search' && <Retrieval bases={bases} />}
          {page === 'models' && (
            <Models settings={settings} onSettings={setSettings} />
          )}
          {page === 'mcp' && (
            <Connections
              bases={bases}
              tokens={tokens}
              setTokens={setTokens}
              system={system}
            />
          )}
        </main>
      </div>
      <Dialog
        open={creating}
        onOpenChange={setCreating}
        title={t('Create knowledge base', '创建知识库')}
      >
        <form className="lf-form" onSubmit={createBase}>
          <label>
            {t('Name', '名称')}
            <input name="name" required maxLength={120} autoFocus />
          </label>
          <label>
            {t('Description (optional)', '描述（可选）')}
            <textarea name="description" maxLength={1000} />
          </label>
          {error && <p role="alert">{error}</p>}
          <button className="lf-primary" disabled={busy}>
            {t('Create knowledge base', '创建知识库')}
          </button>
        </form>
      </Dialog>
    </div>
  );
}
