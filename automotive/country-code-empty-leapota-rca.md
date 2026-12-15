---
title: 开机第 13 秒：一个空字符串如何让产线车连不上 LeapOTA Wi-Fi
date: 2026-12-15
summary: 产线 20 台车只有 2 台连得上 LeapOTA，重上电又偶尔恢复。顺着日志追下去，根因是开机第 13 秒的一次国家码读取：读不到就回落 CN，而 CN 的管制域恰好不扫描 LeapOTA 所在的 5GHz 信道。
tags: 国家码, WiFi 管制域, T-Box, 产线, 根因分析, 日志排查
---

某车型在萨拉戈萨产线下线时，需要连上产线的 LeapOTA Wi-Fi，才能进入工厂模式完成刷写。现场出现了一个很"玄"的现象：

- 同一批 20 台车，只有 2 台能扫到并连上 LeapOTA；
- 连不上的车并不是没有 Wi-Fi：日志里它们能扫到 20 多个 AP，甚至能同时扫到同一台路由器的 2.4G 和 5G；
- 重上电有时能恢复，而且"只断小电池"比"整车断电"更有效；
- 最后几台车都改用 U 盘刷写兜底。

这个问题表面看是 Wi-Fi，实际根因是一条只有几行的 Android 逻辑：**开机时 WiFi 只向 Telephony 读一次国家码，读不到就默默回落到默认值 CN，然后整个开机周期再也不重读。** 本文按"现象 → 机制 → 证据 → 因果链 → 为什么时好时坏 → 修复 → 验收"的顺序完整复盘。

## 1. 结论先行

| 问题 | 答案 |
|---|---|
| 为什么连不上 LeapOTA | WiFi 管制域停在 CN，5GHz 100–140 信道不在 CN 允许列表里，而 LeapOTA 从现象反推就在这段，车机扫描时直接跳过 |
| 为什么管制域是 CN | 开机时 WiFi 只向 Telephony 读一次国家码；那一刻 Modem 还没驻网，返回空串，Android 把空串视为无效，回落到 `mDefaultCountryCode = CN` |
| 为什么整轮都不恢复 | 这次读取只发生一次；之后 Modem 驻网成功、MCC 变成 214，WiFi 也不会重读、不会重下发，直到下次重启 |
| 为什么重上电有时好 | 断小电池只重启座舱，T-box 保持供电，Modem 的驻网状态还在；座舱起来后 WiFi 再读，就能拿到 `es` |
| 为什么偶尔有几台能连 | 要么 T-box 没断电；要么扫描恰好落在开机头十几秒驱动默认的 US 域窗口；要么 T-box 里存着上次在西班牙驻网留下的 214/es |
| 和 SIM 从 Vodafone 换 Movistar 有关吗 | 不是直接原因；换漫游伙伴会延长首次驻网时间，把"读不到"的概率放大，是放大器不是成因 |

一句话：**不是车坏了，是读国家码的动作发生在 Modem 醒来之前，而读不到时又用了一个错误的默认值 CN。**

## 2. 机制：WiFi 管制域是怎么定的

### 2.1 一次读取，一个默认值

Android 的 WiFi 管制域由 `WifiCountryCode` 管理，逻辑可以概括成三句话：

1. 构造时先设一个默认值：`mDefaultCountryCode = CN`（来自 `config_wifiDefaultCountryCode`）。
2. `WifiService` 启动时，向 `TelephonyManager.getNetworkCountryIso()` 读一次"网络国家"。
3. 读到合法值就下发；读到空串就当无效，直接下发默认值 CN。

这里有两个容易忽略的点：

- `getNetworkCountryIso()` 只认**网络国家**，必须驻网成功才有值；没驻网时返回空串，而不是返回 SIM 归属国。
- 读取只发生一次。原生 `WifiCountryCode` 没有监听 `ServiceState` / SIM 状态变化，后续网络变成 `es` 也不会重读。

