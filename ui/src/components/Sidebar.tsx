import React from "react";
import { ScoutCard, type Scout } from "./ScoutCard";

interface SidebarProps {
  scouts:  Scout[];
  visible: boolean;
}

export function Sidebar({ scouts, visible }: SidebarProps) {
  return (
    <aside className={`sidebar ${visible ? "sidebar--visible" : ""}`}>
      <div className="sidebar__header">
        <span className="sidebar__title">scouts</span>
        <span className="sidebar__count">{scouts.length}</span>
      </div>

      <div className="sidebar__body">
        {scouts.length === 0 ? (
          <div style={{ padding: '16px 14px', fontSize: '11px', color: 'var(--text-weakest)', fontFamily: 'var(--font-family-mono)' }}>
            no active scouts
          </div>
        ) : (
          scouts.map((s) => (
            <ScoutCard key={s.id} scout={s} defaultOpen={s.status === "researching"} />
          ))
        )}
      </div>
    </aside>
  );
}
