# 箱庭白盒工具

面向 three.js 与 Godot 的真三维箱庭白盒工具。当前交付 M0–M8：确定性生成与最终体素可达性校验、语义化贪心网格、GLB 与 `layout.json` 往返、Godot 碰撞/导航导入，以及与导出共用碰撞数据的胶囊漫游。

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

「中文风格预设」提供江南庭院、云上花园、山城梯田三组参数。点击「导出 GLB（含碰撞与导航）」或「导出 layout.json」下载当前场景；「重新导入 layout.json」可载入此前导出的 JSON，不重新生成随机布局。导入后仍会重建网格并重新检查可达性。

「进入胶囊漫游」使用 Layout 中默认高 1.8m 的角色胶囊，视野切换为 72°：WASD 移动、空格跳跃；进入梯子或竖井后，W/S 上下攀爬，空格向后脱离；ESC 退出并恢复 42° 轨道相机。视角俯仰限制为 ±85°。浏览器允许 Pointer Lock 时，提示「指针锁定模式」，直接移动鼠标观察；嵌入页、无头浏览器或其他环境拒绝 Pointer Lock 时，提示「左键拖动模式」，按住左键拖动视角，键盘移动仍然可用。掉出场景会回到最后连续安全着地超过 0.2 秒的位置，而不是固定入口。

```bash
npm run typecheck       # 严格类型检查
npm test                # 单元、架构、批量种子、网格、导出与胶囊测试
npm run build           # 类型检查 + 生产构建
npm run samples         # 更新 tests/godot/samples 中的 GLB 与 Layout 样例
npm run test:godot      # 10 个通用 seed + 6 个窄楼梯 seed 的 Godot 导入与逐路径行走验收
npm run test:preview    # 真实浏览器交互、资源稳定性、漫游与截图验收
```

如需查看批量种子统计和测试机器信息：

```bash
npm test -- --reporter=verbose
```

`test:preview` 使用 Node.js 内置 WebSocket 和本机 Chrome/Edge 的 CDP，不安装额外浏览器依赖。它会自动启停独立的 Vite 与浏览器，检查中文标签、随机种子、JSON 字节往返和连续重建 25 次后的 GPU 资源计数。漫游验收通过真实鼠标拖动与 WASD/空格/ESC 输入检查 yaw/pitch、画面像素差异（阈值 3%）、移动方向、逐帧相机与眼睛位置、跳跃高度和落地、ESC 后轨道相机及再次进入；另在 3 个 seed 上只用真实 W 键双向走完坡道和台阶，并保存进入、左转、抬头、跳跃、坡道底/顶共 6 张 `docs/images/walk-*.png`。默认无头模式会明确拒绝 Pointer Lock，以强制覆盖左键拖动回退路径。

- 浏览器不在默认位置时，通过 `CHROME_PATH` 指定可执行文件。
- 默认使用端口 5187 和 9333；冲突时可用 `PREVIEW_PORT`、`CDP_PORT` 修改。
- `PREVIEW_HEADED=1 npm run test:preview` 使用非 headless Chrome 实测 Pointer Lock，不模拟锁定结果；若 CDP 点击无法授权，输出会明确包含 `pointerLocked: false` 和浏览器错误，然后继续验收左键拖动回退。命令成功不等于 Pointer Lock 成功，应同时检查输出中的 `pointerLocked` 与 `pointerLockDiagnostics`。
- `garden-001` 的默认 8 区域布局没有坡道。通道浏览器验收保持 seed 不变，通过真实面板输入使用 6 区域、3 高度档、每档 2 层、最少 1 桥的合法配置；Node 连续行走测试另行覆盖 20 个默认参数 seed 的全部坡道和台阶。
- 无头 Linux 环境需要自行提供可运行的 Chrome/Chromium；本项目不下载浏览器。

## 生成流水线

`generateDiorama(seed, params)` 返回 Layout、最终校验报告、diagnostics 和逐 Pass 快照。各 Pass 使用独立的命名随机流；同一 seed 与参数得到逐字节相同的 Layout，修改后续 Pass 的参数不会改写更早 Pass 的输出。

