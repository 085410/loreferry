import { uiCopy } from "./community/advanced-copy.ts";
import { useRef, useState, type CSSProperties } from "react";
import { ArrowLeft, Camera, Check, ChevronRight, Laptop, LogOut, Moon, Palette, ShieldCheck, Sun, UserRound } from "lucide-react";
import type { AppearancePreferences, User } from "../../src/shared/types";
import { messageOf, post, put } from "./api";
import { ACCENTS, DEFAULT_ACCENT, validAccent } from "./appearance";
import { prepareKnowledgeAvatar } from "./avatarImage";
import UserAvatar from "./UserAvatar";
import { Alert, Button, Field } from "./ui";

const sections = [
  { id: "profile", get name() { return uiCopy("个人资料"); }, icon: UserRound },
  { id: "appearance", get name() { return uiCopy("外观"); }, icon: Palette },
  { id: "security", get name() { return uiCopy("安全"); }, icon: ShieldCheck },
] as const;
export default function AccountSettings({ user, onUserChange, appearance, onAppearanceChange, onBack, onLogout, logoutBusy }: {
  user: User; onUserChange: (user: User) => void;
  appearance: AppearancePreferences; onAppearanceChange: (value: AppearancePreferences) => void;
  onBack: () => void; onLogout: () => Promise<void>; logoutBusy: boolean;
}) {
  const [section, setSection] = useState<typeof sections[number]["id"]>("profile");
  const [name, setName] = useState(user.name);
  const [avatar, setAvatar] = useState(user.avatarUrl ?? null);
  const [avatarChanged, setAvatarChanged] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [colorInput, setColorInput] = useState(appearance.accentColor);
  const [busy, setBusy] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const save = async (action: () => Promise<void>, success: string) => {
    setBusy(true); setError(""); setNotice("");
    try { await action(); setNotice(success); } catch (error) { setError(messageOf(error)); } finally { setBusy(false); }
  };
  const changeAppearance = (value: AppearancePreferences) => { setNotice(""); setError(""); onAppearanceChange(value); };
  const setColor = (color: string) => { setColorInput(color); if (validAccent(color)) changeAppearance({ ...appearance, accentColor: color.toLowerCase() }); };
  return <div className="page-scroll"><div className="page-container account-settings-page">
    <header className="account-settings-heading">
      <Button variant="ghost" size="small" onClick={onBack}><ArrowLeft size={16} />{uiCopy("返回")}</Button>
      <div><h1>{uiCopy("设置")}</h1><p>{uiCopy("管理你的个人资料、外观和账户安全。")}</p></div>
    </header>
    <div className="account-settings-layout panel">
      <aside className="account-settings-nav">
        <div className="settings-user"><UserAvatar user={user} /><span><strong>{user.name}</strong><small>{user.email}</small></span></div>
        <nav aria-label={uiCopy("设置分类")}>{sections.map(item => <button key={item.id} type="button" aria-current={section === item.id ? "page" : undefined}
          onClick={() => { setSection(item.id); setError(""); setNotice(""); }}><item.icon size={17} /><span>{item.name}</span><ChevronRight size={14} /></button>)}</nav>
        <Button className="settings-logout" variant="ghost" onClick={onLogout} loading={logoutBusy}><LogOut size={16} />{uiCopy("退出登录")}</Button>
      </aside>
      <section className="account-settings-content" aria-label={sections.find(item => item.id === section)!.name}>
        {error && <Alert>{error}</Alert>}{notice && <Alert tone="success">{notice}</Alert>}
        {section === "profile" && <form onSubmit={event => { event.preventDefault(); void save(async () => {
          const saved = await put<User>("/auth/profile", { name: name.trim(), ...(avatarChanged && { avatar }) });
          onUserChange(saved); setName(saved.name); setAvatar(saved.avatarUrl ?? null); setAvatarChanged(false);
        }, uiCopy("个人资料已保存。")); }}>
          <div className="settings-section-heading"><h2>{uiCopy("个人资料")}</h2><p>{uiCopy("用头像和称呼，让你的知识空间更有辨识度。")}</p></div>
          <div className="settings-avatar-editor">
            <button type="button" className="settings-avatar-trigger" aria-label={uiCopy("选择账户头像")} disabled={busy || imageBusy} onClick={() => fileInput.current?.click()}>
              <UserAvatar user={{ ...user, name, avatarUrl: avatar }} /><span><Camera size={15} /></span>
            </button>
            <div><strong>{uiCopy("账户头像")}</strong><p>{uiCopy("PNG、JPG 或 WebP，最大 5 MiB。")}</p><div className="settings-avatar-actions">
              <Button type="button" variant="secondary" size="small" disabled={busy || imageBusy} loading={imageBusy} onClick={() => fileInput.current?.click()}>{uiCopy("更换头像")}</Button>
              {avatar && <Button type="button" variant="ghost" size="small" disabled={busy || imageBusy} onClick={() => { setAvatar(null); setAvatarChanged(true); }}>{uiCopy("移除头像")}</Button>}
            </div></div>
            <input ref={fileInput} data-testid="account-avatar-file" type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async event => {
              const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
              setImageBusy(true); setError("");
              try { setAvatar(await prepareKnowledgeAvatar(file)); setAvatarChanged(true); } catch (error) { setError(messageOf(error)); } finally { setImageBusy(false); }
            }} />
          </div>
          <Field label={uiCopy("称呼")} required><input className="field" value={name} onChange={event => setName(event.target.value)} required maxLength={80} autoComplete="nickname" /></Field>
          <Field label={uiCopy("登录邮箱")}><input className="field" value={user.email} readOnly autoComplete="email" /></Field>
          <div className="settings-form-footer"><Button type="submit" loading={busy} disabled={imageBusy || !name.trim()}>{uiCopy("保存资料")}</Button></div>
        </form>}
        {section === "appearance" && <form onSubmit={event => { event.preventDefault(); void save(async () => {
          if (!validAccent(colorInput)) throw new Error(uiCopy("请填写六位十六进制颜色，例如 #2563eb。"));
          const saved = await put<User>("/auth/appearance", appearance); onUserChange(saved);
        }, uiCopy("外观已保存，将随账户同步。")); }}>
          <div className="settings-section-heading"><h2>{uiCopy("外观")}</h2><p>{uiCopy("选择阅读模式和强调色，预览会立即应用到整个界面。")}</p></div>
          <fieldset className="settings-fieldset"><legend>{uiCopy("显示模式")}</legend><div className="settings-mode-grid">
            {[{ value: "light", name: uiCopy("浅色"), icon: Sun }, { value: "dark", name: uiCopy("深色"), icon: Moon }, { value: "system", name: uiCopy("跟随系统"), icon: Laptop }].map(mode => <button type="button" key={mode.value}
              aria-pressed={appearance.mode === mode.value} onClick={() => changeAppearance({ ...appearance, mode: mode.value as AppearancePreferences["mode"] })}>
              <span className={`settings-mode-preview mode-${mode.value}`}><i /><i /><i /></span><span><mode.icon size={15} />{mode.name}{appearance.mode === mode.value && <Check size={14} />}</span>
            </button>)}
          </div></fieldset>
          <fieldset className="settings-fieldset"><legend>{uiCopy("强调色")}</legend><p className="settings-help">{uiCopy("按钮、选中态和浅色背景会使用同色系的深浅变体。")}</p>
            <div className="settings-color-grid">{ACCENTS.map(item => <button key={item.color} type="button" aria-label={item.name} aria-pressed={appearance.accentColor === item.color}
              style={{ "--swatch": item.color } as CSSProperties} onClick={() => setColor(item.color)}><span>{appearance.accentColor === item.color && <Check size={15} />}</span><small>{item.name}</small></button>)}</div>
            <div className="settings-custom-color"><label className="settings-color-picker"><input type="color" aria-label={uiCopy("自定义强调色")} value={appearance.accentColor} onChange={event => setColor(event.target.value)} /><span>{uiCopy("自定义颜色")}</span></label>
              <input className="field" aria-label={uiCopy("强调色代码")} value={colorInput} maxLength={7} spellCheck={false} onChange={event => setColor(event.target.value)} />
              <Button type="button" variant="ghost" size="small" onClick={() => setColor(DEFAULT_ACCENT)}>{uiCopy("恢复默认")}</Button>
            </div>
          </fieldset>
          <div className="settings-accent-preview"><span className="badge badge-accent">{uiCopy("选中状态")}</span><strong>{uiCopy("让知识，成为答案。")}</strong><span className="settings-preview-action">{uiCopy("强调色预览")}<ChevronRight size={14} /></span></div>
          <div className="settings-form-footer"><Button type="submit" loading={busy} disabled={!validAccent(colorInput)}>{uiCopy("保存外观")}</Button></div>
        </form>}
        {section === "security" && <form onSubmit={event => { event.preventDefault(); void save(async () => {
          if (newPassword !== confirmation) throw new Error(uiCopy("两次输入的新密码不一致。"));
          await post("/auth/password", { currentPassword, newPassword }); setCurrentPassword(""); setNewPassword(""); setConfirmation("");
        }, uiCopy("密码已更新，其他设备的登录已失效。")); }}>
          <div className="settings-section-heading"><h2>{uiCopy("安全")}</h2><p>{uiCopy("修改登录密码，保护你的个人知识与资料。")}</p></div>
          <Field label={uiCopy("当前密码")} required><input className="field" type="password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} required minLength={8} maxLength={256} autoComplete="current-password" /></Field>
          <Field label={uiCopy("新密码")} required><input className="field" type="password" value={newPassword} onChange={event => setNewPassword(event.target.value)} required minLength={8} maxLength={256} autoComplete="new-password" placeholder={uiCopy("8～256 位")} /></Field>
          <Field label={uiCopy("确认新密码")} required><input className="field" type="password" value={confirmation} onChange={event => setConfirmation(event.target.value)} required minLength={8} maxLength={256} autoComplete="new-password" /></Field>
          <div className="settings-form-footer"><Button type="submit" loading={busy}>{uiCopy("更新密码")}</Button></div>
        </form>}
      </section>
    </div>
  </div></div>;
}
