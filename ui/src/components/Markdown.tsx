import React, { useEffect, useRef } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import morphdom from "morphdom";
import { createRoot } from "react-dom/client";
import { BasicTool } from "./BasicTool";

export function Markdown({ text }: { text: string }) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!rootRef.current) return;

    // Handle tool call placeholders: {{tool:name,args:[]}}
    // We'll replace them with temporary divs to be hydrated by React
    const toolRegex = /\{\{tool:([^,]+),args:([^}]*)\}\}/g;
    let toolIndex = 0;
    const toolCalls: Array<{ id: string; name: string; args: string[] }> = [];

    const processedText = text.replace(toolRegex, (match, name, argsStr) => {
      const id = `tool-mount-${toolIndex++}`;
      let args: string[] = [];
      try {
        args = JSON.parse(argsStr);
      } catch {
        args = argsStr ? [argsStr] : [];
      }
      toolCalls.push({ id, name, args });
      return `<div id="${id}"></div>`;
    });

    const rawHtml = marked.parse(processedText || "");
    const cleanHtml = DOMPurify.sanitize(rawHtml as string);

    const temp = document.createElement("div");
    temp.innerHTML = cleanHtml;

    // Decorate code blocks
    const codeBlocks = temp.querySelectorAll("pre");
    codeBlocks.forEach((block) => {
      const parent = block.parentElement;
      if (parent && parent.getAttribute("data-component") !== "markdown-code") {
        const wrapper = document.createElement("div");
        wrapper.setAttribute("data-component", "markdown-code");
        parent.replaceChild(wrapper, block);
        wrapper.appendChild(block);

        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("data-component", "icon-button");
        button.setAttribute("data-variant", "secondary");
        button.setAttribute("data-size", "small");
        button.setAttribute("data-slot", "markdown-copy-button");
        button.innerText = "copy";
        
        button.onclick = () => {
          const code = block.querySelector("code")?.innerText || "";
          navigator.clipboard.writeText(code);
          button.innerText = "copied";
          setTimeout(() => { button.innerText = "copy"; }, 2000);
        };

        wrapper.appendChild(button);
      }
    });

    morphdom(rootRef.current, temp, {
      childrenOnly: true,
      onBeforeElUpdated: (fromEl, toEl) => {
        // Don't morph the tool mount points
        if (fromEl.id && fromEl.id.startsWith("tool-mount-")) return false;
        return true;
      }
    });

    // Hydrate tool calls
    toolCalls.forEach((tool) => {
      const mount = rootRef.current?.querySelector(`#${tool.id}`);
      if (mount && mount.innerHTML === "") {
        const root = createRoot(mount);
        root.render(<BasicTool title={tool.name} args={tool.args} />);
      }
    });

  }, [text]);

  return (
    <div 
      ref={rootRef}
      data-component="markdown" 
    />
  );
}
