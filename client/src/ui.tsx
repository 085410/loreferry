import { interfaceLocale } from "./community/language.ts";
import { uiCopy } from "./community/advanced-copy.ts";
import { useLanguage } from "./community/locale";
import React, { useEffect, useId, useRef, useState } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  Check,
  ChevronDown,
  LoaderCircle,
  X,
  Copy,
  CheckCheck,
  CircleAlert,
  CircleHelp,
  Search,
  FolderOpen,
  Database,
  Orbit,
} from "lucide-react";

export function Logo({
  compact = false,
  light = false,
}: {
  compact?: boolean;
  light?: boolean;
}) {
  return (
    <span className={`brand ${light ? "brand-light" : ""}`}>
      <span className="brand-mark">
        <img src="/brand/mark.svg" alt="" aria-hidden="true" draggable={false} />
      </span>
      {!compact && (
        <span>
          LoreFerry
        </span>
      )}
    </span>
  );
}

export function Button({
  children,
  variant = "primary",
  size,
  loading,
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "small" | "icon";
  loading?: boolean;
}) {
  return (
    <button
      {...props}
      disabled={props.disabled || loading}
      className={`button button-${variant} ${size ? `button-${size}` : ""} ${className}`}
    >
      {loading && <LoaderCircle size={16} className="spin" />}
      {children}
    </button>
  );
}
export function IconButton({
  label,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <Button
      {...props}
      variant="ghost"
      size="icon"
      data-tooltip={label}
      aria-label={label}
    >
      {children}
    </Button>
  );
}
export function CloseButton(
  props: React.ButtonHTMLAttributes<HTMLButtonElement>,
) {
  const t = useLanguage();
  return (
    <IconButton
      {...props}
      label={t("Close","关闭窗口")}
      className={`close-button ${props.className || ""}`}
    >
      <X size={18} />
    </IconButton>
  );
}

