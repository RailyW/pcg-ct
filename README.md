# 箱庭白盒工具

面向 three.js 与 Godot 的真三维锁钥箱庭白盒工具。生成器先构造循环 MissionGraph，再把任务节点嵌入多层三维空间；最终体素、预览、胶囊漫游、GLB 和 Godot 使用同一份 Layout v2 锁钥语义。

| 动线叠加层 | Boss Keys 风格锁钥图 |
| --- | --- |
| ![关键路径、钥匙门、近路与单向落下](docs/images/v2-overlay.png) | ![按 stage 排列的锁钥任务图](docs/images/v2-lock-panel.png) |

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

打开终端显示的本地地址，默认是 `http://127.0.0.1:5173`。拖动左键旋转、滚轮缩放、右键平移。面板可以修改种子、地图尺寸、循环模式、钥匙门、近路、竖直叠放、高度档数、高差、通道宽度和补救上限；每次修改都会重新生成并校验地图。

「中文风格预设」提供江南庭院、云上花园、山城梯田三组参数。点击「导出 GLB（含碰撞与导航）」或「导出 layout.json」下载当前场景；「重新导入 layout.json」可载入此前导出的 JSON，不重新生成随机布局。Layout v1 和包含未知字段的 JSON 会被明确拒绝。

「显示动线叠加层」按 stage 为关键路径着色，高亮同色钥匙与门，并用箭头表示近路和单向落下。「显示锁钥图」直接使用 `mission` 与 `validation.progression`：纵轴为推进 stage，菱形为钥匙、方块为门，同色表示配对，虚线表示近路。

「进入胶囊漫游」使用 Layout 中默认高 1.8m、半径 0.3m 的角色胶囊，视野切换为 72°：WASD 移动、空格跳跃；进入梯子或竖井格后，W/S 上下攀爬，空格向后脱离；ESC 退出并恢复 42° 轨道相机。视角俯仰限制为 ±85°。浏览器允许 Pointer Lock 时直接移动鼠标观察；无头浏览器或嵌入页拒绝 Pointer Lock 时，使用左键拖动视角，键盘移动仍然可用。掉出场景会回到最后连续安全着地超过 0.2 秒的位置。

- 距钥匙 0.8m 内自动拾取，HUD 显示不消耗的彩色钥匙库存。
- 持有对应钥匙时，门变为半透明且其独立碰撞子集停用。
- 近路门只能从 `shortcut.opensFrom` 一侧开启；开启后双向通行。
- 门与封锁墙分别有独立碰撞数据，门锁状态不会改变其他静态碰撞。
- 浏览器任务验收使用真实 WASD、空格和梯子输入，依次完成捡钥匙、开门和到达目标。

```bash
npm run typecheck       # 严格类型检查
npm test                # 单元、架构、批量种子、网格、导出与胶囊测试
npm run build           # 类型检查 + 生产构建
npm run samples         # 更新 tests/godot/samples 中的 GLB 与 Layout 样例
npm run test:godot      # 10 个通用 seed + 6 个窄楼梯 seed 的 Godot 验收
npm run test:preview    # 真实浏览器交互、锁钥任务、资源稳定性与截图验收
npm run test:acceptance # 多 seed 导出验收：碰撞导航、共享边导航、导航内缩
npm run test:scale      # 大规模 seed 统计，输出 SCALE_REPORT
```

如需查看批量种子统计和测试机器信息：

```bash
npm test -- --reporter=verbose
```

`test:preview` 使用 Node.js 内置 WebSocket 和本机 Chrome/Edge 的 CDP，不安装额外浏览器依赖。它会自动启停独立的 Vite 与浏览器，检查中文标签、随机种子、JSON 字节往返和连续 8 次完整 Worker + Three.js 重建后的 GPU 资源计数。漫游验收通过真实鼠标与键盘输入检查 yaw/pitch、移动方向、逐帧相机位置、跳跃、坡道、梯子、钥匙库存、门碰撞与任务终点，并刷新 `docs/images/` 中的预览和漫游截图。

