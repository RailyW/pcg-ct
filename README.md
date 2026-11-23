# 箱庭白盒工具

面向 three.js 与 Godot 的真三维箱庭白盒工具。当前交付 M0–M5：严格 TypeScript 工程、确定性核心契约、七个生成 Pass、最终体素可达性校验，以及带中文参数面板和死区高亮的 three.js 预览。

| garden-001 | garden-002 |
| --- | --- |
| ![garden-001](docs/images/m3-m5-seed-1.png) | ![garden-002](docs/images/m3-m5-seed-2.png) |
| garden-003 | garden-004 |
| ![garden-003](docs/images/m3-m5-seed-3.png) | ![garden-004](docs/images/m3-m5-seed-4.png) |

## 运行

要求 Node.js 22.12 或更高版本。

```bash
npm ci
npm run dev
```

打开终端显示的本地地址，默认是 `http://127.0.0.1:5173`。拖动左键旋转、滚轮缩放、右键平移。面板可以修改种子、地图尺寸、区域数量、高度档数、高差、桥梁数量、通道宽度和补救上限；每次修改都会重新生成并校验地图。

```bash
npm run typecheck       # 严格类型检查
npm test                # 单元、架构、批量种子与性能测试
npm run build           # 类型检查 + 生产构建
npm run test:preview    # 真实浏览器交互、资源稳定性检查与四个 seed 的截图
```

如需查看批量种子统计和测试机器信息：

```bash
npm test -- --reporter=verbose
```

`test:preview` 使用 Node.js 内置 WebSocket 和本机 Chrome/Edge 的 CDP，不安装额外浏览器依赖。它会自动启停独立的 Vite 与无头浏览器，检查中文标签和随机种子按钮，在同一布局上连续重建 25 次并比较 GPU 资源计数，最后更新 `docs/images/m3-m5-seed-1.png` 至 `m3-m5-seed-4.png`。

- 浏览器不在默认位置时，通过 `CHROME_PATH` 指定可执行文件。
- 默认使用端口 5187 和 9223；冲突时可用 `PREVIEW_PORT`、`CDP_PORT` 修改。
- 无头 Linux 环境需要自行提供可运行的 Chrome/Chromium；本项目不下载浏览器。

## 生成流水线

`generateDiorama(seed, params)` 返回 Layout、最终校验报告、diagnostics 和逐 Pass 快照。各 Pass 使用独立的命名随机流；同一 seed 与参数得到逐字节相同的 Layout，修改后续 Pass 的参数不会改写更早 Pass 的输出。

| Pass | 职责 |
| --- | --- |
| `footprint` | 生成带随机边缘的岛屿轮廓与底座。 |
| `massing` | 随机放置落地、悬空及上下叠置的 Zone；空间不足时随机细分地块，高度与叠层下层由独立随机流决定。 |
| `solidify` | 落地 Zone 填到底座，悬空 Zone 只保留一层板厚；避开其他元素的实体与净空。 |
| `connect` | 用 Kruskal MST 连接全部 Zone，并补充桥梁回环；预置的竖向边也参与真实并查集计数。 |
| `realize` | 搜索带四层净空、避障和自身邻接约束的通道；每一步高差不超过一层，直线路段生成坡道，折返路段使用台阶，并支持梯子或竖井。 |
| `markers` | 放置入口、最高处目标点和兴趣点。 |
| `validate` | 从最终体素重新计算可达性；必要时有限次补建连接，并在每次补建后重新校验。 |

参数默认值、范围和步长只定义在 `src/core/params.ts`，生成器与 GUI 共用。中文参数名和分组名独立放在 `src/app/ui/labels.zh-CN.ts`。通道宽度是上限，折返或受限路段会缩为单格，不会为了保宽度破坏净空。

测试会逐格检查非竖向 Connector 的相邻高差、四层净空与最终可达性；默认 200 个 seed 还统计「邻接图＋高度」签名、最高 `floorY` 和叠层下层分布，另有 300 组全范围参数组合压力测试。

## 可达性契约

- 可站立格必须脚下有支撑，头顶至少有 `ceil(1.8 / 0.5) = 4` 层净空。
- 普通相邻边以及 Zone/水平 Connector 之间的所有水平边都只允许不超过一层的高差，且双向可走；只有梯子和竖井的竖向边可以跨层，不使用单向下落。
- 坡道、台阶和桥在最终体素上生成行走表面；梯子与竖井使用显式攀爬节点和两端接地点。
- 校验器从入口 flood fill，任何 Zone 的任一可站立格或任一标记点不可达都会判为失败。连接图本身不能作为可达证明。
- 不属于 Zone 或 Connector 的孤立可站立面只产生 diagnostic，不会把其他可达区域误判为死区。
- 预览将死区体素标红，并在底部状态栏显示可达性、死区数量、区域数和连接数。

