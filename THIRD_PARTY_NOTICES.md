# Third-Party Notices

This document supplements the project's license. It does not replace the
license terms, notices, attribution requirements, or trademark policies of
the third-party projects and assets listed below.

## `@karinjs/template-react` style bridge

- Source: <https://github.com/KarinJS/template-react>
- Package reviewed: `@karinjs/template-react` `0.0.1-beta.5`
- Authors declared by the package: ikenxuan, KarinJS Team
- License declared by the package: MIT

`ktr/template/yunzai-base.css` is a modified local copy of the minimal style
bridge from `@karinjs/template-react/styles`. It connects HeroUI styles and
the class-driven dark variant to the poster build. The Yunzai runtime does not
depend on `@karinjs/template-react`. HeroUI itself remains subject to the
license distributed with the installed `@heroui/styles` package.

## Fonts

- Source of both font packages: <https://github.com/lobehub/lobe-assets>
- Author declared by both packages: LobeHub <i@lobehub.com>

The sans and monospaced faces are no longer checked into this repository. They
are installed from npm as regular `dependencies` and their stylesheets are read
from `node_modules` when a poster is rendered, so no font binary is copied into
the build output:

- `@lobehub/webfont-harmony-sans-sc` `1.0.0` supplies the HarmonyOS Sans SC
  faces. Its `package.json` declares `MIT`; the font binaries it ships are
  covered by the `LICENSE` file inside the package, the HarmonyOS Sans Fonts
  License Agreement (Copyright 2021 Huawei Device Co., Ltd.). That agreement
  requires a prominent notice stating that the fonts are used, so it is stated
  here: this project uses HarmonyOS Sans Fonts.
- `@lobehub/webfont-geist-mono` `1.0.0` supplies the Geist Mono faces used for
  monospaced text. Its `package.json` declares `MIT`; the font binaries it
  ships are covered by the `LICENSE` file inside the package, the SIL Open Font
  License, Version 1.1 (Copyright (c) 2023 Vercel, in collaboration with
  basement.studio).

The only font binaries still checked into this repository are the ones under
`ktr/font/bilifont/` and `ktr/font/fansmedal-num/`, which supply the existing
Bilibili-specific glyph and numeric faces. No standalone license text for those
assets was identified alongside them. Their names and locations are recorded
here for provenance only. Neither this notice nor the project's license grants
additional rights to those fonts; distributors must verify the applicable
upstream font terms before redistributing the binaries.

## Icons and brand marks

The migrated React templates import icon components from the installed npm
packages `lucide-react`, `@phosphor-icons/react`, and
`@icons-pack/react-simple-icons`. This migration does not copy those package
sources into the local font implementation. Each package remains governed by
the license and notices distributed with that package.

Simple Icons and other platform logos may represent third-party trademarks.
An open-source code or icon license does not grant trademark rights. Custom or
platform-specific images and SVGs already present in this repository are not
relicensed by this notice.