- 浏览器不在默认位置时，通过 `CHROME_PATH` 指定可执行文件。
- 默认使用端口 5187 和 9333；冲突时可用 `PREVIEW_PORT`、`CDP_PORT` 修改。
- `PREVIEW_HEADED=1 npm run test:preview` 使用非 headless Chrome 实测 Pointer Lock；默认无头模式强制覆盖左键拖动回退路径。
- `PREVIEW_TRACE=1` 可输出任务 waypoint 诊断；`PREVIEW_MISSION_TIMEOUT_MS` 可调整软件渲染环境下的任务时限。
- 无头 Linux 环境需要自行提供可运行的 Chrome/Chromium；本项目不下载浏览器。

## 生成流水线

`generateDiorama(seed, params)` 返回 Layout、最终校验报告、diagnostics 和逐 Pass 快照。各 Pass 使用独立的命名随机流；同一 seed 与参数得到逐字节相同的 Layout，修改后续 Pass 的参数不会改写更早 Pass 的输出。

| Pass | 职责 |
| --- | --- |
| `footprint` | 生成带随机边缘的岛屿轮廓与底座。 |
| `plan` | 用 `lockKey`、`shortcutLoop`、`vista`、`altRoute` 四种注册模式改写循环 MissionGraph；按 key-level 规则放置钥匙、门和单向落下。 |
| `embed` | 把任务节点分配到 6 格 plot 的 tier 槽位；以 tier 约束、MRV/前向检查、竖直重叠、紧凑度和连接长度评分求三维嵌入。失败时按规格简化可选模式，不抛出异常。 |
| `solidify` | 落地 Zone 填到底座，悬空 Zone 保留板厚；形成最终 Zone 的实体和站立净空。 |
| `realize` | 按关键锁钥边或生成树两种确定性顺序实现桥、坡道、台阶、梯子、竖井和 drop；使用快照重试避障路由，优先保留没有死 Zone 的候选。 |
| `shortcuts` | 用 Brogue 式步行距离收益补全单侧近路；移除不能至少缩短一半步行距离的近路。 |
| `seal` | 根据宽松行走图的绕锁边，在锁区周边、顶板和跳跃轨迹上补 `wall`，同时保留门、Connector、Marker 与关键路径净空。 |
| `markers` | 放置入口、任务目标、彩色钥匙和兴趣点；候选位置使用稳定全序，保证跨 JS 引擎一致。 |
| `validate` | 从最终体素重新计算推进过程；必要时有限次修复不可达 Zone，并检查全部锁钥不变量。不可实现的可选边以 diagnostic 记录。 |

### 参数

参数默认值、范围和步长只定义在 `src/core/params.ts`，生成器与 GUI 共用。中文参数名和分组名独立放在 `src/app/ui/labels.zh-CN.ts`。

| key | 默认 | 范围 | 含义 |
| --- | ---: | --- | --- |
| `width` / `depth` | 32 / 32 | 24–48 | 水平格数，每格 1m。 |
| `heightLayers` | 24 | 16–40 | 垂直层数，每层 0.5m。 |
| `edgeRoughness` | 1 | 0–2 | 底座轮廓粗糙度。 |
| `cycleCount` | 3 | 1–6 | 应用的循环任务模式数量。 |
| `lockCount` | 2 | 0–4 | 目标钥匙门数量，不超过可实现的 lockKey 模式数。 |
| `shortcutCount` | 2 | 0–4 | Brogue 式补全近路数量。 |
| `verticality` | 2 | 0–3 | 三维嵌入的竖直叠放评分权重。 |
| `tierCount` | 4 | 3–6 | 最大高度档数。 |
| `heightStepLayers` | 2 | 1–3 | 嵌入评分使用的高度档步长。 |
| `cliffInset` | 0 | 0–1 | 崖体内收量。 |
| `connectorWidth` | 2 | 1–2 | 通道最大宽度；受限路段可缩为单格。 |
| `poiCount` | 2 | 1–3 | 兴趣点数量。 |
| `maxRepairConnections` | 4 | 0–8 | 最终校验允许的补救连接上限。 |

批量验收覆盖 200 个默认 seed 和 300 组全范围参数组合，要求零异常、最终可解并满足锁钥不变量。默认 seed 还断言实际锁数符合率、圈复杂度、竖直重叠率、近路收益和关键路径占比的中位数阈值。

## 可解与不可绕锁契约

