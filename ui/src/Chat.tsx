import React, { useRef, useEffect } from "react";
import { MessageItem, type Message } from "./components/MessageItem";
import { ScrollView } from "./components/ScrollView";

interface ChatProps {
  messages: Message[];
}

export function Chat({ messages }: ChatProps) {
  return (
    <ScrollView>
      <div className="chat__messages">
        {messages.length === 0 && (
          <p className="chat__empty">no messages yet — say hello</p>
        )}
        {messages.map((m) => (
          <MessageItem key={m.id} message={m} />
        ))}
      </div>
    </ScrollView>
  );
}
