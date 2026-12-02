import type { User } from "../../src/shared/types";

export default function UserAvatar({ user, className = "" }: { user: User; className?: string }) {
  return <span className={`user-avatar ${className}`}>
    {user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : (user.name.trim().slice(0, 1) || user.email.slice(0, 1)).toUpperCase()}
  </span>;
}