校验器只从最终体素和语义门状态建立两张图，不信任生成阶段的中间连接关系。

- **G_min（严格图）**：包含可靠的步行、坡道、台阶、梯子、竖井和受限跳跃，用于证明可解。跨 Zone 的可靠动线必须有声明的 Connector。
- **G_max（宽松图）**：按同一 `AgentSpec` 高估跳跃距离和下落能力，用于寻找可能的绕锁入口。保守的 G_max 误报只会增加封墙，不会放过真实漏洞。

推进求解是单调不动点：flood fill → 拾取已到达钥匙 → 打开对应门 → 开启已到达开门侧的近路 → 重复直到不再变化。`ProgressionReport` 记录每格 stage、钥匙顺序、关键路径、各 Zone stage 和结构指标。

每次最终校验检查五条不变量：

1. 入口按实际拾钥匙、开门顺序可以到达目标。
2. 不持有对应钥匙时，即使使用 G_max 也不能进入锁后区域。
3. 每条单向边在通过时已开启的门的条件下，都能走回来源，不存在单向陷阱。
4. 每把钥匙都能在自己的锁之前取得；该条件同时有独立反例测试。
5. 每条近路至少把两端步行距离缩短一半。

水平 Connector 的 `cells` 是支撑体素，行走表面位于其上方一格；梯子与竖井的 `cells` 是攀爬格；`drop` 是单向落下的语义提示，不生成实体。Marker 使用站在支撑体素上方的空格坐标。

## Layout v2

`DioramaLayout.version` 当前为 `2`。相比 v1，主要契约包括：

- `Zone.role` 与 `Zone.stage` 对应 MissionGraph 节点和推进阶段。
- `Connector.traversal` 为 `both | oneWay`；可选 `lockId` 和 `shortcut.opensFrom` 表达钥匙门与单侧近路；`kind` 新增 `drop`。
- `locks` 保存 `id`、`keyId`、`color`、`connectorId` 和门体素 `cells`。
- `Marker.kind` 新增 `key`，钥匙标记带 `keyId`。
- `AgentSpec` 新增 `jumpLayers`、`maxDropLayers`、`jumpHeight`、`moveSpeed` 和 `gravity`。
- `mission` 保存完整 MissionGraph；`validation.progression` 保存不动点求解结果与结构指标。
- `VOXEL_KINDS` 新增 `door` 和 `wall`。

体素使用调色板 RLE：

```json
{
  "encoding": "rle",
  "kinds": ["empty", "platform", "door", "wall"],
  "data": "0*24,1*8,2*4,3*4,0*12"
}
```

每段是 `调色板索引*连续格子数`。反序列化会抛出带字段路径的错误；任意对象层级的未知字段都会被拒绝。校验覆盖 JSON 语法、版本、维度、参数、RLE、枚举、元素 ID、锁钥引用和角色参数。序列化统一对象键顺序和 RLE 形式，内容相同的输入得到逐字节相同的 JSON。

## 网格与导出

`buildDioramaMesh(layout)` 返回引擎无关的 `DioramaMesh`。预览、GLB 导出和漫游共用这一份结果。视觉网格先剔除被实体遮挡的面，再按共面、同高度的相邻矩形贪心合并；坡面和非共面四边形单独剖分。碰撞与导航的可行走面由同一组 `WalkSurface` 计算，不复用贪心合并后的视觉网格；导航再按角色半径处理开放边。门洞在导航中保持可通行，运行时能否通过由独立门碰撞决定。

GLB 保留语义层级：

```text
Diorama_<seed>
├─ Base
├─ Zone_<n>
│  ├─ Zone_<n>_Floor
│  └─ Zone_<n>_Cliff
├─ Bridge_<n> / Ramp_<n> / Stair_<n> / Ladder_<n> / Shaft_<n>
├─ Door_<n> / Door_<n>-colonly
├─ Wall_<n>
├─ Markers
│  └─ Marker_Entrance / Marker_Goal / Marker_Key_<n> / Marker_Poi_<n>
├─ Collision-colonly
└─ NavMesh-navmesh
```

