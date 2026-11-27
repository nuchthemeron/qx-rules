# qx-rules

Quantumult X 自用分流规则。只放域名规则，按策略分文件夹，一个文件对应一个策略（QX 的 force-policy 按整个文件生效）。

## 规则一览

| 文件 | 策略 (force-policy) | 放在哪条上游规则之前 | 用途 |
|---|---|---|---|
| reject/bilibili.list | reject | BiliBili | 拦截 PCDN，让 B 站走自家 CDN 播放更快；顺带拦截统计回传 |
| reject/apple-update-block.list | reject | Apple（配置里只对 Mac 生效） | 拦截 Apple 系统更新 |
| proxy/apple-intelligence.list | 美国节点 | Apple | Apple Intelligence 与 Siri AI 走美国出口 |
| direct/cn-fix.list | direct | TikTok | 纠正上游分错的国内域名 |

## 约定

- 文件只写 `HOST-SUFFIX,域名` 这类条目，不写策略名，去向由配置里的 force-policy 决定。
- 每个文件开头注释写明：用途、策略、位置、原因。新增条目时在上方注释原因和日期。
- 域名规则和 IP 规则分开放，避免 IP 规则触发 DNS 解析。
- QX 匹配顺序：本地规则 > 远程规则 > final。远程规则之间按配置里的先后顺序匹配（「分流匹配优化」已关闭；开启后会改为按类型优先，HOST > HOST-SUFFIX > KEYWORD）。
- 不用 inserted-resource。每个文件只要排在它要压过的那条上游规则前面即可，位置见下表和各文件开头的注释。
- 零散的个别规则留在本地 filter_local，成段的才放进仓库。

## 引用方式

按上表放到对应上游规则的前面。设备限制（require-devices）和具体节点名只写在本地配置里，不进仓库。

```
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/reject/bilibili.list, tag=B站PCDN拦截, force-policy=reject, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/reject/apple-update-block.list, tag=apple-update-block, force-policy=reject, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/direct/cn-fix.list, tag=cn-fix, force-policy=direct, update-interval=604800, enabled=true
https://raw.githubusercontent.com/nuchthemeron/qx-rules/main/proxy/apple-intelligence.list, tag=Apple Intelligence, force-policy=<美国节点策略>, update-interval=604800, enabled=true
```
