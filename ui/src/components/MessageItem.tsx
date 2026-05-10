import React from "react";
import { Markdown } from "./Markdown";

export interface Message {
  id:        string;
  role:      "user" | "ashley";
  content:   string;
  timestamp: Date;
  streaming?: boolean;
}

function formatTime(d: Date) {
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function MessageItem({ message }: { message: Message }) {
  const isAshley  = message.role === "ashley";
  const isStreaming = isAshley && !!message.streaming;

  return (
    <div 
      className={`msg msg--${message.role}`}
      data-component="session-turn"
    >
      <div className="msg__meta">
        <span className={`msg__label msg__label--${message.role}`}>
          {isAshley ? "ashley" : "you"}
        </span>
        {!isStreaming && (
          <span className="msg__time">{formatTime(message.timestamp)}</span>
        )}
      </div>
      <div 
        className="msg__body"
        data-slot="session-turn-message-container"
      >
        <div data-slot="session-turn-message-content">
          <Markdown text={message.content} />
        </div>
      </div>
    </div>
  );
}