export function HelpHint({ label, children }: { label: string; children: React.ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const hovered = useRef(false);
  return (
    <span className="help-hint" onPointerEnter={() => { hovered.current = true; setOpen(true); }}
      onPointerLeave={event => { hovered.current = false; if (!event.currentTarget.contains(document.activeElement)) setOpen(false); }}
      onFocus={() => setOpen(true)} onBlur={event => {
        if (!hovered.current && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}>
      <button type="button" className="help-hint-trigger" aria-label={label} aria-describedby={open ? id : undefined}
        onClick={() => setOpen(true)} onKeyDown={event => {
          if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
        }}>
        <CircleHelp size={16} />
      </button>
      {open && <span id={id} role="tooltip" className="help-tooltip selectable-text">{children}</span>}
    </span>
  );
}

export type SelectOption = {
  value: string;
  label: string;
  description?: string;
  group?: string;
  disabled?: boolean;
};
export function Select({
  value,
  onChange,
  options,
  placeholder = uiCopy("请选择"),
  label,
  disabled,
  id,
  className = "",
}: {
  value?: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  id?: string;
  className?: string;
}) {
  const groups = [...new Set(options.map((option) => option.group || ""))];
  return (
    <SelectPrimitive.Root
      value={value || ""}
      onValueChange={(next) => {
        if (next) onChange(next);
      }}
      disabled={disabled}
    >
      <SelectPrimitive.Trigger
        id={id}
        aria-label={label || placeholder}
        className={`select-trigger field ${className}`}
      >
        <SelectPrimitive.Value placeholder={placeholder} />
        <SelectPrimitive.Icon>
          <ChevronDown size={16} />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          sideOffset={5}
          className="select-content"
        >
          <SelectPrimitive.ScrollUpButton className="select-scroll">
            <ChevronDown size={14} style={{ transform: "rotate(180deg)" }} />
          </SelectPrimitive.ScrollUpButton>
          <SelectPrimitive.Viewport>
            {groups.map((group) => (
              <SelectPrimitive.Group key={group}>
                {group && (
                  <SelectPrimitive.Label className="select-label">
                    {group}
                  </SelectPrimitive.Label>
                )}
                {options
                  .filter((o) => (o.group || "") === group)
                  .map((option) => (
                    <SelectPrimitive.Item
                      key={option.value}
                      value={option.value}
                      disabled={option.disabled}
                      className="select-item"
                    >
                      <span>
                        <SelectPrimitive.ItemText>
                          {option.label}
                        </SelectPrimitive.ItemText>
                        {option.description && (
                          <small>{option.description}</small>
                        )}
                      </span>
                      <SelectPrimitive.ItemIndicator>
                        <Check size={15} />
                      </SelectPrimitive.ItemIndicator>
                    </SelectPrimitive.Item>
                  ))}
              </SelectPrimitive.Group>
            ))}
            {!options.length && (
              <div className="select-empty">{uiCopy("暂无可选项目")}</div>
            )}
          </SelectPrimitive.Viewport>
          <SelectPrimitive.ScrollDownButton className="select-scroll">
            <ChevronDown size={14} />
          </SelectPrimitive.ScrollDownButton>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  wide = false,
  compact = false,
  returnFocusTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  wide?: boolean;
  compact?: boolean;
  returnFocusTo?: HTMLElement | null;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current)
    opener.current = document.activeElement as HTMLElement;
  wasOpen.current = open;
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="dialog-overlay" />
        <DialogPrimitive.Content
          className={`dialog-content ${wide ? "dialog-wide" : ""} ${compact ? "dialog-compact" : ""}`}
          onPointerDownOutside={(event) => {
            if ((event.detail.originalEvent.target as Element | null)?.closest("[data-app-tooltip]")) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Escape" &&
              !event.defaultPrevented &&
              !(event.target as HTMLElement).closest('[role="listbox"]')
            ) {
              event.preventDefault();
              event.stopPropagation();
              onOpenChange(false);
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = returnFocusTo ?? opener.current;
            if (target?.isConnected) target.focus({ preventScroll: true });
          }}
        >
          <header className="dialog-header">
            <div>
              <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description>
                  {description}
                </DialogPrimitive.Description>
              ) : (
                <DialogPrimitive.Description className="sr-only">
                  {title}
                </DialogPrimitive.Description>
              )}
            </div>
            <CloseButton onClick={() => onOpenChange(false)} />
          </header>
          {children != null && <div className="dialog-body">{children}</div>}
          {footer && <footer className="dialog-footer">{footer}</footer>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function ConfirmDialog({
  title,
  description,
  open,
  onOpenChange,
  onConfirm,
  loading,
  confirmLabel = uiCopy("确认删除"),
  compact = false,
}: {
  title: string;
  description: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  loading?: boolean;
  confirmLabel?: string;
  compact?: boolean;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      compact={compact}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={loading}
            onClick={() => onOpenChange(false)}
          >
            {uiCopy("取消")}
          </Button>
          <Button variant="danger" loading={loading} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {compact ? null : <div className="confirm-message">
        <CircleAlert size={23} />
        <span>{uiCopy("此操作完成后将无法撤销。其他知识库不受影响。")}</span>
      </div>}
    </Dialog>
  );
}

export function Field({
  label,
  hint,
  help,
  required,
  children,
}: {
  label: string;
  hint?: string;
  help?: React.ReactNode;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`form-field${help ? " form-field-with-help" : ""}`}>
      <label className="field-control">
        <span className="field-label">
          {label}
          {required && <span className="required"> *</span>}
        </span>
        {children}
      </label>
      {help && <span className="field-help">{help}</span>}
      {hint && <small className="field-hint">{hint}</small>}
    </div>
  );
}
export function Alert({
  children,
  tone = "error",
}: {
  children: React.ReactNode;
  tone?: "error" | "info" | "success" | "warning";
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`alert alert-${tone}`}
    >
      <CircleAlert size={16} />
      <div>{children}</div>
    </div>
  );
}
export function Spinner({ label = uiCopy("正在加载") }: { label?: string }) {
  return (
    <div className="loading-state" role="status">
      <LoaderCircle size={23} className="spin" />
      <span>{label}</span>
    </div>
  );
}
export function EmptyState({
  icon: Icon = FolderOpen,
  title,
  description,
  action,
}: {
  icon?: React.ElementType;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="empty-icon">
        <Icon size={30} strokeWidth={1.3} />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
export function CopyButton({
  value,
  label = uiCopy("复制"),
  compact = false,
}: {
  value: string;
  label?: string;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      const area = document.createElement("textarea");
      area.value = value;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const success = document.execCommand("copy");
      area.remove();
      if (success) {
        setCopied(true);
        timer.current = setTimeout(() => setCopied(false), 2000);
      }
    }
  };
  return (
    <Button
      variant="ghost"
      size={compact ? "icon" : "small"}
      onClick={copy}
      aria-label={copied ? uiCopy("已复制") : label}
      data-tooltip={compact ? copied ? uiCopy("已复制") : label : undefined}
    >
      {copied ? <CheckCheck size={16} /> : <Copy size={16} />}{" "}
      {!compact && (copied ? uiCopy("已复制") : label)}
    </Button>
  );
}
export function Badge({
  children,
  tone = "neutral",
}: {
  children: React.ReactNode;
  tone?: "neutral" | "accent" | "warning" | "danger";
}) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}
export function PageHeader({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action}
    </header>
  );
}
export function SearchInput({
  value,
  onChange,
  placeholder,
  autoFocus = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  autoFocus?: boolean;
}) {
  return (
    <div className="search-field">
      <Search size={16} />
      <input
        className="field"
        autoFocus={autoFocus}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
      />
      {value && (
        <IconButton label={uiCopy("清空搜索")} onClick={() => onChange("")}>
          <X size={14} />
        </IconButton>
      )}
    </div>
  );
}
export function formatBytes(bytes: number) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
export function formatDate(date: string) {
  return new Intl.DateTimeFormat(interfaceLocale(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(date));
}
export const modelKey = (
  model: { providerId: string; modelId: string } | null | undefined,
) => (model ? `${model.providerId}::${model.modelId}` : "");
export const parseModelKey = (key: string) => {
  const delimiter = key.indexOf("::");
  return {
    providerId: key.slice(0, delimiter),
    modelId: key.slice(delimiter + 2),
  };
};
