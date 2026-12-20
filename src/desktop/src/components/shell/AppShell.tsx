import type { ReactNode } from "react";
import { Sidebar } from "./Sidebar";
import { Titlebar } from "./Titlebar";

export interface AppShellProps {
  sidebar?: boolean;
  children: ReactNode;
}

export function AppShell({ sidebar = false, children }: AppShellProps) {
  return (
    <div className="shell">
      <Titlebar />
      <div className={sidebar ? "shell__body shell__body--with-sidebar" : "shell__body"}>
        {sidebar ? <Sidebar /> : null}
        <main className="shell__content">{children}</main>
      </div>
    </div>
  );
}
