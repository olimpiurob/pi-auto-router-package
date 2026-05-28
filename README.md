# pi-auto-router

Pi package that automatically routes each prompt to a configured model and thinking level.

It supports:

- rule-based routing
- LLM classifier routing
- hybrid routing
- manual prompt overrides
- notify-only audit mode

## Install

From a local checkout:

```bash
pi install /absolute/path/to/pi-auto-router-package
```

Or try without installing:

```bash
pi -e /absolute/path/to/pi-auto-router-package
```

Restart Pi or run:

```text
/reload
```

## Configure

Optional user config file:

```text
~/.pi/agent/auto-router.json
```

Start from `auto-router.example.json`:

```bash
cp auto-router.example.json ~/.pi/agent/auto-router.json
```

If no config file exists, built-in defaults are used.

## Commands

```text
/auto-router status
/auto-router test <prompt>
/auto-router on
/auto-router off
/auto-router reload
/auto-router mode enforce
/auto-router mode notify-only
/auto-router strategy rules
/auto-router strategy llm
/auto-router strategy hybrid
```

## Manual overrides

Prefix a prompt to force routing:

```text
low: summarize this file
medium: debug this failing test
high: design a migration strategy
```

The prefix is stripped before the prompt is sent to the main model.

## Strategies

- `rules`: only keyword/regex rules
- `llm`: asks a classifier model first
- `hybrid`: manual prefixes and strong rules win; classifier handles ambiguous/default prompts

## Example config

```json
{
  "enabled": true,
  "notify": true,
  "mode": "enforce",
  "confirmHigh": false,
  "strategy": "hybrid",
  "classifier": {
    "enabled": true,
    "model": "openai-codex/gpt-5.5",
    "thinking": "minimal",
    "confidenceThreshold": 0.65,
    "includeRecentMessages": 6,
    "timeoutMs": 20000
  },
  "profiles": {
    "low": { "model": "openai-codex/gpt-5.5", "thinking": "low" },
    "medium": { "model": "openai-codex/gpt-5.5", "thinking": "medium" },
    "high": { "model": "openai-codex/gpt-5.5", "thinking": "high" }
  }
}
```

## Notes

The LLM classifier invokes a nested `pi -p` process with extensions/skills/context disabled to avoid recursion.

Configure models in `~/.pi/agent/auto-router.json` to match models available on your machine.
