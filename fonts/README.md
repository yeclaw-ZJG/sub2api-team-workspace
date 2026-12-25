**源头中转 [yeclaw.cc](https://www.yeclaw.cc/?aff=NQ7VQ4Q8)**

# 中文 PDF 字体

对话服务通过只读目录 `/fonts` 加载随附的 Noto Sans CJK SC Bold 静态字体。字体未作改动，许可见本目录的 `OFL.txt`。

- 字体文件为 `NotoSansCJKsc-Bold.otf`，项目为 Noto CJK。
- 原始文件来自 [Noto CJK 官方仓库](https://github.com/notofonts/noto-cjk/tree/main/Sans/OTF/SimplifiedChinese)。
- 字体 SHA256 为 `b5f0d1a190a7f9b43c310a8850630af12553df32c4c050543f9059732d9b4c0a`。
- 如需另配字体，使用具有相应许可、可供容器读取的单字体 TTF 或 OTF 文件，修改 `compose.yaml` 中的 `PDF_FONT_PATH` 后执行 `python3 deploy.py up`。
