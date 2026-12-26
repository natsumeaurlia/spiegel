import type { ComponentChildren } from "preact";
import { wikiBody } from "@natsumeaurlia/spiegel-core";

/** Render a safe subset, leaving unsupported syntax as text. Never load images,
 * embeds, HTML, styles, scripts or links to remote files from an imported note. */
export function Markdown({
  text,
  link,
}: {
  text: string;
  link: (value: string, label: string) => ComponentChildren;
}) {
  function inline(line: string) {
    const output: ComponentChildren[] = [];
    let pos = 0;
    for (const m of line.matchAll(
      /!?\[\[([^\]]{1,600})\]\]|\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+\.md(?:#[^)]*)?)\)/giu,
    )) {
      output.push(line.slice(pos, m.index));
      if (m[1]) {
        const [target, label] = m[1].split("|");
        output.push(link(target, label || target));
      } else if (m[2]) output.push(<code>{m[2]}</code>);
      else if (m[3]) output.push(<strong>{m[3]}</strong>);
      else if (/^[a-z][\w+.-]*:|^\/\//i.test(m[5])) output.push(m[0]);
      else {
        try {
          output.push(link(decodeURIComponent(m[5]), m[4]));
        } catch {
          output.push(m[0]);
        }
      }
      pos = m.index + m[0].length;
    }
    output.push(line.slice(pos));
    return output;
  }
  const lines: ComponentChildren[] = [];
  let block: string[] | undefined,
    fence = "",
    items: ComponentChildren[] = [];
  function flush() {
    if (items.length) {
      lines.push(<ul>{items}</ul>);
      items = [];
    }
  }
  for (const line of wikiBody(text).text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (block) {
      if (marker?.startsWith(fence)) {
        lines.push(<pre>{block.join("\n")}</pre>);
        block = undefined;
      } else block.push(line);
      continue;
    }
    if (/^\s{0,3}[-*+]\s/.test(line)) {
      const value = line.trim().slice(2);
      const task = /^\[([ xX])\] /.exec(value);
      items.push(
        task ? (
          <li>
            <input type="checkbox" disabled checked={task[1] !== " "} />
            {inline(value.slice(4))}
          </li>
        ) : (
          <li>{inline(value)}</li>
        ),
      );
      continue;
    }
    flush();
    if (marker) {
      block = [];
      fence = marker;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    if (heading) {
      lines.push(
        <div
          role="heading"
          aria-level={heading[1].length}
          data-heading={heading[2]}
          class={"wiki-h wiki-h" + heading[1].length}
        >
          {inline(heading[2])}
        </div>,
      );
    } else if (line.startsWith(">"))
      lines.push(<blockquote>{inline(line.replace(/^>\s?/, ""))}</blockquote>);
    else if (/^-{3,}\s*$/.test(line)) lines.push(<hr />);
    else if (line.trim()) lines.push(<p>{inline(line)}</p>);
  }
  flush();
  if (block) lines.push(<pre>{block.join("\n")}</pre>);
  return <div class="wiki-md">{lines}</div>;
}
