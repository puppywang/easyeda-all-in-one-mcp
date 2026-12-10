# 真实器件替换与精确 PCB 同步

## API 能力边界

| API | 可修改的内容 | 不能据此声称的结果 |
| --- | --- | --- |
| sch_PrimitiveComponent.modify | 坐标、旋转、镜像、位号、uniqueId、BOM 字段，以及 symbol / footprint 选择 | 参数中没有 device；只改 supplierId 不会变成另一个真实库器件 |
| pcb_PrimitiveComponent.modify | 坐标、层、旋转、锁定、位号、uniqueId 和 BOM 字段 | 参数中没有 device / symbol / footprint，不能用它替换实际封装 |
| sch_PrimitiveComponent.create | 从关联库器件创建真实新实例 | 放在同一坐标不代表旧导线已经正确接到新引脚 |
| sch_SourcePrimitiveComponent.replace | 新版 Source API，按库 UUID 和库内器件名替换，并进行内部容差判定 | 文档标注 CLI、EDA v4.1.83 起；网页当前 SDK 是否开放，必须先核实 |

官方文档：

- [SCH modify](https://prodocs.lceda.cn/cn/api/reference/pro-api.sch_primitivecomponent.modify.html)
- [SCH modify options](https://prodocs.lceda.cn/cn/api/reference/pro-api.isch_primitivecomponentmodifyoptions.html)
- [PCB modify options](https://prodocs.lceda.cn/cn/api/reference/pro-api.ipcb_primitivecomponentmodifyoptions.html)
- [SCH create](https://prodocs.lceda.cn/cn/api/reference/pro-api.sch_primitivecomponent.create.html)
- [Source replace](https://prodocs.lceda.cn/cn/api/reference/pro-api.sch_sourceprimitivecomponent.replace.html)
- [Source replace options](https://prodocs.lceda.cn/en/api/reference/pro-api.isch_sourceprimitivecomponentreplaceoptions.html)

symbol / footprint 支持 {uuid, libraryUuid}；只用 name 会根据优先库路径解析，不适合要求确定来源的库存替换。文档把该能力描述为器件绑定多个符号/封装时的切换，没有承诺任意另一器件的旧符号都可直接使用。modify 返回后要重新 get()，其返回对象可能不是画布最新状态。

本 MCP 的 read-merge-write 会携带未显式指定的 BOM/uniqueId 字段，适合保持当前器件属性。真正换型号时，不能依赖旧 BOM 字段自动携带，应显式使用新器件的 manufacturer/manufacturerId/supplier/supplierId/name，并在操作后读回。

## 创建后的旋转归一化

USB Hub 现场 SDK 中，create(..., rotation=90, mirror=false) 后 getAll 读回 rotation=270，原来上下两脚的位置也随之反向；随后 modify({rotation:90}) 才得到真实 90。不能把 create 的传入角度直接作为结果回报。

sch_place_component 现在创建后重新 get()，显式 modify({x,y,rotation,mirror,...新器件身份/BOM字段})，再 get() 验证真实位姿、位号、uniqueId、BOM 和库对象引用。返回实际 rotation / mirror 及 poseVerified=true；不再只返回请求坐标。mirror 为新增可选入参，默认 false。

归一化或读回失败时，错误包含已创建的 primitiveId，不会自动再创建或删除。尤其是 modify 超时，第一遍写入可能已经完成，应检查该 primitive 后继续。

对应回归用模拟 SDK 重现 create 90→270、create 270→90、modify 返回旧对象、遗漏 BOM 字段会重置，以及修改后超时。工具只在 fresh get 的实际状态通过后报告 poseVerified。

## 使用通用旧符号保持既有导线

可验证的流程：

1. 记录旧实例的原始位姿、mirror、uniqueId、位号、symbol，以及每个引脚编号、功能和绝对坐标。
2. 用 lib_Device.getByLcscIds 查到的新器件创建候选实例，记录输入的原库 device UUID / libraryUuid，以及创建后的工程内 component 和 footprint UUID。
3. 若需要使用旧通用符号，只对候选设置 symbol。保留新器件自身 footprint 和完整 BOM 字段。
4. 重新 get()，确认候选的工程内 component UUID 与 footprint UUID 仍等于创建后的值；逐引脚比较编号、功能和绝对坐标，不能四舍五入后认定重合。
5. 验证封装确实来自目标库。坐标或引脚编号变化时需重接导线；不能只因引脚数量相同就沿用。
6. 确认候选通过后删除旧实例，再让候选继承旧位号与 uniqueId。不要在两个仍存在的实例上同时长期使用同一 uniqueId。
7. 保存原理图，执行精确 PCB 同步，再核对 PCB 的实际焊盘编号、几何、网名和位姿。

替换原理图器件和 PCB 导入并不是跨文档事务。遇到异常应停下读取现场状态；不要以重复 create 或重复导入作为恢复方式。

删除旧控制器并新增不同拓扑的电源器件属于删除和新增；新逻辑器件使用新的 uniqueId，旧导线、网络标签和 PCB 多余实例要同时核对，不能照搬旧元件的身份关系。

## 工程内 UUID 重映射

原库器件创建到工程后，编辑器可能给器件、符号、封装分配工程内部 UUID。USB Hub 的实际 SDK 中，输入的 32 位库 UUID 创建后变为 16 位工程 UUID，因此不能要求两个字符串相等。

可记录以下验证链：

- create 调用确实使用了目标新库 device；
- 创建后以及换 symbol 后，工程内 component / footprint 身份保持一致；
- 新的完整制造商型号、供应商编号正确；
- 导出的工程封装源 META.source 指向目标原库 footprint UUID 与 libraryUuid；
- 引脚与最终 PCB 焊盘几何符合所选封装。

本次现场中，sys_FileManager.getFootprintFileByFootprintUuid(localFootprintUuid, "project") 返回的库文件内，footprint2.json 的 source 和 .elibu META.source 都提供了原库 footprintUuid|libraryUuid。该发现来自 USB Hub 现场诊断，不能假设所有历史文件都有 source。lib_Device.get(localUuid, "project") 在同一 SDK 抛错，故没有将它作为唯一验证通路。

官方 [getProjectLibraryUuid](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_librarieslist.getprojectlibraryuuid.html) 与 [LIB_Device.get](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_device.get.html) 是可查询的入口，但 [ILIB_DeviceItem](https://prodocs.lceda.cn/cn/api/reference/pro-api.ilib_deviceitem.html) 没有公开原库 UUID 映射字段。

## 指定同步目标

从目标 board 的原理图页调用：

```json
{
  "name": "sch_update_to_pcb",
  "arguments": {
    "projectUuid": "expected-project-uuid",
    "pcbUuid": "expected-pcb-uuid",
    "autoConfirm": true,
    "waitMs": 3500,
    "openTimeoutMs": 45000
  }
}
```

工具按工程树核对活动原理图与目标 PCB 属于同一 board。若已在目标 PCB，调用使用该 board 已保存的原理图，并返回 schematicSaved=false；未保存的原理图修改需先在目标原理图上保存。

Source.replace 若可用，参数是 {projectId, schematicName, pageName, primitiveId, libraryUuid, name, branchUuid?}。Source API 不使用“当前页”隐式上下文，返回 ok 后前端网表/DRC 刷新还可能滞后；即时验证优先使用 Source get/getGeometry，或等待刷新后再查。
