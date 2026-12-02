import { uiCopy } from "./community/advanced-copy.ts";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Cable,
  ChevronRight,
  Cpu,
  LoaderCircle,
  MessageSquare,
  Moon,
  Settings2,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import type { AppearancePreferences, KnowledgeBase, Settings, User } from "../../src/shared/types";
import { api, messageOf, post, put, RequestError } from "./api";
import Workspace from "./community/Workspace";
import { useLanguage, LanguageButton } from "./community/locale";
import Auth from "./Auth";
import TooltipLayer from "./TooltipLayer";
import UserAvatar from "./UserAvatar";
import { applyAppearance, localAppearance } from "./appearance";
import type { SystemInfo } from "./Access";
import { Alert, Button, IconButton, Logo, Spinner } from "./ui";
import {
  advanceAuthEpoch, getAuthEpoch, isAuthEpoch, readSessionNotice,
  renewAuthEpoch, resolveUnauthorized, saveSessionNotice,
  type SessionEndNotice, type UnauthorizedDetail, type VerifiedSessionDetail,
} from "./session";
const Chat = lazy(() => import("./Chat"));
const Knowledge = lazy(() => import("./Knowledge"));
const Providers = lazy(() => import("./Providers"));
const Access = lazy(() => import("./Access"));
const AccountSettings = lazy(() => import("./AccountSettings"));

