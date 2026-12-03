## Problem and resulting behavior

<!-- Explain the trigger, change, and user-visible result. -->

## Verification

<!-- Exact commands, results, and any skipped checks. -->

- [ ] `./tests/smoke.sh` passes (core logic is not mocked).
- [ ] `shellcheck bin/deltasquad* scripts/*.sh adapters/*.sh lib/*.sh tests/*.sh` has zero warnings.
- [ ] Compatible with macOS Bash 3.2 and Linux GNU Bash.
- [ ] Adapter changes satisfy the 11-function contract and declare isolation accurately.
- [ ] All roles receive their contract; setup leaves global CLI/Herdr configs untouched.
- [ ] No personal secrets, local overrides, or private workflow artifacts included.
- [ ] Docs and changelog match the final behavior; design deviations are described.
