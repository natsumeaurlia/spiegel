import type { GraphView } from "@natsumeaurlia/spiegel-core";
type Vertex = GraphView["nodes"][number];
const colors = {
  memory: "#64d5ff",
  entity: "#baabff",
  scope: "#ffcb77",
  source: "#58dfbd",
  skill: "#ff91ae",
};
export function network(
  canvas: HTMLCanvasElement,
  graph: GraphView,
  choose: (v?: Vertex) => void,
) {
  const ctx = canvas.getContext("2d")!,
    nodes = graph.nodes,
    positions = new Map<string, { x: number; y: number; depth: number }>();
  let rotY = 0.3,
    rotX = 0.2,
    scale = 1,
    dx = 0,
    dy = 0,
    current = -1,
    frame = 0,
    layout = "Constellation",
    axis: "mentioned_at" | "occurred_start" = "mentioned_at",
    dragged = false;
  const exclude = new Set<string>(),
    reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const pointers = new Map<number, { x: number; y: number }>();
  const labels = [...new Set(nodes.map((n) => n.type))];
  const ordered = () =>
    nodes.slice().sort((a, b) => (a[axis] ?? 0) - (b[axis] ?? 0));
  function draw() {
    const { width: w, height: h } = canvas.getBoundingClientRect();
    const dpr = Math.min(2, devicePixelRatio);
    if (
      canvas.width !== Math.round(w * dpr) ||
      canvas.height !== Math.round(h * dpr)
    ) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const radius = Math.min(w, h) * 0.36 * scale;
    const nearby = new Set<string>();
    const focus = nodes[current]?.id;
    const timeline = layout === "Timeline" ? ordered() : [];
    nodes.forEach((v, i) => {
      const t = i * 2.39996,
        level = 1 - 2 * ((0.5 + i * 0.38196601125) % 1),
        a = Math.sqrt(1 - level * level);
      let x = Math.cos(t) * a,
        y = level,
        z = Math.sin(t) * a;
      if (layout === "Clusters") {
        const angle = (labels.indexOf(v.type) * Math.PI * 2) / labels.length;
        x = 0.36 * x + 0.75 * Math.cos(angle);
        y = 0.36 * y + 0.75 * Math.sin(angle);
        z *= 0.5;
      }
      if (layout === "Timeline") {
        x = 2.5 * ((timeline.indexOf(v) + 0.5) / nodes.length - 0.5);
        y *= 0.65;
        z = 0;
      }
      const xx = x * Math.cos(rotY) - z * Math.sin(rotY),
        zz = x * Math.sin(rotY) + z * Math.cos(rotY);
      const yy = y * Math.cos(rotX) - zz * Math.sin(rotX),
        depth = 1 + 0.21 * (y * Math.sin(rotX) + zz * Math.cos(rotX));
      positions.set(v.id, {
        x: w / 2 + dx + xx * radius * depth,
        y: h / 2 + dy + yy * radius * depth,
        depth,
      });
    });
    for (const e of graph.edges) {
      if (exclude.has(e.relation)) continue;
      const a = positions.get(e.source),
        b = positions.get(e.target);
      if (!a || !b) continue;
      const lit = focus === e.source || focus === e.target;
      if (lit) {
        nearby.add(e.source);
        nearby.add(e.target);
      }
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineWidth = lit ? 1.6 : 0.8;
      ctx.strokeStyle =
        e.relation === "contradicts"
          ? "#ff8f88"
          : lit
            ? "#8bd4ff"
            : focus
              ? "#243147"
              : "#385476";
      ctx.setLineDash(e.state === "proposed" ? [4, 4] : []);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    const boxes: number[][] = [];
    const order = [...nodes].sort(
      (a, b) =>
        Number(b.id === focus) - Number(a.id === focus) ||
        Number(nearby.has(b.id)) - Number(nearby.has(a.id)) ||
        Number(b.type === "memory") - Number(a.type === "memory"),
    );
    for (const v of order) {
      const { x, y, depth } = positions.get(v.id)!,
        selected = focus === v.id;
      const r =
          (v.type === "memory" ? 5.5 : 3.8) * depth +
          Math.min(6, Math.sqrt(v.uses)),
        color =
          v.lifecycle === "superseded"
            ? "#91a2ba"
            : v.status === "proposed"
              ? "#ffb384"
              : colors[v.type];
      ctx.globalAlpha = focus && !nearby.has(v.id) && !selected ? 0.32 : 1;
      const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 4);
      glow.addColorStop(0, color + "85");
      glow.addColorStop(1, color + "00");
      ctx.fillStyle = glow;
      ctx.fillRect(x - r * 4, y - r * 4, r * 8, r * 8);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      if (selected) {
        ctx.beginPath();
        ctx.arc(x, y, r + 5, 0, Math.PI * 2);
        ctx.strokeStyle = "#fff";
        ctx.stroke();
      }
      if (!selected && !nearby.has(v.id) && boxes.length > Math.min(28, w / 42))
        continue;
      ctx.font = "12px system-ui";
      const text = v.label.length > 26 ? v.label.slice(0, 25) + "…" : v.label;
      const size = ctx.measureText(text).width + 10,
        l = x + size + 12 > w ? x - size - 9 : x + 10,
        top = y - 10;
      if (
        !selected &&
        boxes.some(
          ([a, b, c]) => l <= c && l + size >= a && Math.abs(top - b) < 21,
        )
      )
        continue;
      boxes.push([l, top, l + size]);
      ctx.fillStyle = "#0b1529db";
      ctx.fillRect(l, top, size, 20);
      ctx.fillStyle = selected ? "white" : "#d4e1ef";
      ctx.fillText(text, l + 5, y + 4);
    }
    ctx.globalAlpha = 1;
  }
  function select(i: number) {
    current = i;
    choose(nodes[i]);
    draw();
  }
  function reset() {
    rotX = rotY = dx = dy = 0;
    scale = 1;
    draw();
  }
  function zoom(f: number) {
    scale = Math.min(6, Math.max(0.25, scale * f));
    draw();
  }
  canvas.onkeydown = (e) => {
    const step = e.shiftKey ? 22 : 0.12;
    switch (e.key) {
      case "ArrowLeft":
        if (e.shiftKey) dx -= step;
        else rotY -= step;
        break;
      case "ArrowRight":
        if (e.shiftKey) dx += step;
        else rotY += step;
        break;
      case "ArrowUp":
        if (e.shiftKey) dy -= step;
        else rotX += step;
        break;
      case "ArrowDown":
        if (e.shiftKey) dy += step;
        else rotX -= step;
        break;
      case "+":
      case "=":
        zoom(1.18);
        break;
      case "-":
        zoom(1 / 1.18);
        break;
      case "[":
        select(current <= 0 ? nodes.length - 1 : current - 1);
        break;
      case "]":
        select((current + 1) % nodes.length);
        break;
      case "0":
        reset();
        break;
      case "Escape":
        select(-1);
        break;
      default:
        return;
    }
    e.preventDefault();
    draw();
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    zoom(Math.exp(-e.deltaY * 0.001));
  };
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragged = pointers.size > 1;
  };
  canvas.onpointermove = (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const x = e.clientX - prev.x,
      y = e.clientY - prev.y;
    if (!dragged && Math.hypot(x, y) < 3) return;
    dragged = true;
    if (pointers.size > 1) {
      const other = [...pointers.values()].find((p) => p !== prev)!;
      zoom(
        Math.hypot(other.x - e.clientX, other.y - e.clientY) /
          Math.max(1, Math.hypot(other.x - prev.x, other.y - prev.y)),
      );
      dx += x / 2;
      dy += y / 2;
    } else if (e.shiftKey || layout === "Timeline") {
      dx += x;
      dy += y;
    } else {
      rotY += x * 0.007;
      rotX += y * 0.007;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    draw();
  };
  canvas.onpointercancel = (e) => {
    pointers.delete(e.pointerId);
  };
  canvas.onpointerup = (e) => {
    pointers.delete(e.pointerId);
    if (dragged) return;
    const rect = canvas.getBoundingClientRect();
    let min = 22,
      index = -1;
    nodes.forEach((v, i) => {
      const p = positions.get(v.id)!,
        dist = Math.hypot(p.x - e.clientX + rect.x, p.y - e.clientY + rect.y);
      if (dist < min) {
        min = dist;
        index = i;
      }
    });
    select(index);
  };
  const observer = new ResizeObserver(draw);
  observer.observe(canvas);
  let last = 0;
  function animate(t: number) {
    if (
      t - last > 55 &&
      current < 0 &&
      layout === "Constellation" &&
      !pointers.size &&
      !reduced.matches &&
      document.activeElement !== canvas
    ) {
      rotY += 0.001;
      last = t;
      draw();
    }
    frame = requestAnimationFrame(animate);
  }
  draw();
  frame = requestAnimationFrame(animate);
  return {
    select,
    zoom,
    reset,
    layout(v: string) {
      layout = v;
      reset();
    },
    axis(v: string) {
      axis = v === "occurred_start" ? v : "mentioned_at";
      draw();
    },
    toggle(r: string) {
      if (exclude.has(r)) exclude.delete(r);
      else exclude.add(r);
      draw();
      return !exclude.has(r);
    },
    destroy() {
      observer.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
