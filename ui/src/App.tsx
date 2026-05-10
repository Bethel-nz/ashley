import React, { useState, useCallback, useEffect, useRef } from "react";
import { Chat } from "./Chat";
import { Sidebar } from "./components/Sidebar";
import { InputBar } from "./components/InputBar";
import { Button } from "./components/Button";
import type { Message } from "./components/MessageItem";
import type { Scout } from "./components/ScoutCard";

type ConnStatus = "connecting" | "connected" | "disconnected";

const CONN_UI: Record<ConnStatus, { glyph: string; color: string; label: string }> = {
  connecting:   { glyph: "◌", color: "var(--text-weakest)", label: "connecting…" },
  connected:    { glyph: "●", color: "#4ade80",             label: "online" },
  disconnected: { glyph: "○", color: "var(--text-weakest)", label: "offline" },
};

let msgCounter = 0;
function makeId() { return `msg-${++msgCounter}`; }

const WELCOME: Message = {
  id:        makeId(),
  role:      "ashley",
  content:   "Hey! I'm Ashley. I've updated my vision systems—if you want to show me what you're working on, just say 'observe my screen'. What's on your mind?",
  timestamp: new Date(),
};

export function App() {
  const [messages, setMessages]      = useState<Message[]>([WELCOME]);
  const [scouts,   setScouts]        = useState<Scout[]>([]);
  const [sidebar,  setSidebar]       = useState(false);
  const [status,   setStatus]        = useState<ConnStatus>("connecting");
  const wsRef                        = useRef<WebSocket | null>(null);

  useEffect(() => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws    = new WebSocket(`${proto}://${location.host}/ws`);
    wsRef.current = ws;

    ws.onopen  = () => setStatus("connected");
    ws.onclose = () => setStatus("disconnected");
    ws.onerror = () => setStatus("disconnected");

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string);

        if (msg.type === "message") {
          setMessages((prev) => {
            const idx = prev.findIndex((m) => m.id === msg.id);
            if (idx !== -1) {
              const next = [...prev];
              next[idx] = { ...next[idx]!, content: msg.content, streaming: !!msg.streaming };
              return next;
            }
            return [
              ...prev,
              {
                id:        msg.id ?? makeId(),
                role:      "ashley" as const,
                content:   msg.content ?? "",
                timestamp: new Date(msg.timestamp ?? Date.now()),
                streaming: !!msg.streaming,
              },
            ];
          });
        }

        if (msg.type === "scout") {
          setScouts((prev) => {
            const idx = prev.findIndex((s) => s.id === msg.scout.id);
            if (idx !== -1) {
              const next = [...prev];
              next[idx] = msg.scout;
              return next;
            }
            return [...prev, msg.scout];
          });
        }
      } catch {
        // ignore
      }
    };

    return () => ws.close();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setSidebar((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const handleSend = useCallback((text: string) => {
    const userMsg: Message = {
      id: makeId(), role: "user", content: text, timestamp: new Date(),
    };

    const replyId = makeId();
    const streamingReply: Message = {
      id: replyId, role: "ashley", content: "", timestamp: new Date(), streaming: true,
    };

    setMessages((prev) => [...prev, userMsg, streamingReply]);

    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "message", id: replyId, content: text }));
    }
  }, []);

  const isThinking = messages.some((m) => m.streaming);
  const { glyph, color, label } = CONN_UI[status];

  return (
    <div className="app">
      <header className="toolbar">
        <span className="toolbar__brand">ashley</span>
        <span className="toolbar__spacer" />
        <span className="toolbar__status">
          <span className="toolbar__status-dot" style={{ color }}>{glyph}</span>
          {label}
        </span>
        <Button
          variant="ghost"
          size="small"
          active={sidebar}
          onClick={() => setSidebar((v) => !v)}
          title="Toggle scouts panel (⌘\\)"
        >
          scouts
        </Button>
      </header>

      <div className="app__body">
        <div className="app__main">
          <Chat messages={messages} />
          <InputBar onSend={handleSend} disabled={isThinking} />
        </div>
        <Sidebar scouts={scouts} visible={sidebar} />
      </div>
    </div>
  );
}