```mermaid
flowchart TD
    A["整车上电 / WiFi 启动"] --> B["WifiService 构造 WifiCountryCode<br/>mDefaultCountryCode = CN"]
    B --> C["Reading country code from telephony<br/>整个开机周期只读这一次"]
    C --> D{"getNetworkCountryIso() 返回?"}
    D -->|"es"| E["setCountryCode(ES)"]
    D -->|"空串"| F["视为无效 → 用默认值 CN"]
    D -->|"cn"| F
    E --> G{"Supplicant 就绪?"}
    G -->|"否"| H["Failed: ISupplicantStaIface is null"]
    H --> I["约 1.7s 后重试"]
    I --> J["REGDOM-CHANGE alpha2=ES"]
    G -->|"是"| J
    F --> K["REGDOM-CHANGE alpha2=CN"]
    J --> L["扫描列表含 5GHz 100–140<br/>LeapOTA 可见 → 连上"]
    K --> M["扫描列表按 CN 裁剪<br/>不扫 100–140 → 扫不到 LeapOTA"]
    M --> N["本轮不再重读，直到下次重启"]
```

### 2.2 下发本身还有一个竞态

即使读到了 `es`，也不一定一次成功：WiFi 刚启动时 `wpa_supplicant` 可能还没就绪，`setCountryCode` 会报：

```text
E SupplicantStaIfaceHal: Can't call setCountryCode, ISupplicantStaIface is null
D WifiCountryCode: Failed to set country code to: ES
```

成功那台车是靠约 1.7 秒后的重试才把 ES 写进去的。如果那一次重试没有发生，就算读到了 `es` 也会失败。

### 2.3 CN 和 ES 到底差在哪

| 频段 | 信道 | 中国（CN） | 西班牙（ES） |
|---|---|---|---|
| 2.4 GHz | 1–13 | 允许 | 允许 |
| 5 GHz | 36–64 | 允许 | 允许 |
| 5 GHz | 100–140（5470–5725 MHz） | **不开放** | **允许（DFS）** |
| 5 GHz | 149–165 | 允许 | 不允许 |

关键在 100–140 这一段：CN 的管制域不开放，WiFi 扫描时不会去扫；如果 LeapOTA 正好落在这段，车机就永远看不到它。ES 允许这段，所以管制域一变成 ES，AP 立刻出现。

## 3. 日志证据：同一个动作，两种结局

### 3.1 失败现场

车 A 的 `local_0007` 会话：

```text
1970-01-01 08:00:10.215  D WifiCountryCode: mDefaultCountryCode CN
1970-01-01 08:00:13.214  D WifiCountryCode: Reading country code from telephony
1970-01-01 08:00:13.217  D WifiCountryCode: Set telephony country code to:
1970-01-01 08:00:13.217  D WifiCountryCode: updateCountryCode to CN
1970-01-01 08:00:13.226  I wpa_supplicant: wlan0: CTRL-EVENT-REGDOM-CHANGE init=USER type=COUNTRY alpha2=CN
1970-01-01 08:00:13.227  D WifiCountryCode: Succeeded to set country code to: CN
1970-01-01 08:00:13.657  I PhoneInterfaceManager: #### MCC: 460, Iso: cn
```

逐行读：

- `Set telephony country code to:` 冒号后为空 → Telephony 返回空串；
- 下一行 `updateCountryCode to CN` → 走了默认值兜底分支；
- `Succeeded to set country code to: CN` → 不是下发失败，而是"成功地把错的值写进去了"；
- 同一秒 `08:00:13.657` 才出现 `#### MCC: 460, Iso: cn`，说明 WiFi 读的时候 Telephony 还没值，读完才有——典型的早读竞态。

### 3.2 成功现场

车 A 断小电池后重新上电，`local_0002` 会话（10:23）：

```text
2026-12-10 10:23:08.161  D WifiCountryCode: Reading country code from telephony
2026-12-10 10:23:08.164  D WifiCountryCode: Set telephony country code to: es
2026-12-10 10:23:08.164  D WifiCountryCode: updateCountryCode to ES
2026-12-10 10:23:08.164  E SupplicantStaIfaceHal: Can't call setCountryCode, ISupplicantStaIface is null
2026-12-10 10:23:08.164  D WifiCountryCode: Failed to set country code to: ES
2026-12-10 10:23:09.841  D WifiCountryCode: updateCountryCode to ES
2026-12-10 10:23:09.846  I wpa_supplicant: wlan0: CTRL-EVENT-REGDOM-CHANGE init=USER type=COUNTRY alpha2=ES
2026-12-10 10:23:09.848  D WifiCountryCode: Succeeded to set country code to: ES
2026-12-10 10:23:11.565  I wpa_supplicant: wlan0: Trying to associate with SSID 'LeapOTA'
2026-12-10 10:23:11.700  I wpa_supplicant: wlan0: CTRL-EVENT-CONNECTED ...
```

