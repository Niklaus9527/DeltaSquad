# Troubleshooting

Start with `dsq doctor`, `dsq models` and `dsq status [dir]`.

| Symptom | Action |
| --- | --- |
| Missing role contract/config | Rerun setup with the intended preset |
| Missing hc | Install Herdr Core and check PATH |
| Herdr absent | Plain terminals work; install Herdr only for the optional UI |
| Missing integration | Register the integration named by doctor manually |
| Worker blocked at trust dialog | Read its terminal, verify workspace, then resolve the prompt |
| Changed model but live workers reused | Run `dsq stop && dsq start` |
| Need another task | Use `dsq start --new [name]`; use a separate worktree for parallel tasks |
| Non-TTY resume without target | Inspect `dsq runs`, then use exact ID, unique prefix or `last` |
| Ambiguous prefix | Supply a longer prefix or exact ID |
| Copied/stale worker record | Stop the original workspace deliberately; inspect/remove the stale copied record before starting the copy |
| Unverified Herdr ownership | Restore the matching socket/context and retry; records remain for safe recovery |
| Malformed run lock | Inspect owner/intents and foreign contents; do not delete a live lock |

`hc attach <worker>` opens an existing worker terminal; detach with Ctrl+\.
Worker IDs appear in status and `.workflow/.workers`. Do not guess global names.

Status reports file presence, verdicts and recorded durations, not human approval.
Timing includes paired completed stages and first-to-last-event wall time;
unclosed stages have no completed duration. A missing timeline reports zero.

Run `./scripts/uninstall.sh` to remove owned config and command links. It does
not change provider settings, credentials or workflow archives. Refused symlink
redirects require inspecting the filesystem layout before retrying setup.