水平 Connector 的 `cells` 是支撑体素，行走表面位于其上方一格；梯子与竖井的 `cells` 是攀爬格。Marker 始终使用站在支撑体素上方的空格坐标。

## 目录与依赖方向

```text
src/
├─ core/        # RNG、VoxelGrid、Layout、参数、坐标与 JSON 序列化
├─ generation/  # 七个确定性生成 Pass 与流水线快照
├─ validation/  # 最终体素行走图、可达性报告与 diagnostics
├─ meshing/     # 后续：引擎无关网格化
├─ export/      # 后续：three.js / glb / Godot 导出
└─ app/         # three.js 预览、中文 UI 与固定序列化示例
   └─ ui/       # 与参数 key 分离的中文标签
tests/          # Node 环境单元、反例、批量种子与架构测试
scripts/        # 无额外依赖的真实浏览器验收
```

依赖只能按 `core ← generation / validation / meshing ← export / app` 单向流动，`generation` 也可以依赖 `validation`。`core / generation / validation / meshing` 只允许相对路径导入，禁止 three、其他外部包、DOM、crypto 和非确定性 API，也禁止动态 `import()` 与 `require()`；`tests/architecture.test.ts` 会扫描这些目录，并用故意构造的违规源码验证检查本身会失败。

## 核心契约

### 单位与坐标

- 水平格 `cellSize = 1m`，垂直层 `layerHeight = 0.5m`。
- Y 轴向上、右手系，与 three.js、Godot 和 glTF 一致。
- `gridToWorld` / `worldToGrid` 处理网格边界坐标，`cellCenterToWorld` 统一处理整数格索引到格心的换算。
- 体素、Connector cells 和 Marker position 都使用整数格索引；所有格索引必须满足 `< dims`。
- 体素线性索引为 `x + sizeX * (y + sizeY * z)`。`VoxelGrid` 和 `decodeVoxels` 共用总格数上限 `MAX_VOXEL_CELLS = 73728`，在分配内存前拒绝超限维度。

### 确定性随机流

`createRng(seed)` 提供 `next`、`nextUint32`、`int` 和 `fork(name)`。子流由根 seed 与完整 fork 路径决定，例如 `root.fork('massing').fork('zone_1')` 和 `root.fork('connect').fork('zone_1')` 是不同的流；同一路径重复 fork 的结果一致，父流或兄弟流消耗多少随机数都不会改变它。fork 名称不能为空，也不能包含路径分隔符 `/`。逻辑层不使用 `Math.random`、时间或浏览器随机源。

### Layout JSON 与 RLE

`DioramaLayout.version` 当前为 `1`，包含 seed、完整参数、单位、维度、体素、Zone、Connector、Marker、角色规格和校验摘要。Zone 的 `support` 明确区分 `ground` 与 `overhang`。

体素使用调色板 RLE：

```json
{
  "encoding": "rle",
  "kinds": ["empty", "platform", "cliff"],
  "data": "0*24,1*8,2*4,0*12"
}
```

每段是 `调色板索引*连续格子数`。反序列化是系统边界，会抛出带字段路径的错误；任意对象层级的未知字段都会被拒绝。校验覆盖 JSON 语法、版本、维度、参数、RLE、枚举、元素 ID、语义引用和角色参数。序列化统一对象键顺序和 RLE 形式，因此内容相同的输入会得到逐字节相同的 JSON。

## 预览资源管理

体素按元素类型使用 `InstancedMesh`，共享固定几何体和材质表；死区使用独立的红色共享材质。重建只替换实例并释放旧实例网格，不会反复创建 geometry 或 material。不同 seed 使用的体素种类数可能不同，因此资源稳定性测试在同一布局上连续重建，避免把正常的桶数量变化误报为泄漏。

## 当前边界

- `src/app/example-layout.ts` 的手写场景仅用于核心序列化回归测试；网页预览展示真实生成结果。
- 本阶段不包含贪心网格化、glb/layout.json 导出、漫游或手动编辑，它们属于后续里程碑。
- 竖井目前复用梯子的双向攀爬语义；后续导航网格导出仍需为这类竖向连接保留专门端点。
