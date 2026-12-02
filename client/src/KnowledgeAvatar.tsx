import { useState } from "react";
import { Database } from "lucide-react";

export default function KnowledgeAvatar({ src, size = 36 }: { src?: string | null; size?: number }) {
  const [failed, setFailed] = useState<string>();
  return <span className="knowledge-avatar" style={{ width: size, height: size }} aria-hidden="true">
    {src && src !== failed
      ? <img src={src} alt="" draggable={false} onError={() => setFailed(src)} />
      : <Database size={Math.round(size * 0.52)} />}
  </span>;
}