元素 `extras` 至少包含 `kind` 和 `id`。`Door_<n>` 另有 `lockId`、`keyId`、`connectorId` 和 `gridCells`；近路门另有 `opensFrom`。`Wall_<n>` 是独立封墙语义节点。Connector 另有 `from`、`to`，Zone 子节点另有 `zoneId`，Marker 另有 `gridPosition`。梯子和竖井的 `endpoints`、`gridEndpoints` 分别记录世界坐标与格坐标端点。

`exportDioramaGlb(layout, bundle?)` 输出二进制 GLB 的 `Uint8Array`，`exportLayoutJson(layout)` 输出规范化 JSON。网页 JSON 导入与导出使用同一套严格序列化；仓库样例位于 `tests/godot/samples`，可用 `npm run samples` 重新生成。

### three.js 导入

```ts
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const { scene } = await new GLTFLoader().loadAsync('/garden-001.glb');
const collision = scene.getObjectByName('Collision-colonly');
const navigation = scene.getObjectByName('NavMesh-navmesh');
scene.traverse((object) => {
  console.log(object.name, object.userData); // glTF extras → userData
});

if (collision) collision.visible = false;
if (navigation) navigation.visible = false;
```

GLTFLoader 只负责场景与数据回读，不会自动创建物理、导航或门锁系统。本项目的 `CapsuleController` 使用共享 `MeshData` 和 `CollisionWorld` 管理静态、墙体与逐门碰撞子集。

### Godot 导入

支持下限为 **Godot 4.4**，本仓库验收使用 Godot **4.7.2** 实测。

- `Collision-colonly` 由导入器生成 `StaticBody3D` 和非空 `ConcavePolygonShape3D`。
- `NavMesh-navmesh` 生成 `NavigationRegion3D`，包含非空导航顶点与多边形。
- glTF `extras` 可通过 `get_meta("extras")` 读取。门被 Godot 重命名后，应按 extras 的 `lockId` / `connectorId` 查找，不要依赖显示节点名。
- `NavigationServer3D.map_get_path` 可查询非竖向路径；验收还使用默认 `CharacterBody3D` 胶囊实际走完全部目标路径，路径非空本身不算通过。

`npm run test:godot` 会在系统临时目录创建独立工程，生成 10 个通用 seed 和 6 个窄楼梯回归 seed，执行真实导入并检查碰撞、导航、门/墙 extras、世界尺寸和逐目标路径。Windows 默认使用任务环境的 Godot 安装位置；其他安装位置或平台通过 `GODOT_PATH` 指定。设置 `GODOT_KEEP_TEMP=1` 可保留临时工程。

## 目录与依赖方向

```text
src/
├─ core/        # RNG、VoxelGrid、MissionGraph、Layout v2、参数与序列化
├─ generation/  # 九个确定性 Pass、任务模式、三维嵌入与流水线快照
├─ validation/  # G_min / G_max、推进不动点、绕锁与陷阱校验
├─ meshing/     # 引擎无关 MeshData、门墙节点、贪心网格与行走表面
├─ export/      # three.js Object3D、GLB 与规范化 Layout JSON 导出
└─ app/         # 预览、动线叠加层、锁钥图、中文 UI 与胶囊漫游
tests/          # 单元、反例、批量种子、导航、导出、漫游与 Godot 验收
scripts/        # 样例生成、真实浏览器与 Godot 验收
```

依赖只能按 `core ← generation / validation / meshing ← export / app` 单向流动，`generation` 也可以依赖 `validation`。`core / generation / validation / meshing` 只允许相对路径导入，禁止 three、其他外部包、DOM、crypto 和非确定性 API，也禁止动态 `import()` 与 `require()`；`tests/architecture.test.ts` 会扫描这些目录。

## 当前边界

- `src/app/example-layout.ts` 的手写场景仅用于核心序列化回归测试；网页预览展示真实生成结果。
- 本阶段不包含手动编辑；重新导入的载体是规范化 `layout.json`，不是从 GLB 反推 Layout。
- glTF 导航网格不能表达攀爬、跳跃或 drop 行为。梯子、竖井保留视觉节点及端点，Godot 路径验收排除必须依靠它们到达的目标；游戏侧需要另行实现对应控制。
- 漫游是验收用轻量胶囊控制器，不作为生产级角色控制器。生产项目仍需按自身角色系统消费钥匙、门、近路和墙体碰撞子集。
