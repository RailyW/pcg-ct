import type { DioramaLayout, LayoutLock, MissionEdge, MissionNode } from '../core';

const SVG_NS = 'http://www.w3.org/2000/svg';
const WIDTH = 360;
const HEIGHT = 260;
const MARGIN = { left: 34, right: 18, top: 26, bottom: 30 };

function svgElement<K extends keyof SVGElementTagNameMap>(
  name: K,
  attributes: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, String(value));
  }
  return element;
}

function hexColor(value: number): string {
  return `#${value.toString(16).padStart(6, '0')}`;
}

interface NodePlacement {
  node: MissionNode;
  x: number;
  y: number;
  stage: number;
}

/** Boss Keys style key/lock graph: vertical axis is progression stage. */
export class LockPanel {
  private readonly root: HTMLDivElement;
  private readonly svg: SVGSVGElement;
  private readonly empty: HTMLParagraphElement;
  private visible = true;

  public constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'lock-panel';
    const heading = document.createElement('div');
    heading.className = 'lock-panel-title';
    heading.textContent = '锁钥图（纵轴 stage）';
    const legend = document.createElement('div');
    legend.className = 'lock-panel-legend';
    legend.textContent = '◆ 钥匙 · ■ 门 · 同色配对 · ┄ 近路';
    this.root.append(heading, legend);
    this.svg = svgElement('svg', {
      viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
      class: 'lock-panel-svg',
      role: 'img',
      'aria-label': '锁钥图',
    });
    this.root.appendChild(this.svg);
    this.empty = document.createElement('p');
    this.empty.className = 'lock-panel-empty';
    this.empty.textContent = '当前 layout 没有任务图。';
    this.root.appendChild(this.empty);
    parent.appendChild(this.root);
    this.setVisible(true);
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.root.hidden = !visible;
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public render(layout: DioramaLayout): void {
    this.svg.replaceChildren();
    const { mission } = layout;
    if (mission.nodes.length === 0) {
      this.svg.style.display = 'none';
      this.empty.style.display = '';
      return;
    }
    this.svg.style.display = '';
    this.empty.style.display = 'none';

    const progression = layout.validation.progression;
    const ordered = [...mission.nodes].sort(
      (left, right) => left.progress - right.progress || left.id.localeCompare(right.id),
    );
    const stageOf = (node: MissionNode): number =>
      progression.zoneStages[node.id] ?? node.progress ?? 0;
    const stages = mission.nodes.map(stageOf);
    const maxStage = Math.max(1, ...stages);
    const plotWidth = WIDTH - MARGIN.left - MARGIN.right;
    const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
    const spacing = ordered.length <= 1 ? 0 : plotWidth / (ordered.length - 1);
    const placements = new Map<string, NodePlacement>();
    ordered.forEach((node, index) => {
      const stage = stageOf(node);
      const x = MARGIN.left + (ordered.length <= 1 ? plotWidth / 2 : index * spacing);
      const y = MARGIN.top + plotHeight - (stage / maxStage) * plotHeight;
      placements.set(node.id, { node, x, y, stage });
    });

    for (let stage = 0; stage <= maxStage; stage += 1) {
      const y = MARGIN.top + plotHeight - (stage / maxStage) * plotHeight;
      this.svg.appendChild(svgElement('line', {
        x1: MARGIN.left - 8, y1: y, x2: WIDTH - MARGIN.right, y2: y,
        class: 'lock-stage-line',
      }));
      const label = svgElement('text', {
        x: MARGIN.left - 14, y: y + 3.5, class: 'lock-stage-label', 'text-anchor': 'end',
      });
      label.textContent = String(stage);
      this.svg.appendChild(label);
    }

    const lockByKey = new Map<string, LayoutLock>();
    for (const lock of layout.locks) {
      if (!lockByKey.has(lock.keyId)) lockByKey.set(lock.keyId, lock);
    }
    const lockColorByNode = new Map<string, number>();
    for (const edge of mission.edges) {
      if (edge.kind !== 'locked' || edge.keyId === undefined) continue;
      const lock = lockByKey.get(edge.keyId);
      if (lock !== undefined) lockColorByNode.set(edge.to, lock.color);
    }

    for (const edge of mission.edges) {
      const from = placements.get(edge.from);
      const to = placements.get(edge.to);
      if (from === undefined || to === undefined) continue;
      const color = this.edgeColor(edge, lockByKey);
      const line = svgElement('line', {
        x1: from.x, y1: from.y, x2: to.x, y2: to.y,
        stroke: color,
        class: `lock-edge lock-edge-${edge.kind}`,
      });
      if (edge.kind === 'shortcut') line.setAttribute('stroke-dasharray', '5 4');
      if (edge.kind === 'oneWay') line.setAttribute('stroke-dasharray', '2 4');
      if (edge.kind === 'locked') line.setAttribute('stroke-width', '2.4');
      const title = svgElement('title');
      title.textContent = `${edge.kind} ${edge.from} -> ${edge.to}`;
      line.appendChild(title);
      this.svg.appendChild(line);
    }

    for (const placement of placements.values()) {
      const { node, x, y } = placement;
      const keyLock = lockByKey.get(node.id);
      if (node.role === 'key') {
        const color = keyLock === undefined ? '#f1c40f' : hexColor(keyLock.color);
        const size = 7;
        this.svg.appendChild(svgElement('polygon', {
          points: `${x},${y - size} ${x + size},${y} ${x},${y + size} ${x - size},${y}`,
          fill: color,
          stroke: '#1f2d38',
          'stroke-width': 1,
          class: 'lock-node-key',
        }));
        this.svg.appendChild(this.nodeLabel(node, x, y - 12));
        continue;
      }
      if (node.role === 'lock') {
        const colorValue = lockColorByNode.get(node.id);
        const color = colorValue === undefined ? '#8e6bd6' : hexColor(colorValue);
        const size = 7;
        this.svg.appendChild(svgElement('rect', {
          x: x - size, y: y - size, width: size * 2, height: size * 2,
          fill: color,
          stroke: '#1f2d38',
          'stroke-width': 1,
          class: 'lock-node-door',
        }));
        this.svg.appendChild(this.nodeLabel(node, x, y - 12));
        continue;
      }
      this.svg.appendChild(svgElement('circle', {
        cx: x, cy: y, r: node.role === 'goal' || node.role === 'entrance' ? 5 : 3.4,
        fill: this.roleColor(node.role),
        stroke: '#1f2d38',
        'stroke-width': 0.8,
        class: 'lock-node-marker',
      }));
      if (node.role === 'entrance' || node.role === 'goal') {
        this.svg.appendChild(this.nodeLabel(node, x, y - 10));
      }
    }
  }

  private nodeLabel(node: MissionNode, x: number, y: number): SVGTextElement {
    const label = svgElement('text', {
      x, y, 'text-anchor': 'middle', class: 'lock-node-label',
    });
    label.textContent = node.role === 'key' ? '钥匙' : node.role === 'lock' ? '门' : node.role;
    return label;
  }

  private edgeColor(edge: MissionEdge, lockByKey: ReadonlyMap<string, LayoutLock>): string {
    if (edge.kind === 'locked' && edge.keyId !== undefined) {
      const lock = lockByKey.get(edge.keyId);
      if (lock !== undefined) return hexColor(lock.color);
    }
    if (edge.kind === 'shortcut') return '#0ea5e9';
    return '#75838f';
  }

  private roleColor(role: MissionNode['role']): string {
    switch (role) {
      case 'entrance':
        return '#54d6a2';
      case 'goal':
        return '#ef6f86';
      case 'hub':
        return '#5ea4c9';
      case 'vista':
        return '#f2c14e';
      default:
        return '#c2ccd4';
    }
  }
}
