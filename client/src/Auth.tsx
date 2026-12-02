import { LanguageButton, useLanguage, formatError } from './community/locale';
import { useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Eye,
  EyeOff,
  Layers3,
  LoaderCircle,
  LockKeyhole,
  Network,
  Sparkles,
  Waypoints,
} from 'lucide-react';
import type { Settings, User } from '../../src/shared/types';
import { messageOf, post } from './api';
import { advanceAuthEpoch, isAuthEpoch } from './session';
import { Alert, Button, IconButton, Logo } from './ui';

export default function Auth({
  onAuthenticated,
  onAuthenticating,
  notice,
  registrationEnabled = true,
}: {
  onAuthenticated: (user: User, settings: Settings, epoch: number) => void;
  onAuthenticating?: () => void;
  notice?: string;
  registrationEnabled?: boolean;
}) {
  const t = useLanguage();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const epoch = advanceAuthEpoch();
    onAuthenticating?.();
    setBusy(true);
    setError('');
    try {
      const data = await post<{ user: User; settings: Settings }>(
        `/auth/${mode}`,
        {
          email: email.trim(),
          password,
          ...(mode === 'register' ? { name: name.trim() } : {}),
        },
      );
      if (isAuthEpoch(epoch)) onAuthenticated(data.user, data.settings, epoch);
    } catch (error) {
      if (isAuthEpoch(epoch)) setError(formatError(error, t));
    } finally {
      if (isAuthEpoch(epoch)) setBusy(false);
    }
  };
  return (
    <main className="lf-login">
      <header>
        <strong>
          <img src="/brand/mark.svg" alt="" />
          LoreFerry
        </strong>
        <LanguageButton />
      </header>
      <section className="lf-login-card">
        <img className="lf-login-mark" src="/brand/mark.svg" alt="" />
        <small>Community Edition</small>
        <h1>
          {mode === 'login'
            ? t('Welcome back', '欢迎回来')
            : t('Create your workspace', '创建你的知识空间')}
        </h1>
        <p>
          {t('Less configuration. More knowledge.', '少一点配置，多一点知识。')}
        </p>
        {notice && (
          <Alert>{t('Your session ended. Sign in again.', notice)}</Alert>
        )}
        {error && <Alert>{error}</Alert>}
        <form className="lf-form" onSubmit={submit}>
          {mode === 'register' && (
            <label>
              {t('Name', '你的称呼')}
              <input
                id="auth-name"
                autoComplete="name"
                maxLength={80}
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          <label>
            {t('Email', '电子邮箱')}
            <input
              data-testid="auth-email"
              id="auth-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label>
            {mode === 'login'
              ? t('Password', '密码')
              : t('Password (8 or more characters)', '密码（至少 8 位）')}
            <input
              data-testid="auth-password"
              id="auth-password"
              type="password"
              required
              minLength={mode === 'register' ? 8 : 1}
              autoComplete={
                mode === 'login' ? 'current-password' : 'new-password'
              }
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <button
            data-testid="auth-submit"
            className="lf-primary"
            disabled={busy}
          >
            {mode === 'login'
              ? t('Sign in', '登录')
              : t('Create account', '创建账户')}
            <ArrowRight size={16} />
          </button>
        </form>
        {registrationEnabled && (
          <button
            className="lf-quiet"
            disabled={busy}
            onClick={() => {
              setMode(mode === 'login' ? 'register' : 'login');
              setPassword('');
              setError('');
            }}
          >
            {mode === 'login'
              ? t('Create an account', '创建账户')
              : t('Back to sign in', '返回登录')}
          </button>
        )}
      </section>
    </main>
  );
}