- 这次读到了 `es`；
- 第一次下发失败（`ISupplicantStaIface is null`），1.7 秒后重试成功；
- 管制域切到 ES；
- 约 1.7 秒后开始关联，135 ms 后 `CONNECTED`。

```mermaid
sequenceDiagram
    autonumber
    participant W as WifiCountryCode
    participant T as Telephony
    participant S as wpa_supplicant
    participant O as OTA App
    participant A as LeapOTA AP
    Note over W: 开机 +13s，WiFi 启动
    W->>T: getNetworkCountryIso()
    T-->>W: 空串（Modem 未驻网）
    W->>W: 回落 mDefaultCountryCode = CN
    W->>S: setCountryCode(CN)
    S-->>W: Succeeded（成功写入了错的值）
    S->>S: REGDOM-CHANGE alpha2=CN
    Note over S,A: 扫描列表里没有 100–140，LeapOTA 不可见
    O->>S: connectToNetwork "LeapOTA" NONE
    S--xA: 5s 超时，循环 15 轮
```

```mermaid
sequenceDiagram
    autonumber
    participant W as WifiCountryCode
    participant T as Telephony
    participant S as wpa_supplicant
    participant A as LeapOTA AP
    Note over T: T-box 保持供电，Modem 已驻网
    W->>T: getNetworkCountryIso()
    T-->>W: es
    W->>S: setCountryCode(ES)
    S-->>W: Failed（ISupplicantStaIface is null）
    Note over W,S: 约 1.7s 后重试
    W->>S: setCountryCode(ES)
    S-->>W: Succeeded
    S->>S: REGDOM-CHANGE alpha2=ES
    S->>A: associate SSID LeapOTA（WPA_PSK）
    A-->>S: CONNECTED，135 ms
```

### 3.3 对比

| 观测点 | 失败会话 `local_0007` | 成功会话 `local_0002` |
|---|---|---|
| 读取时刻 | 08:00:13.214 | 10:23:08.161 |
| Telephony 返回 | 空串 | `es` |
| 下发值 | CN（默认值） | ES |
| 首次下发 | 成功 | 失败（supplicant null） |
| 重试 | 无 | 1.7 s 后成功 |
| REGDOM | `alpha2=CN` | `alpha2=ES` |
| 关联结果 | 扫不到 LeapOTA | 135 ms `CONNECTED` |

**差别只有一个：Reading 那一刻 `getNetworkCountryIso()` 返回什么。**

## 4. 完整因果链：为什么表现是"扫不到"

```mermaid
flowchart TD
    A["产线冷启动"] --> B{"T-box 是否随整车断电?"}
    B -->|"是：整车断电"| C["T-box 重启，RTC 丢失<br/>Modem 从零搜网"]
    B -->|"否：只断小电池"| D["T-box 保持供电<br/>Modem 驻网状态保留"]
    C --> E["开机 +13s<br/>WiFi 读国家码"]
    D --> E
    E --> F{"getNetworkCountryIso() 返回?"}
    F -->|"空串 / cn / 460"| G["回落 CN<br/>整轮锁死，不重读"]
    F -->|"es / 214"| H["下发 ES<br/>（可能需一次重试）"]
    G --> I["扫描跳过 5GHz 100–140<br/>LeapOTA 不可见"]
    H --> J["100–140 可扫<br/>LeapOTA 可见"]
    I --> K["securityType 退化为 NONE<br/>5s 超时 × 15 轮"]
    J --> L["WPA_PSK 关联<br/>135 ms 连上"]
    K --> M["U 盘刷写兜底"]
```

### 4.1 扫描清单：20 多个 AP 都在，唯独没有 LeapOTA

车 C 的 08:10 会话，6 分钟内扫到 21 个不同 SSID；车 D 的 12:56 会话扫到 24 个，其中同时出现：

```text
TP-Link_106B_5G
TP-Link_106B
```

同一台路由器的 2.4G 和 5G 都被扫到了，说明双频扫描本身完全正常。但 `fetchSecurity ssid:LeapOTA` 在两个会话里都是 **0 次**。

