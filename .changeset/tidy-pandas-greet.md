---
"eve": patch
---

Splits token usage on local trace spans: model and step spans now record `agent.usage.no_cache_input_tokens`, `agent.usage.cache_read_tokens`, and `agent.usage.cache_write_tokens` alongside the input/output totals when the provider reports detailed usage — cached tokens price differently, so the split makes cost attribution exact. Providers without detailed usage emit only the totals.
