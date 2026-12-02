import { uiCopy } from "./community/advanced-copy.ts";
import { Children, isValidElement, useMemo, type ReactNode } from "react";
import { Download } from "lucide-react";
import { Button, CopyButton } from "./ui";
import { tableCsv } from "./tableExport";

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (!isValidElement<{ children?: ReactNode }>(node)) return "";
  return node.type === "br" ? "\n" : nodeText(node.props.children);
}
function sectionRows(section: ReactNode): string[][] {
  if (!isValidElement<{ children?: ReactNode }>(section)) return [];
  return Children.toArray(section.props.children).filter(isValidElement<{ children?: ReactNode }>).map(row =>
    Children.toArray(row.props.children).filter(isValidElement).map(nodeText));
}
export default function MarkdownTable({ children }: { children: ReactNode }) {
  const data = useMemo(() => {
    const sections = Children.toArray(children).filter(isValidElement);
    const rows = sections.flatMap(sectionRows);
    const count = sections.filter(section => section.type === "tbody").flatMap(sectionRows).length;
    return { rows, count };
  }, [children]);
  const download = () => {
    const url = URL.createObjectURL(new Blob([tableCsv(data.rows)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = uiCopy("知识对话表格.csv"); link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <div className="answer-table">
    <div className="answer-table-toolbar"><span>{uiCopy("共")} {data.count} {uiCopy("条")}</span><div>
      <CopyButton value={data.rows.map(row => row.join("\t")).join("\n")} label={uiCopy("复制表格")} />
      <Button variant="ghost" size="small" onClick={download}><Download size={14} />{uiCopy("下载 CSV")}</Button>
    </div></div>
    <div className="answer-table-scroll" role="region" aria-label={uiCopy("回答表格，可横向滚动")} tabIndex={0}><table>{children}</table></div>
  </div>;
}
