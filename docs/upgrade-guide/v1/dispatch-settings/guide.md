# Dispatch governance moved into Settings (v1)

P1 wired BotmuxExecutor dispatch config through provisional environment variables. P4 moves it into the hot-reload
`Settings` schema (`settings.dispatch.botmux` + `policy.sources`), so a change takes effect through `store.settings()`
without restarting the host (009 §5.7 / §8 P4).

## Environment variable → Settings field

| P1 env-var | P4 Settings field |
|---|---|
| `BOTMUX_BOT` | `settings.dispatch.botmux.bot` |
| `BOTMUX_WORKING_DIR` | `settings.dispatch.botmux.workingDir` (empty falls back to `machine.stateDir`) |
| `BOTMUX_MAX_CONCURRENT` | `settings.dispatch.botmux.maxConcurrent` (default `3`) |
| `BOTMUX_ALLOWED_ACTORS` | `settings.policy.sources[feishu\|desktop].allowed` (existing admission field, reused) |
| `BOTMUX_CONFIRMED_ACTORS` | `settings.policy.sources[id].confirmed` (effective only where `confirmDispatch: enforce`) |

## Example

```jsonc
{
  "dispatch": { "botmux": { "bot": "cli_xxxx", "workingDir": "/repo", "maxConcurrent": 3 } },
  "policy": { "sources": {
    "feishu":  { "allowed": [{ "id": "ou_open_id" }] },
    "desktop": { "allowed": [{ "id": "desk_user" }] }
  } }
}
```

To enforce first-dispatch confirmation (replacing the static confirmed-actor list), set a source's `confirmDispatch` to
`enforce` and list already-confirmed actors in `confirmed`:

```jsonc
{ "policy": { "sources": { "feishu": { "confirmDispatch": "enforce", "confirmed": [{ "id": "ou_open_id" }] } } } }
```

With `confirmDispatch` off (the default), no actor is confirmed — mirroring the P1 behavior where an empty
`BOTMUX_CONFIRMED_ACTORS` meant every first dispatch waited for owner confirmation.

## Notes

- These env-vars never shipped in a release (P1 was provisional); this guide documents the provisional→schema mapping.
- `dispatch` is optional in the schema: a settings file that does not configure dispatch parses without emitting the
  block, so existing `policyVersion` hashes and `toEqual` assertions are unchanged.
