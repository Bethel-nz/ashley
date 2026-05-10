import React from "react";
import { Collapsible } from "./Collapsible";
import { Dialog, DialogTrigger } from "./Dialog";
import { Markdown } from "./Markdown";
import { Button } from "./Button";
import { Tag } from "./Tag";

export type ScoutStatus = "idle" | "researching" | "done" | "error";

export interface VisitedUrl {
  url:     string;
  title?:  string;
  favicon?: string;
  status:  "visiting" | "processing" | "saved" | "error";
}

export interface Scout {
  id:      string;
  name:    string;
  status:  ScoutStatus;
  urls:    VisitedUrl[];
  wikiPath?: string;
  result?:  string;
}

const STATUS_DOT: Record<ScoutStatus, { glyph: string; color: string }> = {
  idle:       { glyph: "○", color: "var(--text-weakest)" },
  researching:{ glyph: "◌", color: "var(--ashley)" },
  done:       { glyph: "●", color: "#4ade80" },
  error:      { glyph: "●", color: "#f87171" },
};

function FaviconImg({ url, title }: { url: string; title?: string }) {
  const domain = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
  const faviconSrc = `https://www.google.com/s2/favicons?domain=${domain}&sz=16`;
  return (
    <img
      src={faviconSrc}
      alt={title ?? domain}
      width={14}
      height={14}
      style={{ borderRadius: '2px', opacity: 0.8, marginRight: '8px' }}
      onError={(e) => { (e.target as HTMLImageElement).style.visibility = "hidden"; }}
    />
  );
}

export function ScoutCard({ scout, defaultOpen = false }: { scout: Scout; defaultOpen?: boolean }) {
  const [wikiOpen, setWikiOpen] = React.useState(false);
  const dot = STATUS_DOT[scout.status];

  return (
    <div className="scout-card">
      <Collapsible open={defaultOpen}>
        <Collapsible.Trigger>
          <span className="scout-card__status" style={{ color: dot.color }}>
            {dot.glyph}
          </span>
          <span className="scout-card__name">{scout.name}</span>
          <Collapsible.Arrow />
        </Collapsible.Trigger>

        <Collapsible.Content>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {scout.urls.map((u, i) => (
              <div key={i} className="scout-url">
                <FaviconImg url={u.url} title={u.title} />
                <span className="scout-url__host">
                  {(() => { try { return new URL(u.url).hostname; } catch { return u.url; } })()}
                </span>
                <Tag>{u.status}</Tag>
              </div>
            ))}
          </div>

          {scout.status === "done" && scout.wikiPath && (
            <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
              <Dialog
                open={wikiOpen}
                onOpenChange={setWikiOpen}
                title={`wiki: ${scout.name}`}
                size="large"
              >
                <Markdown text={scout.result ?? "No content."} />
              </Dialog>

              <DialogTrigger asChild>
                <Button size="small" onClick={() => setWikiOpen(true)}>read wiki</Button>
              </DialogTrigger>

              <Button
                size="small"
                onClick={() => navigator.clipboard.writeText(scout.wikiPath!)}
              >
                copy path
              </Button>
            </div>
          )}
        </Collapsible.Content>
      </Collapsible>
    </div>
  );
}
