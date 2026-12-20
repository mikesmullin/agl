# 👼 Another Generative Language (AnGeL)

Runs tool-using language model agents and typed decision loops from Bun JavaScript.

Agents that rely on prose prompts drift from the required output shape, need constant supervision and are hard to use beside deterministic code. Long instruction files do not solve this: each extra turn can lose the trail, change the format or return a result that fails in repeat workflows and unattended loops.

### System Two: Large Language Model (LLM)

AGL solves all of that with **structured output**. The `output_tool` JSON schema forces the model to answer through a typed tool call, so `agent.run()` returns fields your code can branch on directly. This idea was inspired by [Pydantic AI](https://ai.pydantic.dev/). Tools, streaming, retries, timeouts and retained history are available when needed. 

### System One: Decision model

Optionally, you may also utilize our `Decider` loop, which is a Jev-like agent, to choose ("classify") between typed questions, and then follow a deterministic state machine to produce replayable traces. It also supports fork and drift detection. As an example use-case, we've included a small incident-response scenario, driven by simple fixtures (incident snapshots, runbooks, and a severity rubric) -- which could become a real-life professional benchmark for hill-climbing RSI. 

## Dependencies

Routing, model catalogs and API keys were moved out to a separate AI Gateway (`aigw`) project, of which `agl-ai` is now just a thin client.

## Quick Start

```sh
# run an example agent against an AI Gateway on localhost:1234
bun src/agents/home.mjs 'turn off desk light'

# run the incident-response benchmark demo
bun demo/investigator.mjs
```

👉 See the [documentation](https://mikesmullin.github.io/agl/) for structured output examples, the API, and a gentle introduction to all features.

## References

- [aigw](https://github.com/mikesmullin/aigw)
- [agl-agents](https://github.com/mikesmullin/agl-agents)
- [agl-rs](https://github.com/mikesmullin/agl)
