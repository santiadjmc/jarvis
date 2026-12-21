import { useEffect, useState } from "react";
import { Icon } from "@/components/ui";
import { copyText } from "@/lib/clipboard";

type Highlighter = (code: string, language: string | undefined) => string | null;

let loaded: Highlighter | null = null;
let loading: Promise<Highlighter> | null = null;

function loadHighlighter(): Promise<Highlighter> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= import("@/lib/highlight").then((module) => {
    loaded = module.highlight;
    return module.highlight;
  });
  return loading;
}

export interface CodeBlockProps {
  code: string;
  language?: string;
  streaming?: boolean;
}

export function CodeBlock({ code, language, streaming = false }: CodeBlockProps) {
  const [highlighter, setHighlighter] = useState<Highlighter | null>(loaded);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (highlighter || !language) return;
    let active = true;
    loadHighlighter()
      .then((fn) => {
        if (active) setHighlighter(() => fn);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [highlighter, language]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const html = !streaming && highlighter ? highlighter(code, language) : null;

  return (
    <figure className="code">
      <figcaption className="code__bar">
        <span className="code__lang">{language?.trim() || "text"}</span>
        <button
          type="button"
          className="code__copy"
          onClick={() => {
            copyText(code).then(
              () => setCopied(true),
              () => undefined,
            );
          }}
          aria-label={copied ? "Copied" : "Copy code"}
        >
          <Icon name={copied ? "check" : "copy"} size={13} />
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </figcaption>
      <pre className="code__pre">
        {html ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </figure>
  );
}
