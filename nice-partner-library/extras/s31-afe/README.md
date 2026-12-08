# ESP32-S31 Arduino 声学库的来源与重建

NicePartner 的 `src/esp32s31/libNicePartnerS31AFE.a` 是 Arduino 的目标专用混合库。使用者安装 NicePartner 和 Arduino-ESP32 4.0.0 后，可直接编译 VoiceStarter。Arduino 根据 `build.mcu=esp32s31` 选择该归档。P4 使用其 Arduino 板包提供的声学实现。

| 部件 | 版本 | 用途 |
| --- | --- | --- |
| Espressif ESP-SR | 2.6.2 | S31 目标的官方 WakeNet、AEC、VAD、降噪及声学前端对象，前端公开头文件和模型加载器 |
| Espressif ESP-DL | 3.3.13 | 声学网络所需推理算子和官方 FlatBuffers 模型读取器 |
| Espressif dl_fft | 0.8.0 | 实数 FFT 和相关目标优化例程 |
| Arduino-ESP32 | 4.0.0 | ESP32-S31 目标的 SDK 配置、FreeRTOS 和 newlib ABI |

`objects.json` 记录前端及模型需要的上游对象和源文件。`generated/` 是该版本 ESP-DL 按语音算子集生成的编译配置和注册表。`build.py` 使用官方 Arduino S31 编译参数重新编译 ESP-SR 模型加载器、ESP-DL 和 dl_fft 的开放源文件，再和厂商提供的目标对象合并。标准错误流适配位于 `src/NicePartnerAcoustic.cpp`。S31 二进制对应 Arduino-ESP32 4.0.0，变更板包 ABI 时需要重新构建和验证。

维护者从 Espressif 组件注册表取得表中三个指定版本，放入同一目录中的 `espressif__esp-sr`、`espressif__esp-dl` 和 `espressif__dl_fft`。脚本检查注册表的组件摘要，然后使用 Arduino 板包安装的工具链。

```powershell
python extras/s31-afe/build.py --components E:\components --sdk E:\Arduino15\packages\esp32\tools\esp32s31-libs\4.0.0 --bin E:\Arduino15\packages\esp32\tools\esp-rv32\2512\bin
python extras/pack_wake_model.py src/wn9_hiesp.bin --source E:\components\espressif__esp-sr
```

ESP-SR 包括固件里的 `wn9_hiesp.bin`，适用随附的 [Espressif MIT 许可](esp-sr-LICENSE.txt)，用于 Espressif 产品。ESP-DL 和同仓库的 dl_fft 使用 [MIT 许可](esp-dl-LICENSE.txt)。上游源码见 [ESP-SR](https://github.com/espressif/esp-sr/tree/bb552f1a559396a17681299cb3e199a0f1a4520a)、[ESP-DL](https://github.com/espressif/esp-dl/tree/6d3c4da1087d35916858dd0f9b3e9d6a85186e11) 和 [dl_fft](https://github.com/espressif/esp-dl/tree/1ab1e264d4270bfad6a45760ea19273dca0cedfc/tools/dl_fft)。