type Page = "chat" | "knowledge" | "providers" | "access" | "settings";
const navigation: {
  id: Page;
  name: string;
  english: string;
  icon: typeof MessageSquare;
}[] = [
  { id: "chat", get name() { return uiCopy("知识对话"); }, english: "Chat", icon: MessageSquare },
  { id: "knowledge", get name() { return uiCopy("知识库"); }, english: "Knowledge", icon: BookOpen },
  { id: "providers", get name() { return uiCopy("模型服务"); }, english: "Models", icon: Cpu },
  { id: "access", get name() { return uiCopy("开放接入"); }, english: "Connect", icon: Cable },
];
const routePage = (): Page => {
  const value = window.location.hash.replace(/^#\/?/, "");
  return value === "settings" || navigation.some((item) => item.id === value)
    ? (value as Page)
    : "chat";
};

export default function App() {
  const t = useLanguage();
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Settings>({
    chatModel: null,
    embeddingModel: null,
    ready: false,
  });
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionChecking, setSessionChecking] = useState(false);
  const [bootError, setBootError] = useState("");
  const [appError, setAppError] = useState("");
  const [sessionNotice, setSessionNotice] = useState<SessionEndNotice | null>(readSessionNotice);
  const [authEpoch, setAuthEpoch] = useState(getAuthEpoch);
  const [workspaceVersion, setWorkspaceVersion] = useState(getAuthEpoch);
  const [page, setPage] = useState<Page>(routePage);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [themeBusy, setThemeBusy] = useState(false);
  const [appearance, setAppearance] = useState(localAppearance);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  const dark = appearance.mode === "dark" || (appearance.mode === "system" && systemDark);
  const settingsReturn = useRef<Page>("chat");
  const pageRef = useRef(page);
  const ownerRef = useRef<string | null>(null);
  ownerRef.current = user?.id ?? null;
  const basesRequest = useRef(0);
  const bootstrapRequest = useRef(0);
  const noticeRef = useRef(sessionNotice);
  noticeRef.current = sessionNotice;
  // Navigation protects only files still uploading in this browser; saved documents never block leaving.
  const knowledgeGuard = useRef<(() => Promise<boolean>) | null>(null);
  const navigating = useRef(false);
  const registerKnowledgeGuard = useCallback((guard: (() => Promise<boolean>) | null) => { knowledgeGuard.current = guard; }, []);
  const navigate = useCallback(async (next: Page, fromHistory = false) => {
    if (navigating.current) return;
    const epoch = getAuthEpoch();
    navigating.current = true;
    try {
      if (pageRef.current === "knowledge" && knowledgeGuard.current && !await knowledgeGuard.current()) {
        if (!isAuthEpoch(epoch)) return;
        window.history.replaceState(null, "", "#/knowledge");
        return;
      }
      if (!isAuthEpoch(epoch)) return;
      if (pageRef.current === next && next === "knowledge") window.dispatchEvent(new Event("loreferry:knowledge-home"));
      pageRef.current = next;
      if (!fromHistory) window.history.pushState(null, "", `#/${next}`);
      setPage(next);
    } finally { navigating.current = false; }
  }, []);
  const refreshBases = useCallback(async (quiet = false) => {
    const epoch = getAuthEpoch();
    const ownerId = ownerRef.current;
    if (!ownerId) return;
    const request = ++basesRequest.current;
    try {
      const data = await api<KnowledgeBase[]>("/knowledge-bases");
      if (isAuthEpoch(epoch) && ownerRef.current === ownerId && request === basesRequest.current) setBases(data);
    } catch (error) {
      if (isAuthEpoch(epoch) && !quiet && ownerRef.current === ownerId && request === basesRequest.current) setAppError(messageOf(error));
    }
  }, []);
  const openSettings = () => { if (pageRef.current !== "settings") settingsReturn.current = pageRef.current; void navigate("settings"); };
  const toggleTheme = async () => {
    if (themeBusy) return;
    const ownerId = user?.id;
    const epoch = getAuthEpoch();
    const next: AppearancePreferences = { ...appearance, mode: dark ? "light" : "dark" };
    setAppearance(next); setThemeBusy(true);
    try {
      const saved = await put<User>("/auth/appearance", next);
      if (isAuthEpoch(epoch)) setUser(current => current && current.id === ownerId ? { ...current, appearance: saved.appearance } : current);
    } catch (error) { if (isAuthEpoch(epoch) && ownerRef.current === ownerId) setAppError(messageOf(error)); }
    finally { if (isAuthEpoch(epoch)) setThemeBusy(false); }
  };
  const clearWorkspace = useCallback(() => {
    ownerRef.current = null;
    basesRequest.current += 1;
    bootstrapRequest.current += 1;
    knowledgeGuard.current = null;
    navigating.current = false;
    settingsReturn.current = "chat";
    setUser(null);
    setSettings({ chatModel: null, embeddingModel: null, ready: false });
    setBases([]);
    setAppError("");
    setBootError("");
    setLoading(false);
    setSessionChecking(false);
    setLogoutBusy(false);
    setThemeBusy(false);
    setWorkspaceVersion(getAuthEpoch());
    setAuthEpoch(getAuthEpoch());
  }, []);
  const logout = async () => {
    const epoch = getAuthEpoch();
    setLogoutBusy(true);
    try {
      if (pageRef.current === "knowledge" && knowledgeGuard.current && !await knowledgeGuard.current()) return;
      if (!isAuthEpoch(epoch)) return;
      await post("/auth/logout");
      if (!isAuthEpoch(epoch)) return;
      advanceAuthEpoch();
      saveSessionNotice(null); setSessionNotice(null);
      clearWorkspace();
    } catch (error) { if (isAuthEpoch(epoch)) setAppError(messageOf(error)); }
    finally { if (isAuthEpoch(epoch)) setLogoutBusy(false); }
  };
  const bootstrap = async () => {
    const epoch = getAuthEpoch();
    const request = ++bootstrapRequest.current;
    setLoading(true);
    setBootError("");
    try {
      const result = await api<{ user: User; settings: Settings }>("/auth/me");
      if (!isAuthEpoch(epoch) || request !== bootstrapRequest.current) return;
      setUser(result.user);
      setSettings(result.settings);
      setAuthEpoch(epoch);
      saveSessionNotice(null); setSessionNotice(null);
    } catch (error) {
      if (!isAuthEpoch(epoch) || request !== bootstrapRequest.current) return;
      if (error instanceof RequestError && error.status === 401) setUser(null);
      else setBootError(messageOf(error));
    } finally {
      if (isAuthEpoch(epoch) && request === bootstrapRequest.current) setLoading(false);
    }
  };
  useEffect(() => {
    const route = () => { void navigate(routePage(), true); };
    const unauthorized = (event: Event) => {
      const detail = (event as CustomEvent<UnauthorizedDetail>).detail;
      if (!detail || !isAuthEpoch(detail.epoch)) return;
      // A displaced-device explanation survives refresh and generic expired-cookie responses.
      const notice = detail.code === "SESSION_REPLACED" ? detail : noticeRef.current?.code === "SESSION_REPLACED"
        ? noticeRef.current : ownerRef.current ? detail : null;
      saveSessionNotice(notice); noticeRef.current = notice; setSessionNotice(notice);
      clearWorkspace();
    };
    const verified = (event: Event) => {
      const detail = (event as CustomEvent<VerifiedSessionDetail>).detail;
      if (!detail || !isAuthEpoch(detail.epoch)) return;
      setAuthEpoch(detail.epoch);
      setSessionChecking(false);
      setThemeBusy(false); setLogoutBusy(false);
      navigating.current = false;
      if (detail.user && detail.settings) {
        if (ownerRef.current && ownerRef.current !== detail.user.id) {
          clearWorkspace();
          setWorkspaceVersion(detail.epoch);
        }
        // A valid sibling-tab login uses its current cookie, without calling logout.
        ownerRef.current = detail.user.id;
        setUser(detail.user); setSettings(detail.settings);
        setBootError(""); setLoading(false);
        saveSessionNotice(null); setSessionNotice(null);
      }
    };
    const checking = (event: Event) => {
      if (isAuthEpoch((event as CustomEvent<{ epoch: number }>).detail?.epoch)) setSessionChecking(true);
    };
    window.addEventListener("hashchange", route);
    window.addEventListener("loreferry:unauthorized", unauthorized);
    window.addEventListener("loreferry:session-verified", verified);
    window.addEventListener("loreferry:session-checking", checking);
    void bootstrap();
    return () => {
      window.removeEventListener("hashchange", route);
      window.removeEventListener("loreferry:unauthorized", unauthorized);
      window.removeEventListener("loreferry:session-verified", verified);
      window.removeEventListener("loreferry:session-checking", checking);
    };
  }, []);
  useEffect(() => {
    const epoch = getAuthEpoch();
    api<SystemInfo>("/system")
      .then(data => { if (isAuthEpoch(epoch)) setSystem(data); })
      .catch(() => {});
  }, [authEpoch]);
  useEffect(() => {
    if (!user) return;
    const epoch = getAuthEpoch();
    const ownerId = user.id;
    let active = true;
    let checking = false;
    let lastCheck = 0;
    const check = async (immediate = false) => {
      if (!active || !isAuthEpoch(epoch) || checking || (!immediate && Date.now() - lastCheck < 5000)) return;
      checking = true; lastCheck = Date.now();
      try {
        const result = await api<{ user: User; settings: Settings }>("/auth/me");
        if (active && isAuthEpoch(epoch) && result.user.id !== ownerId) renewAuthEpoch(result);
      } catch { /* API 401 handling ends the session; connection failures keep it intact. */ }
      finally { checking = false; }
    };
    const source = new EventSource("/api/auth/events");
    source.addEventListener("session-ended", event => {
      if (!active || !isAuthEpoch(epoch)) return;
      try {
        const data = JSON.parse((event as MessageEvent).data);
        if (data.code !== "SESSION_REPLACED" && data.code !== "AUTH_REQUIRED") return;
        source.close();
        void resolveUnauthorized(data.code, data.message, epoch, true);
      } catch { /* Ignore malformed events; the authenticated fallback remains active. */ }
    });
    source.onerror = () => { void check(); };
    const visible = () => { if (document.visibilityState === "visible") void check(true); };
    const resumed = () => { void check(true); };
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void check(); }, 30000);
    window.addEventListener("focus", resumed);
    window.addEventListener("online", resumed);
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false; source.close(); window.clearInterval(timer);
      window.removeEventListener("focus", resumed);
      window.removeEventListener("online", resumed);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [user?.id, authEpoch]);
  useEffect(() => { applyAppearance(appearance, dark); }, [appearance, dark]);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    media.addEventListener("change", update); return () => media.removeEventListener("change", update);
  }, []);
  useEffect(() => { if (user?.appearance) setAppearance(user.appearance); }, [user?.id]);
  useEffect(() => {
    if (user) {
      void refreshBases();
    } else setBases([]);
  }, [user?.id, refreshBases]);
  const processingCount = bases.reduce((sum, base) => sum + (base.processingDocumentCount ?? 0), 0);
  useEffect(() => {
    if (!user) return;
    const refresh = () => { if (document.visibilityState === "visible") void refreshBases(true); };
    const timer = window.setInterval(refresh, processingCount > 0 ? 3000 : 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [user?.id, processingCount > 0, refreshBases]);
  useEffect(() => {
    if(window.location.pathname !== "/advanced") { if (!user) document.title = "LoreFerry · Community Edition"; return; }
    document.title = `LoreFerry · ${user ? page === "settings" ? uiCopy("设置") : navigation.find((item) => item.id === page)?.name : uiCopy("让知识成为答案")}`;
  }, [user, page, t]);
  if (loading || sessionChecking)
    return (
      <div className="boot-screen">
        <Logo />
        <Spinner label={sessionChecking ? t("Checking session","正在核验登录状态") : t("Opening workspace","连接你的知识空间")} />
      </div>
    );
  if (bootError)
    return (
      <div className="boot-screen">
        <Logo />
        <div className="boot-error">
          <Alert>{bootError}</Alert>
          <Button variant="secondary" onClick={bootstrap}>
            {t("Reconnect","重新连接")}
          </Button>
        </div>
      </div>
    );
  if (!user)
    return (
      <>
        <TooltipLayer />
        <Auth
          key={workspaceVersion}
          notice={sessionNotice?.message}
          onAuthenticating={() => { setSessionNotice(null); setAuthEpoch(getAuthEpoch()); }}
          registrationEnabled={system?.registrationEnabled !== false}
          onAuthenticated={(user, settings, epoch) => {
            if (!isAuthEpoch(epoch)) return;
            ownerRef.current = user.id;
            setAuthEpoch(epoch); setWorkspaceVersion(epoch);
            setUser(user);
            setSettings(settings);
            setAppError("");
            setBootError(""); saveSessionNotice(null); setSessionNotice(null);
          }}
        />
      </>
    );
  if (window.location.pathname !== "/advanced") return <Workspace key={user.id+workspaceVersion} user={user} bases={bases} settings={settings} setSettings={setSettings} system={system} refresh={refreshBases} logout={logout} toggleTheme={toggleTheme} dark={dark} appError={appError}/>;
  return (
    <div className="app-shell" key={workspaceVersion}>
      <TooltipLayer />
      <aside className="app-sidebar">
        <div className="sidebar-brand">
          <Logo />
          <span className="product-tag">{uiCopy("知识引擎")}</span>
        </div>
        <div className="workspace-label">
          {uiCopy("个人工作空间")} <span>{uiCopy("个人")}</span>
        </div>
        <nav className="main-navigation" aria-label={uiCopy("主导航")}>
          {navigation.map((item) => (
            <button
              key={item.id}
              className={`navigation-item ${page === item.id ? "active" : ""}`}
              onClick={() => navigate(item.id)}
              data-tooltip={item.name}
              data-tooltip-when="hidden-label"
              aria-label={item.name}
              aria-describedby={item.id === "knowledge" && processingCount > 0 ? "knowledge-nav-processing" : undefined}
              data-testid={`nav-${item.id}`}
            >
              <item.icon size={19} />
              <span>{item.name}</span>
              {item.id === "knowledge" && processingCount > 0 && <>
                <LoaderCircle className="nav-processing spin" size={14} aria-hidden="true" />
                <span className="sr-only" id="knowledge-nav-processing">{uiCopy("知识库正在处理")} {processingCount} {uiCopy("份文件")}</span>
              </>}
              {item.id === "providers" && !settings.ready ? (
                <span className="nav-setup-dot" data-tooltip={uiCopy("请完成模型配置")} />
              ) : (
                page === item.id && <ChevronRight size={14} />
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-spacer" />
        <div className="extended-links"><a href="/">{t("Workspace", "业务工作台")}</a><LanguageButton /></div>
        <div className="sidebar-motto">
          <div>
            <Sparkles size={17} />
            <span>{uiCopy("有据可查，可信可用")}</span>
          </div>
          <p>
            {uiCopy("让每一份文档")}
            <br />
            {uiCopy("连接更大的知识世界。")}
          </p>
        </div>
        <div className="sidebar-account">
          <button
            className={`account-button ${page === "settings" ? "active" : ""}`}
            onClick={openSettings}
            aria-label={uiCopy("账户信息")}
            data-tooltip={uiCopy("账户设置")}
          >
            <UserAvatar user={user} />
            <span>
              <strong>{user.name}</strong>
              <small>{uiCopy("账户设置")}</small>
            </span>
            <Settings2 size={16} />
          </button>
          <IconButton
            label={dark ? uiCopy("切换浅色主题") : uiCopy("切换深色主题")}
            disabled={themeBusy}
            onClick={() => { void toggleTheme(); }}
          >
            {dark ? <Sun size={17} /> : <Moon size={17} />}
          </IconButton>
        </div>
      </aside>
      <div className="mobile-app-bar">
        <a href="/" aria-label={t("Workspace", "业务工作台")}><Logo /></a>
        <LanguageButton />
        <div>
          <IconButton
            label={uiCopy("切换主题")}
            disabled={themeBusy}
            onClick={() => { void toggleTheme(); }}
          >
            {dark ? <Sun size={18} /> : <Moon size={18} />}
          </IconButton>
          <button
            className="mobile-account-button"
            onClick={openSettings}
            aria-label={uiCopy("账户信息")}
            data-tooltip={uiCopy("账户设置")}
          >
            <UserAvatar user={user} />
          </button>
        </div>
      </div>
      <main className="app-main">
        {appError && (
          <div className="app-error">
            <Alert>{appError}</Alert>
            <IconButton label={uiCopy("关闭提示")} onClick={() => setAppError("")}>
              <X size={15} />
            </IconButton>
          </div>
        )}
        <Suspense fallback={<Spinner />}>
          {page === "chat" ? (
            <Chat
              key={user.id}
              user={user}
              bases={bases}
              settings={settings}
              onSetup={() => navigate("providers")}
              onKnowledge={() => navigate("knowledge")}
            />
          ) : page === "knowledge" ? (
            <Knowledge
              registerGuard={registerKnowledgeGuard}
              bases={bases}
              settings={settings}
              refreshBases={refreshBases}
              onSetup={() => navigate("providers")}
            />
          ) : page === "providers" ? (
            <Providers settings={settings} onSettings={setSettings} />
          ) : page === "settings" ? (
            <AccountSettings key={user.id} user={user} onUserChange={saved => setUser(current => current?.id === saved.id ? saved : current)}
              appearance={appearance} onAppearanceChange={setAppearance} onBack={() => { void navigate(settingsReturn.current); }} onLogout={logout} logoutBusy={logoutBusy} />
          ) : (
            <Access bases={bases} system={system} />
          )}
        </Suspense>
      </main>
      <nav className="mobile-navigation" aria-label={uiCopy("移动端主导航")}>
        {navigation.map((item) => (
          <button
            key={item.id}
            className={page === item.id ? "active" : ""}
            onClick={() => navigate(item.id)}
            aria-describedby={item.id === "knowledge" && processingCount > 0 ? "knowledge-mobile-processing" : undefined}
          >
            <item.icon size={19} />
            <span>{item.name}</span>
            {item.id === "knowledge" && processingCount > 0 && <>
              <LoaderCircle className="mobile-nav-processing spin" size={12} aria-hidden="true" />
              <span className="sr-only" id="knowledge-mobile-processing">{uiCopy("知识库正在处理")} {processingCount} {uiCopy("份文件")}</span>
            </>}
          </button>
        ))}
      </nav>
    </div>
  );
}
