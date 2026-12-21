import { memo, useMemo, type ReactNode } from "react";
import { marked, type Token, type Tokens } from "marked";
import { safeUrl } from "@/lib/links";
import { CodeBlock } from "./CodeBlock";

export interface MarkdownProps {
  text: string;
  streaming?: boolean;
  onOpenLink(url: string): void;
}

interface Context {
  streaming: boolean;
  open(url: string): void;
}

function inline(tokens: Token[] | undefined, ctx: Context): ReactNode[] {
  return (tokens ?? []).map((token, index) => <Inline key={index} token={token} ctx={ctx} />);
}

function Inline({ token, ctx }: { token: Token; ctx: Context }): ReactNode {
  switch (token.type) {
    case "text":
    case "escape": {
      const text = token as Tokens.Text;
      return text.tokens && text.tokens.length > 0 ? <>{inline(text.tokens, ctx)}</> : text.text;
    }
    case "strong":
      return <strong>{inline((token as Tokens.Strong).tokens, ctx)}</strong>;
    case "em":
      return <em>{inline((token as Tokens.Em).tokens, ctx)}</em>;
    case "del":
      return <del>{inline((token as Tokens.Del).tokens, ctx)}</del>;
    case "codespan":
      return <code className="md-code">{(token as Tokens.Codespan).text}</code>;
    case "br":
      return <br />;
    case "link": {
      const link = token as Tokens.Link;
      const href = safeUrl(link.href);
      const children = inline(link.tokens, ctx);
      if (!href) return <span>{children}</span>;
      return (
        <a
          href={href}
          title={link.title ?? href}
          rel="noreferrer noopener"
          onClick={(event) => {
            event.preventDefault();
            ctx.open(href);
          }}
        >
          {children}
        </a>
      );
    }
    case "image": {
      const image = token as Tokens.Image;
      return <span className="md-image-alt">{image.text || "image"}</span>;
    }
    case "html":
      return (token as Tokens.HTML).text;
    default:
      return (token as { raw?: string }).raw ?? null;
  }
}

function Block({ token, ctx }: { token: Token; ctx: Context }): ReactNode {
  switch (token.type) {
    case "space":
      return null;
    case "paragraph":
      return <p>{inline((token as Tokens.Paragraph).tokens, ctx)}</p>;
    case "text": {
      const text = token as Tokens.Text;
      return <p>{text.tokens ? inline(text.tokens, ctx) : text.text}</p>;
    }
    case "heading": {
      const heading = token as Tokens.Heading;
      const Tag = `h${Math.min(6, Math.max(1, heading.depth))}` as "h1";
      return <Tag className="md-heading">{inline(heading.tokens, ctx)}</Tag>;
    }
    case "code": {
      const code = token as Tokens.Code;
      return <CodeBlock code={code.text} language={code.lang} streaming={ctx.streaming} />;
    }
    case "blockquote":
      return <blockquote>{blocks((token as Tokens.Blockquote).tokens, ctx)}</blockquote>;
    case "hr":
      return <hr />;
    case "list": {
      const list = token as Tokens.List;
      const items = list.items.map((item, index) => (
        <li key={index}>
          {item.task ? (
            <input type="checkbox" checked={item.checked ?? false} readOnly disabled />
          ) : null}
          {blocks(item.tokens, ctx)}
        </li>
      ));
      return list.ordered ? (
        <ol start={typeof list.start === "number" ? list.start : undefined}>{items}</ol>
      ) : (
        <ul className="md-list">{items}</ul>
      );
    }
    case "table": {
      const table = token as Tokens.Table;
      return (
        <div className="md-table">
          <table>
            <thead>
              <tr>
                {table.header.map((cell, index) => (
                  <th key={index} style={{ textAlign: cell.align ?? undefined }}>
                    {inline(cell.tokens, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index} style={{ textAlign: cell.align ?? undefined }}>
                      {inline(cell.tokens, ctx)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "html":
      return <p>{(token as Tokens.HTML).text}</p>;
    case "def":
      return null;
    default:
      return null;
  }
}

function blocks(tokens: Token[], ctx: Context): ReactNode[] {
  return tokens.map((token, index) => <BlockView key={index} token={token} ctx={ctx} />);
}

const BlockView = memo(
  function BlockView({ token, ctx }: { token: Token; ctx: Context }) {
    return <Block token={token} ctx={ctx} />;
  },
  (before, after) =>
    before.token.raw === after.token.raw &&
    before.ctx.streaming === after.ctx.streaming &&
    before.ctx.open === after.ctx.open,
);

export function Markdown({ text, streaming = false, onOpenLink }: MarkdownProps) {
  const tokens = useMemo(() => marked.lexer(text, { gfm: true, breaks: false }), [text]);
  const ctx = useMemo<Context>(() => ({ streaming, open: onOpenLink }), [streaming, onOpenLink]);
  return <div className="md">{blocks(tokens, ctx)}</div>;
}

export default Markdown;
