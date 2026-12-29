---
"@notation/durable": minor
---

This version no longer migrates Durable Objects from version 0.12 or earlier. If one of those versions was the last to open a Durable Object, the object throws an error when it starts, and its data stays as it was. Before you upgrade, deploy version 0.13 and let every Durable Object start on it. If you see the error, deploy version 0.13 again.