### 4.2 扫不到的直接后果：安全类型退化成 NONE

OTA App 的连接流程：

```text
fetchSecurity 等 LeapOTA 的 capabilities
  → 扫不到，securityType = null
  → addOrUpdateNetwork SSID "LeapOTA"
  → connectToNetwork "LeapOTA" NONE
  → 5 秒超时
  → 关开一次 WiFi，再来一轮
```

日志里 `connectToNetwork "LeapOTA"NONE` + `reconnect timeout ssid:LeapOTA` 循环了 15 轮；而成功车是 `"LeapOTA"WPA_PSK`，135 ms 关联成功。

这也是 OTA App 侧的一个次生缺陷：**扫不到 AP 时不应该退化成 NONE 去硬连一个 WPA2 AP**，应该判"AP 未发现"并重新扫描或提示。15 轮 × 5 秒的白等，只是把失败拖长。

## 5. 为什么"时好时坏"、为什么"重上电有时好"

### 5.1 三个变量

**变量一：Modem 有没有驻网。**

`getNetworkCountryIso()` 只在驻网后返回有效值。产线冷启动 + 厂房信号弱 + 漫游卡（IMSI 240-07）在西班牙要选 VPLMN、做 IMSI attach，30 秒到 2 分钟很正常；而 WiFi 在开机 +13 秒就读了。

**变量二：T-box 有没有跟着断电。**

- 整车断电：T-box 也重启，Modem 从零搜网，RTC 也丢，`LpTimeSync` 送给座舱的是默认时间 `2024-10-01 12:00:30`。
- 只断小电池：座舱重启，T-box 有 RTC / 纽扣电池保持供电，Modem 驻网状态保留，`LpTimeSync` 送的是真实时间。

车 A 的日志正好给出两组对照：

```text
成功那次：LpTimeSync: Time sync! Set time 2026-12-10 10:23:00
其余失败：LpTimeSync: Time sync! Set time 2024-10-01 12:00:30
```

**变量三：驱动 / 配置的默认域窗口。**

每台车开机时，`wpa_supplicant` 起来的第一刻驱动报的都是 `country=US (DFS-FCC)`（各车日志里出现 7~9 次），US 是包含 100–144 的。之后 `WifiCountryCode` 才把它推成 CN。也就是说，开机头十几秒存在一个"可扫窗口"。

```mermaid
flowchart LR
    A["t+0s<br/>supplicant 启动<br/>驱动默认 US (DFS-FCC)"] --> B["t+0 ~ 13s<br/>US 域窗口<br/>包含 100–144"]
    B --> C["t+13s<br/>WiFi 读国家码<br/>读到空串 → 下发 CN"]
    C --> D["t+13s 之后<br/>CN 域锁定<br/>直到下次重启"]
```

另外两处写死 CN：

```text
wpa_supplicant: country='CN'
nl80211: Regulatory information - country=CN
```

车 C / 车 D 的 supplicant 启动日志里同时出现这两行，等于配置文件和驱动默认双重锁死；即使 Java 层打补丁，也要先处理这里。

### 5.2 三台车对照

| 观测点 | 车 A 成功会话 | 车 B/C | 车 D（150359） |
|---|---|---|---|
| 管制域 | ES（1 次） | 全程 CN | 全程 CN |
| 开机首 MCC | 214/es（T-box 存活） | 460/cn 或 0 | 460/cn |
| `hasRegistered=true` | 有 | 0 次 | 0 次 |
| 扫到 LeapOTA | 是 | 否 | 否 |
| `connectToNetwork` | WPA_PSK | NONE | NONE |
| 结果 | 135 ms 连上 | 5s 超时 ×15 | 5s 超时 ×15 |

### 5.3 历史对照：10-28 / 11-24 为什么能连

| 包 | 开机首个 MCC | WiFi 读到 | REGDOM | 结果 |
|---|---|---|---|---|
| 10-28 | 214/es（RTC 跳变后 +1.6s） | es（+14s） | ES | +15.9s CONNECTED（171 ms） |
| 11-24 | 214/es（出现 10 次） | ES（首次失败，重试成功） | ES | 先关联成功，ES 后下发 |
| 12-10 车 A | 460/cn 或空 | 空串 → CN | CN | 失败 |
| 12-10 车 B/C/D | 460/cn 或 0 | 空串 / cn → CN | CN | 失败 |

