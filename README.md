# 箱庭白盒工具

面向 three.js 与 Godot 的真三维箱庭白盒工具。当前交付 M0–M2：严格 TypeScript 工程、确定性核心数据契约，以及带中文参数面板的 three.js 固定示例预览。

![箱庭白盒工具预览](docs/images/m0-m2-preview.png)

## 运行

要求 Node.js 22.12 或更高版本。

```bash
npm ci
npm run dev
```

打开终端显示的本地地址，默认是 `http://127.0.0.1:5173`。拖动左键旋转、滚轮缩放、右键平移；面板支持修改种子与网格尺寸、随机更换种子、重建预览和重置视角。

```bash
npm run typecheck  # 严格类型检查
npm test           # 核心契约与架构边界测试
npm run build      # 类型检查 + 生产构建
npm run test:preview  # 真实浏览器交互、资源稳定性检查与截图
```

`test:preview` 使用 Node.js 内置 WebSocket 和本机 Chrome/Edge 的 CDP，不安装额外浏览器依赖。它会自动启停独立的 Vite 与无头浏览器，检查全部中文标签，点击随机种子，连续重建 25 次并比较 GPU 资源计数，最后更新 `docs/images/m0-m2-preview.png`。

- 浏览器不在默认位置时，通过 `CHROME_PATH` 指定可执行文件。
- 默认使用端口 5187 和 9223；冲突时可用 `PREVIEW_PORT`、`CDP_PORT` 修改。
- 无头 Linux 环境需要自行提供可运行的 Chrome/Chromium；本项目不下载浏览器。

## 目录与依赖方向

```text
src/
├─ core/        # RNG、VoxelGrid、Layout、参数、坐标与 JSON 序列化
├─ generation/  # 后续：生成流水线
├─ validation/  # 后续：可达性校验
├─ meshing/     # 后续：引擎无关网格化
├─ export/      # 后续：three.js / glb / Godot 导出
└─ app/         # 当前 three.js 预览、固定示例与中文 UI
   └─ ui/       # 与参数 key 分离的中文标签
tests/          # Node 环境单元测试和架构边界检查
scripts/        # 无额外依赖的真实浏览器验收
```

依赖只能按 `core ← generation / validation / meshing ← export / app` 单向流动，`generation` 也可以依赖 `validation`。`core / generation / validation / meshing` 禁止导入 three、DOM API 和非确定性 API；`tests/architecture.test.ts` 会扫描这些目录，并用故意构造的违规源码验证检查本身会失败。

## 核心契约

### 单位与坐标

- 水平格 `cellSize = 1m`，垂直层 `layerHeight = 0.5m`。
- Y 轴向上、右手系，与 three.js、Godot 和 glTF 一致。
- `gridToWorld` / `worldToGrid` 是唯一坐标换算入口。格坐标指网格边界，格中心需要加 `0.5`。
- 体素线性索引为 `x + sizeX * (y + sizeY * z)`，即 x、y、z 顺序递增。

### 确定性随机流

`createRng(seed)` 提供 `next`、`nextUint32`、`int` 和 `fork(name)`。子流只由根 seed 与 fork 名称决定；父流或兄弟流消耗多少随机数都不会改变它。逻辑层不使用 `Math.random`、时间或浏览器随机源。

### 参数

`src/core/params.ts` 的 `PARAMETER_DEFINITIONS` 是默认值、范围、步长和校验的唯一来源。GUI 直接消费这份定义，中文文案独立放在 `src/app/ui/labels.zh-CN.ts`。

### Layout JSON 与 RLE

`DioramaLayout.version` 当前为 `1`，包含 seed、参数、单位、维度、体素、Zone、Connector、Marker、角色规格和校验摘要。Zone 的 `support` 明确区分 `ground` 与 `overhang`。

体素使用调色板 RLE：

```json
{
  "encoding": "rle",
  "kinds": ["empty", "platform", "cliff"],
  "data": "0*24,1*8,2*4,0*12"
}
```

每段是 `调色板索引*连续格子数`。反序列化是系统边界，会抛出带字段路径的错误，覆盖：

- JSON 语法错误、非对象根节点和版本不符；
- 非法维度、参数不一致、RLE 语法错误、调色板越界和解码长度不符；
- 未知体素、Zone support、Connector、方向和 Marker 枚举；
- 非法单位、重复元素 ID、失效 Zone 引用和角色参数。

`serializeLayout` 与 `deserializeLayout` 支持完整 Layout 往返，`encodeVoxels` / `decodeVoxels` 支持逐格一致往返。

## 预览资源管理

所有体素按元素类型使用 `InstancedMesh`，共享一份盒体几何体、一份标记几何体和固定材质表。重建只替换实例并释放旧 `InstancedMesh`，不会反复创建 geometry 或 material；HMR 销毁时会释放全部 GPU 资源、观察器和控制器。浏览器验收同时比较 geometry、material、shader program 和实例网格数量。

## 当前边界

- 示例 Layout 是手写的固定场景，包含多层平台、落地与悬挑 Zone、崖壁、坡道、台阶、桥、梯子、入口、目标点和兴趣点。
- 本阶段没有生成算法：修改 seed 只改变 Layout 的种子字段，不会生成不同地形；尺寸参数改变网格范围与示例居中位置。
- 示例中的 `validation.reachable` 是占位摘要，不代表已经运行可达性算法。
- 生成、可达性、贪心网格化、glb 导出和漫游分别属于后续里程碑。
