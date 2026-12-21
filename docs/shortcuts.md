---
summary: 'Discover a server’s tools or call its own help tool.'
read_when:
  - 'Choosing between list, describe, help and list_tools'
---

# Server shortcuts

For discovery, use `mcporter list <server>`. The alias `describe` accepts the same flags, including `--schema` and `--all-parameters`. Use `list --json` when piping the whole response to a JSON parser.

With a server named `demo`, these commands cover the two shortcuts available through `call`.

```sh
mcporter call demo.list_tools
mcporter call demo.help
```

- `demo.list_tools` prints a shortcut notice and lists the tools without invoking a tool named `list_tools`.
- `demo.help` calls the server’s actual `help` tool if it has one. When discovery succeeds and the tool is absent, MCPorter prints a notice and lists the tools.

Both shortcuts forward `--no-oauth` and request JSON listings with `--output json`. The notice can precede the JSON.