| Pass | 职责 |
| --- | --- |
| `footprint` | 生成带随机边缘的岛屿轮廓与底座。 |
| `massing` | 随机放置落地、悬空及上下叠置的 Zone；空间不足时随机细分地块，高度与叠层下层由独立随机流决定。 |
| `solidify` | 落地 Zone 填到底座，悬空 Zone 只保留一层板厚；避开其他元素的实体与净空。 |
| `connect` | 用 Kruskal MST 连接全部 Zone，并补充桥梁回环；预置的竖向边也参与真实并查集计数。 |
| `realize` | 搜索避障通道；同高平桥使用四层净空，可能抬升的坡面使用五层净空。通道直线进出 Zone，中间段避开侧向墙体，并禁止非连续路径自贴边；每步高差不超过一层，支持坡道、台阶、桥、梯子与竖井。主链路线不可用时只替换连接同一组件的候选边，可选路线可跳过并记录 diagnostic，不再直接抛错。 |
| `markers` | 放置入口、最高处目标点和兴趣点。 |
| `validate` | 从最终体素重新计算可达性；必要时有限次补建连接，并在每次补建后重新校验。不可实现的补建候选会被跳过并记录，仍不可达的区域由预览标红。 |

参数默认值、范围和步长只定义在 `src/core/params.ts`，生成器与 GUI 共用。中文参数名和分组名独立放在 `src/app/ui/labels.zh-CN.ts`。通道宽度是上限，折返或受限路段会缩为单格，不会为了保宽度破坏净空。

测试会逐格检查非竖向 Connector 的相邻高差、体素四层站立净空与最终可达性；默认 200 个 seed 还统计「邻接图＋高度」签名、最高 `floorY` 和叠层下层分布。压力测试包含参数与 seed 独立随机流的 300 组全范围组合，以及两组低层高、高台阶参数各 300 个 seed，要求零异常且全部可达。网格回归另用 200 个 seed 在导航面的角点和中心检查导航/碰撞高度差不超过 0.05m，并按坡面实际最高点检查至少 1.8m 净空；开放边测试还会确认导航顶点的水平距离不小于角色半径。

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
├─ meshing/     # 引擎无关 MeshData、暴露面剔除、贪心合并与可行走表面
├─ export/      # three.js Object3D、GLB 与规范化 Layout JSON 导出
└─ app/         # three.js 预览、中文 UI、风格预设与胶囊漫游
   └─ ui/       # 与参数 key 分离的中文标签
tests/          # Node 单元、反例、批量种子、导航、导出、漫游与 Godot 验收
scripts/        # 无额外依赖的样例生成、真实浏览器与 Godot 验收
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

## 网格与导出

`buildDioramaMesh(layout)` 返回引擎无关的 `DioramaMesh`。预览、GLB 导出和漫游共用这一份结果，不会分别推导场景几何。视觉网格先剔除被实体遮挡的面，再按共面、同高度的相邻矩形贪心合并；坡面和非共面四边形单独剖分，并选择坡度较低的对角线。碰撞独立保留墙体、底面和非行走顶面。碰撞与导航的可行走面都由同一组 `WalkSurface` 计算，不复用贪心合并后的视觉网格；导航在此基础上按角色半径处理开放边。默认 seed 的自动化回归要求视觉网格相对逐格盒子至少减面 60%，当前典型结果约 96%。

GLB 保留语义层级：

```text
Diorama_<seed>
├─ Base
├─ Zone_<n>
│  ├─ Zone_<n>_Floor
│  └─ Zone_<n>_Cliff
├─ Bridge_<n> / Ramp_<n> / Stair_<n> / Ladder_<n> / Shaft_<n>
├─ Markers
│  └─ Marker_Entrance / Marker_Goal / Marker_Poi_<n>
├─ Collision-colonly
└─ NavMesh-navmesh
```

元素 `extras` 至少包含 `kind` 和 `id`；Connector 另有 `from`、`to`，Zone 子节点另有 `zoneId`，Marker 另有 `gridPosition`。梯子和竖井的 `endpoints`、`gridEndpoints` 分别记录世界坐标与格坐标端点。坡道和台阶的碰撞使用连续斜面，斜率不超过 `0.5m / 1m`；梯子与竖井只导出视觉横档和导轨，不进入碰撞或导航网格。

