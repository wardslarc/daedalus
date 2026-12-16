import type { ReactNode } from "react";
import { CommandPalette } from "../components/command-palette";
import { InboxProvider } from "../components/inbox-notifier";
import { Sidebar } from "../components/sidebar";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <InboxProvider>
      <div className="app-shell">
        <Sidebar />
        <main className="main-content">
          {children}
        </main>
        <CommandPalette />
      </div>
    </InboxProvider>
  );
}