关键细节：10-28 那次 MCC 214 出现在 `12:00:31.611`，而 T-box 第一次上报网络状态 `Topic_Recv_TBOX_NET` 在 `12:00:54.241`，晚了约 23 秒。开机 1.6 秒内 IVI 侧不可能自己完成搜网 + 驻网，所以这个 214 更可能是 T-box 保存的上一次驻网结果（SIM EF_LOCI 或系统持久化）。

这也解释了"历史值"的三种状态：

- 7 月：MCC `0 / Not found`（完全没网）→ 空 → CN；
- 10-28 / 11-24：`214/es`（在西班牙驻过网）→ ES → 能连；
- 12-10 新到一批：`460/cn`（国内下线测试留下的）→ CN → 必挂。

另外，11-24 那次的第一次关联（`12:00:40.452` CONNECTED）发生在 ES 下发（`12:00:48.272`）之前约 8 秒，当时驱动还是默认的 US 域；随后 App 关开 WiFi 触发重读，ES 才正式下发。这正好说明开机头十几秒的 US 窗口确实能扫到 LeapOTA。

而且两份历史包合计只有 2 个会话读到 es（各 1 个），其余 8 个会话同样是空串 → CN，只是没跑 OTA（`LeapOTA` 出现 0 次）。所以"之前没问题"更准确的说法是：**之前没试过，试的那一次恰好是 es。**

### 5.4 SIM 从 Vodafone 换到 Movistar 有关系吗

**不是直接原因，但可能是放大器。**

**证据一：座舱没有 SIM。** `PhoneInterfaceManager getIccId: No UICC` 在五台车的日志里分别出现 57~75 次；IVI 的国家码来自 T-box 上报，它读不到卡，也管不了卡。

**证据二：IMSI 是 240-07 的漫游卡。** `key:HW_IMSI value:240075712588052` / `...140`，MCC/MNC = 240-07（瑞典 Tele2 物联网卡）。换的是漫游伙伴 VPLMN，不是 SIM 归属 MCC；Vodafone（214-01）和 Movistar（214-07）的 MCC 都是 214，映射出来的 ISO 都是 `es`，换伙伴不会改变 ISO 取值。

**证据三：新卡确实能驻网。** 车 C 在 `08:10:32` 已经拿到：

```text
CarCtrl: Topic_Recv_TBOX_NET strLevel4g: 5
intzTimezone: ,nitz ddsCallback: 1,1,0
Settings.Global: mcc_code value = 214
intzTimezone: ,mcc ddsCallback: 214
```

同一台"连不上"的车，网络侧已经正确了。但同一会话里 WiFi 仍然 `alpha2=CN` ×15、`Reading country code` 0 次——网络后来对了，WiFi 不重读。

所以换卡的影响只可能在"首次 attach 耗时"：换 VPLMN 意味着 EF_OPL / steering 更新、HLR 重新开通、模块重新搜网。如果这让首次驻网从十几秒变成几分钟，就把原来的偶发失败放大成批量失败。**它是放大器，不是成因。**

## 6. 澄清几个流传的说法

| 说法 | 事实 |
|---|---|
| `mcc_code` 被设成 `000` | 不是。日志里 `000`、`214`、`460` 三种值都出现过；`000` 是 MCC=0 的格式化形态，和 WiFi 读到空串是同一件事的两种表现 |
| MCC 变化 460→0→214，但车机日志从没 214 | 错。成功车和车 C 都有 214；460 是 SIM / 上次注册记忆，214 是网络侧 |
| 历史值是 0 的车就正常 | 只有 214 能让 WiFi 读到 es；0 和 460 都落到 cn。区别是 460 还会把时区 / 地图 / AppStore 的 `vehicleCountry` 带成中国 |
| FCT 应用传空串导致 | 方向对一半：确实是空值在流，但问题在 `WifiCountryCode` 的空值兜底 + 只读一次，不是应用本身 |
| 换 SIM 卡是主因 | 不是，是放大器 |

## 7. 修复建议

