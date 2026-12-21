---
description: Generate images with the agent into this project. Usage: /grayt-bridge:image <brief>
argument-hint: "<what to draw, and optionally count/style/size>"
---

Use the grayt-bridge skill. Call `bridge_image` for the current project folder with this brief,
picking count, style, asset preset and target size from what the user wrote. Wait for it, open
each image, check it against the brief, record the review, and show the user the file paths.

Brief: $ARGUMENTS