`exportDioramaGlb(layout, bundle?)` 输出二进制 GLB 的 `Uint8Array`，`exportLayoutJson(layout)` 输出规范化 JSON。网页的 JSON 导入走同一套严格反序列化；导出再导入的内容哈希和规范化字节均保持一致。仓库样例位于 `tests/godot/samples`，可用 `npm run samples` 重新生成。

### three.js 导入

```ts
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const { scene } = await new GLTFLoader().loadAsync('/garden-001.glb');
const collision = scene.getObjectByName('Collision-colonly');
const navigation = scene.getObjectByName('NavMesh-navmesh');
scene.traverse((object) => {
  console.log(object.name, object.userData); // glTF extras → userData
});

// 这两个节点是供物理/导航使用的网格，不需要显示时可隐藏。
if (collision) collision.visible = false;
if (navigation) navigation.visible = false;
```

GLTFLoader 只负责场景与数据回读，不会自动创建 three.js 物理或导航系统；本项目的 `CapsuleController` 直接遍历 `Collision-colonly` 对应的共享 `MeshData`。

### Godot 导入

支持下限为 **Godot 4.4**，依据该版本 [导入 3D 场景文档](https://docs.godotengine.org/en/4.4/tutorials/assets_pipeline/importing_3d_scenes/index.html)中的节点名后缀与 `extras` 约定；本仓库验收使用 Godot **4.7.2** 实测。

将 `.glb` 放入 Godot 工程并正常导入：

- `Collision-colonly` 由导入器生成 `StaticBody3D` 和非空 `ConcavePolygonShape3D`，节点本身不作为可见网格保留。
- `NavMesh-navmesh` 生成 `NavigationRegion3D`，包含非空导航顶点与多边形。
- glTF `extras` 可通过 `get_meta("extras")` 读取，语义 ID、连接关系、标记点和竖向端点不会丢失。
- `NavigationServer3D.map_get_path` 可在入口与非竖向目标之间查询路径。验收还会使用默认 `CharacterBody3D`、1.8m 高且半径 0.3m 的胶囊、45° 最大地面角和 3m/s 速度调用 `move_and_slide`，必须实际到达每个路径点；路径非空不算通过。
- 导航网格按 `WalkSurface` 生成中心收缩面和相连边过渡面。所有未连接边的水平净距均不小于 `agent.radius`，斜面高度按原四角插值；相邻过渡面使用一致端点，避免逐格偏移造成裂缝。单格通道两侧各收缩 0.3m 后仍保留 0.4m 宽导航面。

`npm run test:godot` 会在系统临时目录创建独立工程，生成 10 个通用 seed 和 6 个窄楼梯回归 seed，执行真实导入并检查碰撞、导航、extras、世界尺寸和逐目标路径，再由默认胶囊角色实际走完全部非竖向路径，结束后清理临时工程。Windows 默认使用任务环境的 Godot 安装位置；其他安装位置或平台通过 `GODOT_PATH` 指定可执行文件。设置 `GODOT_KEEP_TEMP=1` 可保留临时工程用于排查。

## 预览资源管理

预览按语义节点创建 three.js Mesh，几何体直接来自共享 `MeshData`；死区仍使用独立的红色共享材质。重建会遍历释放旧几何体和材质，不会累积 GPU 资源。不同 seed 使用的材质和节点数量可能不同，因此资源稳定性测试在同一布局上连续重建，避免把正常的场景差异误报为泄漏。

## 当前边界

- `src/app/example-layout.ts` 的手写场景仅用于核心序列化回归测试；网页预览展示真实生成结果。
- 本阶段不包含手动编辑；重新导入的载体是规范化 `layout.json`，不是从 GLB 反推 Layout。
- glTF 导航网格不能表达攀爬行为。梯子、竖井只保留视觉节点及 `endpoints` / `gridEndpoints`，Godot 路径验收会排除必须依靠它们到达的目标；游戏侧需要另行实现攀爬或传送逻辑。
- 导航网格按 Layout 的角色半径收缩开放边，但不包含跨区域 OffMeshLink、跳跃连接或任意凹多边形的完整轮廓偏移；游戏侧如需这些能力仍应另行配置。
- 漫游使用轻量重力胶囊，支持墙体、坡道、台阶和跳跃；不包含梯子的攀爬控制，也不作为生产级角色控制器。
