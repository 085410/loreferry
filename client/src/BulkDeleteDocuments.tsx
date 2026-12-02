import { uiCopy } from "./community/advanced-copy.ts";
import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, FileText, LoaderCircle, Trash2 } from "lucide-react";
import type { KnowledgeDocument } from "../../src/shared/types";
import { messageOf, remove, RequestError } from "./api";
import { Alert, Button, Dialog } from "./ui";
import { getAuthEpoch, isAuthEpoch } from "./session";

type DeleteItem = { document: KnowledgeDocument; status: "waiting" | "deleting" | "deleted" | "error"; error?: string };
export type BulkDeleteResult = { deletedIds: string[]; failedIds: string[] };

export default function BulkDeleteDocuments({ documents, returnFocusTo, onClose, onBusyChange, onSettled }: {
  documents: KnowledgeDocument[];
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
  onSettled: (result: BulkDeleteResult) => Promise<void>;
}) {
  const [items, setItems] = useState<DeleteItem[]>(() => documents.map(document => ({ document, status: "waiting" })));
  const [phase, setPhase] = useState<"confirm" | "running" | "result">("confirm");
  const mounted = useRef(true);
  const running = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const deleted = items.filter(item => item.status === "deleted").length;
  const failed = items.filter(item => item.status === "error").length;
  const processed = deleted + failed;

  const execute = async () => {
    if (running.current) return;
    const epoch = getAuthEpoch();
    running.current = true;
    setPhase("running"); onBusyChange(true);
    const next: DeleteItem[] = items.map(item => item.status === "deleted" ? item : { document: item.document, status: "waiting" });
    const pending = next.filter(item => item.status !== "deleted");
    let cursor = 0;
    let unauthorized = false;
    const publish = () => { if (mounted.current && isAuthEpoch(epoch)) setItems(next.map(item => ({ ...item }))); };
    publish();
    try {
      // Reuse owner-checked deletion, including ingestion cancellation and
      // index/original cleanup. Bound requests rather than flooding the server.
      await Promise.all(Array.from({ length: Math.min(2, pending.length) }, async () => {
        while (mounted.current && isAuthEpoch(epoch) && !unauthorized && cursor < pending.length) {
          const item = pending[cursor++];
          item.status = "deleting"; publish();
          try {
            await remove(`/documents/${encodeURIComponent(item.document.id)}`);
            item.status = "deleted";
          } catch (error) {
            if (error instanceof RequestError && error.status === 404 && error.code === "DOCUMENT_NOT_FOUND") {
              // Another tab may already have removed the selected file.
              item.status = "deleted";
            } else {
              item.status = "error"; item.error = messageOf(error);
              if (error instanceof RequestError && error.status === 401) unauthorized = true;
            }
          }
          publish();
        }
      }));
      if (!mounted.current || !isAuthEpoch(epoch)) return;
      for (const item of next) if (item.status === "waiting") {
        item.status = "error"; item.error = uiCopy("登录已失效，请重新登录后重试。");
      }
      publish();
      const result = {
        deletedIds: next.filter(item => item.status === "deleted").map(item => item.document.id),
        failedIds: next.filter(item => item.status === "error").map(item => item.document.id),
      };
      await onSettled(result);
      if (!mounted.current || !isAuthEpoch(epoch)) return;
      setPhase("result");
      if (!result.failedIds.length) onClose();
    } finally {
      running.current = false;
      if (mounted.current) onBusyChange(false);
    }
  };

  return <Dialog open onOpenChange={open => { if (!open && !running.current) onClose(); }}
    returnFocusTo={deleted ? returnFocusTo : undefined}
    title={uiCopy("批量删除文件")}
    description={phase === "confirm" ? uiCopy("将删除所选 {0} 份文件的原文件、解析产物与检索索引，此操作无法撤销。", documents.length) : undefined}
    footer={<>
      <Button variant="secondary" disabled={phase === "running"} onClick={onClose}>{phase === "result" ? uiCopy("关闭") : uiCopy("取消")}</Button>
      <Button variant="danger" loading={phase === "running"} onClick={() => { void execute(); }}>
        <Trash2 size={15} />{phase === "result" ? uiCopy("重试失败项（{0}）", failed) : phase === "running" ? uiCopy("正在删除") : uiCopy("确认删除（{0}）", documents.length)}
      </Button>
    </>}
  >
    {phase !== "confirm" && <div className="bulk-delete-progress" role="status" aria-live="polite">
      <span>{phase === "running" ? uiCopy("正在处理 {0} / {1} 份文件", processed, items.length) : uiCopy("已删除 {0} 份，{1} 份未完成", deleted, failed)}</span>
      <progress aria-label={uiCopy("批量删除进度")} max={items.length} value={processed} />
    </div>}
    {phase === "result" && <Alert tone="warning">{uiCopy("未完成的文件已保留勾选，可重试失败项。")}</Alert>}
    <ul className="bulk-delete-files" aria-label={uiCopy("待删除文件")}>
      {items.map(item => <li key={item.document.id}>
        {item.status === "deleting" ? <LoaderCircle className="spin" size={16} /> : item.status === "deleted" ? <CircleCheck className="bulk-delete-success" size={16} /> : item.status === "error" ? <CircleAlert className="bulk-delete-error" size={16} /> : <FileText size={16} />}
        <span className="bulk-delete-file-name">{item.document.filename}{item.error && <small className="bulk-delete-error selectable-text">{item.error}</small>}</span>
        <span className="bulk-delete-file-status">{item.status === "deleted" ? uiCopy("已删除") : item.status === "error" ? uiCopy("未完成") : item.status === "deleting" ? uiCopy("删除中") : ""}</span>
      </li>)}
    </ul>
  </Dialog>;
}
