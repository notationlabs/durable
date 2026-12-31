---
"@notation/durable": minor
---

On Cloudflare, a delivery that runs outside the dispatcher can read and write only the steps of its own execution. The dispatcher refuses its other step calls. Before, the dispatcher checked only that the delivery's lease was current. Stores, starting workflows and waiting for other workflows work as before.