1. **管制域按出厂销售区域下发（根治）。** WiFi 不应该依赖 Telephony 的一次性读取；Telephony 只做修正项。
2. **增加监听与重下发。** 监听 `ServiceState` / SIM 状态变化，收到有效 MCC/ISO 时重下发；空串时不要下发默认 CN，保持未定 + 退避重试，至少等到 supplicant 就绪。
3. **修 `ISupplicantStaIface is null` 竞态。** `setCountryCode` 失败必须带退避重试。
4. **去掉两处硬编码 CN。** `wpa_supplicant.conf` 的 `country='CN'`，以及驱动默认域（`nl80211: Regulatory information - country=CN`）。
5. **OTA App：扫不到不要用 NONE 硬连。** 判"AP 未发现"，重新扫描或提示。
6. **carcontrol：`mcc_code` 驻网后要回写 214。** 现在只在启动时写历史值，时区 / 地图 / AppStore 的 `siteType: china` 会继续错。
7. **产线临时规避。** 进工位前确认 `dumpsys wifi | grep -i country` 是 ES；或断小电池保 T-box 供电；或等 MCC 214 再刷；U 盘是最后兜底。

```mermaid
flowchart TD
    A["WiFi 启动 / 销售区域配置就绪"] --> B["读取出厂销售区域<br/>Telephony 国家码仅作修正"]
    B --> C{"国家码有效?"}
    C -->|"是"| D["下发对应管制域"]
    C -->|"否"| E["不下发默认值<br/>保持未定 + 退避重试"]
    E --> F["监听 ServiceState / SIM 状态"]
    F --> G["收到有效 MCC / ISO"]
    G --> D
    D --> H{"下发成功?"}
    H -->|"否（supplicant 未就绪）"| I["退避重试"]
    I --> D
    H -->|"是"| J["管制域生效"]
```

## 8. 现场 5 分钟判定与验收

### 8.1 命令与关键字

```bash
adb shell dumpsys wifi | grep -i country
adb shell settings get global mcc_code
```

```text
WifiCountryCode: Set telephony country code to:
WifiCountryCode: updateCountryCode to
wpa_supplicant: CTRL-EVENT-REGDOM-CHANGE init=USER type=COUNTRY alpha2=
PhoneInterfaceManager: #### MCC:
LpTimeSync: Time sync! Set time
```

### 8.2 判定表

| 观测 | 结论 |
|---|---|
| REGDOM `alpha2=ES` 且 MCC 214 | 有机会，继续等连接 |
| REGDOM `alpha2=CN` 且 MCC 460/0 | 必挂，直接 U 盘 |
| `LpTimeSync` 是 `2024-10-01 12:00:30` | T-box 也断电了，本轮必挂 |
| `LpTimeSync` 是真实日期 + MCC 214 | 有戏 |

### 8.3 还差最后一步（证据闭环）

日志能钉死"管制域 = CN"和"扫不到 LeapOTA"，但 AP 的具体信道号不在车机日志里。拿手机站在这台车旁边用 WiFi Analyzer 扫一下：

- LeapOTA 在 **100–140** → 定案，就是国家码；
- LeapOTA 在 2.4G 或 36–64 → 转查 AP 侧（距离、是否广播、是否只对特定车位开）。

不过在车 D 已经扫到 2.4G / 5G 双频 AP 的前提下，100–140 是最自洽的解释。

### 8.4 验收标准

- 工厂模式下 `dumpsys wifi | grep -i country` 为 **ES**；
- 同一台车连续 **5 次冷启动**全部为 ES（5/5）。

## 9. 经验总结

1. **"偶发"先找时序，再找功能。** 本案里 WiFi 读国家码（+13s）和 Modem 驻网（30s~2min）的先后，就是全部。
2. **"只读一次 + 静默兜底"是危险设计。** 兜底值 CN 不是"安全默认"，它直接改变了射频行为。
3. **默认值不等于有效值。** 空串应该表示"还不知道"，而不是"就当在中国"。
4. **区分症状和根因。** `mcc_code=460` 是症状，不是 WiFi 连不上的直接原因；真正的原因是 WiFi 只读一次且不重读。
5. **用成功案例对照失败案例。** 一张成功 / 失败对照表，比十页失败日志更有说服力。
6. **环境变化往往是放大器。** 换 SIM 卡、换工位、信号强弱，会改变命中率，但不会创造新 bug。

如果这篇文章只能留下一句话：**不要让一个空字符串，悄悄变成一个国家码。**
